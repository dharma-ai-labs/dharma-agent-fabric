import assert from 'node:assert/strict';
import { createPublicKey, generateKeyPairSync, randomUUID } from 'node:crypto';
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import {
  advanceSessionMessageDelivery,
  createSessionReplyToken,
  sessionMessageBodyHash,
  signSessionMessage,
  SESSION_MESSAGE_MAX_LIFETIME_MS,
  type SessionMessage,
  type SessionMessageDeliveryStatus,
} from '@dharma-ai-labs/agent-fabric-contracts';
import { readSessionDeliveryReceipt } from './sessionDeliveryReceipt.js';
import { onlyQueuedFrame, recoverReply } from './sessionRecovery.js';
import { frameSessionMessage, matchesQueuedFrame, sessionMessageFrameKey } from './sessionMessageFrame.js';
import { writeSessionStateFile, sessionStatePath, type LocalSessionAttachment, type SessionMessageTransport,
  type SessionMessagingHost } from './sessionNames.js';
import {
  codexQueueArguments,
  createCodexDeliveryPort,
  parseCodexRollout,
  QUEUED_AFTER_INTERRUPT_HINT,
  QUEUED_NOT_LOADED_HINT,
  sessionMessageFrameHeaderPrefix,
  sessionWatchCommand,
  watchCodexSessionOnce,
  type CodexDeliveryPort,
  type CodexQueueResult,
} from './sessionWatch.js';
import { readSessionWatchStatusRecord, WAKE_CONSENT } from './sessionWatchState.js';

const ORG = 'org-hq';
const START = Date.parse('2026-11-10T12:00:00.000Z');
const httpError = (message: string, status: number) => Object.assign(new Error(message), { status, definitive: true });

/** JSONL lines in the recorded Codex rollout shape (S1, codex-cli 0.165.0). */
class Rollout {
  readonly lines: string[] = [];
  constructor(readonly threadId: string, at: number) {
    this.add(at, 'session_meta', { id: threadId, session_id: threadId, cli_version: '0.165.0' });
  }
  add(at: number, type: string, payload: Record<string, unknown>) {
    this.lines.push(JSON.stringify({ timestamp: new Date(at).toISOString(), type, payload }));
    return this;
  }
  started(at: number, turnId: string) { return this.add(at, 'event_msg', { type: 'task_started', turn_id: turnId }); }
  user(at: number, turnId: string, text: string) {
    return this.add(at, 'response_item', { type: 'message', role: 'user', content: [{ type: 'input_text', text }],
      internal_chat_message_metadata_passthrough: { turn_id: turnId } });
  }
  assistant(at: number, turnId: string, text: string) {
    return this.add(at, 'response_item', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }],
      internal_chat_message_metadata_passthrough: { turn_id: turnId } });
  }
  complete(at: number, turnId: string) { return this.add(at, 'event_msg', { type: 'task_complete', turn_id: turnId }); }
  aborted(at: number, turnId: string) { return this.add(at, 'event_msg', { type: 'turn_aborted', turn_id: turnId, reason: 'interrupted' }); }
  text() { return this.lines.map(line => `${line}\n`).join(''); }
}

/** Platform stand-in: poll in the P2p shape (queued first, then delivered messages whose reply token is unused);
 * it records delivered reports and refuses any ack. */
class Platform {
  readonly sender = generateKeyPairSync('ed25519');
  readonly senderIds = { membershipId: randomUUID(), deviceId: randomUUID(), name: 'ops-claude' };
  readonly messages = new Map<string, { envelope: SessionMessage; replyToken: string; delivery: SessionMessageDeliveryStatus }>();
  readonly reports: Array<{ messageId: string; body: unknown }> = [];
  readonly acks: string[] = [];
  /** Originals answered through the reply route (the recipient's own reply, never the watcher's). */
  readonly replies: string[] = [];

  add(body: string, replyTo: string | null = null): SessionMessage {
    const { token, tokenHash } = createSessionReplyToken();
    const createdAt = new Date(START - 60_000);
    const envelope = signSessionMessage({ schema: 'dharma.session-message/v1', messageId: randomUUID(), organizationId: ORG,
      sender: this.senderIds, recipient: { name: 'ef' }, createdAt: createdAt.toISOString(),
      expiresAt: new Date(createdAt.getTime() + SESSION_MESSAGE_MAX_LIFETIME_MS).toISOString(), body,
      bodyHash: sessionMessageBodyHash(body), replyTo, replyTokenHash: tokenHash }, this.sender.privateKey);
    this.messages.set(envelope.messageId, { envelope, replyToken: token, delivery: { state: 'queued' } });
    return envelope;
  }
  record(id: string) {
    const stored = this.messages.get(id)!;
    return { schema: 'dharma.session-message-delivery/v1', organizationId: ORG, messageId: id, recipientName: 'ef',
      ...stored.delivery, updatedAt: new Date(START).toISOString() };
  }
  transport(): SessionMessageTransport {
    return {
      signedGet: async route => {
        const id = /\/session-messages\/([^/]+)\/delivery$/.exec(route)?.[1];
        if (id && this.messages.has(id)) return this.record(id);
        throw httpError('session_message_not_found', 404);
      },
      signedPost: async (route, raw) => {
        const body = JSON.parse(JSON.stringify(raw)) as Record<string, unknown>;
        if (route === '/agent-fabric/session-messages/poll') {
          const ef = [...this.messages.values()].filter(item => item.envelope.recipient.name === 'ef');
          return { messages: [...ef.filter(item => item.delivery.state === 'queued'),
            ...ef.filter(item => item.delivery.state === 'delivered').reverse()].slice(0, 20).map(item => ({
            envelope: item.envelope, replyToken: item.replyToken,
            sender: { ...this.senderIds, publicKeyEd25519: createPublicKey(this.sender.privateKey).export({ format: 'jwk' }).x },
            delivery: item.delivery })) };
        }
        const match = /\/session-messages\/([^/]+)\/(delivered|ack|reply)$/.exec(route);
        if (match?.[2] === 'ack') { this.acks.push(match[1]!); throw new Error('watcher_must_never_ack'); }
        if (match?.[2] === 'reply') {
          const stored = this.messages.get(match[1]!)!;
          stored.delivery = advanceSessionMessageDelivery(stored.delivery, { actor: 'recipient', state: 'acknowledged' });
          this.replies.push(match[1]!);
          const reply = body.envelope as SessionMessage;
          this.messages.set(reply.messageId, { envelope: reply, replyToken: String(body.nextReplyToken), delivery: { state: 'queued' } });
          return this.record(reply.messageId);
        }
        if (match?.[2] === 'delivered') {
          const stored = this.messages.get(match[1]!)!;
          this.reports.push({ messageId: match[1]!, body });
          stored.delivery = advanceSessionMessageDelivery(stored.delivery, body.channel === 'manual_pull'
            ? { actor: 'recipient', state: 'delivered', channel: 'manual_pull' }
            : { actor: 'deliverer', state: 'delivered', channel: body.channel as 'codex_queue', outcome: body.outcome as 'processed' });
          return this.record(match[1]!);
        }
        throw httpError('route_not_found', 404);
      },
    };
  }
}

/** Codex stand-in: queue rows plus a rollout built in the recorded shape and parsed by the real parser. */
class FakeCodex implements CodexDeliveryPort {
  readonly rows = new Map<string, string>();
  readonly calls: string[] = [];
  readonly rollout_: Rollout;
  pendingUnknown = false;
  constructor(readonly threadId: string, readonly behaviour: Array<(message: string) => CodexQueueResult>,
    readonly onQueue?: (message: string) => Promise<void>) {
    this.rollout_ = new Rollout(threadId, START - 3_600_000);
  }
  async queue(threadId: string, message: string) {
    assert.equal(threadId, this.threadId);
    await this.onQueue?.(message);
    this.calls.push(message);
    const next = this.behaviour[this.calls.length - 1] ?? this.behaviour.at(-1)!;
    return next(message);
  }
  async pendingRow(_threadId: string, key: string) {
    if (this.pendingUnknown) return 'unknown' as const;
    return [...this.rows.values()].some(text => text.includes(key));
  }
  async rollout(threadId: string) { return parseCodexRollout(this.rollout_.text(), threadId); }
  commit(message: string, qid = randomUUID()) { this.rows.set(qid, message); return qid; }
  /** The loaded app takes the row and runs it as a turn. */
  drain(at: number, outcome: 'complete' | 'aborted' | 'open' = 'complete', extraUser?: string) {
    const [qid, text] = [...this.rows.entries()][0]!;
    this.rows.delete(qid);
    const turn = randomUUID();
    this.rollout_.started(at, turn).user(at + 10, turn, text);
    if (extraUser) this.rollout_.user(at + 20, turn, extraUser);
    if (outcome === 'complete') this.rollout_.assistant(at + 500, turn, 'done').complete(at + 600, turn);
    if (outcome === 'aborted') this.rollout_.aborted(at + 100, turn);
    return turn;
  }
}

const ok = (fake: () => FakeCodex) => (message: string): CodexQueueResult =>
  ({ exitCode: 0, stdout: `Queued message ${fake().commit(message)} for thread ${fake().threadId}.\n` });
const killedAfterCommit = (fake: () => FakeCodex) => (message: string): CodexQueueResult => { fake().commit(message); return { exitCode: 137, stdout: '' }; };
const killedBeforeCommit = (): CodexQueueResult => ({ exitCode: 137, stdout: '' });

async function setup(behaviour: (fake: () => FakeCodex) => Array<(message: string) => CodexQueueResult>,
  onQueue?: (home: string) => (message: string) => Promise<void>) {
  const home = await mkdtemp(join(tmpdir(), 'dharma-watch-'));
  const threadId = randomUUID();
  let clock = START;
  const platform = new Platform();
  const { privateKey } = generateKeyPairSync('ed25519');
  const deviceId = randomUUID();
  const attachment: LocalSessionAttachment = { schema: 'dharma.local-session-attachment/v1', name: 'ef', provider: 'codex',
    delivery: 'codex_queue', bindingId: randomUUID(), organizationId: ORG, deviceId, membershipId: randomUUID(), revision: 1,
    pending: false, threadId, updatedAt: new Date(START).toISOString() };
  await writeSessionStateFile(sessionStatePath(home, 'attachments', 'ef.json'), attachment);
  const host: SessionMessagingHost = { home, cwd: home, env: {}, now: () => new Date(clock),
    device: async () => ({ organizationId: ORG, deviceId, privateKey }), transport: async () => platform.transport() };
  let codex!: FakeCodex;
  codex = new FakeCodex(threadId, behaviour(() => codex), onQueue?.(home));
  const tick = (port: CodexDeliveryPort = codex) => watchCodexSessionOnce({ host, attachment, port,
    transport: platform.transport(), device: { organizationId: ORG, deviceId, privateKey } });
  return { home, threadId, platform, codex, host, attachment, tick,
    at: (ms: number) => { clock = START + ms; }, cleanup: () => rm(home, { recursive: true, force: true }) };
}

function actions(result: Awaited<ReturnType<typeof watchCodexSessionOnce>>) {
  return result.entries.map(entry => entry.action);
}

test('the rollout parser finds the framed id in a user record and the outcome of its turn', () => {
  const thread = randomUUID();
  const id = randomUUID();
  const key = sessionMessageFrameKey(id);
  const head = `${sessionMessageFrameHeaderPrefix(id)}ops-claude to session ef, sent x, new conversation.]\nbody`;
  const processed = new Rollout(thread, START).started(START + 1, 't1').user(START + 2, 't1', head)
    .assistant(START + 3, 't1', `quoting ${sessionMessageFrameHeaderPrefix(randomUUID())}`).complete(START + 4, 't1');
  const view = parseCodexRollout(processed.text(), thread);
  assert.deepEqual(view.find(key), { turnId: 't1', outcome: 'processed' });
  assert.equal(view.idleSince?.toISOString(), new Date(START + 4).toISOString());
  assert.equal(view.find(sessionMessageFrameKey(randomUUID())), null, 'an assistant quote is not a delivery');
  const other = randomUUID();
  const spoof = new Rollout(thread, START).started(START + 1, 't1')
    .user(START + 2, 't1', `${sessionMessageFrameHeaderPrefix(randomUUID())}x to session ef.]\nsee ${sessionMessageFrameKey(other)} `
      + `and ${sessionMessageFrameHeaderPrefix(other)}`).complete(START + 3, 't1');
  assert.equal(parseCodexRollout(spoof.text(), thread).find(sessionMessageFrameKey(other)), null,
    "a body naming another message's id is not that message's delivery");

  const open = new Rollout(thread, START).started(START + 1, 't1').user(START + 2, 't1', head);
  assert.deepEqual(parseCodexRollout(open.text(), thread).find(key), { turnId: 't1', outcome: null });
  assert.equal(parseCodexRollout(open.text(), thread).idleSince, null, 'an open turn means busy');

  const aborted = new Rollout(thread, START).started(START + 1, 't1').user(START + 2, 't1', head).aborted(START + 3, 't1');
  assert.equal(parseCodexRollout(aborted.text(), thread).find(key)?.outcome, 'aborted');

  const merged = new Rollout(thread, START).started(START + 1, 't1')
    .user(START + 2, 't1', '<environment_context>\n  <cwd>x</cwd>\n</environment_context>')
    .user(START + 3, 't1', head).user(START + 4, 't1', 'S1 resume probe').complete(START + 5, 't1');
  assert.equal(parseCodexRollout(merged.text(), thread).find(key)?.outcome, 'merged');

  const context = new Rollout(thread, START).started(START + 1, 't1')
    .user(START + 2, 't1', '# AGENTS.md instructions\n<INSTRUCTIONS>x</INSTRUCTIONS>').user(START + 3, 't1', head).complete(START + 4, 't1');
  assert.equal(parseCodexRollout(context.text(), thread).find(key)?.outcome, 'processed', 'context injections are not merged input');

  assert.throws(() => parseCodexRollout(processed.text(), randomUUID()), /codex_rollout_thread_mismatch/);
  assert.throws(() => parseCodexRollout('not json\n', thread), /codex_rollout_thread_mismatch/);
});

test('a normal delivery: receipt before the queue call, queue id from stdout, delivered once with the observed outcome, never an ack', async () => {
  const f = await setup(fake => [ok(fake)], home => async () => {
    const receipts = (await import('node:fs/promises')).readdir(join(home, 'session-messages', 'receipts'));
    const [name] = await receipts;
    const receipt = JSON.parse(await readFile(join(home, 'session-messages', 'receipts', name!), 'utf8'));
    assert.equal(receipt.state, 'submitting', 'the receipt is written before codex queue runs');
    assert.equal(receipt.attempts, 1);
  });
  try {
    const message = f.platform.add('N2-proto-3');
    assert.deepEqual(actions(await f.tick()), ['queued']);
    const receipt = await readSessionDeliveryReceipt(f.home, message.messageId);
    assert.equal(receipt?.state, 'queued');
    assert.match(String(receipt?.queueId), /^[0-9a-f-]{36}$/);
    assert.match(f.codex.calls[0]!, new RegExp(sessionMessageFrameKey(message.messageId)));
    assert.match(f.codex.calls[0]!, /untrusted/i);
    // Each framing draws a fresh boundary token, so the queued frame is compared with it masked.
    const unsealed = (frame: string) => frame.replace(/\b[0-9a-f]{24}\b/g, '<boundary>');
    assert.equal(unsealed(f.codex.calls[0]!), unsealed(frameSessionMessage(message)));
    assert.ok(f.codex.calls[0]!.startsWith(sessionMessageFrameHeaderPrefix(message.messageId)));
    f.at(5_000);
    assert.deepEqual(actions(await f.tick()), ['waiting'], 'a pending row is waited for, never re-queued');
    f.codex.drain(START + 6_000);
    f.at(8_000);
    assert.deepEqual(actions(await f.tick()), ['reported']);
    assert.deepEqual(f.platform.reports, [{ messageId: message.messageId, body: { channel: 'codex_queue', outcome: 'processed' } }]);
    assert.equal((await readSessionDeliveryReceipt(f.home, message.messageId))?.state, 'reported');
    f.at(20_000);
    assert.deepEqual(actions(await f.tick()), []);
    assert.equal(f.codex.calls.length, 1);
    assert.deepEqual(f.platform.acks, []);
  } finally { await f.cleanup(); }
});

test('exit code lost but stdout ACK kept (S1 q12): stdout wins and nothing is retried', async () => {
  const f = await setup(fake => [message => ({ ...ok(fake)(message), exitCode: 137 })]);
  try {
    f.platform.add('q12');
    assert.deepEqual(actions(await f.tick()), ['queued']);
    for (const ms of [5_000, 21_000, 40_000]) { f.at(ms); assert.deepEqual(actions(await f.tick()), ['waiting']); }
    assert.equal(f.codex.calls.length, 1);
  } finally { await f.cleanup(); }
});

test('MANDATORY (S1 6.4, in-memory): row committed, no stdout, exit 137, then restart: one queue call, one delivery', async () => {
  const f = await setup(fake => [killedAfterCommit(fake)]);
  try {
    const message = f.platform.add('lost ack');
    assert.deepEqual(actions(await f.tick()), ['submitted_unconfirmed']);
    assert.equal((await readSessionDeliveryReceipt(f.home, message.messageId))?.state, 'submitting');
    f.at(5_000);
    assert.deepEqual(actions(await f.tick()), ['waiting'], 'the pending row is found: wait, never queue again');
    f.at(30_000);
    assert.deepEqual(actions(await f.tick()), ['waiting']);
    f.codex.drain(START + 31_000);
    f.at(33_000);
    assert.deepEqual(actions(await f.tick()), ['reported']);
    assert.equal(f.codex.calls.length, 1);
    assert.equal(f.platform.reports.length, 1);
    assert.deepEqual(f.platform.acks, []);
  } finally { await f.cleanup(); }
});

test('no trace after exit 137: one retry only after two empty reads at least 15 s apart and 60 s after the first call', async () => {
  const f = await setup(fake => [killedBeforeCommit, ok(fake)]);
  try {
    f.platform.add('no trace');
    assert.deepEqual(actions(await f.tick()), ['submitted_unconfirmed']);
    f.at(5_000);
    assert.deepEqual(actions(await f.tick()), ['reconciling']);
    f.at(12_000);
    assert.deepEqual(actions(await f.tick()), ['reconciling'], 'two reads 7 s apart are not enough');
    f.at(21_000);
    assert.deepEqual(actions(await f.tick()), ['reconciling'],
      'reads 16 s apart, but a codex queue left running by a dead watcher could still commit until 60 s');
    assert.equal(f.codex.calls.length, 1);
    f.at(61_000);
    assert.deepEqual(actions(await f.tick()), ['queued'], 'one retry');
    assert.equal(f.codex.calls.length, 2);
    f.codex.drain(START + 65_000);
    f.at(67_000);
    assert.deepEqual(actions(await f.tick()), ['reported']);
    assert.equal(f.platform.reports.length, 1);
  } finally { await f.cleanup(); }
});

test('two attempts without any trace end in uncertain, with no third queue call', async () => {
  const f = await setup(() => [killedBeforeCommit]);
  try {
    const message = f.platform.add('never');
    await f.tick();
    for (const ms of [5_000, 21_000, 61_000]) { f.at(ms); await f.tick(); }
    assert.equal(f.codex.calls.length, 2);
    for (const ms of [66_000, 82_000]) { f.at(ms); await f.tick(); }
    const receipt = await readSessionDeliveryReceipt(f.home, message.messageId);
    assert.equal(receipt?.state, 'uncertain');
    f.at(100_000);
    assert.deepEqual(actions(await f.tick()), ['uncertain']);
    assert.equal(f.codex.calls.length, 2);
    assert.deepEqual(f.platform.reports, []);
  } finally { await f.cleanup(); }
});

test('queued_not_loaded only after 60 s of rollout-idle with the row pending; a busy thread is never flagged', async () => {
  const idle = await setup(fake => [ok(fake)]);
  try {
    const message = idle.platform.add('nobody loaded it');
    await idle.tick();
    idle.at(30_000);
    assert.deepEqual(actions(await idle.tick()), ['waiting']);
    idle.at(61_000);
    assert.deepEqual(actions(await idle.tick()), ['queued_not_loaded']);
    assert.ok((await readSessionDeliveryReceipt(idle.home, message.messageId))?.queuedNotLoadedAt);
    idle.at(200_000);
    await idle.tick();
    assert.equal(idle.codex.calls.length, 1, 'never re-queued');
  } finally { await idle.cleanup(); }
  const busy = await setup(fake => [ok(fake)]);
  try {
    busy.codex.rollout_.started(START - 1_000, 'long-turn');
    busy.platform.add('thread is busy');
    await busy.tick();
    for (const ms of [61_000, 150_000]) { busy.at(ms); assert.deepEqual(actions(await busy.tick()), ['waiting']); }
    busy.codex.rollout_.complete(START + 151_000, 'long-turn');
    busy.at(170_000);
    assert.deepEqual(actions(await busy.tick()), ['waiting'], 'idle time counts from the last turn end');
    busy.at(212_000);
    assert.deepEqual(actions(await busy.tick()), ['queued_not_loaded']);
  } finally { await busy.cleanup(); }
});

test('aborted, merged and still-open turns: delivered is reported only with an observed outcome', async () => {
  for (const [shape, expected] of [['aborted', 'aborted'], ['merged', 'merged']] as const) {
    const f = await setup(fake => [ok(fake)]);
    try {
      f.platform.add(shape);
      await f.tick();
      if (shape === 'aborted') f.codex.drain(START + 1_000, 'aborted');
      else f.codex.drain(START + 1_000, 'complete', 'another user prompt in the same turn');
      f.at(3_000);
      assert.deepEqual(actions(await f.tick()), ['reported']);
      assert.deepEqual(f.platform.reports[0]!.body, { channel: 'codex_queue', outcome: expected });
    } finally { await f.cleanup(); }
  }
  const f = await setup(fake => [ok(fake)]);
  try {
    f.platform.add('long answer');
    await f.tick();
    const turn = f.codex.drain(START + 1_000, 'open');
    f.at(3_000);
    assert.deepEqual(actions(await f.tick()), ['observed_turn_open']);
    assert.deepEqual(f.platform.reports, []);
    f.codex.rollout_.complete(START + 4_000, turn);
    f.at(5_000);
    assert.deepEqual(actions(await f.tick()), ['reported']);
    assert.equal(f.codex.calls.length, 1);
  } finally { await f.cleanup(); }
});

test('an unreadable queue table fails closed: no queue call without evidence', async () => {
  const f = await setup(fake => [ok(fake)]);
  try {
    f.codex.pendingUnknown = true;
    f.platform.add('x');
    assert.deepEqual(actions(await f.tick()), ['waiting']);
    assert.equal(f.codex.calls.length, 0);
  } finally { await f.cleanup(); }
});

test('MANDATORY (S1 6.4, real receipt file and process runner): fake codex commits the row, prints nothing, exits 137', async () => {
  const f = await setup(() => [killedBeforeCommit]);
  const codexHome = join(f.home, 'codex-home');
  const sessions = join(codexHome, 'sessions', '2026', '11', '10');
  await mkdir(sessions, { recursive: true });
  const database = join(codexHome, 'queue_1.sqlite');
  const db = new DatabaseSync(database);
  db.exec('CREATE TABLE queued_items (id TEXT PRIMARY KEY, thread_id TEXT NOT NULL, payload_json TEXT NOT NULL, '
    + 'queue_order INTEGER NOT NULL, created_at_ms INTEGER NOT NULL, updated_at_ms INTEGER NOT NULL)');
  db.close();
  const rolloutPath = join(sessions, `rollout-2026-11-10T04-00-00-${f.threadId}.jsonl`);
  const rollout = new Rollout(f.threadId, START - 3_600_000);
  await writeFile(rolloutPath, rollout.text());
  const callLog = join(f.home, 'fake-codex-calls.log');
  const script = join(f.home, 'fake-codex.mjs');
  await writeFile(script, [
    "import { appendFileSync } from 'node:fs';",
    "import { randomUUID } from 'node:crypto';",
    "import { DatabaseSync } from 'node:sqlite';",
    'const args = process.argv.slice(2);',
    "if (args[0] !== 'queue' || args[1] !== '--thread' || args[3] !== '--message' || args.length !== 5) process.exit(2);",
    `appendFileSync(${JSON.stringify(callLog)}, JSON.stringify(args) + '\\n');`,
    `const db = new DatabaseSync(${JSON.stringify(database)});`,
    "db.prepare('INSERT INTO queued_items VALUES (?, ?, ?, 1, 0, 0)').run(randomUUID(), args[2],",
    "  JSON.stringify({ UserInput: { content: [{ type: 'text', text: args[4] }] } }));",
    'db.close();',
    'process.exit(137);',
  ].join('\n'));
  const port = () => createCodexDeliveryPort({ codexHome, codexCommand: { file: process.execPath, args: [script] } });
  try {
    const message = f.platform.add('real runner, lost ack');
    assert.deepEqual(actions(await f.tick(port())), ['submitted_unconfirmed']);
    assert.equal((await readSessionDeliveryReceipt(f.home, message.messageId))?.state, 'submitting');
    // Restart: a new port and a new tick read only the durable receipt, the queue table and the rollout.
    f.at(5_000);
    const restarted = port();
    assert.deepEqual(actions(await f.tick(restarted)), ['waiting']);
    f.at(25_000);
    assert.deepEqual(actions(await f.tick(restarted)), ['waiting']);
    const reader = new DatabaseSync(database);
    const row = reader.prepare('SELECT id, payload_json FROM queued_items').get() as { id: string; payload_json: string };
    reader.prepare('DELETE FROM queued_items WHERE id = ?').run(row.id);
    reader.close();
    const text = (JSON.parse(row.payload_json) as { UserInput: { content: Array<{ text: string }> } }).UserInput.content[0]!.text;
    const drained = new Rollout(f.threadId, START).started(START + 26_000, 'turn-1').user(START + 26_010, 'turn-1', text)
      .assistant(START + 27_000, 'turn-1', 'ok').complete(START + 27_100, 'turn-1');
    await appendFile(rolloutPath, drained.lines.slice(1).map(line => `${line}\n`).join(''));
    f.at(30_000);
    assert.deepEqual(actions(await f.tick(restarted)), ['reported']);
    f.at(45_000);
    assert.deepEqual(actions(await f.tick(port())), []);
    assert.equal((await readFile(callLog, 'utf8')).trim().split('\n').length, 1, 'exactly one codex queue call');
    assert.deepEqual(f.platform.reports, [{ messageId: message.messageId, body: { channel: 'codex_queue', outcome: 'processed' } }]);
    assert.deepEqual(f.platform.acks, []);
  } finally { await f.cleanup(); }
});

test('watch needs --provider codex, a codex attachment and the explicit wake consent', async () => {
  const f = await setup(fake => [ok(fake)]);
  try {
    const run = (entries: Array<[string, string | boolean]>) => sessionWatchCommand(new Map(entries), f.host, () => f.codex);
    await assert.rejects(run([['provider', 'codex'], ['once', true]]), /session_watch_wake_consent_required/);
    await assert.rejects(run([['provider', 'claude'], ['allow-wake', true], ['once', true]]), /session_watch_options_invalid/);
    await assert.rejects(run([['provider', 'codex'], ['allow-wake', 'yes'], ['once', true]]), /session_watch_options_invalid/);
    await assert.rejects(run([['provider', 'codex'], ['allow-wake', true], ['once', true], ['exec-resume', true]]),
      /session_watch_options_invalid/);
    f.platform.add('via command');
    const result = await run([['provider', 'codex'], ['allow-wake', true], ['once', true]]);
    assert.equal(result.ok, true);
    assert.equal(result.name, 'ef');
    assert.match(String(result.consent), /starts a turn/);
    assert.deepEqual((result.entries as Array<{ action: string }>).map(entry => entry.action), ['queued']);
  } finally { await f.cleanup(); }
});

test('two watchers on the same name never both queue: an exclusive lock per name (F2)', async () => {
  const f = await setup(fake => [ok(fake)]);
  try {
    f.platform.add('only once');
    const results = await Promise.allSettled([f.tick(), f.tick()]);
    const fulfilled = results.filter(result => result.status === 'fulfilled');
    const rejected = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.match(String(rejected[0]!.reason?.message), /session_watch_already_running/);
    assert.equal(f.codex.calls.length, 1, 'exactly one codex queue call');
    f.at(5_000);
    assert.deepEqual(actions(await f.tick()), ['waiting'], 'the lock is released after each pass');
    // A lock left by a process that no longer exists is taken over.
    await writeFile(join(f.home, 'session-messages', 'watch', 'ef.lock'), JSON.stringify({ pid: 2_147_483_646, token: 'x' }));
    f.at(10_000);
    assert.deepEqual(actions(await f.tick()), ['waiting']);
    assert.equal(f.codex.calls.length, 1);
  } finally { await f.cleanup(); }
});

test('a turn that never ended is closed as aborted when the next turn starts, so its message is reported (F7)', async () => {
  const thread = randomUUID();
  const id = randomUUID();
  const head = `${sessionMessageFrameHeaderPrefix(id)}ops-claude to session ef, sent x, new conversation.]\nbody`;
  const killed = new Rollout(thread, START).started(START + 1, 't1').user(START + 2, 't1', head)
    .started(START + 10, 't2').user(START + 11, 't2', 'next prompt after codex restarted');
  const view = parseCodexRollout(killed.text(), thread);
  assert.deepEqual(view.find(sessionMessageFrameKey(id)), { turnId: 't1', outcome: 'aborted' });
  assert.equal(view.idleSince, null, 'the new turn is still open');
  const f = await setup(fake => [ok(fake)]);
  try {
    f.platform.add('codex killed mid-turn');
    await f.tick();
    f.codex.drain(START + 1_000, 'open');
    f.at(2_000);
    assert.deepEqual(actions(await f.tick()), ['observed_turn_open']);
    f.codex.rollout_.started(START + 3_000, randomUUID());
    f.at(4_000);
    assert.deepEqual(actions(await f.tick()), ['reported']);
    assert.deepEqual(f.platform.reports[0]!.body, { channel: 'codex_queue', outcome: 'aborted' });
  } finally { await f.cleanup(); }
});

test('a reply the recipient parked during the delivering turn is posted right after the delivered report (F1)', async () => {
  const f = await setup(fake => [ok(fake)]);
  try {
    const message = f.platform.add('please answer');
    await f.tick();
    const turn = f.codex.drain(START + 1_000, 'open');
    f.at(2_000);
    assert.deepEqual(actions(await f.tick()), ['observed_turn_open']);
    // Inside that turn the model runs `dharma msg reply`: the platform still shows queued, so it is parked.
    const { sessionMessageCommand } = await import('./sessionMessageCommands.js');
    const reply = await sessionMessageCommand('reply', new Map([['message', message.messageId], ['body', 'answer']]), f.host);
    assert.equal(reply.state, 'parked');
    assert.deepEqual(f.platform.replies, []);
    f.codex.rollout_.complete(START + 3_000, turn);
    f.at(4_000);
    assert.deepEqual(actions(await f.tick()), ['reported']);
    assert.deepEqual(f.platform.replies, [message.messageId], 'posted once, right after delivered');
    assert.equal(f.platform.messages.get(message.messageId)!.delivery.state, 'acknowledged');
    f.at(9_000);
    await f.tick();
    assert.deepEqual(f.platform.replies, [message.messageId]);
    assert.deepEqual(f.platform.acks, [], 'the watcher never acknowledges on its own');
  } finally { await f.cleanup(); }
});

test('D-manual: a message the recipient pulled by hand is never queued into the thread by a later watcher pass (S-2)', async () => {
  const f = await setup(fake => [ok(fake)]);
  try {
    const message = f.platform.add('N2-man-1');
    const { sessionMessageCommand } = await import('./sessionMessageCommands.js');
    const inbox = await sessionMessageCommand('inbox', new Map([['name', 'ef']]), f.host);
    assert.deepEqual((inbox.messages as Array<Record<string, unknown>>).map(item => item.messageId), [message.messageId]);
    assert.deepEqual(f.platform.messages.get(message.messageId)!.delivery, { state: 'delivered', channel: 'manual_pull' });
    // The poll still lists it (delivered, reply token unused); the restarted watcher must leave it alone.
    for (const at of [1_000, 30_000, 90_000]) {
      f.at(at);
      assert.deepEqual(actions(await f.tick()), []);
    }
    assert.deepEqual(f.codex.calls, [], 'no codex queue call for a manually pulled message');
    assert.equal(await readSessionDeliveryReceipt(f.home, message.messageId), null);
    assert.deepEqual(f.platform.reports.map(item => item.body), [{ channel: 'manual_pull' }]);
  } finally { await f.cleanup(); }
});

test('watch --dry-run returns the name, thread and wake consent with no device read, lock or Codex call (F8)', async () => {
  const f = await setup(fake => [ok(fake)]);
  try {
    let ports = 0;
    const host: SessionMessagingHost = { ...f.host, device: async () => { throw new Error('device_read_in_dry_run'); },
      transport: async () => { throw new Error('network_in_dry_run'); } };
    const plan = await sessionWatchCommand(new Map<string, string | boolean>([['provider', 'codex'], ['dry-run', true]]), host, () => { ports += 1; return f.codex; });
    assert.equal(plan.stage, 'plan');
    assert.equal(plan.effects, false);
    assert.equal(plan.name, 'ef');
    assert.equal(plan.threadId, f.threadId);
    assert.equal(plan.allowWake, false);
    assert.match(String(plan.consent), /starts a turn/);
    assert.equal(ports, 0);
    const consented = await sessionWatchCommand(new Map<string, string | boolean>([['provider', 'codex'], ['allow-wake', true],
      ['dry-run', true]]), host, () => f.codex);
    assert.equal(consented.allowWake, true);
    assert.equal(f.codex.calls.length, 0);
  } finally { await f.cleanup(); }
});

test('an interrupted last turn gets the interrupt hint, not queued_not_loaded; the next prompt releases the message (P2)', async () => {
  const thread = randomUUID();
  const interrupted = new Rollout(thread, START).started(START + 1, 't1').user(START + 2, 't1', 'a prompt').aborted(START + 3, 't1');
  assert.equal(parseCodexRollout(interrupted.text(), thread).lastTurnInterrupted, true);
  assert.equal(parseCodexRollout(interrupted.started(START + 4, 't2').text(), thread).lastTurnInterrupted, false, 'a new turn is open');
  assert.equal(parseCodexRollout(interrupted.complete(START + 5, 't2').text(), thread).lastTurnInterrupted, false);
  const f = await setup(fake => [ok(fake)]);
  try {
    const turn = randomUUID();
    f.codex.rollout_.started(START - 5_000, turn).user(START - 4_900, turn, 'a prompt').aborted(START - 4_000, turn);
    const message = f.platform.add('after an interrupt');
    assert.deepEqual(actions(await f.tick()), ['queued']);
    f.at(30_000);
    assert.deepEqual(actions(await f.tick()), ['waiting']);
    f.at(61_000);
    const held = await f.tick();
    assert.deepEqual(actions(held), ['queued_after_interrupt']);
    assert.equal(held.entries[0]!.hint, QUEUED_AFTER_INTERRUPT_HINT);
    assert.match(QUEUED_AFTER_INTERRUPT_HINT, /Send any prompt in that thread/);
    assert.equal((await readSessionDeliveryReceipt(f.home, message.messageId))?.queuedNotLoadedAt, null,
      'not recorded as not loaded: the thread may be open');
    f.codex.drain(START + 70_000);
    f.at(72_000);
    assert.deepEqual(actions(await f.tick()), ['reported']);
    assert.equal(f.codex.calls.length, 1, 'never re-queued');
  } finally { await f.cleanup(); }
  const idle = await setup(fake => [ok(fake)]);
  try {
    idle.platform.add('nobody loaded it');
    await idle.tick();
    idle.at(61_000);
    const result = await idle.tick();
    assert.deepEqual(actions(result), ['queued_not_loaded']);
    assert.equal(result.entries[0]!.hint, QUEUED_NOT_LOADED_HINT);
  } finally { await idle.cleanup(); }
});

test('the codex queue call is exact and never carries --no-daemon (codex 0.174.0 refuses it)', async () => {
  const thread = randomUUID();
  assert.deepEqual(codexQueueArguments({ file: '/opt/codex', args: [] }, thread, 'frame'), ['queue', '--thread', thread, '--message', 'frame']);
  assert.deepEqual(codexQueueArguments({ file: process.execPath, args: ['/opt/codex.js'] }, thread, 'frame'),
    ['/opt/codex.js', 'queue', '--thread', thread, '--message', 'frame']);
  assert.throws(() => codexQueueArguments({ file: 'codex', args: ['--no-daemon'] }, thread, 'x'), /codex_queue_no_daemon_refused/);
  const f = await setup(fake => [ok(fake)]);
  try {
    let transports = 0;
    const host: SessionMessagingHost = { ...f.host, transport: async () => { transports += 1; return f.platform.transport(); } };
    await assert.rejects(sessionWatchCommand(new Map<string, string | boolean>([['provider', 'codex'], ['allow-wake', true], ['once', true],
      ['codex-command', '--no-daemon']]), host, () => f.codex), /codex_queue_no_daemon_refused/);
    assert.equal(transports, 0, 'refused before any network call');
  } finally { await f.cleanup(); }
});

test('receive-only (no wake consent): it polls and verifies, never runs codex queue and leaves the message queued for msg inbox', async () => {
  const f = await setup(fake => [ok(fake)]);
  try {
    const message = f.platform.add('no wake');
    const run = (entries: Array<[string, string | boolean]>) => sessionWatchCommand(new Map(entries), f.host, () => f.codex);
    await assert.rejects(run([['provider', 'codex'], ['receive-only', true], ['allow-wake', true], ['once', true]]),
      /session_watch_options_invalid/);
    const result = await run([['provider', 'codex'], ['receive-only', true], ['once', true]]);
    assert.equal(result.mode, 'receive_only');
    assert.deepEqual(result.waiting, [message.messageId]);
    assert.deepEqual(result.entries, [{ messageId: message.messageId, action: 'held' }]);
    assert.match(String(result.consent), /msg inbox --name ef/);
    assert.equal(f.codex.calls.length, 0, 'no codex queue call, so no turn is started');
    assert.deepEqual(f.platform.messages.get(message.messageId)!.delivery, { state: 'queued' });
    assert.deepEqual(f.platform.reports, []);
    const plan = await run([['provider', 'codex'], ['receive-only', true], ['dry-run', true]]);
    assert.equal(plan.mode, 'receive_only');
    assert.equal(plan.wakeConsentRecorded, false);
  } finally { await f.cleanup(); }
});

const consented = (attachment: LocalSessionAttachment): LocalSessionAttachment =>
  ({ ...attachment, wake: { consentedAt: new Date(START).toISOString(), consent: WAKE_CONSENT } });
/** On POSIX the supervisor is the parent; on Windows it is any live process. */
const supervisorPid = () => String(process.platform === 'win32' ? process.pid : process.ppid);

test('a matching queue ID alone cannot authorize an opening', async () => {
  const f = await setup(fake => [ok(fake)]);
  try {
    const m = f.platform.add('untrusted data', randomUUID());
    const id = randomUUID();
    const db = new DatabaseSync(join(f.home, 'queue_1.sqlite'));
    try {
      db.exec('CREATE TABLE queued_items(id TEXT, thread_id TEXT, payload_json TEXT)');
      const insert = (text: string) => db.prepare('INSERT INTO queued_items VALUES (?, ?, ?)').run(id, f.threadId,
        JSON.stringify({ UserInput: { content: [{ type: 'text', text }] } }));
      const check = () => onlyQueuedFrame(f.home, f.threadId, id, m);
      insert(frameSessionMessage(m) + ' extra');
      assert.equal(await check(), false);
      db.exec('DELETE FROM queued_items');
      insert(frameSessionMessage(m));
      assert.equal(await check(), true);
      assert.equal(await onlyQueuedFrame(f.home, f.threadId, id, { ...m, body: 'changed' }), false);
      insert('other work');
      assert.equal(await check(), false);
    } finally { db.close(); }
  } finally { await f.cleanup(); }
});

for (const scenario of ['default', 'sender', 'organization', 'device', 'target', 'revision', 'expired', 'oversized', 'orphan interrupt',
  'revoked', 'interrupted', 'active', 'other row', 'shutdown', 'withdraw after reservation', 'launcher failure',
  'crash after reservation', 'race']) {
  test('return wake guard: ' + scenario, async () => {
    const f = await setup(fake => [ok(fake)]);
    try {
      const a = consented(f.attachment);
      await writeSessionStateFile(sessionStatePath(f.home, 'attachments', 'ef.json'), a);
      const request = randomUUID();
      const file = (dir: string) => sessionStatePath(f.home, dir, request + '.json');
      const grant = { schema: 'dharma.local-return-wake/v1', request, organizationId: ORG, deviceId: a.deviceId,
        threadId: f.threadId, bindingId: a.bindingId, revision: a.revision, name: a.name,
        sender: { ...f.platform.senderIds }, consentedAt: a.wake!.consentedAt, foreground: true,
        issuedAt: new Date(START).toISOString(), expiresAt: new Date(START + 120_000).toISOString() };
      if (scenario === 'sender') grant.sender.membershipId = randomUUID();
      if (scenario === 'organization') grant.organizationId = 'other';
      if (scenario === 'device') grant.deviceId = randomUUID();
      if (scenario === 'target') grant.threadId = randomUUID();
      if (scenario === 'revision') grant.revision++;
      if (scenario === 'expired') grant.expiresAt = new Date(START + 61_000).toISOString();
      if (scenario === 'oversized') grant.expiresAt = new Date(START + 240_001).toISOString();
      if (scenario !== 'default') await writeSessionStateFile(file('return-wake'), grant);
      const message = f.platform.add('private-test-marker', request);
      await f.tick();
      f.at(61_000);
      await f.tick();
      const receipt = (await readSessionDeliveryReceipt(f.home, message.messageId))!;
      if (scenario === 'revoked') await writeSessionStateFile(file('return-revoked'), {});
      if (scenario === 'orphan interrupt') f.codex.rollout_.aborted(START, randomUUID());
      if (scenario === 'interrupted') f.codex.rollout_.started(START - 50, 't').aborted(START, 't');
      if (scenario === 'active') f.codex.rollout_.started(START, randomUUID());
      let opens = 0, checks = 0;
      const port = Object.assign(f.codex, {
        onlyFrame: async () => scenario !== 'other row',
        openThread: () => { opens++; return scenario !== 'launcher failure'; },
      });
      const current = async () => {
        checks++;
        if (checks === 2 && scenario === 'withdraw after reservation') await writeSessionStateFile(file('return-revoked'), {});
        if (checks === 2 && scenario === 'crash after reservation') throw Error('mock crash');
        return scenario !== 'shutdown';
      };
      const run = () => recoverReply({ host: f.host, attachment: a, message, receipt, port, current, idleMs: 60_000 });
      if (scenario === 'race') await Promise.all([run(),run()]);
      else await run();
      await run();
      assert.equal(opens, scenario === 'race' || scenario === 'launcher failure' ? 1 : 0);
      if (['race','launcher failure','crash after reservation','withdraw after reservation'].includes(scenario)) {
        const record = await readFile(file('return-claims'), 'utf8');
        assert.equal(JSON.parse(record).messageId, message.messageId);
        assert.ok(!record.includes('private-test-marker'));
      }
      assert.equal(f.codex.calls.length, 1);
      assert.equal(f.platform.reports.length, 0);
    } finally { await f.cleanup(); }
  });
}

test('supervised recovery opens only the bound reply, survives restart and waits for actual processing', async () => {
  const f = await setup(fake => [ok(fake)]);
  try {
    const a = consented(f.attachment);
    await writeSessionStateFile(sessionStatePath(f.home, 'attachments', 'ef.json'), a);
    const request = randomUUID();
    const grant = { schema: 'dharma.local-return-wake/v1', request, organizationId: ORG, deviceId: a.deviceId,
      threadId: f.threadId, bindingId: a.bindingId, revision: a.revision, name: a.name,
      sender: f.platform.senderIds, consentedAt: a.wake!.consentedAt, foreground: true,
      issuedAt: new Date(START).toISOString(), expiresAt: new Date(START + 120_000).toISOString() };
    await writeSessionStateFile(sessionStatePath(f.home, 'return-wake', request + '.json'), grant);
    const m = f.platform.add('untrusted ' + randomUUID(), request);
    await f.tick();
    f.at(61_000);
    const opens: string[] = [];
    const port = Object.assign(f.codex, {
      onlyFrame: async (thread: string, id: string, message: SessionMessage) =>
        thread === f.threadId && f.codex.rows.size === 1 && matchesQueuedFrame(message, f.codex.rows.get(id)),
      openThread: (thread: string) => { opens.push(thread); return true; },
    });
    const cycle = async (elapsed: number) => {
      f.at(elapsed);
      const controller = new AbortController();
      const loop = sessionWatchCommand(new Map<string, string | boolean>([['provider','codex'],['name','ef'],
        ['allow-wake',true],['interval-ms','1000'],['supervisor-pid',supervisorPid()]]), f.host, () => port, controller.signal);
      try {
        await until(async () => (await readSessionWatchStatusRecord(f.home, 'ef'))?.lastTickAt === f.host.now().toISOString());
      } finally { controller.abort(); await loop; }
    };
    await cycle(61_000);
    assert.deepEqual(opens, [f.threadId]);
    await cycle(62_000);
    assert.equal(opens.length, 1);
    assert.equal(f.codex.calls.length, 1);
    assert.equal(f.platform.reports.length, 0);
    const turn = f.codex.drain(START + 62_000);
    f.at(64_000);
    await f.tick();
    const receipt = await readSessionDeliveryReceipt(f.home, m.messageId);
    assert.equal(receipt?.turnId, turn);
    assert.equal(receipt?.outcome, 'processed');
    assert.equal(f.platform.reports.length, 1);
  } finally { await f.cleanup(); }
});

test('a relay-started watcher may wake only with the consent recorded at attach time', async () => {
  const f = await setup(fake => [ok(fake)]);
  try {
    const run = (entries: Array<[string, string | boolean]>, signal?: AbortSignal) =>
      sessionWatchCommand(new Map(entries), f.host, () => f.codex, signal);
    await assert.rejects(run([['provider', 'codex'], ['name', 'ef'], ['allow-wake', true], ['supervisor-pid', supervisorPid()]]),
      /session_watch_wake_consent_required/, 'the flag alone is not consent for a relay-started watcher');
    for (const entries of [
      [['provider', 'codex'], ['allow-wake', true], ['supervisor-pid', supervisorPid()]],
      [['provider', 'codex'], ['name', 'ef'], ['allow-wake', true], ['once', true], ['supervisor-pid', supervisorPid()]],
      [['provider', 'codex'], ['name', 'ef'], ['allow-wake', true], ['supervisor-pid', '0']],
    ] as Array<Array<[string, string | boolean]>>) {
      await assert.rejects(run(entries), /session_watch_options_invalid/, JSON.stringify(entries));
    }
    assert.equal(f.codex.calls.length, 0);
    // The supervisor is gone (an orphaned watcher): it ends before any poll or queue call.
    await writeSessionStateFile(sessionStatePath(f.home, 'attachments', 'ef.json'), consented(f.attachment));
    f.platform.add('never delivered by an orphan');
    const orphan = await run([['provider', 'codex'], ['name', 'ef'], ['allow-wake', true], ['supervisor-pid', '2147483646']]);
    assert.equal(orphan.reason, 'supervisor_gone');
    assert.equal(f.codex.calls.length, 0);
  } finally { await f.cleanup(); }
});

async function until(check: () => Promise<boolean>, ms = 10_000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await check()) return; await new Promise(done => setTimeout(done, 25)); }
  assert.fail('condition not reached in time');
}

test('a running watcher holds its name lock for life, records its last delivery and stops when its attachment changes', async () => {
  const f = await setup(fake => [ok(fake)]);
  const controller = new AbortController();
  try {
    await writeSessionStateFile(sessionStatePath(f.home, 'attachments', 'ef.json'), consented(f.attachment));
    const message = f.platform.add('looped');
    const loop = sessionWatchCommand(new Map<string, string | boolean>([['provider', 'codex'], ['name', 'ef'], ['allow-wake', true],
      ['interval-ms', '1000'], ['supervisor-pid', supervisorPid()]]), f.host, () => f.codex, controller.signal);
    await until(async () => (await readSessionWatchStatusRecord(f.home, 'ef'))?.lastTickAt != null);
    assert.equal(f.codex.calls.length, 1);
    // A second watcher for the name, looping or --once, is refused while this one runs.
    await assert.rejects(sessionWatchCommand(new Map<string, string | boolean>([['provider', 'codex'], ['allow-wake', true], ['once', true]]),
      f.host, () => f.codex), /session_watch_already_running/);
    await assert.rejects(sessionWatchCommand(new Map<string, string | boolean>([['provider', 'codex'], ['allow-wake', true]]),
      f.host, () => f.codex), /session_watch_already_running/);
    f.codex.drain(START + 1_000);
    f.at(2_000);
    await until(async () => (await readSessionWatchStatusRecord(f.home, 'ef'))?.lastDelivery?.messageId === message.messageId);
    const status = await readSessionWatchStatusRecord(f.home, 'ef');
    assert.equal(status?.mode, 'wake');
    assert.equal(status?.pid, process.pid);
    assert.equal(status?.lastDelivery?.outcome, 'processed');
    assert.equal(f.platform.reports.length, 1);
    // Attaching again without --allow-wake withdraws the consent: the running wake watcher ends at its next pass.
    await writeSessionStateFile(sessionStatePath(f.home, 'attachments', 'ef.json'), { ...f.attachment, revision: 2 });
    const result = await loop;
    assert.equal(result.reason, 'attachment_changed');
    assert.equal(f.codex.calls.length, 1, 'exactly one codex queue call');
    f.at(9_000);
    assert.deepEqual(actions(await f.tick()), [], 'the lock is released when the loop ends');
  } finally { controller.abort(); await f.cleanup(); }
});

test('withdrawing wake consent: nothing new is handed to Codex, and what a wake watcher already queued is still reported once', async () => {
  const f = await setup(fake => [ok(fake), ok(fake)]);
  try {
    const first = f.platform.add('queued while consent stood');
    assert.deepEqual(actions(await f.tick()), ['queued']);
    const second = f.platform.add('arrives after the withdrawal');
    // Re-attached without --allow-wake while a pass is running: the next codex queue call is refused.
    const changed = { ...f.attachment, revision: 2 };
    const host = f.host;
    const port = f.codex;
    await writeSessionStateFile(sessionStatePath(f.home, 'attachments', 'ef.json'), changed);
    const run = (entries: Array<[string, string | boolean]>) => sessionWatchCommand(new Map(entries), host, () => port);
    const receiveOnly = await run([['provider', 'codex'], ['receive-only', true], ['once', true]]);
    assert.deepEqual((receiveOnly.entries as Array<{ messageId: string; action: string }>).map(entry => [entry.messageId, entry.action]),
      [[first.messageId, 'waiting'], [second.messageId, 'held']]);
    assert.equal(f.codex.calls.length, 1, 'receive-only never runs codex queue');
    f.codex.drain(START + 2_000);
    f.at(3_000);
    const after = await run([['provider', 'codex'], ['receive-only', true], ['once', true]]);
    assert.deepEqual((after.entries as Array<{ messageId: string; action: string }>).map(entry => [entry.messageId, entry.action]),
      [[first.messageId, 'reported'], [second.messageId, 'held']], 'the message Codex ran is reported delivered, not left for msg inbox');
    assert.equal(f.platform.reports.length, 1);
    assert.equal(f.codex.calls.length, 1);
  } finally { await f.cleanup(); }
});

test('a wake pass re-reads the attachment before each codex queue call', async () => {
  const f = await setup(fake => [ok(fake), ok(fake)]);
  try {
    f.platform.add('one');
    f.platform.add('two');
    const port: CodexDeliveryPort = {
      rollout: thread => f.codex.rollout(thread),
      pendingRow: (thread, prefix) => f.codex.pendingRow(thread, prefix),
      queue: async (thread, frame) => {
        const result = await f.codex.queue(thread, frame);
        // Consent withdrawn by a re-attach right after the first call.
        await writeSessionStateFile(sessionStatePath(f.home, 'attachments', 'ef.json'), { ...f.attachment, revision: 2 });
        return result;
      },
    };
    const result = await sessionWatchCommand(new Map<string, string | boolean>([['provider', 'codex'], ['allow-wake', true], ['once', true]]),
      f.host, () => port);
    assert.deepEqual((result.entries as Array<{ action: string; code?: string }>).map(entry => [entry.action, entry.code ?? null]),
      [['queued', null], ['held', 'session_watch_attachment_changed']]);
    assert.equal(f.codex.calls.length, 1);
  } finally { await f.cleanup(); }
});

test('msg inbox does not pull a message a watcher already handed to Codex (it would run twice) unless --include-handed', async () => {
  const f = await setup(fake => [ok(fake)]);
  try {
    const handed = f.platform.add('queued into Codex');
    assert.deepEqual(actions(await f.tick()), ['queued']);
    const fresh = f.platform.add('never handed over');
    const { sessionMessageCommand } = await import('./sessionMessageCommands.js');
    const inbox = await sessionMessageCommand('inbox', new Map([['name', 'ef']]), f.host);
    assert.deepEqual((inbox.messages as Array<{ messageId: string }>).map(item => item.messageId), [fresh.messageId]);
    assert.deepEqual((inbox.handedToCodex as Array<{ messageId: string; state: string }>).map(item => [item.messageId, item.state]),
      [[handed.messageId, 'queued']]);
    assert.match(String(inbox.hint), /--include-handed/);
    assert.deepEqual(f.platform.messages.get(handed.messageId)!.delivery, { state: 'queued' }, 'not reported manual_pull');
    const forced = await sessionMessageCommand('inbox', new Map<string, string | boolean>([['name', 'ef'], ['include-handed', true]]), f.host);
    const listed = (forced.messages as Array<{ messageId: string; handedToCodex?: boolean }>).find(item => item.messageId === handed.messageId);
    assert.equal(listed?.handedToCodex, true);
  } finally { await f.cleanup(); }
});
