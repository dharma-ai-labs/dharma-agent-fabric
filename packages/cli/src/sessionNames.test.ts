import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Ajv2020 } from 'ajv/dist/2020.js';
import {
  validateProviderSessionRegistrationV2Contract,
  type ProviderSessionRegistrationV2,
} from '@dharma-ai-labs/agent-fabric-contracts';
import {
  readPendingSessionAttachment,
  readSessionAttachment,
  recordClaudeSessionStart,
  sessionNamesCommand,
  sessionStatePath,
  writeSessionStateFile,
  type SessionMessageTransport,
  type SessionMessagingHost,
} from './sessionNames.js';
import { receiveOnlyHint, WAKE_CONSENT } from './sessionWatchState.js';

const ORG = 'org-hq';
const DEVICE = randomUUID();
const MEMBER = randomUUID();
const THREAD = randomUUID();

type Call = { method: 'GET' | 'POST'; route: string; body?: unknown };

function flags(entries: Array<[string, string | boolean]>) { return new Map(entries); }

function receiptFor(request: ProviderSessionRegistrationV2, overrides: Record<string, unknown> = {}) {
  return { schema: 'dharma.provider-session-registration-receipt/v2', organizationId: request.organizationId,
    bindingId: request.bindingId, name: request.name, provider: request.provider, delivery: request.delivery,
    mode: 'cooperative', membershipId: MEMBER, deviceId: request.deviceId, state: 'active',
    revision: request.expectedRevision + 1, replay: false, updatedAt: '2026-11-10T10:00:00.000Z', ...overrides };
}

async function fixture(options: {
  post?: (route: string, body: unknown, calls: Call[]) => Promise<Record<string, unknown>>;
  get?: (route: string, calls: Call[]) => Promise<Record<string, unknown>>;
  env?: Record<string, string | undefined>;
  cwd?: string;
} = {}) {
  const home = await mkdtemp(join(tmpdir(), 'dharma-session-names-'));
  const calls: Call[] = [];
  let deviceReads = 0;
  const transport: SessionMessageTransport = {
    async signedPost(route, body) {
      calls.push({ method: 'POST', route, body: JSON.parse(JSON.stringify(body)) });
      if (options.post) return options.post(route, body, calls);
      return receiptFor(body as ProviderSessionRegistrationV2);
    },
    async signedGet(route) {
      calls.push({ method: 'GET', route });
      if (options.get) return options.get(route, calls);
      return { sessions: [] };
    },
  };
  const { privateKey } = generateKeyPairSync('ed25519');
  const host: SessionMessagingHost = {
    home, cwd: options.cwd ?? join(home, 'work'), env: options.env ?? {},
    now: () => new Date('2026-11-10T10:05:00.000Z'),
    device: async () => { deviceReads += 1; return { organizationId: ORG, deviceId: DEVICE, privateKey }; },
    transport: async () => transport,
  };
  return { home, host, calls, deviceReads: () => deviceReads, cleanup: () => rm(home, { recursive: true, force: true }) };
}

test('codex attach sends a valid registration v2 request with no thread id and keeps the thread id local', async () => {
  const f = await fixture();
  try {
    const result = await sessionNamesCommand('attach', flags([['provider', 'codex'], ['thread', THREAD],
      ['name', 'ef'], ['yes', true]]), f.host);
    assert.equal(f.calls.length, 1);
    assert.equal(f.calls[0]!.route, '/agent-fabric/session-names/attach');
    const request = f.calls[0]!.body as ProviderSessionRegistrationV2;
    assert.deepEqual(validateProviderSessionRegistrationV2Contract(request), { ok: true });
    assert.equal(request.action, 'attach');
    assert.equal(request.provider, 'codex');
    assert.equal(request.delivery, 'codex_queue');
    assert.equal(request.mode, 'cooperative');
    assert.equal(request.organizationId, ORG);
    assert.equal(request.deviceId, DEVICE);
    assert.equal(request.expectedRevision, 0);
    assert.ok(!JSON.stringify(f.calls).includes(THREAD), 'the thread id never leaves the device');
    assert.equal(result.ok, true);
    assert.equal(result.name, 'ef');
    assert.equal(result.state, 'active');
    assert.equal(result.delivery, 'codex_queue');
    assert.equal(result.mode, 'cooperative');
    assert.match(String(result.consent), /Any active member of org-hq can message this session/);
    assert.ok(!JSON.stringify(result).includes(THREAD));
    const local = await readSessionAttachment(f.home, 'ef');
    assert.equal(local?.threadId, THREAD);
    assert.equal(local?.membershipId, MEMBER);
    assert.equal(local?.bindingId, request.bindingId);
    assert.equal(local?.revision, 1);
    assert.equal(local?.pending, false);
  } finally { await f.cleanup(); }
});

test('claude attach --current uses the SessionStart record named by the hook environment', async () => {
  const sessionId = randomUUID();
  const other = randomUUID();
  const f = await fixture({ env: { DHARMA_CLAUDE_SESSION_ID: sessionId } });
  try {
    await recordClaudeSessionStart(f.home, { sessionId, cwd: f.host.cwd, at: '2026-11-10T09:00:00.000Z' });
    await recordClaudeSessionStart(f.home, { sessionId: other, cwd: f.host.cwd, at: '2026-11-10T09:30:00.000Z' });
    const result = await sessionNamesCommand('attach', flags([['provider', 'claude'], ['current', true],
      ['name', 'ops-claude'], ['yes', true]]), f.host);
    const request = f.calls[0]!.body as ProviderSessionRegistrationV2;
    assert.equal(request.provider, 'claude');
    assert.equal(request.delivery, 'claude_hook');
    assert.ok(!JSON.stringify(f.calls).includes(sessionId), 'the Claude session id never leaves the device');
    assert.equal(result.delivery, 'claude_hook');
    const local = await readSessionAttachment(f.home, 'ops-claude');
    assert.equal(local?.claudeSessionId, sessionId);
    assert.equal(local?.cwd, f.host.cwd);
  } finally { await f.cleanup(); }
});

test('claude --current without the hook environment needs exactly one SessionStart record for this directory', async () => {
  const f = await fixture();
  try {
    await assert.rejects(sessionNamesCommand('attach', flags([['provider', 'claude'], ['current', true],
      ['name', 'ops-claude'], ['yes', true]]), f.host), /claude_current_session_unavailable/);
    const only = randomUUID();
    await recordClaudeSessionStart(f.home, { sessionId: only, cwd: f.host.cwd, at: '2026-11-10T09:00:00.000Z' });
    await recordClaudeSessionStart(f.home, { sessionId: randomUUID(), cwd: join(f.home, 'elsewhere'), at: '2026-11-10T09:00:00.000Z' });
    await sessionNamesCommand('attach', flags([['provider', 'claude'], ['current', true],
      ['name', 'ops-claude'], ['yes', true]]), f.host);
    assert.equal((await readSessionAttachment(f.home, 'ops-claude'))?.claudeSessionId, only);
    await recordClaudeSessionStart(f.home, { sessionId: randomUUID(), cwd: f.host.cwd, at: '2026-11-10T09:10:00.000Z' });
    await assert.rejects(sessionNamesCommand('attach', flags([['provider', 'claude'], ['current', true],
      ['name', 'second'], ['yes', true]]), f.host), /claude_current_session_ambiguous/);
  } finally { await f.cleanup(); }
  const g = await fixture({ env: { DHARMA_CLAUDE_SESSION_ID: randomUUID() } });
  try {
    await assert.rejects(sessionNamesCommand('attach', flags([['provider', 'claude'], ['current', true],
      ['name', 'ops-claude'], ['yes', true]]), g.host), /claude_current_session_unavailable/);
  } finally { await g.cleanup(); }
});

// Live: the SessionStart hook was cancelled at its timeout and attach said only claude_current_session_unavailable.
// The code stays first and unchanged; the message then says the hook did not record the session, why when the
// launcher left a note, and the one-line recovery. The recovery holds only a session id checked as a UUID (the CLI
// takes the folder from where it runs), and it names a session only when exactly one can be meant.
const recoveryLine = (id: string) => `run this from this session's folder: dharma hook claude session-start --session-id ${id}`;
const attachCurrent = (host: SessionMessagingHost) => sessionNamesCommand('attach', flags([['provider', 'claude'],
  ['current', true], ['name', 'ops-claude'], ['yes', true]]), host);
const unavailableMessage = (host: SessionMessagingHost) => attachCurrent(host).then(() => '', (error: unknown) => (error as Error).message);
const failureNote = (sessionId: string, cwd: string, overrides: Record<string, unknown> = {}) => ({
  schema: 'dharma.claude-session-start-failure/v1', sessionId, cwd, at: '2026-11-10T09:00:00.000Z', state: 'failed',
  reason: 'cli_exit_2', ...overrides });
const writeFailureNote = (home: string, sessionId: string, value: unknown) =>
  writeSessionStateFile(sessionStatePath(home, 'claude-session-start-failures', `${sessionId}.json`), value);
// A folder name with every character that breaks or injects into shell quoting, and non-ASCII text.
const HOSTILE_CWD = 'project \'"$(x);& é 日本';

test('claude attach without a SessionStart record explains why and gives the one-line recovery, keeping the error code', async () => {
  const f = await fixture({ cwd: join(tmpdir(), HOSTILE_CWD) });
  try {
    // No note at all (an older plugin, or the hook never ran) and no exported id: restart; no session to name.
    let message = await unavailableMessage(f.host);
    assert.match(message, /^claude_current_session_unavailable: /);
    assert.match(message, /SessionStart hook did not record this session/);
    assert.match(message, /[Rr]estart this Claude Code session/);
    assert.doesNotMatch(message, /--session-id|echo/);
    // A note for another directory is not this session's.
    const elsewhere = randomUUID();
    await writeFailureNote(f.home, elsewhere, failureNote(elsewhere, join(f.home, 'elsewhere')));
    assert.ok(!(await unavailableMessage(f.host)).includes(elsewhere));
    // Exactly one note for this folder: a hook killed at its timeout leaves its pending note.
    const killed = randomUUID();
    await writeFailureNote(f.home, killed, failureNote(killed, f.host.cwd, { state: 'pending', reason: 'did_not_finish' }));
    message = await unavailableMessage(f.host);
    assert.match(message, /^claude_current_session_unavailable: /);
    assert.match(message, /did not finish/);
    assert.ok(message.endsWith(recoveryLine(killed)), message);
    assert.match(message, /^[\x20-\x7e]*$/, 'ASCII only: the folder name is never printed');
    assert.ok(!message.includes(HOSTILE_CWD) && !message.includes('echo'), message);
    // Two windows in one folder both failed: naming either could record the other one, so no session is named.
    const second = randomUUID();
    await writeFailureNote(f.home, second, failureNote(second, f.host.cwd, { at: '2026-11-10T09:00:01.000Z' }));
    message = await unavailableMessage(f.host);
    assert.match(message, /^claude_current_session_unavailable: /);
    assert.match(message, /[Rr]estart this Claude Code session/);
    assert.ok(!message.includes(killed) && !message.includes(second), message);
    assert.doesNotMatch(message, /--session-id|echo/);
    assert.equal(f.deviceReads(), 0);
  } finally { await f.cleanup(); }
  // The hook exported this session's id: its note is found by id, whatever other notes share the folder.
  const sessionId = randomUUID();
  const g = await fixture({ env: { DHARMA_CLAUDE_SESSION_ID: sessionId }, cwd: join(tmpdir(), HOSTILE_CWD) });
  try {
    await writeFailureNote(g.home, sessionId, failureNote(sessionId, g.host.cwd));
    const other = randomUUID();
    await writeFailureNote(g.home, other, failureNote(other, g.host.cwd, { at: '2026-11-10T09:30:00.000Z' }));
    const message = await unavailableMessage(g.host);
    assert.match(message, /^claude_current_session_unavailable: /);
    assert.match(message, /cli_exit_2/);
    assert.ok(message.endsWith(recoveryLine(sessionId)), message);
    assert.ok(!message.includes(other), message);
    assert.match(message, /^[\x20-\x7e]*$/);
  } finally { await g.cleanup(); }
  // An exported id that is not a UUID is never echoed into a command line.
  const h = await fixture({ env: { DHARMA_CLAUDE_SESSION_ID: 'not_a_uuid' } });
  try {
    const message = await unavailableMessage(h.host);
    assert.match(message, /^claude_current_session_unavailable: /);
    assert.doesNotMatch(message, /--session-id|not_a_uuid/);
  } finally { await h.cleanup(); }
});

// The plugin writes the failure note and the CLI reads it; they ship separately, so the note is a runtime contract
// (AGENTS.md rule 5). attach explains a note exactly when schemas/claude-session-start-failure.v1 accepts it.
test('attach explains a failure note exactly when the claude-session-start-failure/v1 schema accepts it', async () => {
  const schema = JSON.parse(await readFile(new URL('../../../schemas/claude-session-start-failure.v1.schema.json', import.meta.url), 'utf8'));
  const validate = new Ajv2020({ strict: true }).compile(schema);
  const sessionId = randomUUID();
  const cwd = join(tmpdir(), 'work');
  const valid = failureNote(sessionId, cwd);
  const cases: Array<[string, Record<string, unknown>, boolean]> = [
    ['failed', valid, true],
    ['pending', { ...valid, state: 'pending', reason: 'did_not_finish' }, true],
    ...['timed_out', 'cli_missing', 'cli_outdated', 'cli_killed', 'record_missing', 'cli_exit_1', 'cli_exit_3221225477']
      .map(reason => [`failed ${reason}`, { ...valid, reason }, true] as [string, Record<string, unknown>, boolean]),
    ['a hostile folder', { ...valid, cwd: join(tmpdir(), HOSTILE_CWD) }, true],
    ['pending with a failure reason', { ...valid, state: 'pending' }, false],
    ['an unknown reason', { ...valid, reason: 'see https://example.test' }, false],
    ['an unknown state', { ...valid, state: 'done' }, false],
    ['an extra field', { ...valid, recovery: `echo '{}' | dharma hook claude session-start` }, false],
    ['a free-form time', { ...valid, at: 'yesterday' }, false],
    ['an empty folder', { ...valid, cwd: '' }, false],
    ['another schema', { ...valid, schema: 'dharma.claude-session-start/v1' }, false],
    ['a session id with shell text', { ...valid, sessionId: 'x;rm' }, false],
  ];
  for (const [label, value, expected] of cases) {
    assert.equal(validate(value), expected, `${label}: schema ${JSON.stringify(validate.errors)}`);
    const f = await fixture({ env: { DHARMA_CLAUDE_SESSION_ID: sessionId }, cwd: String(value.cwd || cwd) });
    try {
      await writeFailureNote(f.home, sessionId, value);
      const message = await unavailableMessage(f.host);
      assert.match(message, /^claude_current_session_unavailable: /, label);
      assert.equal(/ It (?:started|failed) at /.test(message), expected, `${label}: attach and the schema agree: ${message}`);
    } finally { await f.cleanup(); }
  }
});

test('attach needs --yes; --dry-run returns the plan; neither reads the device or calls the platform', async () => {
  const f = await fixture();
  try {
    await assert.rejects(sessionNamesCommand('attach', flags([['provider', 'codex'], ['thread', THREAD],
      ['name', 'ef']]), f.host), /session_attach_consent_required/);
    const plan = await sessionNamesCommand('attach', flags([['provider', 'codex'], ['thread', THREAD],
      ['name', 'ef'], ['dry-run', true]]), f.host);
    assert.equal(plan.stage, 'plan');
    assert.equal(plan.effects, false);
    assert.equal(plan.delivery, 'codex_queue');
    assert.equal(f.calls.length, 0);
    assert.equal(f.deviceReads(), 0);
    assert.equal(await readSessionAttachment(f.home, 'ef'), null);
  } finally { await f.cleanup(); }
});

test('attach refuses malformed options before any device or network access', async () => {
  const f = await fixture();
  try {
    for (const entries of [
      [['provider', 'codex'], ['current', true], ['name', 'ef'], ['yes', true]],
      [['provider', 'claude'], ['thread', THREAD], ['name', 'ef'], ['yes', true]],
      [['provider', 'codex'], ['thread', 'not-a-thread'], ['name', 'ef'], ['yes', true]],
      [['provider', 'codex'], ['thread', THREAD], ['name', 'EF'], ['yes', true]],
      [['provider', 'codex'], ['thread', THREAD], ['name', 'ef'], ['yes', 'please']],
      [['provider', 'grok'], ['thread', THREAD], ['name', 'ef'], ['yes', true]],
      [['provider', 'codex'], ['thread', THREAD], ['name', 'ef'], ['yes', true], ['workspace-id', 'x']],
    ] as Array<Array<[string, string | boolean]>>) {
      await assert.rejects(sessionNamesCommand('attach', flags(entries), f.host), /session_attach_options_invalid/,
        JSON.stringify(entries));
    }
    assert.equal(f.calls.length, 0);
    assert.equal(f.deviceReads(), 0);
  } finally { await f.cleanup(); }
});

test('an uncertain attach is retried once with the identical request; a definitive refusal is not retried', async () => {
  let attempts = 0;
  const f = await fixture({ post: async (_route, body) => {
    attempts += 1;
    if (attempts === 1) throw new Error('fetch failed');
    return receiptFor(body as ProviderSessionRegistrationV2, { replay: true });
  } });
  try {
    const result = await sessionNamesCommand('attach', flags([['provider', 'codex'], ['thread', THREAD],
      ['name', 'ef'], ['yes', true]]), f.host);
    assert.equal(f.calls.length, 2);
    assert.deepEqual(f.calls[0]!.body, f.calls[1]!.body);
    assert.equal(result.replay, true);
  } finally { await f.cleanup(); }
  const g = await fixture({ post: async () => {
    throw Object.assign(new Error('session_messaging_forbidden'), { status: 403, definitive: true });
  } });
  try {
    await assert.rejects(sessionNamesCommand('attach', flags([['provider', 'codex'], ['thread', THREAD],
      ['name', 'ef'], ['yes', true]]), g.host), /session_messaging_forbidden/);
    assert.equal(g.calls.length, 1);
    assert.equal(await readSessionAttachment(g.home, 'ef'), null);
    assert.equal(await readPendingSessionAttachment(g.home, 'ef'), null, 'a definitive refusal leaves no pending record');
  } finally { await g.cleanup(); }
});

test('a refused re-attach keeps the previous attachment; a rebind on this device sends its binding id (F6, S-1)', async () => {
  let refuse = false;
  const p1p = p1pAttach();
  const f = await fixture({ post: async (route, body) => {
    if (refuse) throw Object.assign(new Error('session_name_revision_conflict'), { status: 409, definitive: true });
    return p1p(route, body);
  } });
  try {
    await sessionNamesCommand('attach', flags([['provider', 'codex'], ['thread', THREAD], ['name', 'ef'], ['yes', true]]), f.host);
    const before = await readSessionAttachment(f.home, 'ef');
    refuse = true;
    const other = randomUUID();
    await assert.rejects(sessionNamesCommand('attach', flags([['provider', 'codex'], ['thread', other], ['name', 'ef'], ['yes', true]]),
      f.host), /session_name_revision_conflict/);
    assert.deepEqual(await readSessionAttachment(f.home, 'ef'), before, 'the old attachment still works');
    assert.equal(await readPendingSessionAttachment(f.home, 'ef'), null);
    refuse = false;
    await sessionNamesCommand('attach', flags([['provider', 'codex'], ['thread', other], ['name', 'ef'], ['yes', true]]), f.host);
    const rebind = f.calls.at(-1)!.body as ProviderSessionRegistrationV2;
    assert.equal(rebind.bindingId, before!.bindingId);
    assert.equal(rebind.expectedRevision, 0, 'attach always carries 0; the platform treats the held binding as a replay');
    const after = await readSessionAttachment(f.home, 'ef');
    assert.equal(after?.threadId, other);
    assert.equal(after?.revision, before!.revision);
  } finally { await f.cleanup(); }
});

test('a lost attach response keeps a pending record beside the attachment and the retry reuses its binding id', async () => {
  let lose = true;
  const f = await fixture({ post: async (_route, body) => {
    if (lose) throw new Error('fetch failed');
    return receiptFor(body as ProviderSessionRegistrationV2, { replay: true });
  } });
  try {
    await assert.rejects(sessionNamesCommand('attach', flags([['provider', 'codex'], ['thread', THREAD], ['name', 'ef'], ['yes', true]]),
      f.host), /fetch failed/);
    assert.equal(await readSessionAttachment(f.home, 'ef'), null);
    const pending = await readPendingSessionAttachment(f.home, 'ef');
    assert.equal(pending?.pending, true);
    lose = false;
    await sessionNamesCommand('attach', flags([['provider', 'codex'], ['thread', THREAD], ['name', 'ef'], ['yes', true]]), f.host);
    assert.equal((f.calls.at(-1)!.body as ProviderSessionRegistrationV2).bindingId, pending!.bindingId);
    assert.equal(await readPendingSessionAttachment(f.home, 'ef'), null);
    assert.equal((await readSessionAttachment(f.home, 'ef'))?.pending, false);
  } finally { await f.cleanup(); }
});

test('a receipt for another binding, name or state is refused and the attachment stays pending', async () => {
  for (const overrides of [{ bindingId: randomUUID() }, { name: 'other' }, { state: 'detached' },
    { delivery: 'claude_hook', provider: 'claude' }, { deviceId: randomUUID() }, { extra: true }]) {
    const f = await fixture({ post: async (_route, body) => receiptFor(body as ProviderSessionRegistrationV2, overrides) });
    try {
      await assert.rejects(sessionNamesCommand('attach', flags([['provider', 'codex'], ['thread', THREAD],
        ['name', 'ef'], ['yes', true]]), f.host), /session_attach_receipt_invalid/, JSON.stringify(overrides));
      assert.equal(await readSessionAttachment(f.home, 'ef'), null);
      assert.equal((await readPendingSessionAttachment(f.home, 'ef'))?.pending, true);
    } finally { await f.cleanup(); }
  }
});

/** The P1p attach RPC as it is: `attach` must carry expectedRevision 0 (else 400 session_registration_invalid);
 * a binding id it already holds is a replay at the stored revision; a new one starts at revision 1. */
function p1pAttach() {
  const bindings = new Map<string, number>();
  return async (_route: string, body: unknown) => {
    const request = body as ProviderSessionRegistrationV2;
    if (request.action === 'attach' && request.expectedRevision !== 0) {
      throw Object.assign(new Error('session_registration_invalid'), { status: 400, definitive: true });
    }
    const stored = bindings.get(request.bindingId);
    if (stored !== undefined) return receiptFor(request, { revision: stored, replay: true });
    bindings.set(request.bindingId, 1);
    return receiptFor(request, { revision: 1, replay: false });
  };
}

test('repeating an attach on this device is a replay: same binding id, expectedRevision 0, replay true (S-1)', async () => {
  const f = await fixture({ post: p1pAttach() });
  try {
    const attach = (thread: string) => sessionNamesCommand('attach', flags([['provider', 'codex'], ['thread', thread],
      ['name', 'ef'], ['yes', true]]), f.host);
    assert.equal((await attach(THREAD)).replay, false);
    const again = await attach(THREAD);
    assert.equal(again.ok, true);
    assert.equal(again.replay, true);
    assert.equal(again.revision, 1);
    const [first, second] = f.calls.map(call => call.body as ProviderSessionRegistrationV2);
    assert.equal(second!.bindingId, first!.bindingId);
    assert.equal(second!.expectedRevision, 0);
    assert.equal((await readSessionAttachment(f.home, 'ef'))?.revision, 1);
    const other = randomUUID();
    assert.equal((await attach(other)).replay, true);
    const third = f.calls[2]!.body as ProviderSessionRegistrationV2;
    assert.equal(third.bindingId, first!.bindingId, 'another thread under the same name on this device keeps the binding');
    assert.equal(third.expectedRevision, 0);
    assert.equal((await readSessionAttachment(f.home, 'ef'))?.threadId, other, 'the thread id is local and follows the attach');
  } finally { await f.cleanup(); }
});

test('sessions list shows names, owners and "seen N min ago", marks local names and refuses device or session ids', async () => {
  const f = await fixture({ get: async () => ({ sessions: [
    { name: 'ef', provider: 'codex', ownerDisplayName: 'Nick', lastSeenAt: '2026-11-10T10:02:00.000Z', state: 'active' },
    { name: 'ops-claude', provider: 'claude', ownerDisplayName: 'Test member 2', lastSeenAt: null, state: 'active' },
  ] }) });
  try {
    await sessionNamesCommand('attach', flags([['provider', 'codex'], ['thread', THREAD], ['name', 'ef'], ['yes', true]]), f.host);
    const result = await sessionNamesCommand('list', flags([]), f.host);
    assert.equal(f.calls.at(-1)!.method, 'GET');
    assert.equal(f.calls.at(-1)!.route, '/agent-fabric/session-names');
    assert.deepEqual(result.sessions, [
      { name: 'ef', provider: 'codex', owner: 'Nick', seen: 'seen 3 min ago', lastSeenAt: '2026-11-10T10:02:00.000Z',
        state: 'active', attachedHere: true,
        // The relay watcher of a Codex name attached here: never started in this fixture, and receive-only (no wake consent).
        watcher: { state: 'stopped', mode: 'receive_only', wake: 'not_allowed', supervised: false, reason: 'not_started', since: null,
          lastTickAt: null, lastDelivery: null, waiting: 0, hint: receiveOnlyHint('ef') } },
      { name: 'ops-claude', provider: 'claude', owner: 'Test member 2', seen: 'not seen yet', lastSeenAt: null,
        state: 'active', attachedHere: false },
    ]);
  } finally { await f.cleanup(); }
  for (const extra of [{ deviceId: DEVICE }, { threadId: THREAD }, { sessionId: 'x' }]) {
    const g = await fixture({ get: async () => ({ sessions: [{ name: 'ef', provider: 'codex', ownerDisplayName: 'Nick',
      lastSeenAt: null, state: 'active', ...extra }] }) });
    try {
      await assert.rejects(sessionNamesCommand('list', flags([]), g.host), /session_directory_response_invalid/);
    } finally { await g.cleanup(); }
  }
});

test('local attachment records are written atomically under the session-messages state directory', async () => {
  const f = await fixture();
  try {
    await sessionNamesCommand('attach', flags([['provider', 'codex'], ['thread', THREAD], ['name', 'ef'], ['yes', true]]), f.host);
    const directory = join(f.home, 'session-messages', 'attachments');
    assert.deepEqual(await readdir(directory), ['ef.json']);
    const stored = JSON.parse(await readFile(join(directory, 'ef.json'), 'utf8'));
    assert.equal(stored.schema, 'dharma.local-session-attachment/v1');
  } finally { await f.cleanup(); }
});

test('codex attach --allow-wake records and states the wake consent; without it the relay watcher is receive-only', async () => {
  const f = await fixture();
  try {
    const plan = await sessionNamesCommand('attach', flags([['provider', 'codex'], ['thread', THREAD], ['name', 'ef'],
      ['allow-wake', true], ['dry-run', true]]), f.host);
    assert.equal(plan.wake, 'allowed');
    assert.match(String(plan.consent), /starts a turn with nobody at the keyboard/);
    assert.equal(f.calls.length, 0);
    const granted = await sessionNamesCommand('attach', flags([['provider', 'codex'], ['thread', THREAD], ['name', 'ef'],
      ['yes', true], ['allow-wake', true]]), f.host);
    assert.equal(granted.wake, 'allowed');
    assert.match(String(granted.consent), /Any active member of org-hq can message this session/);
    assert.match(String(granted.consent), /starts a turn with nobody at the keyboard \(auto-wake\)/);
    assert.match(String(granted.watcher), /local relay runs the watcher/);
    assert.ok(!JSON.stringify(f.calls).includes('wake'), 'the consent is recorded on this device only');
    assert.deepEqual((await readSessionAttachment(f.home, 'ef'))?.wake, { consentedAt: '2026-11-10T10:05:00.000Z', consent: WAKE_CONSENT });
    const plain = await sessionNamesCommand('attach', flags([['provider', 'codex'], ['thread', THREAD], ['name', 'ef'], ['yes', true]]), f.host);
    assert.equal(plain.wake, 'not_allowed');
    assert.doesNotMatch(String(plain.consent), /nobody at the keyboard/);
    assert.match(String(plain.watcher), /receive-only/);
    assert.match(String(plain.watcher), /msg inbox --name ef/);
    assert.equal((await readSessionAttachment(f.home, 'ef'))?.wake, undefined, 'attaching again without --allow-wake withdraws it');
    await assert.rejects(sessionNamesCommand('attach', flags([['provider', 'claude'], ['current', true], ['name', 'ops'], ['yes', true],
      ['allow-wake', true]]), f.host), /session_attach_options_invalid/, 'a Claude session cannot be woken');
    await assert.rejects(sessionNamesCommand('attach', flags([['provider', 'codex'], ['thread', THREAD], ['name', 'ef'], ['yes', true],
      ['allow-wake', 'yes']]), f.host), /session_attach_options_invalid/);
  } finally { await f.cleanup(); }
});

test('attaching again without --allow-wake withdraws the wake consent on this device even when the platform refuses', async () => {
  let refuse = false;
  const p1p = p1pAttach();
  const f = await fixture({ post: async (route, body) => {
    if (refuse) throw Object.assign(new Error('session_name_revision_conflict'), { status: 409, definitive: true });
    return p1p(route, body);
  } });
  try {
    await sessionNamesCommand('attach', flags([['provider', 'codex'], ['thread', THREAD], ['name', 'ef'], ['yes', true], ['allow-wake', true]]),
      f.host);
    assert.equal((await readSessionAttachment(f.home, 'ef'))?.wake?.consent, WAKE_CONSENT);
    refuse = true;
    await assert.rejects(sessionNamesCommand('attach', flags([['provider', 'codex'], ['thread', THREAD], ['name', 'ef'], ['yes', true]]),
      f.host), /session_name_revision_conflict/);
    const kept = await readSessionAttachment(f.home, 'ef');
    assert.ok(kept, 'the attachment itself still works');
    assert.equal(kept?.wake, undefined, 'but its relay watcher is receive-only from now on');
  } finally { await f.cleanup(); }
});
