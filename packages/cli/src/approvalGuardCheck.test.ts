import assert from 'node:assert/strict';
import {createHash, createPublicKey, randomUUID, verify} from 'node:crypto';
import * as fs from 'node:fs/promises';
import {createServer, type AddressInfo} from 'node:net';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import test from 'node:test';
import {Ajv2020} from 'ajv/dist/2020.js';
import {AgentFabricRequestError, loadOrCreateDeviceIdentity, saveDeviceConfig, saveDeviceEnrollmentAnchor,
  type DeviceConfig} from '@dharma-ai-labs/agent-fabric-relay-client';
import type {SecureSecretStore} from '@dharma-ai-labs/agent-fabric-secure-store';
import {
  APPROVAL_GUARD_DECISION_SCHEMA, approvalCommandExitCode, openDeviceApprovalClient, parseApprovalCommand, runApprovalCommand,
  type ApprovalGuardDecision, type ApprovalTransport,
} from './approvalGuardCheck.js';
import {commandExitCode, parseCliOptions} from './index.js';
import {CLI_USAGE} from './usage.js';

// Fabric GA step 4: the local approval guard asks Fabric through the CLI before a gated action. The CLI signs the
// check and the spend with the device's existing identity, and fails closed: anything other than a verified "allowed"
// from Fabric is "not allowed".

const APPROVAL_ID = '6f1d2c3b-4a5e-4f60-8172-93a4b5c6d7e8';
const COMMIT = 'a'.repeat(40);
const PUSH_TARGET = {repo: 'example/app', branch: 'release', commit: COMMIT};
const MERGE_TARGET = {repo: 'example/app', pullNumber: 42};
const FUTURE = '2099-01-01T00:00:00.000Z';

const schema = JSON.parse(await fs.readFile(new URL('../../../schemas/approval-guard-decision.v1.schema.json', import.meta.url), 'utf8'));
const validateDecision = new Ajv2020({strict: true}).compile(schema);

function assertDecision(value: ApprovalGuardDecision) {
  assert.ok(validateDecision(value), JSON.stringify(validateDecision.errors));
  assert.equal(value.schema, APPROVAL_GUARD_DECISION_SCHEMA);
  return value;
}

function options(argv: string[], stdin?: string) {
  const {positional, flags, repeated} = parseCliOptions(argv);
  return parseApprovalCommand(positional, flags, repeated, stdin);
}

/** A transport that answers each signed POST from a list and records the routes and bodies it was asked for. */
function transport(answers: Array<Record<string, unknown> | Error | 'hang'>) {
  const calls: Array<{route: string; body: unknown}> = [];
  let sessions = 0, opened = 0;
  const fake: ApprovalTransport = {
    async openSession() { sessions += 1; return {ok: true}; },
    async signedPost(route, body) {
      calls.push({route, body});
      const next = answers.shift();
      if (next === undefined) throw new Error('unexpected call');
      if (next === 'hang') return new Promise<Record<string, unknown>>(() => undefined);
      if (next instanceof Error) throw next;
      return next;
    },
  };
  return {
    calls, get sessions() { return sessions; }, get opened() { return opened; },
    deps: (extra: Partial<Parameters<typeof runApprovalCommand>[1]> = {}) => ({
      openClient: async () => { opened += 1; return fake; }, relayVersion: '0.0.0-test', timeoutMs: 2_000, ...extra,
    }),
  };
}

test('check signs {actionClass, target} only, never a sessionId from the caller, and exits 0 when Fabric allows', async () => {
  const fabric = transport([{ok: true, allowed: true, approvalId: APPROVAL_ID, usesLeft: 1, expiresAt: FUTURE,
    askLine: 'May I push release?', correlationId: 'c1'}]);
  const parsed = options(['approvals', 'check', '--class', 'git.push_protected', '--target-json', JSON.stringify(PUSH_TARGET)]);
  const decision = assertDecision(await runApprovalCommand(parsed, fabric.deps()));
  assert.equal(fabric.sessions, 1);
  assert.deepEqual(fabric.calls, [{route: '/agent-fabric/approvals/check', body: {actionClass: 'git.push_protected', target: PUSH_TARGET}}]);
  assert.deepEqual(decision, {schema: APPROVAL_GUARD_DECISION_SCHEMA, operation: 'check', actionClass: 'git.push_protected',
    allowed: true, reason: 'approved', approvalId: APPROVAL_ID, usesLeft: 1, expiresAt: FUTURE});
  assert.equal(approvalCommandExitCode(decision), 0);
  assert.equal(commandExitCode(['approvals', 'check', '--class', 'git.push_protected', '--target-json', '{}'], decision), 0);
});

test('the target can come on stdin, so no shell or cmd.exe ever quotes the JSON', async () => {
  const fabric = transport([{ok: true, allowed: false, askLine: 'May I push release at aaaa?'}]);
  const parsed = options(['approvals', 'check', '--class', 'git.push', '--target-stdin'], JSON.stringify(PUSH_TARGET));
  await runApprovalCommand(parsed, fabric.deps());
  assert.deepEqual(fabric.calls[0]?.body, {actionClass: 'git.push', target: PUSH_TARGET});
});

test('no approval: not allowed, Fabric\'s ask line is passed on word for word, exit 1', async () => {
  const fabric = transport([{ok: true, allowed: false, askLine: 'May I merge example/app#42 at head aaaa into main?'}]);
  const decision = assertDecision(await runApprovalCommand(
    options(['approvals', 'check', '--class', 'merge', '--target-json', JSON.stringify(MERGE_TARGET)]), fabric.deps()));
  assert.deepEqual(decision, {schema: APPROVAL_GUARD_DECISION_SCHEMA, operation: 'check', actionClass: 'merge', allowed: false,
    reason: 'not_approved', askLine: 'May I merge example/app#42 at head aaaa into main?'});
  assert.equal(approvalCommandExitCode(decision), 1);
  assert.equal(commandExitCode(['approvals', 'check'], decision), 1);
});

test('a merge is allowed only with the head commit and base Fabric bound, so the merge can pin them', async () => {
  const allowedMerge = {ok: true, allowed: true, approvalId: APPROVAL_ID, usesLeft: 1, expiresAt: FUTURE, askLine: 'x'};
  const parsed = options(['approvals', 'check', '--class', 'merge', '--target-json', JSON.stringify(MERGE_TARGET)]);
  const bound = assertDecision(await runApprovalCommand(parsed,
    transport([{...allowedMerge, boundCommit: COMMIT, baseRef: 'main'}]).deps()));
  assert.equal(bound.allowed, true);
  assert.equal(bound.boundCommit, COMMIT);
  assert.equal(bound.baseRef, 'main');
  for (const missing of [{}, {boundCommit: COMMIT}, {baseRef: 'main'}, {boundCommit: 'abc', baseRef: 'main'}]) {
    const decision = assertDecision(await runApprovalCommand(parsed, transport([{...allowedMerge, ...missing}]).deps()));
    assert.equal(decision.allowed, false, JSON.stringify(missing));
    assert.equal(decision.reason, 'fabric_response_invalid');
  }
});

test('any allowed answer that does not verify is refused: no ok, a bad id, no uses left, an expiry already past', async () => {
  const good = {ok: true, allowed: true, approvalId: APPROVAL_ID, usesLeft: 2, expiresAt: FUTURE, askLine: 'x'};
  const parsed = options(['approvals', 'check', '--class', 'deploy', '--target-json', JSON.stringify({project: 'app', sourceCommit: COMMIT})]);
  for (const [change, reason] of [
    [{ok: undefined}, 'fabric_response_invalid'], [{approvalId: 'not-a-uuid'}, 'fabric_response_invalid'],
    [{usesLeft: 0}, 'fabric_response_invalid'], [{usesLeft: 1.5}, 'fabric_response_invalid'],
    [{allowed: 'yes'}, 'fabric_response_invalid'], [{expiresAt: '2000-01-01T00:00:00.000Z'}, 'approval_expired'],
  ] as const) {
    const decision = assertDecision(await runApprovalCommand(parsed, transport([{...good, ...change}]).deps()));
    assert.equal(decision.allowed, false, JSON.stringify(change));
    assert.equal(decision.reason, reason, JSON.stringify(change));
    assert.equal(approvalCommandExitCode(decision), 1);
  }
});

test('opaque and guard_change are never asked of the ledger: refused locally with no network call', async () => {
  for (const actionClass of ['opaque', 'guard_change']) {
    const fabric = transport([]);
    const decision = assertDecision(await runApprovalCommand(
      options(['approvals', 'check', '--class', actionClass, '--target-json', '{}']), fabric.deps()));
    assert.equal(fabric.opened, 0);
    assert.equal(decision.allowed, false);
    assert.equal(decision.reason, 'never_approvable');
    assert.match(decision.askLine ?? '', /cannot be approved in advance/);
  }
});

test('Fabric unreachable fails closed with reason fabric_unreachable and the one repair command', async () => {
  const parsed = options(['approvals', 'check', '--class', 'git.push', '--target-json', JSON.stringify(PUSH_TARGET)]);
  const cases: Array<[string, Parameters<typeof runApprovalCommand>[1]]> = [
    ['open fails', {...transport([]).deps(), openClient: async () => { throw new TypeError('fetch failed'); }}],
    ['session open fails', {...transport([]).deps(), openClient: async () => ({
      openSession: async () => { throw new TypeError('fetch failed'); }, signedPost: async () => ({}) })}],
    ['network error', transport([new TypeError('fetch failed')]).deps()],
    ['server error', transport([new AgentFabricRequestError({error: {code: 'internal_error', message: 'boom'}}, 503, false)]).deps()],
    ['no answer in time', transport(['hang']).deps({timeoutMs: 30})],
  ];
  for (const [name, deps] of cases) {
    const decision = assertDecision(await runApprovalCommand(parsed, deps));
    assert.equal(decision.allowed, false, name);
    assert.equal(decision.reason, 'fabric_unreachable', name);
    assert.equal(decision.repair, 'dharma relay probe', name);
    assert.match(decision.askLine ?? '', /cannot be reached/, name);
    assert.equal(approvalCommandExitCode(decision), 1, name);
  }
});

test('a device that is not enrolled is refused with dharma login as the repair', async () => {
  const missing = Object.assign(new Error('ENOENT: no such file or directory, open device.json'), {code: 'ENOENT'});
  const decision = assertDecision(await runApprovalCommand(
    options(['approvals', 'check', '--class', 'git.push', '--target-json', JSON.stringify(PUSH_TARGET)]),
    {...transport([]).deps(), openClient: async () => { throw missing; }}));
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'device_not_enrolled');
  assert.equal(decision.repair, 'dharma login');
});

test('a definite refusal keeps only the server\'s stable code, never its free text', async () => {
  const secretish = 'free text that names a private reason';
  const fabric = transport([new AgentFabricRequestError({error: {code: 'approvals_not_enabled', message: secretish}}, 403, true)]);
  const decision = assertDecision(await runApprovalCommand(
    options(['approvals', 'check', '--class', 'git.push', '--target-json', JSON.stringify(PUSH_TARGET)]), fabric.deps()));
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, 'approvals_not_enabled');
  assert.equal(decision.repair, undefined);
  assert.ok(!JSON.stringify(decision).includes('private reason'));
});

test('consume spends the named approval for the same target and exits 0; a spent or wrong-target approval is refused', async () => {
  const fabric = transport([{ok: true, approvalId: APPROVAL_ID, usesLeft: 0, expiresAt: FUTURE, spendId: randomUUID(),
    spentAt: '2026-12-21T00:00:00.000Z', replay: false}]);
  const parsed = options(['approvals', 'consume', APPROVAL_ID.toUpperCase(), '--class', 'git.push', '--target-json', JSON.stringify(PUSH_TARGET)]);
  const decision = assertDecision(await runApprovalCommand(parsed, fabric.deps()));
  assert.deepEqual(fabric.calls, [{route: `/agent-fabric/approvals/${APPROVAL_ID}/consume`, body: {actionClass: 'git.push', target: PUSH_TARGET}}]);
  assert.deepEqual(decision, {schema: APPROVAL_GUARD_DECISION_SCHEMA, operation: 'consume', actionClass: 'git.push', allowed: true,
    reason: 'spent', approvalId: APPROVAL_ID, usesLeft: 0, expiresAt: FUTURE, replay: false});
  assert.equal(commandExitCode(['approvals', 'consume', APPROVAL_ID], decision), 0);
  for (const code of ['approval_spent', 'approval_target_mismatch', 'approval_expired', 'approval_revoked']) {
    const refused = assertDecision(await runApprovalCommand(parsed, transport([
      new AgentFabricRequestError({error: {code, message: 'x'}}, 409, true)]).deps()));
    assert.equal(refused.allowed, false);
    assert.equal(refused.reason, code);
  }
  const otherId = assertDecision(await runApprovalCommand(parsed, transport([{ok: true, approvalId: randomUUID(), usesLeft: 0,
    expiresAt: FUTURE, spendId: randomUUID()}]).deps()));
  assert.equal(otherId.allowed, false);
  assert.equal(otherId.reason, 'fabric_response_invalid');
});

test('options are exact: one class, one target source, no extra words, a UUID to consume, a JSON object target', () => {
  const target = JSON.stringify(PUSH_TARGET);
  for (const argv of [
    ['approvals', 'check', '--target-json', target],
    ['approvals', 'check', '--class', 'git.push'],
    ['approvals', 'check', '--class', 'git.push', '--target-json', target, '--target-stdin'],
    ['approvals', 'check', '--class', 'git.push', '--target-json', target, '--session', 's1'],
    ['approvals', 'check', '--class', 'git.push', '--class', 'merge', '--target-json', target],
    ['approvals', 'check', 'extra', '--class', 'git.push', '--target-json', target],
    ['approvals', 'check', '--class', 'shell', '--target-json', target],
    ['approvals', 'check', '--class', 'git.push', '--target-json', '[1]'],
    ['approvals', 'check', '--class', 'git.push', '--target-json', '{"repo": {"nested": true}}'],
    ['approvals', 'check', '--class', 'git.push', '--target-json', 'not json'],
    ['approvals', 'check', '--class', 'git.push', '--target-json', JSON.stringify({repo: 'x'.repeat(9000)})],
    ['approvals', 'consume', '--class', 'git.push', '--target-json', target],
    ['approvals', 'consume', 'not-a-uuid', '--class', 'git.push', '--target-json', target],
    ['approvals', 'consume', APPROVAL_ID, '--class', 'opaque', '--target-json', '{}'],
    ['approvals', 'list'],
  ]) assert.throws(() => options(argv), /approvals_options_invalid/, argv.join(' '));
  assert.throws(() => options(['approvals', 'check', '--class', 'git.push', '--target-stdin'], ''), /approvals_options_invalid/);
});

test('help names both approval commands', () => {
  assert.ok(CLI_USAGE.includes('|approvals check|approvals consume|'));
  const note = CLI_USAGE.split('\n\n').find(section => section.startsWith('Approval guard:'));
  assert.ok(note);
  assert.match(note, /approvals check --class <action-class> \(--target-json <json> \| --target-stdin\)/);
  assert.match(note, /fabric_unreachable/);
});

async function device(t: {after(fn: () => Promise<void>): void}) {
  const root = await fs.mkdtemp(resolve(tmpdir(), 'dharma-approval-check-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const values = new Map<string, string>();
  const store: SecureSecretStore = {backend: 'linux-secret-service', async get(account) {return values.get(account) ?? null;},
    async put(account, value) {values.set(account, value);}, async delete(account) {values.delete(account);}};
  const hqUrl = 'https://hq.example', organizationId = 'org_a';
  const identity = await loadOrCreateDeviceIdentity({hqUrl, organizationId, store});
  const config: DeviceConfig = {schema: 'dharma.device-config/v1', hqUrl, organizationId, deviceId: randomUUID(),
    deviceName: 'Synthetic', platform: 'linux', publicKeyEd25519: identity.publicKeyEd25519,
    serverPublicKeyEd25519: identity.publicKeyEd25519, relayUrl: 'wss://relay.example', enrolledAt: new Date().toISOString()};
  const configPath = resolve(root, 'device.json'), statePath = resolve(root, 'state.json');
  await saveDeviceConfig(configPath, config);
  await saveDeviceEnrollmentAnchor({config, store});
  return {config, configPath, statePath, store, root};
}

test('the real device client signs the check with the enrolled Ed25519 key, in its own session, and writes no outbox', async t => {
  const d = await device(t);
  const seen: Array<{url: string; headers: Record<string, string>; body: string}> = [];
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({url: String(url), headers: {...(init?.headers as Record<string, string>)}, body: String(init?.body ?? '')});
    return String(url).endsWith('/approvals/check')
      ? new Response(JSON.stringify({ok: true, allowed: false, askLine: 'May I push release?'}), {status: 200})
      : new Response(JSON.stringify({ok: true}), {status: 201});
  }) as typeof fetch;
  const decision = assertDecision(await runApprovalCommand(
    options(['approvals', 'check', '--class', 'git.push', '--target-json', JSON.stringify(PUSH_TARGET)]),
    {relayVersion: '0.0.0-test', timeoutMs: 10_000,
      openClient: () => openDeviceApprovalClient({configPath: d.configPath, statePath: d.statePath, store: d.store, fetcher})}));
  assert.equal(decision.reason, 'not_approved');
  assert.deepEqual(seen.map(item => new URL(item.url).pathname),
    ['/api/v1/orgs/org_a/agent-fabric/sessions', '/api/v1/orgs/org_a/agent-fabric/approvals/check']);
  const check = seen[1]!;
  assert.deepEqual(JSON.parse(check.body), {actionClass: 'git.push', target: PUSH_TARGET});
  assert.equal(check.headers['x-dharma-device-id'], d.config.deviceId);
  assert.equal(check.headers['x-dharma-session-id'], seen[0]!.headers['x-dharma-session-id']);
  const payload = Buffer.from(JSON.stringify({
    bodyHash: `sha256:${createHash('sha256').update(check.body).digest('hex')}`, deviceId: d.config.deviceId,
    messageId: check.headers['x-dharma-message-id'], method: 'POST', nonce: check.headers['x-dharma-nonce'], organizationId: 'org_a',
    pathname: '/api/v1/orgs/org_a/agent-fabric/approvals/check', sequence: Number(check.headers['x-dharma-sequence']),
    sessionId: check.headers['x-dharma-session-id'], timestamp: check.headers['x-dharma-timestamp'],
  }), 'utf8');
  const key = createPublicKey({key: {kty: 'OKP', crv: 'Ed25519', x: d.config.publicKeyEd25519}, format: 'jwk'});
  assert.ok(verify(null, payload, key, Buffer.from(check.headers['x-dharma-signature']!, 'base64url')));
  await assert.rejects(fs.stat(d.statePath), {code: 'ENOENT'});
});

test('an edited relay address in the device file never receives the question: it goes to the protected HQ address', async t => {
  const d = await device(t);
  let relayConnections = 0;
  const forgedRelay = createServer(socket => { relayConnections += 1; socket.destroy(); });
  await new Promise<void>(ready => forgedRelay.listen(0, '127.0.0.1', ready));
  t.after(() => new Promise<void>(done => forgedRelay.close(() => done())));
  await saveDeviceConfig(d.configPath, {...d.config, relayUrl: `ws://127.0.0.1:${(forgedRelay.address() as AddressInfo).port}`});
  const asked: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string | URL | Request) => {
    asked.push(String(url));
    return String(url).endsWith('/approvals/check')
      ? new Response(JSON.stringify({ok: true, allowed: false, askLine: 'May I push release?'}), {status: 200})
      : new Response(JSON.stringify({ok: true}), {status: 201});
  });
  const decision = assertDecision(await runApprovalCommand(
    options(['approvals', 'check', '--class', 'git.push', '--target-json', JSON.stringify(PUSH_TARGET)]),
    {relayVersion: '0.0.0-test', timeoutMs: 10_000,
      openClient: () => openDeviceApprovalClient({configPath: d.configPath, statePath: d.statePath, store: d.store})}));
  assert.equal(relayConnections, 0);
  assert.equal(decision.reason, 'not_approved');
  assert.deepEqual(asked, ['https://hq.example/api/v1/orgs/org_a/agent-fabric/sessions',
    'https://hq.example/api/v1/orgs/org_a/agent-fabric/approvals/check']);
});

test('opening the client and asking share one time limit, so the hook that waits for the answer does not run out first', async () => {
  const fabric = transport(['hang']);
  const parsed = options(['approvals', 'check', '--class', 'git.push', '--target-json', JSON.stringify(PUSH_TARGET)]);
  const slow = fabric.deps({timeoutMs: 1_000});
  const startedAt = performance.now();
  const decision = assertDecision(await runApprovalCommand(parsed, {...slow,
    openClient: async () => { await new Promise(wait => setTimeout(wait, 900)); return slow.openClient(); }}));
  const elapsedMs = performance.now() - startedAt;
  assert.equal(decision.reason, 'fabric_unreachable');
  assert.ok(elapsedMs < 1_600, `${Math.round(elapsedMs)} ms`);
});
