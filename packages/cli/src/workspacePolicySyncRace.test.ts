import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {createHash, generateKeyPairSync, randomUUID} from 'node:crypto';
import {dirname, resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {runInNewContext} from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import {assertPolicy, loadOrganizationPolicy, verifyServerAuthorizedPolicy} from '@dharma-ai-labs/agent-fabric-policy';
import {canonicalize, signCanonicalObject} from '@dharma-ai-labs/agent-fabric-contracts';
import {AgentFabricClient, isDefinitiveAgentFabricRejection, loadOrCreateDeviceIdentity, saveDeviceConfig, saveDeviceEnrollmentAnchor, withDeviceSigningControl,
  type DeviceConfig, type SecureSecretStore} from '@dharma-ai-labs/agent-fabric-relay-client';
import {currentBootstrapHostScope} from './bootstrapHostScope.js';
import {writeBootstrapHostJson} from './bootstrapHostFiles.js';
import {applyServerEvidencePolicy, pathExistsOrThrow} from './index.js';
import * as supervisor from './repositoryRelaySupervisor.js';
import {withRepositoryRelayStage} from './repositoryRelaySupervisor.js';
import {assertSessionSegmentUploadAvailable, relaySessionCaptureSettings} from './sessionSegmentCapture.js';
import {admitSignedRequests, withClientSigningControl} from './signedRequestAdmission.js';

// Issue 397. The real sync, apply, lock, signing control and verification bodies
// run against real files. Only the server, the provider probes and the rename and
// link boundaries are observable, so every ordering below is forced by a gate:
// nothing sleeps and nothing races.
const EARLIER = '2026-10-31T18:58:01.000Z', OLDER = '2026-10-31T18:59:16.731Z', NEWER = '2026-10-31T19:00:34.925Z';
const NEWEST = '2026-10-31T19:01:52.118Z';
const REFUSAL = 'Server workspace policy authorization is older than the last accepted authorization.';
const ORGANIZATION = 'org_demo', WORKSPACE = '00000005-1111-4111-8111-111111111111';
const COMPILED = ['materializeWorkspacePolicy', 'workspaceAuthorizationStatePath', 'assertWorkspaceAuthorizationCurrent',
  'applyWorkspaceAuthorizationAtomically', 'newEvidenceUploadLedger', 'assertEvidenceLedger',
  'evidenceLedgerForPolicyActivation', 'pathExists', 'acquirePidLock', 'withFileLock', 'writeJsonAtomic',
  'reconcileWorkspaceRegistration', 'relayStart', 'relayWorkspaceLoop', 'connectedProviderScope'];

// capabilities: the serverCapabilities value HQ returns. Absent: an older HQ without the field.
// excludePaths and grant: the evidence paths and other evidence fields HQ signs. Absent: what every other turn signs.
// workspaceId: the workspace HQ answers and signs for. Absent: the registered one.
type Turn = {issuedAt: string; revision?: string; excludePaths?: readonly string[]; grant?: Record<string, unknown>;
  workspaceId?: string; unreachable?: boolean; signed?: () => void; respond?: Promise<void>; capabilities?: unknown};
type Hooks = {rename?: (from: string, to: string) => void | Promise<void>; contended?: (lockPath: string) => void;
  probe?: () => Promise<void>; signing?: () => Promise<void>; request?: () => Promise<void>; lock?: (lockPath: string) => Promise<void>;
  autostart?: () => Promise<void>; open?: () => Promise<void>};
type Compiled = Record<string, (...args: any[]) => Promise<any>>;

function deferred() {
  let accept!: () => void;
  const promise = new Promise<void>(done => {accept = done;});
  return {promise, resolve: accept};
}

async function compile(context: Record<string, unknown>, lifted: string[]) {
  const source = await fs.readFile(new URL('../src/index.ts', import.meta.url), 'utf8');
  const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
  const functions = ast.statements.filter(ts.isFunctionDeclaration);
  const names = [...new Set([...COMPILED, ...lifted, ...functions.map(node => node.name?.text ?? '').filter(name => /workspacepolicy/i.test(name))])];
  const declarations = names.map(name => {
    const nodes = functions.filter(node => node.name?.text === name);
    assert.equal(nodes.length, 1, name);
    return nodes[0]!.getText(ast);
  });
  const output = ts.transpileModule(declarations.join('\n'), {compilerOptions: {
    target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.None}, reportDiagnostics: true});
  assert.equal(output.diagnostics?.filter(item => item.category === ts.DiagnosticCategory.Error).length, 0);
  return runInNewContext(`${output.outputText}\n({${names.join(',')}})`, context,
    {timeout: 1000, contextCodeGeneration: {strings: false, wasm: false}}) as Compiled;
}

// A process leaves 100 ms after each signing control hold before its own next one. A check for a control that is really
// held waits longer than that, so the gap does not look like a hold.
const HELD_CHECK_MS = 1_000;

async function fixture(t: {after(fn: () => Promise<void>): void}, turns: Turn[], overrides: Record<string, unknown> = {}, lifted: string[] = []) {
  const root = await fs.realpath(await fs.mkdtemp(resolve(tmpdir(), 'dharma-policy-sync-race-')));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const workspace = resolve(root, 'workspace'), home = resolve(root, 'home');
  await fs.mkdir(workspace);
  await fs.writeFile(resolve(workspace, 'package.json'), JSON.stringify({scripts: {test: 'node --test'}}));
  const keys = generateKeyPairSync('ed25519'), publicKey = keys.publicKey.export({format: 'jwk'}).x!;
  const hooks: Hooks = {}, logged: string[] = [], ran: string[] = [];
  const policyPath = resolve(workspace, '.dharma', 'approved-policy.json');
  const statePath = resolve(home, 'registry', 'workspace-authorizations', `${WORKSPACE}.json`);
  const config = {hqUrl: 'https://www.dharma-ai.io', organizationId: ORGANIZATION, deviceId: randomUUID()};
  const signing = <T>(work: () => Promise<T>, timeoutMs?: number) =>
    withDeviceSigningControl({config, ...(timeoutMs ? {timeoutMs} : {})}, work);
  // The real primitive has no contention hook, so a bounded first attempt reports it.
  const signingWithContention = async <T>(input: Parameters<typeof withDeviceSigningControl>[0], work: () => Promise<T>) => {
    let entered = false;
    const run = () => {entered = true; return work();};
    try {return await withClientSigningControl({...input, timeoutMs: HELD_CHECK_MS}, run);}
    catch (error) {
      if (entered || (error as Error).message !== 'connection_anchor_busy') throw error;
      hooks.contended?.('device signing control');
      return withClientSigningControl(input, run);
    }
  };
  const item = {workspaceId: WORKSPACE, organizationId: ORGANIZATION, name: 'demo', path: workspace,
    routeHash: `sha256:${'a'.repeat(64)}`, repositoryRemoteHash: `sha256:${'b'.repeat(64)}`, status: 'active'};
  const authorization = (issuedAt: string, revision = 'signed-test-policy', excludePaths: readonly string[] = ['**/.env', '**/*.key'],
    expiresAt = new Date(Date.now() + 86_400_000).toISOString(), workspaceId = WORKSPACE, grant: Record<string, unknown> = {}) => {
    const unsigned = {schema: 'dharma.workspace-policy-authorization/v1', organizationId: ORGANIZATION, workspaceId,
      policy: {revision, evidence: {automaticDisclosure: {mode: 'customer_authorized_content',
        consentReceiptId: 'synthetic-consent', allowedContentClasses: ['native_provider_payload']},
        maximumCapsuleBytes: 1000, maximumDailyUploadBytes: 10000, maximumExpansionBytes: 100,
        excludePaths, pseudonymizeIdentity: true, ...grant}},
      issuedAt, expiresAt, keyVersion: 'synthetic'};
    return {...unsigned, signature: signCanonicalObject(unsigned, keys.privateKey)};
  };
  let sessions = 0;
  // Like the real client, the request holds signing control and the reply does not.
  const server = {config, registerWorkspace: async () => {
    const turn = turns.shift();
    assert.ok(turn, 'the fixture server was asked for more authorizations than the test scripted');
    await hooks.request?.();
    const signed = await signing(async () => {
      if (turn.unreachable) throw new Error('fixture server unreachable');
      const value = authorization(turn.issuedAt, turn.revision, turn.excludePaths, undefined, turn.workspaceId, turn.grant);
      turn.signed?.();
      return value;
    });
    await turn.respond;
    return {ok: true, organizationId: ORGANIZATION, organizationPolicyAuthorization: signed,
      workspace: {id: turn.workspaceId ?? WORKSPACE, status: 'active', policyRevision: 'signed-test-policy'},
      ...('capabilities' in turn ? {serverCapabilities: turn.capabilities} : {})};
  }};
  const compiled = await compile({...fs, dirname, resolve, createHash, randomUUID, Buffer, Date, setTimeout, structuredClone,
    process: {platform: process.platform, pid: process.pid, kill: process.kill.bind(process), once() {}, removeListener() {},
      stderr: {write: (line: string) => logged.push(line)}},
    AbortController, performance, withRepositoryRelayStage, admitSignedRequests, relaySessionCaptureSettings,
    assertSessionSegmentUploadAvailable,
    withClientSigningControl: async (input: Parameters<typeof withDeviceSigningControl>[0], work: () => Promise<unknown>) => {
      await hooks.signing?.();
      return signingWithContention(input, work);
    },
    required: (flags: Map<string, string>, name: string) => flags.get(name),
    client: async () => {await hooks.open?.(); sessions += 1; return server;},
    relayAutostartReport: async () => {await hooks.autostart?.(); return {};}, acquireRelayProcessLease: async () => async () => undefined,
    retrySigningControlBusy: (supervisor as unknown as Record<string, unknown>).retrySigningControlBusy,
    // The relay start line about the command sandbox; its probe is a port here.
    detectRegisteredCommandSandbox: async () => ({usable: false, reason: 'platform_unsupported', detail: 'synthetic', fix: 'synthetic'}),
    registeredCommandSandboxLogLine: () => JSON.stringify({event: 'registered_command_sandbox'}),
    selectRepositoryRelayRegistrations: async () => [{workspaceId: WORKSPACE, policyPath}],
    serializeRelayWork: () => (operation: () => Promise<unknown>) => operation(),
    RepositorySourceWatcher: class {}, BlockedRepositorySourceRetry: class {},
    rawLocalRetentionDays: (policy: {serverAuthorization: {issuedAt: string}}) => {ran.push(policy.serverAuthorization.issuedAt); return 1;},
    openBootstrapVault: async () => {throw RELAY_WORK_STARTS;},
    exports: {}, currentBootstrapHostScope, writeBootstrapHostJson, pathExistsOrThrow, assertPolicy, loadOrganizationPolicy,
    applyServerEvidencePolicy, verifyServerAuthorizedPolicy, canonicalize,
    REPOSITORY_RELAY_FAILURE_CODES: supervisor.REPOSITORY_RELAY_FAILURE_CODES, UUID_PATTERN: /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    dharmaHome: () => home, evidenceUploadLedgerPath: () => resolve(home, 'relay', 'evidence-upload-ledger.json'),
    // The real step recovers enrollment under signing control and turns a busy control into a degraded receipt.
    receiptAwareProviderCapabilities: async (providers: unknown[]) => {
      await signingWithContention({config}, async () => undefined).catch(() => undefined);
      return providers;
    },
    selectedProviderAdapters: () => [{capability: async () => {await hooks.probe?.(); return {provider: 'codex'};}}],
    relayProviderCapability: async (adapter: {capability(): Promise<unknown>}) => ({unsafePath: false, capability: await adapter.capability()}),
    registry: async () => [item], canonicalFilesystemPath: async (path: string) => path,
    readDeviceConfig: async () => ({organizationId: ORGANIZATION, serverPublicKeyEd25519: publicKey}),
    // The secure-store anchor holds the same pin; workspacePolicyPinSource.test.ts covers a mismatch.
    anchoredServerSigningTrust: async () => ({serverPublicKeyEd25519: publicKey}),
    rename: async (from: string, to: string) => {await hooks.rename?.(from, to); return fs.rename(from, to);},
    link: async (from: string, to: string) => {
      await hooks.lock?.(to);
      try {return await fs.link(from, to);}
      catch (error) {if ((error as NodeJS.ErrnoException).code === 'EEXIST') hooks.contended?.(to); throw error;}
    }, ...overrides}, lifted);
  const relayOutcome = (run: () => Promise<unknown>) => run().then(() => 'relay returned', (error: Error) => {
    const cause = error.cause ?? error;
    return cause === RELAY_WORK_STARTS ? `running on ${ran.at(-1)}` : (cause as Error).message;
  });
  const denyPolicyWriteAndRestore = () => {
    let stateWrites = 0;
    hooks.rename = (_from, to) => {
      if (to === policyPath) throw Object.assign(new Error('EPERM: operation not permitted, rename'), {code: 'EPERM'});
      if (to === statePath && ++stateWrites === 2) throw Object.assign(new Error('EBUSY: resource busy, rename'), {code: 'EBUSY'});
    };
  };
  const sync = (fabric: unknown = server) => compiled.syncWorkspacePolicy!(fabric, item, 'policy-v1', true);
  return {hooks, policyPath, statePath, signing, sync, denyPolicyWriteAndRestore, authorization, config, workspace, compiled, item,
    server, pendingTurns: () => turns.length,
    openClient: () => compiled.client!(),
    namedTurn: <T>(work: () => Promise<T>) => signingWithContention({config}, work),
    refresh: () => compiled.refreshVerifiedWorkspacePolicyForTransmission!(policyPath, WORKSPACE, server),
    denyPolicyWrite: (denied: boolean) => {hooks.rename = denied ? (_from, to) => {
      if (to === policyPath) throw Object.assign(new Error('EPERM: operation not permitted, rename'), {code: 'EPERM'});
    } : undefined;},
    // A denied restore and a hard kill between the two renames leave these same bytes.
    // The pair as a relay finds it after a day without a refresh: the last accepted authorization, now expired.
    expire: async (issuedAt: string) => {
      const expired = authorization(issuedAt, 'signed-test-policy', undefined, new Date(Date.now() - 60_000).toISOString());
      const policy = JSON.parse(await fs.readFile(policyPath, 'utf8'));
      const state = JSON.parse(await fs.readFile(statePath, 'utf8'));
      await fs.writeFile(policyPath, JSON.stringify({...policy, serverAuthorization: expired}));
      await fs.writeFile(statePath, JSON.stringify({...state, issuedAt, signature: expired.signature}));
    },
    strand: async () => {
      await sync();
      denyPolicyWriteAndRestore();
      await assert.rejects(sync());
      hooks.rename = undefined;
    },
    sessions: () => sessions, ran: () => ran.length, logged: () => logged.map(line => JSON.parse(line)),
    start: () => relayOutcome(() => compiled.relayStart!(new Map<string, string | boolean>([['policy', policyPath], ['once', true]]))),
    restart: () => relayOutcome(() => compiled.relayWorkspaceLoop!(new Map([['policy', policyPath]]), new AbortController().signal,
      (operation: () => Promise<unknown>) => operation())),
    observed: async () => ({
      replay: JSON.parse(await fs.readFile(statePath, 'utf8')).issuedAt as string,
      policy: (await loadOrganizationPolicy(policyPath)).serverAuthorization?.issuedAt,
      relayStart: await compiled.loadVerifiedWorkspacePolicy!(policyPath, WORKSPACE).then(() => 'verified', (error: Error) => error.message),
    })};
}

async function syntheticDevice(t: {after(fn: () => Promise<void>): void}, organizationId = `org_fixture${randomUUID().replaceAll('-', '')}`) {
  const root = await fs.mkdtemp(resolve(tmpdir(), 'dharma-policy-sync-client-'));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const values = new Map<string, string>();
  const store: SecureSecretStore = {backend: 'linux-secret-service', async get(account) {return values.get(account) ?? null;},
    async put(account, value) {values.set(account, value);}, async delete(account) {values.delete(account);}};
  const hqUrl = 'https://hq.example';
  const identity = await loadOrCreateDeviceIdentity({hqUrl, organizationId, store});
  const config: DeviceConfig = {schema: 'dharma.device-config/v1', hqUrl, organizationId, deviceId: randomUUID(),
    deviceName: 'Synthetic', platform: 'linux', publicKeyEd25519: identity.publicKeyEd25519,
    serverPublicKeyEd25519: identity.publicKeyEd25519, relayUrl: 'wss://relay.example', enrolledAt: new Date().toISOString()};
  const configPath = resolve(root, 'device.json'), statePath = resolve(root, 'state.json');
  await saveDeviceConfig(configPath, config);
  await saveDeviceEnrollmentAnchor({config, store});
  return {configPath, statePath, store};
}

const outcome = (settled: PromiseSettledResult<unknown>) => settled.status === 'fulfilled' ? 'applied' : String(settled.reason?.message);
const RELAY_WORK_STARTS = new Error('fixture: the relay reached its first work step');

test('a policy write denied after the replay write leaves both records on the last accepted authorization', async t => {
  const f = await fixture(t, [{issuedAt: OLDER}, {issuedAt: NEWER}]);
  await f.sync();
  f.denyPolicyWrite(true);
  await assert.rejects(f.sync(), {code: 'EPERM'});
  assert.deepEqual(await f.observed(), {replay: OLDER, policy: OLDER, relayStart: 'verified'});
});

test('a reader holding the policy file open during a sync cannot leave the replay state ahead of it', async t => {
  // Every relay supervisor tick reads this file. Windows denies a rename onto a
  // file that is open; POSIX allows it. No failure is injected here.
  const f = await fixture(t, [{issuedAt: OLDER}, {issuedAt: NEWER}]);
  await f.sync();
  const reader = await fs.open(f.policyPath, 'r');
  const [second] = await Promise.allSettled([f.sync()]);
  await reader.close();
  const accepted = second.status === 'fulfilled' ? NEWER : OLDER;
  assert.deepEqual(await f.observed(), {replay: accepted, policy: accepted, relayStart: 'verified'});
});

test('overlapping syncs request and apply in one order, so neither is refused', async t => {
  const olderSigned = deferred(), newerMoved = deferred();
  const f = await fixture(t, [{issuedAt: OLDER, signed: olderSigned.resolve, respond: newerMoved.promise}, {issuedAt: NEWER}]);
  f.hooks.contended = newerMoved.resolve;
  const older = f.sync();
  await olderSigned.promise;
  const newer = f.sync();
  void newer.catch(() => undefined).finally(newerMoved.resolve);
  const [first, second] = await Promise.allSettled([older, newer]);
  assert.deepEqual({older: outcome(first), newer: outcome(second), ...await f.observed()},
    {older: 'applied', newer: 'applied', replay: NEWER, policy: NEWER, relayStart: 'verified'});
});

test('control: a newer sync cannot write between the replay and policy writes of an older sync', async t => {
  const olderWriting = deferred(), newerMoved = deferred(), writes: string[] = [];
  const f = await fixture(t, [{issuedAt: OLDER}, {issuedAt: NEWER}]);
  f.hooks.rename = async (from, to) => {
    if (to !== f.statePath && to !== f.policyPath) return;
    const value = JSON.parse(await fs.readFile(from, 'utf8'));
    if (to === f.statePath && !writes.length) {olderWriting.resolve(); await newerMoved.promise;}
    writes.push(to === f.statePath ? `replay ${value.issuedAt}` : `policy ${value.serverAuthorization.issuedAt}`);
  };
  f.hooks.contended = newerMoved.resolve;
  const older = f.sync();
  await olderWriting.promise;
  const newer = f.sync();
  void newer.catch(() => undefined).finally(newerMoved.resolve);
  await Promise.all([older, newer]);
  assert.deepEqual(writes, [`replay ${OLDER}`, `policy ${OLDER}`, `replay ${NEWER}`, `policy ${NEWER}`]);
  assert.deepEqual(await f.observed(), {replay: NEWER, policy: NEWER, relayStart: 'verified'});
});

for (const [name, replayed] of [['older', {issuedAt: OLDER}],
  ['same-time, differently signed', {issuedAt: NEWER, revision: 'same-time-other-grant'}]] as const) {
  test(`control: a genuinely ${name} authorization is still refused and writes nothing`, async t => {
    const f = await fixture(t, [{issuedAt: NEWER}, {...replayed}]);
    await f.sync();
    const policy = await fs.readFile(f.policyPath, 'utf8'), replay = await fs.readFile(f.statePath, 'utf8');
    await assert.rejects(f.sync(), {message: REFUSAL});
    assert.equal(await fs.readFile(f.policyPath, 'utf8'), policy);
    assert.equal(await fs.readFile(f.statePath, 'utf8'), replay);
    assert.equal((await f.observed()).relayStart, 'verified');
  });
}

test('control: after a denied policy write, older than the last accepted is still refused and the next sync repairs', async t => {
  const f = await fixture(t, [{issuedAt: OLDER}, {issuedAt: NEWER}, {issuedAt: EARLIER}, {issuedAt: NEWER}]);
  await f.sync();
  f.denyPolicyWrite(true);
  await assert.rejects(f.sync(), {code: 'EPERM'});
  f.denyPolicyWrite(false);
  await assert.rejects(f.sync(), {message: REFUSAL});
  assert.deepEqual(await f.observed(), {replay: OLDER, policy: OLDER, relayStart: 'verified'});
  await f.sync();
  assert.deepEqual(await f.observed(), {replay: NEWER, policy: NEWER, relayStart: 'verified'});
});

test('control: a denied first activation leaves no replay state behind', async t => {
  const f = await fixture(t, [{issuedAt: OLDER}, {issuedAt: NEWER}]);
  f.denyPolicyWrite(true);
  await assert.rejects(f.sync(), {code: 'EPERM'});
  await assert.rejects(fs.lstat(f.statePath), {code: 'ENOENT'});
  f.denyPolicyWrite(false);
  await f.sync();
  assert.deepEqual(await f.observed(), {replay: NEWER, policy: NEWER, relayStart: 'verified'});
});

test('control: a refresh lock left by a dead relay does not block the next sync', async t => {
  // The lock spans the server request, so a relay killed mid-request leaves this file behind.
  const dead = 2147483647;
  const f = await fixture(t, [{issuedAt: OLDER}], {process: {platform: process.platform, pid: process.pid,
    kill: (pid: number, signal: number) => {
      if (pid === dead) throw Object.assign(new Error('fixture dead owner'), {code: 'ESRCH'});
      return process.kill(pid, signal);
    }}});
  const lock = `${f.statePath}.refresh.lock`;
  await fs.mkdir(dirname(lock), {recursive: true});
  await fs.writeFile(lock, `${dead}\n`);
  await f.sync();
  await assert.rejects(fs.lstat(lock), {code: 'ENOENT'});
  assert.deepEqual(await f.observed(), {replay: OLDER, policy: OLDER, relayStart: 'verified'});
});

test('control: the transmission refresh keeps syncing under its own refresh lock', async t => {
  const f = await fixture(t, [{issuedAt: OLDER}, {issuedAt: NEWER}]);
  await f.sync();
  assert.equal((await f.refresh()).serverAuthorization.issuedAt, NEWER);
  assert.deepEqual(await f.observed(), {replay: NEWER, policy: NEWER, relayStart: 'verified'});
});

for (const side of ['sync', 'refresh'] as const) {
  for (const gap of ['probe', 'signing', 'request'] as const) {
    test(`a named turn and a relay ${side} stopped at its ${gap} step both finish`, async t => {
      // A caller that holds signing control across its work and then refreshes.
      const relayStopped = deferred(), proceed = deferred();
      let stopped = false;
      const f = await fixture(t, [{issuedAt: OLDER}, {issuedAt: NEWER}, {issuedAt: NEWEST}]);
      await f.sync();
      f.hooks[gap] = async () => {f.hooks[gap] = undefined; stopped = true; relayStopped.resolve(); await proceed.promise;};
      f.hooks.contended = proceed.resolve;
      const relay = f[side]();
      await Promise.race([relayStopped.promise, relay.catch(() => undefined)]);
      const turn = f.namedTurn(async () => {proceed.resolve(); return f.refresh();});
      const [first, second] = await Promise.allSettled([relay, turn]);
      assert.deepEqual({stopped, relay: outcome(first), turn: outcome(second), ...await f.observed()},
        {stopped: true, relay: 'applied', turn: 'applied', replay: NEWEST, policy: NEWEST, relayStart: 'verified'});
    });
  }

  test(`provider probes during a relay ${side} hold neither lock`, async t => {
    // Six blocking spawns at 5 s each must not stall every signed request on the device.
    const probing = deferred(), checked = deferred();
    const f = await fixture(t, [{issuedAt: OLDER}, {issuedAt: NEWER}]);
    await f.sync();
    f.hooks.probe = async () => {f.hooks.probe = undefined; probing.resolve(); await checked.promise;};
    const relay = f[side]();
    await probing.promise;
    const held = {refresh: await fs.lstat(`${f.statePath}.refresh.lock`).then(() => 'held', () => 'free'),
      signing: await f.signing(async () => 'free', HELD_CHECK_MS).catch((error: Error) => error.message)};
    checked.resolve();
    await relay;
    assert.deepEqual(held, {refresh: 'free', signing: 'free'});
  });
}

for (const side of ['sync', 'refresh'] as const) {
  test(`the relay autostart report of a relay ${side} is read before either lock (#512)`, async t => {
    // Reading it can start PowerShell, systemctl or launchctl, which must not stall every signed request on the device.
    const reading = deferred(), checked = deferred();
    const f = await fixture(t, [{issuedAt: OLDER}, {issuedAt: NEWER}]);
    await f.sync();
    f.hooks.autostart = async () => {f.hooks.autostart = undefined; reading.resolve(); await checked.promise;};
    const relay = f[side]();
    await reading.promise;
    const held = {refresh: await fs.lstat(`${f.statePath}.refresh.lock`).then(() => 'held', () => 'free'),
      signing: await f.signing(async () => 'free', HELD_CHECK_MS).catch((error: Error) => error.message)};
    checked.resolve();
    await relay;
    assert.deepEqual(held, {refresh: 'free', signing: 'free'});
    assert.equal((await f.observed()).policy, NEWER);
  });
}

test('a session open that finds signing control busy is retried in its stage and the relay starts (#511)', async t => {
  const f = await fixture(t, [{issuedAt: OLDER}]);
  await f.sync();
  let opens = 0;
  f.hooks.open = async () => {if (++opens === 1) throw new Error('connection_anchor_busy');};
  assert.equal(await f.start(), `running on ${OLDER}`);
  assert.deepEqual({opens, sessions: f.sessions()}, {opens: 2, sessions: 1});
});

test('control: a session open refused for any other reason is not retried', async t => {
  const f = await fixture(t, [{issuedAt: OLDER}]);
  await f.sync();
  let opens = 0;
  f.hooks.open = async () => {opens++; throw new Error('connection_anchor_recovery_required');};
  assert.equal(await f.start(), 'connection_anchor_recovery_required');
  assert.equal(opens, 1);
});

test('a denied restore keeps the write failure and reports that the replay state stayed ahead', async t => {
  const f = await fixture(t, [{issuedAt: OLDER}, {issuedAt: NEWER}]);
  await f.sync();
  f.denyPolicyWriteAndRestore();
  await assert.rejects(f.sync(), {code: 'EPERM'});
  assert.deepEqual(await f.observed(), {replay: NEWER, policy: OLDER, relayStart: REFUSAL});
  assert.deepEqual(f.logged(), [{event: 'workspace_policy_replay_restore_failed', workspaceId: WORKSPACE, code: 'EBUSY'}]);
});

for (const [name, entry] of [['relay start', 'start'], ['a restarted relay worker', 'restart']] as const) {
  test(`${name} re-syncs a replay state ahead of the policy file, then runs only on the verified policy`, async t => {
    const f = await fixture(t, [{issuedAt: OLDER}, {issuedAt: NEWER}, {issuedAt: NEWEST}]);
    await f.strand();
    assert.equal((await f.observed()).relayStart, REFUSAL);
    assert.equal(await f[entry](), `running on ${NEWEST}`);
    assert.deepEqual(await f.observed(), {replay: NEWEST, policy: NEWEST, relayStart: 'verified'});
    assert.equal(f.sessions(), 1);
  });
}

for (const [name, repair] of [['older', {issuedAt: OLDER}], ['same-time, differently signed', {issuedAt: NEWER, revision: 'same-time-other-grant'}],
  ['unreachable', {issuedAt: NEWEST, unreachable: true}]] as const) {
  test(`control: a repair that is ${name} leaves a stranded pair alone and the relay does not run`, async t => {
    const f = await fixture(t, [{issuedAt: OLDER}, {issuedAt: NEWER}, {...repair}]);
    await f.strand();
    const policy = await fs.readFile(f.policyPath, 'utf8'), replay = await fs.readFile(f.statePath, 'utf8');
    assert.doesNotMatch(await f.start(), /^running on/);
    assert.equal(f.ran(), 0);
    assert.equal(await fs.readFile(f.policyPath, 'utf8'), policy);
    assert.equal(await fs.readFile(f.statePath, 'utf8'), replay);
    assert.equal((await f.observed()).relayStart, REFUSAL);
  });
}

test('control: only a replay state ahead of the file re-syncs, so other refusals stay fatal with no server request', async t => {
  const missing = await fixture(t, [{issuedAt: OLDER}]);
  await missing.sync();
  await fs.rm(missing.statePath);
  assert.equal(await missing.start(), 'Workspace authorization replay state is missing or invalid; apply a fresh server policy.');
  assert.equal(missing.sessions(), 0);
  const tampered = await fixture(t, [{issuedAt: OLDER}]);
  await tampered.sync();
  const policy = JSON.parse(await fs.readFile(tampered.policyPath, 'utf8'));
  policy.serverAuthorization.signature = Buffer.alloc(64, 7).toString('base64url');
  await fs.writeFile(tampered.policyPath, JSON.stringify(policy));
  assert.doesNotMatch(await tampered.start(), /^running on/);
  assert.equal(tampered.sessions(), 0);
  assert.equal(tampered.ran(), 0);
});

// The server signs each workspace policy authorization for 24 hours. A relay that was not running when the last one
// expired (a stopped or sleeping machine, an upgrade, a crash) used to stop at every start with "invalid or expired"
// until someone ran `dharma workspace sync` by hand.
const EXPIRED = 'Server workspace policy authorization is invalid or expired.';
for (const [name, entry] of [['relay start', 'start'], ['a restarted relay worker', 'restart']] as const) {
  test(`${name} renews an expired authorization of the same revision and grant, then runs only on the renewed one`, async t => {
    const f = await fixture(t, [{issuedAt: OLDER}, {issuedAt: NEWER}]);
    await f.sync();
    await f.expire(OLDER);
    assert.equal((await f.observed()).relayStart, EXPIRED);
    assert.equal(await f[entry](), `running on ${NEWER}`);
    assert.deepEqual(await f.observed(), {replay: NEWER, policy: NEWER, relayStart: 'verified'});
    assert.deepEqual({sessions: f.sessions(), pendingTurns: f.pendingTurns()}, {sessions: 1, pendingTurns: 0});
  });
}

for (const [name, renewal, code] of [
  ['signs another revision', {issuedAt: NEWER, revision: 'other-revision'}, 'workspace_policy_authorization_renewal_scope_changed'],
  ['signs other evidence paths', {issuedAt: NEWER, excludePaths: ['**/.env']}, 'workspace_policy_authorization_renewal_scope_changed'],
  ['answers for another workspace', {issuedAt: NEWER, workspaceId: '00000005-2222-4222-8222-222222222222'},
    'workspace_policy_authorization_renewal_scope_changed'],
  ['narrows disclosure to local analysis', {issuedAt: NEWER, grant: {automaticDisclosure: {mode: 'local_analysis'}}},
    'workspace_policy_authorization_renewal_scope_changed'],
  ['signs another consent receipt', {issuedAt: NEWER, grant: {automaticDisclosure: {mode: 'customer_authorized_content',
    consentReceiptId: 'another-consent', allowedContentClasses: ['native_provider_payload']}}},
  'workspace_policy_authorization_renewal_scope_changed'],
  ['raises an upload limit', {issuedAt: NEWER, grant: {maximumDailyUploadBytes: 20000}}, 'workspace_policy_authorization_renewal_scope_changed'],
  ['fails with a typed device signing code', {issuedAt: NEWER, signed: () => {throw new Error('device_signing_control_unavailable');}},
    'device_signing_control_unavailable'],
  ['is older than the expired one', {issuedAt: EARLIER}, 'workspace_policy_authorization_renewal_failed'],
  ['is unreachable', {issuedAt: NEWER, unreachable: true}, 'workspace_policy_authorization_renewal_failed'],
] as const) {
  test(`control: a renewal that ${name} changes nothing, the relay does not run and the failure has a stable code`, async t => {
    const f = await fixture(t, [{issuedAt: OLDER}, {...renewal}]);
    await f.sync();
    await f.expire(OLDER);
    const policy = await fs.readFile(f.policyPath, 'utf8'), replay = await fs.readFile(f.statePath, 'utf8');
    assert.equal(await f.start(), code);
    assert.equal(f.ran(), 0);
    assert.equal(await fs.readFile(f.policyPath, 'utf8'), policy);
    assert.equal(await fs.readFile(f.statePath, 'utf8'), replay);
    assert.equal((await f.observed()).relayStart, EXPIRED);
  });
}

test('control: an expired authorization that does not verify stays fatal with no server request', async t => {
  const tampered = await fixture(t, [{issuedAt: OLDER}]);
  await tampered.sync();
  await tampered.expire(OLDER);
  const policy = JSON.parse(await fs.readFile(tampered.policyPath, 'utf8'));
  policy.serverAuthorization.signature = Buffer.alloc(64, 7).toString('base64url');
  await fs.writeFile(tampered.policyPath, JSON.stringify(policy));
  assert.equal(await tampered.start(), EXPIRED);
  assert.deepEqual({sessions: tampered.sessions(), ran: tampered.ran()}, {sessions: 0, ran: 0});
  const widened = await fixture(t, [{issuedAt: OLDER}]);
  await widened.sync();
  await widened.expire(OLDER);
  const local = JSON.parse(await fs.readFile(widened.policyPath, 'utf8'));
  local.evidence.excludePaths = ['**/.env'];
  await fs.writeFile(widened.policyPath, JSON.stringify(local));
  assert.doesNotMatch(await widened.start(), /^running on/);
  assert.deepEqual({sessions: widened.sessions(), ran: widened.ran()}, {sessions: 0, ran: 0});
});

// The running loop's minute refresh, the production function the loop calls.
const minuteRefresh = (f: Awaited<ReturnType<typeof fixture>>, held: unknown) => f.compiled.refreshRunningRelayWorkspacePolicy!(
  {fabric: f.server, workspace: f.item, policyPath: f.policyPath, held}) as Promise<{policy: {serverAuthorization: {issuedAt: string}};
  fresh: boolean}>;

test('a running relay refreshes each minute, and a failed refresh is reported while the held authorization is still current', async t => {
  const f = await fixture(t, [{issuedAt: OLDER}, {issuedAt: NEWER}, {issuedAt: NEWEST, unreachable: true}]);
  await f.sync();
  const refreshed = await minuteRefresh(f, await loadOrganizationPolicy(f.policyPath));
  assert.deepEqual({fresh: refreshed.fresh, on: refreshed.policy.serverAuthorization.issuedAt}, {fresh: true, on: NEWER});
  const failed = await minuteRefresh(f, refreshed.policy);
  assert.deepEqual({fresh: failed.fresh, on: failed.policy.serverAuthorization.issuedAt}, {fresh: false, on: NEWER});
  assert.deepEqual(f.logged(), [{event: 'relay_policy_refresh_failed', workspaceId: WORKSPACE}]);
  assert.deepEqual(await f.observed(), {replay: NEWER, policy: NEWER, relayStart: 'verified'});
});

test('a failed refresh stops the running loop with a stable code once the held authorization has expired', async t => {
  const f = await fixture(t, [{issuedAt: OLDER}, {issuedAt: NEWER, unreachable: true}]);
  await f.sync();
  await f.expire(OLDER);
  const policy = await fs.readFile(f.policyPath, 'utf8'), replay = await fs.readFile(f.statePath, 'utf8');
  const stopped = await minuteRefresh(f, await loadOrganizationPolicy(f.policyPath)).then(() => null,
    (error: {stage?: string; cause?: Error}) => ({stage: error.stage, code: error.cause?.message, cause: (error.cause?.cause as Error)?.message}));
  assert.deepEqual(stopped, {stage: 'policy_verification', code: 'workspace_policy_authorization_renewal_failed',
    cause: 'fixture server unreachable'});
  assert.deepEqual(f.logged(), [{event: 'relay_policy_refresh_failed', workspaceId: WORKSPACE}]);
  assert.equal(await fs.readFile(f.policyPath, 'utf8'), policy);
  assert.equal(await fs.readFile(f.statePath, 'utf8'), replay);
});

test('control: the running loop takes its policy and evidence freshness from the minute refresh only', async () => {
  const source = (await fs.readFile(new URL('../src/index.ts', import.meta.url), 'utf8')).replaceAll('\r\n', '\n');
  const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
  const loop = ast.statements.find((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === 'relayWorkspaceLoop')!.getText(ast);
  assert.equal(loop.split('refreshRunningRelayWorkspacePolicy(').length, 2, 'the loop refreshes in one place');
  assert.match(loop, /if [(]Date[.]now[(][)] >= nextPolicyRefreshAt[)] [{]\n {8}[(][{] policy, fresh: evidencePolicyFresh [}] = await refreshRunningRelayWorkspacePolicy[(]/);
  assert.equal(loop.split('evidencePolicyFresh = true').length, 1, 'nothing else marks the evidence policy fresh');
});

test('control: a current pair starts with no extra server request', async t => {
  const f = await fixture(t, [{issuedAt: OLDER}]);
  await f.sync();
  assert.equal(await f.start(), `running on ${OLDER}`);
  assert.equal(f.sessions(), 1);
});

test('control: a signed request through the real client queue reuses the signing control its caller holds', async t => {
  // Otherwise a policy sync that holds the control would wait on its own lock until it timed out.
  const client = await AgentFabricClient.open({...await syntheticDevice(t),
    fetcher: async () => new Response(JSON.stringify({ok: true}), {status: 201})});
  await client.openSession();
  const reply = await withDeviceSigningControl({config: client.config}, async lease => {
    const response = await client.registerWorkspace({workspaceId: 'fixture'});
    await lease.assertHeld();
    return response;
  });
  assert.equal(reply.ok, true);
});

for (const [method, route, request] of [
  ['signedPost', 'skills/poll', (fabric: AgentFabricClient) => fabric.pollSkill({workspaceId: WORKSPACE, provider: 'codex', installedBundleId: null})],
  ['signedGet', 'read', (fabric: AgentFabricClient) => fabric.signedGet('/agent-fabric/read')],
] as const) {
  test(`a ${method} queued after a sync takes signing control and before it queues registration holds neither up`, async t => {
    // Background skill preparation shares the relay client. Its request must not reach the
    // front of the client queue and wait for the signing control the sync already holds.
    const stopped = deferred(), proceed = deferred(), served: string[] = [];
    const device = await syntheticDevice(t, ORGANIZATION);
    const fetcher = async (url: string | URL | Request) => {
      served.push(String(url).split('/agent-fabric/')[1]!);
      if (!String(url).endsWith('/workspaces')) return new Response(JSON.stringify({ok: true}), {status: 201});
      return new Response(JSON.stringify({ok: true, organizationId: ORGANIZATION, organizationPolicyAuthorization: f.authorization(OLDER),
        workspace: {id: WORKSPACE, status: 'active', policyRevision: 'signed-test-policy'}}), {status: 201});
    };
    const f = await fixture(t, [], {configPath: () => device.configPath, protocolStatePath: () => device.statePath,
      isIsolatedDeviceSession: () => false, VERSION: 'test',
      AgentFabricClient: {open: (input: object) => AgentFabricClient.open({...input, ...device, fetcher})}}, ['client']);
    const fabric: AgentFabricClient = await f.openClient();
    f.hooks.lock = async lockPath => {
      if (!lockPath.endsWith('.refresh.lock')) return;
      f.hooks.lock = undefined;
      stopped.resolve();
      await proceed.promise;
    };
    const sync = f.sync(fabric);
    await stopped.promise;
    const queued = request(fabric);
    proceed.resolve();
    const [first, second] = await Promise.allSettled([sync, queued]);
    assert.deepEqual({sync: outcome(first), queued: outcome(second), served},
      {sync: 'applied', queued: 'applied', served: ['sessions', 'workspaces', route]});
    assert.deepEqual(await f.observed(), {replay: OLDER, policy: OLDER, relayStart: 'verified'});
  });
}

test('control: signed requests on one client keep their order while the first is in flight', async t => {
  const arrived = deferred(), release = deferred(), served: string[] = [];
  const fabric = admitSignedRequests(await AgentFabricClient.open({...await syntheticDevice(t), fetcher: async url => {
    const route = String(url).split('/agent-fabric/')[1]!;
    served.push(route);
    if (route === 'first') {arrived.resolve(); await release.promise;}
    return new Response(JSON.stringify({ok: true}), {status: 201});
  }}));
  await fabric.openSession();
  const requests = ['first', 'second', 'third'].map(route => fabric.signedPost(`/agent-fabric/${route}`, {}));
  await arrived.promise;
  release.resolve();
  await Promise.all(requests);
  assert.deepEqual(served, ['sessions', 'first', 'second', 'third']);
});

test('a request the server refuses leaves the line open for the requests behind it and after it', async t => {
  const served: string[] = [];
  const fabric = admitSignedRequests(await AgentFabricClient.open({...await syntheticDevice(t), fetcher: async url => {
    const route = String(url).split('/agent-fabric/')[1]!;
    served.push(route);
    return route === 'refused' ? new Response(JSON.stringify({ok: false}), {status: 400})
      : new Response(JSON.stringify({ok: true}), {status: 201});
  }}));
  await fabric.openSession();
  const refused = fabric.signedPost('/agent-fabric/refused', {}), queued = fabric.signedPost('/agent-fabric/queued', {});
  await assert.rejects(refused, isDefinitiveAgentFabricRejection);
  assert.equal((await queued).ok, true);
  assert.equal((await fabric.signedPost('/agent-fabric/later', {})).ok, true);
  assert.deepEqual(served, ['sessions', 'refused', 'queued', 'later']);
});

// Platform #2066: workspace registration answers serverCapabilities.sessionSegmentUpload.
// Segments are sent only when the answer of the refresh in this same run is exactly 'available'.
const after = (seconds: number) => new Date(Date.parse(NEWEST) + seconds * 1_000).toISOString();

test('segment upload follows the answer of each transmission refresh, and only the exact value "available" allows it', async t => {
  const answers: Array<[string, Turn]> = [
    ['available', {issuedAt: after(1), capabilities: {sessionSegmentUpload: 'available'}}],
    ['no field (older HQ)', {issuedAt: after(2)}],
    ['unavailable', {issuedAt: after(3), capabilities: {sessionSegmentUpload: 'unavailable'}}],
    ['other case', {issuedAt: after(4), capabilities: {sessionSegmentUpload: 'Available'}}],
    ['boolean', {issuedAt: after(5), capabilities: {sessionSegmentUpload: true}}],
    ['bare string', {issuedAt: after(6), capabilities: 'available'}],
    ['null', {issuedAt: after(7), capabilities: null}],
    ['available again', {issuedAt: after(8), capabilities: {sessionSegmentUpload: 'available'}}],
  ];
  const f = await fixture(t, [{issuedAt: OLDER}, ...answers.map(([, turn]) => turn)]);
  await f.sync();
  const seen: Record<string, string> = {};
  for (const [name, turn] of answers) {
    seen[name] = await f.compiled.refreshWorkspacePolicyForSessionSegmentUpload!(f.policyPath, WORKSPACE, f.server).then(
      (policy: {serverAuthorization: {issuedAt: string}}) => policy.serverAuthorization.issuedAt === turn.issuedAt
        ? 'allowed on this refresh' : `allowed on ${policy.serverAuthorization.issuedAt}`,
      (error: Error) => error.message.split(':')[0]!);
  }
  assert.deepEqual(seen, {
    'available': 'allowed on this refresh', 'no field (older HQ)': 'session_segment_upload_unavailable',
    'unavailable': 'session_segment_upload_unavailable', 'other case': 'session_segment_upload_unavailable',
    'boolean': 'session_segment_upload_unavailable', 'bare string': 'session_segment_upload_unavailable',
    'null': 'session_segment_upload_unavailable', 'available again': 'allowed on this refresh',
  });
  assert.equal(f.pendingTurns(), 0, 'every check asked HQ: nothing is cached between checks');
  assert.equal((await f.observed()).policy, after(8), 'a refused check still applies the refreshed policy');
});

test('capture-segments --sync asks HQ on every run and stops before the vault when HQ says no', async t => {
  let devicePath = '', vaultsOpened = 0;
  const captured: string[] = [];
  const f = await fixture(t, [{issuedAt: OLDER},
    {issuedAt: NEWER, capabilities: {sessionSegmentUpload: 'available'}},
    {issuedAt: NEWEST, capabilities: {sessionSegmentUpload: 'unavailable'}}], {
    configPath: () => devicePath,
    selectDeviceWorkspace: (rows: unknown[]) => rows[0],
    readSessionAllowlist: async () => null,
    boundedInteger: (_value: unknown, fallback: number) => fallback,
    openBootstrapVault: async () => {vaultsOpened += 1; return {close: async () => undefined};},
    syncPendingRetentionCapsules: async () => 0,
    captureWorkspaceSessionSegments: async (input: {policy: {serverAuthorization: {issuedAt: string}}}) => {
      captured.push(input.policy.serverAuthorization.issuedAt);
      return {ok: true, mode: 'sync'};
    },
  }, ['captureSegments']);
  devicePath = resolve(dirname(f.workspace), 'device.json');
  await fs.writeFile(devicePath, JSON.stringify({organizationId: ORGANIZATION, deviceId: f.config.deviceId}));
  await f.sync();
  const run = () => f.compiled.captureSegments!(new Map<string, string | boolean>([
    ['sync', true], ['provider', 'claude'], ['workspace', f.workspace], ['policy', f.policyPath]]));
  assert.deepEqual(await run(), {ok: true, mode: 'sync'});
  assert.deepEqual(captured, [NEWER], 'segments are captured under the policy of the refresh that allowed them');
  await assert.rejects(run(), /^Error: session_segment_upload_unavailable: /);
  assert.deepEqual({captured, vaultsOpened, pendingTurns: f.pendingTurns()}, {captured: [NEWER], vaultsOpened: 1, pendingTurns: 0},
    'the second run asked HQ again and stopped before opening the vault');
});

test('each relay capture tick asks HQ after its own policy refresh, before any capture', async () => {
  const source = (await fs.readFile(new URL('../src/index.ts', import.meta.url), 'utf8')).replaceAll('\r\n', '\n');
  const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
  const loop = ast.statements.find((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === 'relayWorkspaceLoop')!.getText(ast);
  const tick = loop.slice(loop.indexOf('if (sessionCapture.enabled'), loop.indexOf("withRepositoryRelayStage('task_poll'"));
  const check = tick.indexOf('policy = await refreshWorkspacePolicyForSessionSegmentUpload(policyPath, canonicalWorkspace.workspaceId, fabric);');
  assert.ok(check > tick.indexOf('try {'), 'the check runs inside the tick, so a refusal is logged and the relay keeps running');
  assert.ok(check < tick.indexOf('captureWorkspaceSessionSegments('), 'the check runs before any segment is captured');
  assert.doesNotMatch(loop, /uploadAvailable|SESSION_SEGMENT_UPLOAD_AVAILABLE/, 'no constant or remembered answer decides upload');
});
