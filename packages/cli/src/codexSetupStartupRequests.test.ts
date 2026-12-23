import assert from 'node:assert/strict';
import {spawn, type ChildProcess} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdtemp, readFile, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import test from 'node:test';
import {compileFunction} from 'node:vm';
import ts from 'typescript';
import {canonicalize, sha256} from '@dharma-ai-labs/agent-fabric-contracts';
import {LocalVault, type LocalCodexSetupSessionRequest} from '@dharma-ai-labs/agent-fabric-local-vault';
import {awaitCodexSetupSession, codexSetupSessionPolicyHash, consumeCodexSetupSessions,
  currentAcceptedSetupSessionScope} from './codexSetupSessionHandoff.js';
import {runCodexSetupChildStartup, sendCodexSetupChildStart, type CodexSetupChildScope} from './codexSetupChildStartup.js';
import {createNamedSessionChildOwner, currentNamedSessionChildOwner} from './namedSessionChildOwner.js';
import {isNamedSessionOwnerReceipt, isNamedSessionReconnectReceipt} from './namedSessionTrust.js';
import {namedCodexNodeOutputArguments} from './namedCodexNodeOutput.js';
import {namedSessionWriteRoots} from './namedSessionService.js';
import {namedSessionStartupPhaseError} from './namedSessionStartupDiagnostic.js';
import {observeNamedSessionStartupChild} from './namedSessionStartupChild.js';
import {waitForNamedSessionStartup} from './namedSessionStartup.js';
import {CODEX_SIGNING_RECOVERY_TOOL_HASH} from './codexSigningRecoveryTool.js';
import {readCurrentWorkspaceAuthorization} from './workspaceAuthorizationRead.js';

// Counts the server requests of the setup startup checks. The checks, both scopes, the start command, its wait loop
// and the provider initializer are the production code. The server, identity files and provider are synthetic.

const uuid = (n: number) => `${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`;
const digest = `sha256:${'a'.repeat(64)}`;
type Cleanup = {after(fn: () => Promise<void>): void};
const EFFECTS = ['fabric-client', 'trust', 'fabric-session', 'policy', 'attach', 'filesystem', 'transport',
  'account-read', 'thread-start', 'save-binding', 'save-recovery', 'save-registration'] as const;

const sourceTree = readFile(new URL('../src/index.ts', import.meta.url), 'utf8')
  .then(source => ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true));
function compile(source: string, dependencies: Record<string, unknown>, result: string) {
  const output = ts.transpileModule(source, {compilerOptions: {target: ts.ScriptTarget.ES2023,
    module: ts.ModuleKind.CommonJS}, reportDiagnostics: true});
  assert.equal(output.diagnostics?.filter(d => d.category === ts.DiagnosticCategory.Error).length, 0);
  return compileFunction(output.outputText.replaceAll('import.meta.url', '"file:///synthetic/index.js"') + `\nreturn ${result};`,
    ['exports', ...Object.keys(dependencies)])({}, ...Object.values(dependencies));
}
async function declared(name: string) {
  const ast = await sourceTree;
  const found = ast.statements.filter(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
  assert.equal(found.length, 1);
  return {ast, node: found[0]!};
}
async function declaration(name: string, dependencies: Record<string, unknown>) {
  const {ast, node} = await declared(name);
  return compile(node.getText(ast), dependencies, name);
}

/** One server: every opened session has a number, and every source-policy read records the session that carried it. */
function syntheticServer() {
  const server = {opened: 0, reads: [] as number[], revoked: false, trace: [] as string[],
    refuse: (_session: number, _read: number): boolean => false,
    counts: () => ({checks: server.reads.length, sessions: server.opened, requests: server.opened + server.reads.length})};
  return server;
}
type Server = ReturnType<typeof syntheticServer>;

async function fixture(t: Cleanup, server: Server) {
  const root = await realpath(await mkdtemp(resolve(tmpdir(), 'dharma-startup-requests-'))), now = Date.now();
  t.after(() => rm(root, {recursive: true, force: true}));
  const request: LocalCodexSetupSessionRequest = {schema: 'dharma.local-codex-setup-session/v1',
    operationId: uuid(1), intentDigest: digest, setupReference: uuid(2), senderPid: process.pid, senderStartTicks: '10',
    organizationId: 'org_demo', membershipId: uuid(3), deviceId: uuid(4), workspaceId: uuid(5),
    repositoryBindingId: uuid(6), endpointId: uuid(7), provider: 'codex', origin: 'https://hq.example',
    repositoryFingerprint: digest, policyRevision: 'policy-v1', policyHash: digest, scopeDigest: digest, contractDigest: digest,
    name: `codex-${uuid(5).slice(0, 8)}`, workspaceRoot: root, maximumCostCents: 1000, maximumTurnCostCents: 25,
    issuedAt: new Date(now - 1000).toISOString(), expiresAt: new Date(now + 60_000).toISOString()};
  const config = {deviceId: request.deviceId, organizationId: request.organizationId, hqUrl: request.origin,
    relayUrl: 'wss://relay.example', publicKeyEd25519: 'synthetic-public-key', serverPublicKeyEd25519: 'synthetic-server-key',
    setupClaimReference: request.setupReference, setupClaimRepositoryFingerprint: request.repositoryFingerprint};
  const policy = {revision: request.policyRevision, serverAuthorization: {
    issuedAt: request.issuedAt, expiresAt: request.expiresAt, signature: 'synthetic-envelope'}};
  request.policyHash = codexSetupSessionPolicyHash(policy as Parameters<typeof codexSetupSessionPolicyHash>[0]);
  const role = {repositoryBindingId: request.repositoryBindingId, endpointId: request.endpointId};
  const row = {path: root, workspaceId: request.workspaceId, organizationId: request.organizationId,
    repositoryRemoteHash: request.repositoryFingerprint, status: 'active'};
  const shared: Record<string, unknown> = {readCurrentWorkspaceAuthorization, Date, resolve, canonicalize, sha256, codexSetupSessionPolicyHash,
    currentNamedSessionChildOwner, currentAcceptedSetupSessionScope, currentBootstrapHostScope: () => undefined,
    process: {platform: 'linux', getuid: () => 1000, execPath: process.execPath, env: {}},
    readDeviceConfig: async () => ({...config}), normalizeHqUrl: (value: string) => value,
    registry: async () => [row], repositoryRoleScope: () => role, assertBootstrapHostSource: async () => {},
    preflightBootstrapWorkspaceIdentity: async () => ({fingerprint: digest}), realpath: async () => root,
    loadAgentFabricOnboardingContract: async () => ({sha256: 'a'.repeat(64)}),
    loadDeviceEnrollmentAnchor: async () => ({devicePublicKeyEd25519: config.publicKeyEd25519}),
    enrolledDeviceIdentity: async () => ({publicKeyEd25519: config.publicKeyEd25519}),
    loadVerifiedWorkspacePolicy: async () => policy, verifyServerAuthorizedPolicy: () => {},
    assertWorkspaceAuthorizationCurrent: async () => {}, readNamedSession: async () => null, dharmaHome: () => root,
    client: async () => ({session: ++server.opened, config: {...config}}),
    fetchRepositorySourceAuthorization: async (fabric: {session: number}) => {
      server.reads.push(fabric.session); server.trace.push('check');
      if (server.revoked || server.refuse(fabric.session, server.reads.length)) throw new Error('synthetic-server-refusal');
      return {};
    }};
  const source = await declaration('qualifyCodexSetupSessionSource', {...shared,
    readContainerProcessIdentity: async () => ({uid: 1000, startTicks: '10'})});
  const relayCheck = await declaration('qualifyCodexSetupSessionRequest', {...shared, qualifyCodexSetupSessionSource: source});
  const startup = {backend: 'systemd-user', version: '0.0.0', policy: resolve(root, '.dharma', 'approved-policy.json')};
  const childCheck = await declaration('qualifyCodexSetupChildRequest', {...shared, qualifyCodexSetupSessionSource: source,
    process: {platform: 'linux', ppid: 1, execPath: process.execPath, getuid: () => 1000}, VERSION: '0.0.0', URL,
    fileURLToPath: (value: string | URL) => new URL(value).pathname, inspectOwnedRelayAutostart: async () => startup,
    readContainerProcessIdentity: async () => ({uid: 1000}),
    verifiedCliProcessArguments: async () => [process.execPath, '/synthetic/bin.js', 'relay', 'supervise', '--policy', startup.policy]});
  return {root, request, config, policy, role, shared, relayCheck, childCheck};
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function openVault(t: Cleanup, request: LocalCodexSetupSessionRequest) {
  const root = await realpath(await mkdtemp(resolve(tmpdir(), 'dharma-startup-vault-'))), key = randomBytes(32);
  const vault = await LocalVault.open({root, masterKey: key});
  t.after(async () => {vault.close(); key.fill(0); await rm(root, {recursive: true, force: true});});
  const claim = vault.claimCodexSetupOperation(request.operationId, digest);
  if (claim.state !== 'acquired') throw new Error('synthetic_claim_missing');
  vault.stageCodexSetupSession(claim.leaseId, digest, request);
  return vault;
}

/** The session child: the actual provider initializer inside its actual one-time startup scope. */
async function childStartup(t: Cleanup, f: Fixture, server: Server, options: {after?: (effect: string) => void;
  request?: LocalCodexSetupSessionRequest} = {}) {
  const request = options.request ?? f.request, vault = await openVault(t, request);
  vault.acceptCodexSetupSession(request.operationId, digest, sha256(canonicalize(request)));
  const effects: string[] = [];
  const effect = (name: string) => {effects.push(name); server.trace.push(name); options.after?.(name);};
  const fabric = {config: {...f.config}, openSession: async () => {effect('fabric-session');}, signedPost: async () => {
    effect('attach');
    return {ok: true, organizationId: request.organizationId, correlationId: uuid(90), registration: {bindingId: uuid(40),
      workspaceId: request.workspaceId, endpointId: request.endpointId, repositoryBindingId: request.repositoryBindingId,
      deviceId: request.deviceId, membershipId: request.membershipId, provider: 'codex', mode: 'bridge_owned', state: 'attached',
      revision: 1, leaseUntil: new Date(Date.now() + 60_000).toISOString(), replay: false}};
  }};
  const {ast, node} = await declared('namedSessionCommand');
  const found: ts.VariableDeclaration[] = [];
  const visit = (value: ts.Node) => {if (ts.isVariableDeclaration(value) && ts.isIdentifier(value.name)
    && value.name.text === 'startProvider') found.push(value); ts.forEachChild(value, visit);};
  visit(node); assert.equal(found.length, 1);
  const start = compile(`const initialize = ${found[0]!.initializer!.getText(ast)};`, {...f.shared, config: f.config,
    scope: f.role, workspaceId: request.workspaceId, name: request.name, existing: null, item: {path: f.root},
    paths: {root: resolve(f.root, 'session')}, VERSION: '0.0.0', transport: undefined, flags: new Map(),
    admitSignedRequests: (value: unknown) => value, configPath: () => 'synthetic-config-path',
    AgentFabricClient: {open: async () => {effect('fabric-client'); return fabric;}},
    createNamedSessionTrust: () => ({refresh: async () => {effect('trust');}}),
    refreshVerifiedWorkspacePolicyForTransmission: async () => {effect('policy'); return {tasks: {writePaths: ['src/**']}};},
    namedSessionWriteRoots, namedCodexEnvironment: () => ({}), namedCodexNodeOutputArguments, namedSessionStartupPhaseError, homedir: () => f.root,
    namedCodexFilesystem: async () => {effect('filesystem'); return {peer: 'synthetic-peer', work: 'synthetic-work',
      providerExecutable: '/synthetic/codex', environment: {}};},
    openCodexWithoutUserMcpServers: (_workspace: string, open: (withoutMcp: string[]) => unknown) => open([]),
    openCodexAppServerTransport: async () => {effect('transport'); return {request: async () => {
      effect('account-read'); return {account: {type: 'synthetic'}};
    }};}, boundedInteger: (_raw: unknown, fallback: number) => fallback, randomUUID: () => uuid(40), UUID_PATTERN: /^[0-9a-f-]{36}$/,
    isNamedSessionOwnerReceipt, isNamedSessionReconnectReceipt,
    startNamedCodexThread: async () => {effect('thread-start'); return 'synthetic-thread';},
    inspectNamedCodexRecoveryToolDeclaration: () => CODEX_SIGNING_RECOVERY_TOOL_HASH,
    vault: {saveProviderSessionBinding: async () => {effect('save-binding');},
      saveProviderSessionRecoveryDeclaration: async () => {effect('save-recovery');}},
    saveNamedSession: async () => {effect('save-registration');}}, 'initialize') as (scope?: CodexSetupChildScope) => Promise<unknown>;
  const run = () => runCodexSetupChildStartup({vault, message: {schema: 'dharma.codex-setup-child-start/v1',
    operationId: request.operationId, intentDigest: digest}, name: request.name, workspaceId: request.workspaceId,
  signal: new AbortController().signal, authorize: f.childCheck}, start);
  return {run, effects};
}

/** The standing relay side: the actual supervisor loop, start command and wait. The session answers its nth poll. */
async function relayStartup(t: Cleanup, f: Fixture, readyAtPoll: number, onPoll: (poll: number) => void = () => {}) {
  const vault = await openVault(t, f.request), controller = new AbortController(), launched: ChildProcess[] = [];
  let polls = 0, statusReads = 0;
  const status = () => ({ok: true, ...f.request, bindingId: uuid(40), sessionId: 'synthetic-session'});
  const command = await declaration('namedSessionCommand', {...f.shared, namedSessionReadinessDiagnosticRequested: () => false,
    acquireNamedSessionStartupAdmission: async () => async () => {}, namedSessionPaths: () => ({root: resolve(f.root, 'sessions')}),
    sendCodexSetupChildStart, required: (flags: Map<string, unknown>, name: string) => flags.get(name),
    relayChildEnvironment: () => ({}), fileURLToPath: () => '/synthetic/index.js',
    verifyAgentFabricSkillInstallation: async () => ({}), repositorySharedReady: async () => true,
    verifyNamedSessionVisibleSkill: async () => {}, waitForNamedSessionStartup, observeNamedSessionStartupChild,
    spawn: () => {
      const child = spawn(process.execPath, ['-e', 'process.on("message", () => {}); setInterval(() => {}, 1000);'],
        {cwd: f.root, stdio: ['ignore', 'ignore', 'pipe', 'ipc'], windowsHide: true});
      launched.push(child); return child;
    }, namedSessionRequest: async () => {
      if (++statusReads === 1) throw new Error('synthetic-not-running');
      onPoll(++polls);
      if (polls < readyAtPoll) throw new Error('synthetic-not-ready');
      return status();
    }});
  const supervise = await declaration('superviseNamedSessions', {...f.shared, process: {platform: 'linux', pid: process.pid,
    getuid: () => 1000, stderr: {write: () => true}}, setTimeout, clearTimeout, createNamedSessionChildOwner,
    consumeCodexSetupSessions, access: async () => {}, qualifyCodexSetupSessionRequest: f.relayCheck, namedSessionCommand: command,
    openBootstrapVault: async () => ({listPendingCodexSetupSessions: () => vault.listPendingCodexSetupSessions(),
      readCodexSetupSession: (id: string, hash: string) => vault.readCodexSetupSession(id, hash),
      acceptCodexSetupSession: (id: string, hash: string, requestHash: string) => vault.acceptCodexSetupSession(id, hash, requestHash),
      close: () => {}}),
    readContainerProcessIdentity: async (pid: number) => ({uid: 1000, parentPid: process.pid,
      startTicks: pid === process.pid ? '20' : '30'}),
    readdir: async () => {controller.abort(); return [];}});
  await supervise(controller.signal);
  assert.ok(launched.every(child => child.exitCode !== null || child.signalCode !== null));
  return {polls: () => polls, launched, result: () => vault.readCodexSetupSession(f.request.operationId, digest)?.result};
}

test('a full first startup reuses one signed session on each side and never checks twice in a row between provider steps', async t => {
  const relayServer = syntheticServer(), childServer = syntheticServer(), polls = 3;
  const relay = await relayStartup(t, await fixture(t, relayServer), polls);
  const child = await childStartup(t, await fixture(t, childServer), childServer); await child.run();
  assert.equal(relay.result()?.state, 'started'); assert.equal(relay.polls(), polls);
  assert.deepEqual(child.effects, [...EFFECTS]);
  const measured = {relay: relayServer.counts(), child: childServer.counts()};
  t.diagnostic(`measured with ${polls} status polls: ${JSON.stringify(measured)}`);
  // Relay side: 21 checks around its fixed steps and 2 for each status poll. Child side: 15. One session open each.
  assert.deepEqual(measured, {relay: {checks: 27, sessions: 1, requests: 28}, child: {checks: 15, sessions: 1, requests: 16}});
});

test('every provider step still has a live server check immediately before it and one immediately after it', async t => {
  const server = syntheticServer(), child = await childStartup(t, await fixture(t, server), server); await child.run();
  for (const name of EFFECTS) {
    const at = server.trace.indexOf(name);
    assert.equal(server.trace[at - 1], 'check', `${name}: before`); assert.equal(server.trace[at + 1], 'check', `${name}: after`);
  }
});

for (const [index, name] of EFFECTS.entries()) {
  test(`a revocation during ${name} stops the startup before its next step`, async t => {
    const server = syntheticServer(), f = await fixture(t, server);
    const child = await childStartup(t, f, server, {after: effect => {if (effect === name) server.revoked = true;}});
    await assert.rejects(child.run(), /setup_child_unavailable/);
    assert.deepEqual(child.effects, EFFECTS.slice(0, index + 1));
  });
}

for (const change of ['policy', 'claim', 'enrollment', 'organization'] as const) {
  test(`a changed ${change} between two provider steps stops the next one`, async t => {
    const server = syntheticServer(), f = await fixture(t, server);
    const child = await childStartup(t, f, server, {after: effect => {
      if (effect !== 'attach') return;
      if (change === 'policy') f.policy.revision = 'policy-v2';
      if (change === 'claim') f.config.setupClaimReference = uuid(99);
      // The stored key, its anchor and the config all move together, so only the open session still has the old key.
      if (change === 'enrollment') f.config.publicKeyEd25519 = 'replacement-public-key';
      if (change === 'organization') f.config.organizationId = 'org_foreign';
    }});
    await assert.rejects(child.run(), /setup_child_unavailable/);
    assert.deepEqual(child.effects, EFFECTS.slice(0, 5));
  });
}

test('a revocation during a status poll stops the relay side before it reads the session again', async t => {
  const server = syntheticServer();
  const relay = await relayStartup(t, await fixture(t, server), 3, () => {server.revoked = true;});
  assert.equal(relay.polls(), 1); assert.equal(relay.launched.length, 1);
  assert.deepEqual(relay.result(), {state: 'unconfirmed', code: 'session_start_unconfirmed'});
});

test('a server session that ends during startup fails closed and is not used again', async t => {
  const server = syntheticServer(); server.refuse = (session, read) => session === 1 && read >= 6;
  const child = await childStartup(t, await fixture(t, server), server);
  await assert.rejects(child.run(), /setup_child_unavailable/);
  assert.ok(child.effects.length < EFFECTS.length); assert.equal(server.reads.length, 6);
  assert.deepEqual(new Set(server.reads), new Set([1]));
});

test('a failed check leaves the request pending, and the next attempt opens its own session', async t => {
  const server = syntheticServer(), f = await fixture(t, server), vault = await openVault(t, f.request);
  const owner = createNamedSessionChildOwner(new AbortController().signal); let starts = 0;
  server.refuse = session => session === 1;
  await owner.run(async () => {
    const attempt = () => consumeCodexSetupSessions({vault, owner, signal: new AbortController().signal, authorize: f.relayCheck,
      start: async () => {starts++; return {state: 'unconfirmed', code: 'session_start_unconfirmed'};}});
    assert.equal(await attempt(), 0); assert.equal(starts, 0);
    assert.equal(vault.readCodexSetupSession(f.request.operationId, digest)?.state, 'pending');
    assert.equal(await attempt(), 1); assert.equal(starts, 1);
  });
  assert.deepEqual(server.reads, [1, 2, 2, 2]);
});

test('two setup requests of one device never share a signed session', async t => {
  const server = syntheticServer(), f = await fixture(t, server);
  await (await childStartup(t, f, server)).run();
  const first = server.reads.length;
  await (await childStartup(t, f, server, {request: {...f.request, operationId: uuid(11)}})).run();
  assert.equal(server.opened, 2);
  assert.deepEqual(server.reads, server.reads.map((_, index) => index < first ? 1 : 2));
});

test('the startup time limits stay at 120 seconds', async () => {
  const wait = await readFile(new URL('../src/codexSetupSessionHandoff.ts', import.meta.url), 'utf8');
  assert.match(wait, /const acceptedWaitMs = input\.acceptedWaitMs \?\? 120_000;/);
  assert.ok((await sourceTree).text.includes('Math.min(120_000, Date.parse(setupSessionScope.request.expiresAt) - Date.now()) : 120_000'));
  const unreachable = async (): Promise<never> => {throw new Error('unreachable');};
  await assert.rejects(waitForNamedSessionStartup({step: unreachable, assertActive: unreachable, observe: unreachable,
    maximumWaitMs: 120_001}), /named_session_startup_failed/);
  await assert.rejects(awaitCodexSetupSession({acceptedWaitMs: 120_001, request: {schema: 'dharma.local-codex-setup-session/v1',
    operationId: uuid(1), intentDigest: digest, setupReference: uuid(2), senderPid: 1, senderStartTicks: '1',
    organizationId: 'org_demo', membershipId: uuid(3), deviceId: uuid(4), workspaceId: uuid(5), repositoryBindingId: uuid(6),
    endpointId: uuid(7), provider: 'codex', origin: 'https://hq.example', repositoryFingerprint: digest, policyRevision: 'policy-v1',
    policyHash: digest, scopeDigest: digest, contractDigest: digest, name: 'reviewer', workspaceRoot: resolve(tmpdir()),
    maximumCostCents: 1000, maximumTurnCostCents: 25, issuedAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString()}} as unknown as Parameters<typeof awaitCodexSetupSession>[0]),
  /setup_session_invalid/);
});
