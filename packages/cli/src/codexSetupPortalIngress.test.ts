import assert from 'node:assert/strict';
import {mkdir, mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, posix} from 'node:path';
import {compileFunction} from 'node:vm';
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {EventEmitter} from 'node:events';
import test from 'node:test';
import ts from 'typescript';
import {commandExitCode, parseCliOptions} from './index.js';
import {canonicalize} from '@dharma-ai-labs/agent-fabric-contracts';
import {selectDeviceWorkspace, workspaceIdForDevice} from './onboardingWorkspace.js';
import * as startup from './relayAutostart.js';
import {classifyCodexSetupFailure, type CodexSetupFailureDiagnostic} from './codexSetupDiagnostic.js';

async function declaration(name: string, dependencies: Record<string, unknown>) {
  const source = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8');
  const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
  const nodes = ast.statements.filter(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
  assert.equal(nodes.length, 1);
  const output = ts.transpileModule(nodes[0]!.getText(ast), {compilerOptions: {
    target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.CommonJS}, reportDiagnostics: true});
  assert.equal(output.diagnostics?.filter(d => d.category === ts.DiagnosticCategory.Error).length, 0);
  return compileFunction(output.outputText.replaceAll('import.meta.url', '"file:///synthetic/index.js"')
    + `\nreturn ${name};`, ['exports', ...Object.keys(dependencies)])({}, ...Object.values(dependencies)) as (...args: any[]) => Promise<any>;
}

const deviceId = '55555555-5555-4555-8555-555555555555';

// Actual CLI composition; only filesystem, remote preparation and provider
// boundaries are synthetic. No enrolled client or model is used by these tests.
async function fixture(inputMode: 'stdin' | 'portal' = 'stdin', overrides: Record<string, unknown> = {}) {
  const process_ = Object.assign(new EventEmitter(), {platform: 'linux', getuid: () => 1000,
    cwd: () => '/home/synthetic/source', env: {DHARMA_HOME: '/home/synthetic/device', CODEX_HOME: '/home/synthetic/provider'},
    stdin: {synthetic: true}});
  const reference = '11111111-1111-4111-8111-111111111111';
  const prepared = {initialUserPrompt: 'EXACT_PUBLIC_ORIGINAL', initialUserPromptSha256: 'a'.repeat(64),
    promptSha256: 'b'.repeat(64), binding: {recipientEmail: 'member@example.test', repositoryRemoteUrl: 'https://github.com/example/repository.git'},
    intent: {operationId: '22222222-2222-4222-8222-222222222222', setupReference: reference,
      organizationId: 'org_fixture', recipientMembershipId: '33333333-3333-4333-8333-333333333333',
      origin: 'https://hq.example', repositoryFingerprint: 'sha256:' + 'c'.repeat(64),
      scopeDigest: 'sha256:' + 'd'.repeat(64), contractDigest: 'sha256:' + 'e'.repeat(64),
      policyRevision: 'policy-v1', expiresAt: new Date(Date.now() + 60000).toISOString()}};
  const counts = {inputs: 0, preparations: 0, accounts: 0, accountCloses: 0, hosts: 0, closes: 0, reserves: 0, resumes: 0};
  let changed = false, denyBudget = false, failClose = false, failPreparation = false, foreignConfig = false;
  let expireDuringHost = false, changeDuringHost = false;
  let systemdUnavailable = false, systemdChecks = 0;
  let unitBusStoreUnavailable = false, unitBusChecks = 0;
  let sandboxFix: string | null = null, sandboxChecks = 0;
  let changeOnAccountClose = false, harness = 'codex', sourceMatches = true;
  let revokeBeforeTurn = false, dispatched = 0;
  let cancelOnConfigRead = false, resumeSignalListeners: number[] | undefined;
  let cancelDuringFinalCurrent = false, finalCurrentArmed = false;
  let reconcile: (() => Promise<unknown>) | undefined;
  let hostDiagnostics: Readonly<CodexSetupFailureDiagnostic>[] = [];
  let hostFailure: Error | undefined;
  let secureStoreReady = true, storeChecks = 0, accountFailure: Error | undefined;
  let completion: any = {operationId: prepared.intent.operationId, setupReference: reference,
    readinessReceiptId: '44444444-4444-4444-8444-444444444444'};
  let result: any = {ok: true, stage: 'complete', sharedRepositoryReady: true}, launched: any, resumed: Map<string, any> | undefined;
  const info = {isFile: () => true, isDirectory: () => true, isSymbolicLink: () => false,
    uid: 1000, mode: 0o700, dev: 1n, ino: 2n, size: 3n, mtimeNs: 4n, ctimeNs: 5n};
  const ingress = await declaration('codexPortalSetup', {
    currentBootstrapHostScope: () => undefined,
    process: process_, normalizeHqUrl: (value: string) => new URL(value).origin,
    required: (flags: Map<string, any>, key: string) => {if (!flags.get(key)) throw new Error('missing'); return flags.get(key);},
    preflightCodexSetupSecureStore: async () => {storeChecks++; return secureStoreReady;},
    systemdUserManagerUnavailable: async () => {systemdChecks++; return systemdUnavailable;},
    systemdUserBusSecureStoreUnavailable: async () => {unitBusChecks++; return unitBusStoreUnavailable;},
    codexSetupSandboxFix: async () => {sandboxChecks++; return sandboxFix;},
    assertRelayStartupOwnership: async () => {}, assertBootstrapStartupAnchor: async () => {},
    inspectOwnedRelayAutostart: async () => {throw new Error('autostart_conflict: private-placeholder');},
    startupPreflightFailure: startup.startupPreflightFailure,
    startupPreflightCodes: Reflect.get(startup, 'startupPreflightCodes'),
    relayUpgradeSetupFix: Reflect.get(startup, 'relayUpgradeSetupFix'),
    pidProcessState: async () => 'stopped', readNamedSession: async () => null,
    setupRelayIdentityStoreFixForHost: async () => 'HOST_STORE_FIX: the relay service could not read the device key',
    readCodexSetupPublicStdin: async () => {counts.inputs++; return prepared.initialUserPrompt;},
    requestCodexSetupHostPreparation: async (input: any) => {
      counts.preparations++;
      if (inputMode === 'portal' && counts.preparations === 1) {
        assert.equal(input.initialUserPrompt, undefined);
        assert.equal(input.portalContextSha256, 'f'.repeat(64));
        assert.equal(input.portalPromptSha256, 'e'.repeat(64));
      } else assert.equal(input.initialUserPrompt, prepared.initialUserPrompt);
      if (failPreparation || revokeBeforeTurn && counts.preparations > 1) throw new Error('codex_setup_portal_preparation_unavailable'); return prepared;
    }, VERSION: 'synthetic-version', realpath: async (path: string) => path,
    dharmaHome: () => process_.env.DHARMA_HOME, fileURLToPath: () => '/synthetic/index.js',
    lstat: async () => {
      if (finalCurrentArmed) {finalCurrentArmed = false; process_.emit('SIGINT');}
      return {...info, ino: changed ? 99n : 2n};
    },
    boundedInteger: (value: any, fallback: number, min: number, max: number) => {
      const n = value === undefined ? fallback : Number(value); if (!Number.isInteger(n) || n < min || n > max) throw new Error('invalid'); return n;
    }, isAbsolute: posix.isAbsolute, resolve: posix.resolve, homedir: () => '/home/synthetic',
    preflightBootstrapWorkspaceIdentity: async () => ({fingerprint: sourceMatches ? prepared.intent.repositoryFingerprint : 'foreign'}),
    recentBootstrapSourceIdentity: () => async () => ({fingerprint: sourceMatches ? prepared.intent.repositoryFingerprint : 'foreign'}),
    readBootstrapSourceIdentityForRequalification: async () => ({fingerprint: sourceMatches ? prepared.intent.repositoryFingerprint : 'foreign'}),
    detectBootstrapProvider: async () => harness,
    openCodexSetupOwnedConnection: async () => {counts.accounts++; if (accountFailure) throw accountFailure; return {accountEmail: 'provider@example.test', close: async () => {
      counts.accountCloses++; if (changeOnAccountClose) changed = true;
    }};},
    openCodexBootstrapFromPortalCommand: async (input: any) => {
      launched = input; counts.hosts++;
      if (!await input.reserve(prepared.intent.operationId, input.maximumProviderCostCents)) throw new Error('budget');
      dispatched++;
      // The fixed portal intent window closes while the owned host runs.
      if (expireDuringHost) prepared.intent.expiresAt = new Date(Date.now() - 1000).toISOString();
      if (changeDuringHost) changed = true;
      return {threadId: 'owned_thread', turnId: 'owned_turn', settled: hostFailure ? Promise.reject(hostFailure) : Promise.resolve(), verifiedCompletion: completion,
        get diagnostics() {return [...hostDiagnostics];},
        close: async () => {counts.closes++; if (failClose) throw new Error('PRIVATE_VENDOR_FAILURE');}};
    },
    reserveCodexSetupLaunch: async (input: any) => {counts.reserves++; return !denyBudget && await input.current();},
    readDeviceConfig: async () => {
      // The startup preflight also reads this config; these cancellations follow the original host.
      if (cancelOnConfigRead && counts.hosts) process_.emit('SIGINT');
      if (cancelDuringFinalCurrent && counts.hosts) finalCurrentArmed = true;
      return {organizationId: 'org_fixture', deviceId, hqUrl: 'https://hq.example',
        setupClaimReference: foreignConfig ? 'foreign' : reference, setupClaimRepositoryFingerprint: prepared.intent.repositoryFingerprint};
    },
    UUID_PATTERN: /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
    classifyCodexSetupFailure,
    canonicalize, parseCliOptions, bootstrap: async (flags: Map<string, any>) => {
      counts.resumes++; resumed = flags;
      resumeSignalListeners = ['SIGINT', 'SIGTERM'].map(signal => process_.listenerCount(signal));
      return reconcile ? reconcile() : result;
    },
    ...overrides,
  });
  const flags = new Map<string, any>([['stdin', true], ['portal-url', 'https://hq.example'], ['organization-id', 'org_fixture'],
    ['setup-reference', reference], ['workspace', '/home/synthetic/source']]);
  if (inputMode === 'portal') {
    flags.delete('stdin'); flags.set('portal-context-sha256', 'f'.repeat(64)); flags.set('portal-prompt-sha256', 'e'.repeat(64));
    Object.assign(prepared, {promptProvenance: 'verified_portal_prompt', nativeOriginalUserPromptAttested: false});
  }
  return {ingress, flags, counts, prepared, process: process_,
    systemdUserManagerUnavailable: () => {systemdUnavailable = true;}, get systemdChecks() {return systemdChecks;},
    unitBusStoreUnavailable: () => {unitBusStoreUnavailable = true;}, get unitBusChecks() {return unitBusChecks;},
    sandboxBlocked: () => {sandboxFix = 'SANDBOX_FIX: Codex cannot start its sandbox';}, get sandboxChecks() {return sandboxChecks;},
    expireDuringHost: () => {expireDuringHost = true;}, changeDuringHost: () => {changeDuringHost = true;},
    changeRuntime: () => {changed = true;}, denyBudget: () => {denyBudget = true;}, failClose: () => {failClose = true;},
    failPreparation: () => {failPreparation = true;}, foreignConfig: () => {foreignConfig = true;}, setResult: (value: any) => {result = value;},
    changeOnAccountClose: () => {changeOnAccountClose = true;}, wrongHarness: () => {harness = 'unknown';},
    foreignSource: () => {sourceMatches = false;},
    setCompletion: (value: any) => {completion = value;},
    revokeBeforeTurn: () => {revokeBeforeTurn = true;}, get dispatched() {return dispatched;},
    cancelOnConfigRead: () => {cancelOnConfigRead = true;}, get resumeSignalListeners() {return resumeSignalListeners;},
    cancelDuringFinalCurrent: () => {cancelDuringFinalCurrent = true;},
    setReconcile: (operation: () => Promise<unknown>) => {reconcile = operation;},
    setHostDiagnostics: (value: Readonly<CodexSetupFailureDiagnostic>[]) => {hostDiagnostics = value;},
    failHost: (value: Error) => {hostFailure = value;},
    secureStoreUnavailable: () => {secureStoreReady = false;}, get storeChecks() {return storeChecks;},
    failAccount: (value: Error) => {accountFailure = value;},
    get launched() {return launched;}, get resumed() {return resumed;}};
}

test('unconfirmed original host retains its fixed failure stage without retrying enrollment', async () => {
  const f = await fixture('portal');
  const diagnostic = classifyCodexSetupFailure(new Error('agent_fabric_onboarding_named_session:',
    {cause: new Error('setup_session_receiver_timeout')}), 'bootstrap');
  f.setCompletion(undefined); f.setHostDiagnostics([diagnostic]);
  const result = await f.ingress(f.flags);
  assert.equal(result.ok, false);
  assert.equal(result.code, 'codex_setup_ingress_readiness_unconfirmed');
  assert.deepEqual(result.diagnostics, [diagnostic]);
  assert.equal(f.counts.hosts, 1); assert.equal(f.counts.resumes, 0);
  assert.equal(f.process.listenerCount('SIGINT'), 0);
  assert.equal(f.process.listenerCount('SIGTERM'), 0);
});

test('rejected owned host retains fixed diagnostics but never emits its private exception', async () => {
  const f = await fixture('portal');
  const error = new Error('PRIVATE_VENDOR_FAILURE', {cause: new Error('setup_session_accepted_unconfirmed')});
  const diagnostic = classifyCodexSetupFailure(new Error('agent_fabric_onboarding_named_session:', {cause: error}), 'bootstrap');
  f.setHostDiagnostics([diagnostic]); f.failHost(error);
  const result = await f.ingress(f.flags);
  assert.equal(result.ok, false); assert.equal(result.requiresSupportedRecovery, true);
  assert.deepEqual(result.diagnostics[0], diagnostic);
  assert.equal(result.diagnostics[1].category, 'setup_session_accepted_unconfirmed');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_VENDOR_FAILURE/);
  assert.equal(f.counts.hosts, 1); assert.equal(f.counts.resumes, 0);
});

test('owned close failure preserves diagnostics without private vendor output or a success result', async () => {
  const f = await fixture('portal');
  const diagnostic = classifyCodexSetupFailure(new Error('setup_runtime_session_unconfirmed'), 'completion');
  f.setHostDiagnostics([diagnostic]); f.failClose();
  const result = await f.ingress(f.flags);
  assert.equal(result.ok, false); assert.equal(result.code, 'codex_setup_owned_close_unconfirmed');
  assert.deepEqual(result.diagnostics[0], diagnostic);
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_VENDOR_FAILURE/);
  assert.equal(f.counts.resumes, 0);
});

test('failure diagnostics remain bounded and cannot turn an unconfirmed host into success', async () => {
  const f = await fixture('portal');
  const diagnostic = classifyCodexSetupFailure(new Error('setup_runtime_session_unconfirmed'), 'bootstrap');
  f.setHostDiagnostics(Array.from({length: 16}, () => diagnostic));
  f.failHost(new Error('PRIVATE_VENDOR_FAILURE', {cause: new Error('setup_session_scope_changed')}));
  const result = await f.ingress(f.flags);
  assert.equal(result.ok, false); assert.equal(result.diagnostics.length, 16);
  assert.equal(result.diagnostics.at(-1).category, 'setup_session_scope_changed');
  assert.doesNotMatch(JSON.stringify(result), /PRIVATE_VENDOR_FAILURE/);
  assert.equal(f.counts.resumes, 0);
});

// A disposable Node process exercises real OS signals without native clients,
// credentials, network, filesystem mutations or an actual bootstrap operation.
if (process.argv.includes('--ingress-signal-fixture')) {
  const f = await fixture();
  f.process.once = (event, listener) => {process.once(event as string, listener); return f.process;};
  f.process.removeListener = (event, listener) => {process.removeListener(event as string, listener); return f.process;};
  f.process.listenerCount = process.listenerCount.bind(process);
  f.setReconcile(async () => {
    process.stdout.write('RECONCILIATION_PENDING\n');
    await new Promise(resolve => setTimeout(resolve, 60000));
    process.stdout.write('FORBIDDEN_LATER_EFFECT\n');
    return {ok: true};
  });
  await f.ingress(f.flags);
  throw new Error('signal fixture unexpectedly continued');
}
test('portal input completes composition without stdin or native-history access and retains provenance', async () => {
  const f=await fixture('portal'); const result=await f.ingress(f.flags);
  assert.equal(result.ok,true); assert.equal(f.counts.inputs,0); assert.equal(f.counts.hosts,1);
  assert.equal(f.counts.preparations,2);
  assert.equal(result.portalIngress.promptProvenance,'verified_portal_prompt');
  assert.equal(result.portalIngress.nativeOriginalUserPromptAttested,false);
});
test('conflicting portal and stdin options fail before any provider, input or network effect', async () => {
  const f=await fixture('portal');f.flags.set('stdin',true);
  await assert.rejects(f.ingress(f.flags),/^Error: codex_setup_ingress_options_invalid$/);
  assert.equal(f.counts.inputs+f.counts.preparations+f.counts.accounts+f.counts.hosts,0);
});
test('public dry-run prepares binding but launches no provider, reserves nothing and does not enroll', async () => {
  const f = await fixture(); f.flags.set('dry-run', true); const result = await f.ingress(f.flags);
  assert.equal(result.ok, true); assert.equal(result.effects, false); assert.equal(result.enrollmentChanged, false);
  assert.deepEqual(f.counts, {inputs: 1, preparations: 1, accounts: 0, accountCloses: 0, hosts: 0, closes: 0, reserves: 0, resumes: 0});
  assert.equal(f.process.listenerCount('SIGINT'), 0); assert.equal(f.process.listenerCount('SIGTERM'), 0);
});

test('an unusable Linux secure store stops setup before public input, any portal request or provider', async () => {
  for (const mode of ['stdin', 'portal'] as const) {
    const f = await fixture(mode); f.secureStoreUnavailable();
    const result = await f.ingress(f.flags);
    assert.equal(result.ok, false); assert.equal(result.stage, 'setup_secure_store_unavailable');
    assert.equal(result.code, 'setup_secure_store_unavailable'); assert.equal(result.effects, false);
    // The relay unit uses the user manager's bus, so a private session bus would only fail the next check.
    assert.match(result.fix, /libsecret-tools/); assert.match(result.fix, /unlocked Secret Service/);
    assert.match(result.fix, /systemd user bus/); assert.match(result.fix, /loginctl enable-linger/);
    assert.doesNotMatch(result.fix, /inside a D-Bus session/);
    assert.equal(f.storeChecks, 1);
    assert.deepEqual(f.counts, {inputs: 0, preparations: 0, accounts: 0, accountCloses: 0, hosts: 0, closes: 0, reserves: 0, resumes: 0});
    assert.equal(f.process.listenerCount('SIGINT'), 0); assert.equal(f.process.listenerCount('SIGTERM'), 0);
  }
});

test('a usable Linux secure store is checked once before setup proceeds', async () => {
  const f = await fixture('portal'); const result = await f.ingress(f.flags);
  assert.equal(result.ok, true); assert.equal(f.storeChecks, 1);
});

test('an unqualified owned account connection keeps its fixed code', async () => {
  const f = await fixture('portal'); f.failAccount(new Error('codex_setup_owned_connection_unqualified'));
  const result = await f.ingress(f.flags);
  assert.equal(result.ok, false); assert.equal(result.code, 'codex_setup_owned_connection_unqualified');
  assert.equal(f.counts.hosts, 0);
});

test('an unconfinable session bus surfaces its own code and fix instead of the catch-all', async () => {
  const f = await fixture('portal'); f.failAccount(new Error('named_session_os_transport_invalid'));
  const result = await f.ingress(f.flags);
  assert.equal(result.ok, false); assert.equal(result.code, 'named_session_os_transport_invalid');
  assert.equal(result.diagnostics.at(-1).category, 'named_session_os_transport_invalid');
  assert.match(result.fix, /unix:path session bus \(DBUS_SESSION_BUS_ADDRESS=unix:path=/);
  assert.equal(f.counts.hosts, 0);
});

test('missing provider-cost value is rejected before public input or any admission', async () => {
  const f = await fixture(); f.flags.set('maximum-provider-cost-cents', true);
  await assert.rejects(f.ingress(f.flags), /codex_setup_ingress_options_invalid/);
  assert.deepEqual(f.counts, {inputs: 0, preparations: 0, accounts: 0, accountCloses: 0, hosts: 0, closes: 0, reserves: 0, resumes: 0});
});

test('cancellation after original host completion prevents grant-free reconciliation', async () => {
  const f = await fixture(); f.cancelOnConfigRead();
  const result = await f.ingress(f.flags);
  assert.equal(result.ok, false); assert.equal(f.counts.resumes, 0);
  assert.equal(f.process.listenerCount('SIGINT'), 0); assert.equal(f.process.listenerCount('SIGTERM'), 0);
});

test('cancellation during final async context validation cannot cross into reconciliation', async () => {
  const f = await fixture(); f.cancelDuringFinalCurrent();
  const result = await f.ingress(f.flags);
  assert.equal(result.ok, false); assert.equal(f.counts.resumes, 0);
  assert.equal(f.process.listenerCount('SIGINT'), 0); assert.equal(f.process.listenerCount('SIGTERM'), 0);
});

test('post-host reconciliation restores normal SIGINT and SIGTERM handling before write-capable bootstrap', async () => {
  const f = await fixture(); await f.ingress(f.flags);
  assert.equal(f.counts.resumes, 1);
  assert.deepEqual(f.resumeSignalListeners, [0, 0]);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  test(`actual ${signal} terminates pending reconciliation before a later effect`, {skip: process.platform !== 'linux', timeout: 15000}, async () => {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--ingress-signal-fixture'],
      {stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true});
    let output = '', errors = '', signalled = false, forced = false;
    const timeout = setTimeout(() => {forced = true; child.kill('SIGKILL');}, 10000);
    try {
      child.stdout.on('data', chunk => {
        output += String(chunk);
        if (!signalled && output.includes('RECONCILIATION_PENDING')) {signalled = true; child.kill(signal);}
      });
      child.stderr.on('data', chunk => {errors += String(chunk);});
      const ended = await new Promise<{code: number | null; signal: NodeJS.Signals | null}>((resolve, reject) => {
        child.once('error', reject); child.once('close', (code, endedSignal) => resolve({code, signal: endedSignal}));
      });
      assert.equal(signalled, true, errors);
      assert.equal(forced, false, 'cancellation was swallowed; owned fixture required forced cleanup');
      assert.equal(ended.signal, signal); assert.equal(ended.code, null);
      assert.doesNotMatch(output, /FORBIDDEN_LATER_EFFECT/);
    } finally {clearTimeout(timeout); if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');}
  });
}
test('changed source consent is rechecked at the turn boundary before reservation or model dispatch', async () => {
  const f = await fixture(); f.revokeBeforeTurn();
  const result = await f.ingress(f.flags);
  assert.equal(result.ok, false); assert.equal(f.counts.preparations, 2);
  assert.equal(f.counts.reserves, 0); assert.equal(f.dispatched, 0); assert.equal(f.counts.resumes, 0);
});
for (const cause of ['no-tool', 'concurrent-config', 'foreign-operation', 'foreign-reference', 'invalid-receipt'] as const) {
  test(`original host ${cause} cannot be attributed as completed by matching device config`, async () => {
    const f = await fixture();
    const proof = {operationId: f.prepared.intent.operationId, setupReference: f.prepared.intent.setupReference,
      readinessReceiptId: '44444444-4444-4444-8444-444444444444'};
    if (cause === 'foreign-operation') proof.operationId = proof.readinessReceiptId;
    if (cause === 'foreign-reference') proof.setupReference = proof.readinessReceiptId;
    if (cause === 'invalid-receipt') proof.readinessReceiptId = 'not-a-receipt';
    f.setCompletion(cause === 'no-tool' || cause === 'concurrent-config' ? undefined : proof);
    // Even an exact same-reference config written concurrently must not replace
    // proof from this owned original operation. No config mutation is replayed.
    const result = await f.ingress(f.flags);
    assert.equal(result.ok, false); assert.equal(f.counts.resumes, 0);
    assert.equal(result.code, 'codex_setup_ingress_readiness_unconfirmed');
  });
}
for (const reason of ['runtime-change', 'harness', 'repository'] as const) {
  test(`ingress requalifies ${reason} before native model dispatch`, async () => {
    const f = await fixture();
    if (reason === 'runtime-change') f.changeOnAccountClose();
    if (reason === 'harness') f.wrongHarness();
    if (reason === 'repository') f.foreignSource();
    const result = await f.ingress(f.flags);
    assert.equal(result.ok, false); assert.equal(result.code, 'codex_setup_ingress_context_unqualified');
    assert.equal(f.counts.hosts, 0); assert.equal(f.counts.reserves, 0); assert.equal(f.counts.resumes, 0);
    if (reason === 'runtime-change') assert.equal(f.counts.accountCloses, 1);
    else assert.equal(f.counts.accounts, 0);
  });
}
test('official ingress passes original prompt and independent binding into owned host, then reconciles only matching consumed setup', async () => {
  const f = await fixture(), result = await f.ingress(f.flags);
  assert.equal(result.ok, true); assert.equal(f.launched.initialUserPrompt, f.prepared.initialUserPrompt);
  assert.equal(f.launched.initialUserPromptBinding, f.prepared.binding);
  assert.equal(f.launched.expectedAccountEmail, 'provider@example.test');
  assert.notEqual(f.launched.expectedAccountEmail, f.prepared.binding.recipientEmail);
  assert.equal(f.counts.accounts, 1); assert.equal(f.counts.accountCloses, 1); assert.equal(f.counts.hosts, 1);
  assert.equal(f.counts.reserves, 1); assert.equal(f.counts.resumes, 1);
  assert.equal(f.resumed?.get('resume'), true);
  assert.equal(f.resumed?.has('setup-reference'), false); assert.equal(f.resumed?.has('grant'), false);
  assert.equal(f.resumed?.has('setup-recipient-membership-id'), false);
  assert.equal(result.portalIngress.hardInvoiceCapProven, false); assert.equal(result.portalIngress.actualUsd, null);
});
for (const reason of ['preparation', 'homes', 'budget', 'foreign-config', 'close', 'unready'] as const) {
  test(`official ingress never converts ${reason} into success or retries authority`, async () => {
    const f = await fixture();
    if (reason === 'preparation') f.failPreparation();
    if (reason === 'homes') f.process.env.DHARMA_HOME = '';
    if (reason === 'budget') f.denyBudget();
    if (reason === 'foreign-config') f.foreignConfig();
    if (reason === 'close') f.failClose();
    if (reason === 'unready') f.setResult({ok: false, stage: 'signed_package_pending'});
    const result = await f.ingress(f.flags); assert.equal(result.ok, false);
    assert.ok(f.counts.hosts <= 1); assert.ok(f.counts.resumes <= 1);
    if (reason !== 'unready') assert.equal(f.counts.resumes, 0);
    if (reason === 'preparation' || reason === 'homes') assert.equal(f.counts.accounts, 0);
    assert.equal(JSON.stringify(result).includes('PRIVATE_VENDOR_FAILURE'), false);
    assert.equal(f.process.listenerCount('SIGINT'), 0);
  });
}
for (const extra of [['--grant', 'PUBLIC_TEST_NOT_A_GRANT'], ['--maximum-provider-cost-cents']]) {
  test(`actual CLI bin refuses ${extra[0]} before stdin/network/provider`, () => {
    const result = spawnSync(process.execPath, [new URL('./bin.js', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
      'setup', 'codex', '--stdin', ...extra], {input: '', encoding: 'utf8', timeout: 15000, windowsHide: true});
    assert.equal(result.status, 2); assert.match(result.stderr, /codex_setup_ingress_options_invalid/);
    assert.equal(result.stdout, '');
  });
}
test('setup ingress exit status requires complete shared readiness, not a terminal native turn', () => {
  const argv = ['setup', 'codex', '--stdin'];
  assert.equal(commandExitCode(argv, {ok: false, stage: 'setup_host_unconfirmed'}), 1);
  assert.equal(commandExitCode(argv, {ok: true, stage: 'pending', sharedRepositoryReady: false}), 1);
  assert.equal(commandExitCode(argv, {ok: true, stage: 'complete', sharedRepositoryReady: true}), 0);
  assert.equal(commandExitCode([...argv, '--dry-run'], {ok: true, stage: 'setup_host_plan', effects: false}), 0);
});

test('trusted completion composition exposes an original receipt only after independent readiness verification', async () => {
  let callbacks: any, verified = false;
  const start = await declaration('startCodexBootstrapNativeHost', {
    resolve: posix.resolve, dharmaHome: () => '/home/synthetic/device',
    runCodexBootstrapHostScope: async (scope: any, operation: any) => operation(scope),
    openBootstrapVault: async () => ({close: async () => {}}),
    createCodexBootstrapCompletionOwner: async () => ({verify: async () => verified}),
    reportCodexSetupFailure: () => {throw new Error('unexpected fixture error');},
    startCodexSetupNativeHost: async (input: any) => {
      callbacks = input; await input.openJournal({original: true});
      return {threadId: 'original_thread', turnId: 'original_turn', settled: Promise.resolve(), close: async () => {}};
    },
  });
  const host = await start({intent: {operationId: 'original-operation', setupReference: 'original-reference'}});
  await host.settled;
  assert.equal(host.verifiedCompletion, undefined, 'turn completion must not acknowledge a setup tool');
  assert.equal(await callbacks.verifyReadiness('receipt', {operationId: 'original-operation', setupReference: 'original-reference'}, 'digest'), false);
  assert.equal(host.verifiedCompletion, undefined);
  verified = true;
  assert.equal(await callbacks.verifyReadiness('receipt', {operationId: 'original-operation', setupReference: 'original-reference'}, 'digest'), true);
  assert.deepEqual(host.verifiedCompletion, {operationId: 'original-operation', setupReference: 'original-reference', readinessReceiptId: 'receipt'});
  assert.equal(Object.isFrozen(host.verifiedCompletion), true);
  verified = false;
  await callbacks.verifyReadiness('receipt', {operationId: 'original-operation', setupReference: 'original-reference'}, 'digest');
  assert.equal(host.verifiedCompletion, undefined, 'failed revalidation must withdraw an earlier acknowledgement');
});

test('an intent that expires during setup reports its own code and fix, not a context failure', async () => {
  for (const scopeAborted of [false, true]) {
    const f = await fixture('portal'); f.expireDuringHost();
    if (scopeAborted) f.failHost(new Error('codex_setup_host_scope_unavailable'));
    const result = await f.ingress(f.flags);
    assert.equal(result.ok, false); assert.equal(result.code, 'codex_setup_intent_expired');
    assert.match(result.fix, /the setup prompt expired before setup finished; paste a fresh setup prompt and approve promptly/i);
    assert.equal(result.diagnostics.at(-1).category, 'codex_setup_intent_expired');
    assert.equal(f.counts.resumes, 0);
  }
});

test('an unexpired context failure during setup keeps its code', async () => {
  const f = await fixture('portal'); f.changeDuringHost();
  const result = await f.ingress(f.flags);
  assert.equal(result.ok, false); assert.equal(result.code, 'codex_setup_ingress_context_unqualified');
  assert.equal(result.fix, undefined); assert.equal(f.counts.resumes, 0);
});

const systemdFix = /the relay needs a systemd user manager: run `loginctl enable-linger \$USER` \(or start Codex inside a login session\) and export XDG_RUNTIME_DIR=\/run\/user\/\$\(id -u\).*restart Codex fully, including its background app-server, after enabling linger/;

test('a setup turn stopped at autostart by an absent systemd user manager reports its own code and fix', async () => {
  const f = await fixture('portal');
  const autostart = classifyCodexSetupFailure(new Error('agent_fabric_onboarding_autostart: private-placeholder',
    {cause: new Error('systemd_user_unavailable: private-placeholder', {cause: new Error('setup_systemd_user_unavailable',
      {cause: new Error('setup_runtime_startup_unconfirmed')})})}), 'bootstrap');
  f.setCompletion(undefined); f.setHostDiagnostics([autostart]);
  const result = await f.ingress(f.flags);
  assert.equal(result.ok, false); assert.equal(result.code, 'setup_systemd_user_unavailable');
  assert.match(result.fix, systemdFix);
  assert.deepEqual(result.diagnostics, [autostart]); assert.equal(f.counts.resumes, 0);
});

test('an absent systemd user manager stops Linux setup before any portal request', async () => {
  const f = await fixture('portal'); f.systemdUserManagerUnavailable();
  const result = await f.ingress(f.flags);
  assert.equal(result.ok, false); assert.equal(result.code, 'setup_systemd_user_unavailable');
  assert.equal(result.stage, 'setup_systemd_user_unavailable'); assert.equal(result.effects, false);
  assert.match(result.fix, systemdFix); assert.equal(f.systemdChecks, 1);
  assert.deepEqual(f.counts, {inputs: 0, preparations: 0, accounts: 0, accountCloses: 0, hosts: 0, closes: 0, reserves: 0, resumes: 0});
});

test('an answering systemd user manager is checked once before setup proceeds', async () => {
  const f = await fixture('portal'); const result = await f.ingress(f.flags);
  assert.equal(result.ok, true); assert.equal(f.systemdChecks, 1);
});

test('a secure store the relay unit cannot reach on the systemd user bus stops setup before any portal request', async () => {
  const f = await fixture('portal'); f.unitBusStoreUnavailable();
  const result = await f.ingress(f.flags);
  assert.equal(result.ok, false); assert.equal(result.code, 'setup_secure_store_unavailable');
  assert.equal(result.stage, 'setup_secure_store_unavailable'); assert.equal(result.effects, false);
  assert.match(result.fix, /unlocked Secret Service keyring on the systemd user bus/);
  assert.equal(f.unitBusChecks, 1);
  assert.deepEqual(f.counts, {inputs: 0, preparations: 0, accounts: 0, accountCloses: 0, hosts: 0, closes: 0, reserves: 0, resumes: 0});
  const healthy = await fixture('portal'); assert.equal((await healthy.ingress(healthy.flags)).ok, true);
  assert.equal(healthy.unitBusChecks, 1);
});

test('a host that blocks the Codex sandbox stops setup before any portal request', async () => {
  const f = await fixture('portal'); f.sandboxBlocked();
  const result = await f.ingress(f.flags);
  assert.deepEqual(result, {ok: false, stage: 'setup_codex_sandbox_unavailable', code: 'setup_codex_sandbox_unavailable',
    effects: false, fix: 'SANDBOX_FIX: Codex cannot start its sandbox'});
  assert.equal(f.sandboxChecks, 1);
  assert.deepEqual(f.counts, {inputs: 0, preparations: 0, accounts: 0, accountCloses: 0, hosts: 0, closes: 0, reserves: 0, resumes: 0});
  assert.equal(f.process.listenerCount('SIGINT'), 0); assert.equal(f.process.listenerCount('SIGTERM'), 0);
  const healthy = await fixture('portal'); assert.equal((await healthy.ingress(healthy.flags)).ok, true);
  assert.equal(healthy.sandboxChecks, 1);
});

test('a relay that cannot read the device key after approval reports its own code and fix', async () => {
  const f = await fixture('portal');
  const relay = classifyCodexSetupFailure(new Error('agent_fabric_onboarding_relay_start: private-placeholder',
    {cause: new Error('private-placeholder', {cause: new Error('setup_relay_identity_store_unavailable')})}), 'bootstrap');
  f.setCompletion(undefined); f.setHostDiagnostics([relay]);
  const result = await f.ingress(f.flags);
  assert.equal(result.ok, false); assert.equal(result.code, 'setup_relay_identity_store_unavailable');
  assert.equal(result.fix, 'HOST_STORE_FIX: the relay service could not read the device key', 'the fix follows the host store');
  assert.deepEqual(result.diagnostics, [relay]); assert.equal(f.counts.resumes, 0);
});

test('an approval that expired before the setup reference did reports its own code and fix', async () => {
  const f = await fixture('portal');
  const claim = classifyCodexSetupFailure(new Error('setup_claim_failed', {cause: new Error('setup_approval_expired')}), 'bootstrap');
  f.setCompletion(undefined); f.setHostDiagnostics([claim]);
  const result = await f.ingress(f.flags);
  assert.equal(result.ok, false); assert.equal(result.code, 'setup_approval_expired');
  assert.match(result.fix, /not approved in the browser within 15 minutes.*paste a fresh setup prompt/i);
  assert.deepEqual(result.diagnostics, [claim]); assert.equal(f.counts.resumes, 0);
});

test('on WSL an absent systemd user manager names the wsl.conf fix, not lingering', async () => {
  for (const stage of ['preflight', 'autostart'] as const) {
    const f = await fixture('portal');
    (f.process.env as Record<string, string>).WSL_DISTRO_NAME = 'Ubuntu';
    if (stage === 'preflight') f.systemdUserManagerUnavailable();
    else {
      f.setCompletion(undefined);
      f.setHostDiagnostics([classifyCodexSetupFailure(new Error('agent_fabric_onboarding_autostart: private-placeholder',
        {cause: new Error('setup_systemd_user_unavailable')}), 'bootstrap')]);
    }
    const result = await f.ingress(f.flags);
    assert.equal(result.code, 'setup_systemd_user_unavailable');
    assert.match(result.fix, /\[boot\] systemd=true/); assert.match(result.fix, /\/etc\/wsl\.conf/);
    assert.match(result.fix, /wsl --terminate|restart the distribution/i); assert.doesNotMatch(result.fix, /enable-linger/);
  }
});

test('a dry run keeps the secure-store check and skips only the new host checks', async () => {
  const f = await fixture(); f.flags.set('dry-run', true);
  f.systemdUserManagerUnavailable(); f.unitBusStoreUnavailable(); f.sandboxBlocked();
  const result = await f.ingress(f.flags);
  assert.equal(result.ok, true); assert.equal(result.stage, 'setup_host_plan');
  assert.equal(f.storeChecks, 1); assert.equal(f.systemdChecks, 0); assert.equal(f.unitBusChecks, 0);
  assert.equal(f.sandboxChecks, 0);
  const locked = await fixture(); locked.flags.set('dry-run', true); locked.secureStoreUnavailable();
  const stopped = await locked.ingress(locked.flags);
  assert.equal(stopped.ok, false); assert.equal(stopped.code, 'setup_secure_store_unavailable');
  assert.equal(locked.storeChecks, 1); assert.equal(locked.counts.preparations, 0);
});

const untouched = {inputs: 0, preparations: 0, accounts: 0, accountCloses: 0, hosts: 0, closes: 0, reserves: 0, resumes: 0};

// The real startup checks over a real owned registration in a temporary user home; only systemctl is synthetic.
async function relayDevice(t: {after(fn: () => Promise<void>): void}, input: {
  installed?: string; managerAnswers?: boolean; registered?: boolean} = {}) {
  const root = await mkdtemp(join(tmpdir(), 'dharma-setup-relay-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const workspace = "/fixtures/owned repo's checkout", policy = `${workspace}/.dharma/approved-policy.json`;
  let answers = true;
  const host = {platform: 'linux' as const, home: join(root, 'device'), userHome: root, wslHost: {context: async () => null},
    run: async (_file: string, args: string[]) => {
      if (!answers) throw new Error('Failed to connect to bus: No medium found');
      return {stdout: args.includes('is-enabled') ? 'enabled\n' : ''};
    }};
  if (input.installed) {
    await startup.enableRelayAutostart({...host, workspace, launcher: `${workspace}/.dharma/bin/dharma`, policy,
      version: input.installed, codexHome: '/home/synthetic/recorded-provider'});
  }
  answers = input.managerAnswers ?? true;
  const real = <T extends {home: string}>(options: T) => {
    assert.equal(options.home, '/home/synthetic/device'); return {...options, ...host};
  };
  const row = {workspaceId: workspaceIdForDevice({organizationId: 'org_fixture', deviceId, path: workspace}),
    organizationId: 'org_fixture', path: workspace, routeHash: 'route', repositoryRemoteHash: 'remote'};
  const VERSION = '0.2.252';
  const inspectOwnedRelayAutostart = (options: {home: string}, inspection?: {allowLegacy?: boolean}) =>
    startup.inspectOwnedRelayAutostart(real(options), inspection);
  const assertBootstrapStartupAnchor = await declaration('assertBootstrapStartupAnchor', {VERSION, resolve: posix.resolve,
    dharmaHome: () => '/home/synthetic/device', selectDeviceWorkspace, inspectOwnedRelayAutostart,
    relayAutostartStatus: (options: {home: string}) => startup.relayAutostartStatus(real(options)),
    readDeviceConfig: async () => ({organizationId: 'org_fixture', deviceId}),
    registry: async () => input.registered === false ? [] : [row],
    loadOrganizationPolicy: async () => ({serverAuthorization: {workspaceId: row.workspaceId}}),
    loadVerifiedWorkspacePolicy: async () => ({})});
  // Reads the temporary home; the text names the synthetic one.
  const relayUpgradeSetupFix = async (anchor: unknown, options: {home: string}) => {
    const text = await (Reflect.get(startup, 'relayUpgradeSetupFix') as (...input: unknown[]) => unknown)(anchor, {...options, home: host.home});
    return typeof text === 'string' ? text.replaceAll(host.home, options.home) : text;
  };
  return {home: host.home, receipt: join(host.home, 'relay', 'autostart.json'), dependencies: {VERSION, inspectOwnedRelayAutostart,
    relayUpgradeSetupFix,
    assertBootstrapStartupAnchor, assertRelayStartupOwnership: (options: {home: string; version: string}) =>
      startup.assertRelayStartupOwnership(real(options))}};
}

const upgradeFix = "This device's background relay runs CLI 0.2.251 and this setup needs CLI 0.2.252."
  + ' Let any task the relay is running finish, then run this command:'
  + " DHARMA_HOME='/home/synthetic/device' npm exec --yes --umask=077 -- @dharma-ai-labs/agent-fabric@0.2.252 relay stop"
  + " && DHARMA_HOME='/home/synthetic/device' CODEX_HOME='/home/synthetic/recorded-provider'"
  + ' npm exec --yes --umask=077 -- @dharma-ai-labs/agent-fabric@0.2.252'
  + " relay upgrade --workspace '/fixtures/owned repo'\\''s checkout' --apply"
  + ' When it reports "state": "completed", paste a fresh setup prompt.'
  + ' For any other result, run systemctl --user start dharma-agent-fabric.service to start the relay again,'
  + ' then resolve the reported error before you run setup again.';

const sessionId = '66666666-6666-4666-8666-666666666666';
const liveSession = {pidProcessState: async () => 'running',
  readNamedSession: async (_home: string, name: string) => ({name, enabled: true, identity: {workspaceId: sessionId}})};
const launcher = "DHARMA_HOME='/home/synthetic/device' CODEX_HOME='/home/synthetic/recorded-provider'"
  + " '/fixtures/owned repo'\\''s checkout/.dharma/bin/dharma'";

test('a live named session is stopped before the relay and started again after the upgrade', async t => {
  const relay = await relayDevice(t, {installed: '0.2.251'});
  await mkdir(join(relay.home, 'sessions', 'reviewer'), {recursive: true});
  const f = await fixture('portal', {...relay.dependencies, ...liveSession}), result = await f.ingress(f.flags);
  assert.deepEqual(f.counts, untouched);
  assert.equal(result.fix, upgradeFix
    .replace('Let any task the relay is running finish', 'Let any task the relay and its named sessions are running finish')
    .replace('run this command: ', `run this command: ${launcher} sessions stop --name reviewer --workspace-id '${sessionId}' --apply && `)
    .replace('"completed", paste', `"completed", run this command to start the named sessions again: ${launcher} sessions start --name reviewer`
      + ` --workspace-id '${sessionId}' --apply Then paste`)
    .replace('start the relay again,', 'start the relay again, start the named sessions with the same command,'));
});

test('an unfinished relay upgrade is given its rollback command from the release that recorded it', async t => {
  for (const state of ['prepared', 'installed', 'rollback_failed']) {
    const relay = await relayDevice(t, {installed: '0.2.251'}), f = await fixture('portal', relay.dependencies);
    await writeFile(join(relay.home, 'relay', 'runtime-upgrade.json'),
      JSON.stringify({state, version: '0.2.250', workspace: "/fixtures/owned repo's checkout"}));
    const result = await f.ingress(f.flags);
    assert.deepEqual(f.counts, untouched);
    assert.equal(result.fix, "This device's background relay runs CLI 0.2.251 and this setup needs CLI 0.2.252."
      + ' An earlier relay upgrade to CLI 0.2.250 did not finish.'
      + ' Let any task the relay is running finish, then run this command:'
      + " DHARMA_HOME='/home/synthetic/device' npm exec --yes --umask=077 -- @dharma-ai-labs/agent-fabric@0.2.250"
      + " relay upgrade --workspace '/fixtures/owned repo'\\''s checkout' --rollback --apply"
      + ' When it reports "state": "rolled_back", paste a fresh setup prompt.'
      + ' For any other result, run systemctl --user start dharma-agent-fabric.service to start the relay again,'
      + ' then resolve the reported error before you run setup again.');
  }
});

test('a finished upgrade record keeps the command; a state the upgrade would refuse gets no command', async t => {
  const workspace = "/fixtures/owned repo's checkout";
  const cases: [string, unknown, Record<string, unknown>, boolean][] = [
    ['completed record', {state: 'completed', version: '0.2.251', workspace}, {}, true],
    ['rolled back record', {state: 'rolled_back', version: '0.2.251', workspace}, {}, true],
    ['foreign record', {state: 'completed', version: '0.2.251', workspace: '/fixtures/other'}, {}, false],
    ['unknown record', {state: 'private-placeholder', version: '0.2.251', workspace}, {}, false],
    ['unsafe version', {state: 'prepared', version: '0.2.251; private-placeholder', workspace}, {}, false],
    ['unknown session process', undefined, {...liveSession, pidProcessState: async () => 'unknown'}, false],
    ['unregistered session', undefined, {...liveSession, readNamedSession: async () => null}, false],
    ['fenced session', undefined, {...liveSession, readNamedSession: async () => ({name: 'reviewer', enabled: false,
      maintenanceFence: {fenceId: sessionId, generation: sessionId}, identity: {workspaceId: sessionId}})}, false]];
  for (const [name, record, sessions, command] of cases) {
    const relay = await relayDevice(t, {installed: '0.2.251'}), f = await fixture('portal', {...relay.dependencies, ...sessions});
    if (record) await writeFile(join(relay.home, 'relay', 'runtime-upgrade.json'), JSON.stringify(record));
    else await mkdir(join(relay.home, 'sessions', 'reviewer'), {recursive: true});
    const result = await f.ingress(f.flags);
    assert.deepEqual(f.counts, untouched, name); assert.equal(result.code, 'relay_runtime_upgrade_required', name);
    if (command) assert.equal(result.fix, upgradeFix, name);
    else {
      assert.match(result.fix, /supported same-device update flow/, name);
      assert.doesNotMatch(result.fix, /npm exec|systemctl|private-placeholder/, name);
    }
  }
});

test('a WSL host failure after the claim is not reported as a startup refusal', async () => {
  const f = await fixture('portal');
  const late = classifyCodexSetupFailure(new Error('agent_fabric_onboarding_autostart: private-placeholder',
    {cause: new Error('wsl_host_startup_unavailable')}), 'bootstrap');
  f.setCompletion(undefined); f.setHostDiagnostics([late]);
  const result = await f.ingress(f.flags);
  assert.equal(late.stage, 'autostart'); assert.equal(result.code, 'codex_setup_ingress_readiness_unconfirmed');
  assert.equal(result.fix, undefined); assert.doesNotMatch(JSON.stringify(result), /has not redeemed authority/);
});

test('an older registered relay stops setup with the exact upgrade command before any portal request', async t => {
  for (const mode of ['stdin', 'portal'] as const) {
    const relay = await relayDevice(t, {installed: '0.2.251'}), before = await readFile(relay.receipt, 'utf8');
    const f = await fixture(mode, relay.dependencies);
    const result = await f.ingress(f.flags);
    assert.deepEqual(f.counts, untouched); assert.equal(f.dispatched, 0);
    assert.deepEqual(result, {ok: false, stage: 'startup_preflight', code: 'relay_runtime_upgrade_required',
      effects: false, fix: upgradeFix});
    assert.equal(await readFile(relay.receipt, 'utf8'), before, 'the preflight changes no registration');
    assert.equal(f.process.listenerCount('SIGINT'), 0); assert.equal(f.process.listenerCount('SIGTERM'), 0);
  }
});

test('a newer registered relay is not given an upgrade command that would refuse', async t => {
  const relay = await relayDevice(t, {installed: '0.2.253'}), f = await fixture('portal', relay.dependencies);
  const result = await f.ingress(f.flags);
  assert.deepEqual(f.counts, untouched);
  assert.equal(result.stage, 'startup_preflight'); assert.equal(result.code, 'relay_runtime_upgrade_required');
  assert.match(result.fix, /runs CLI 0\.2\.253, which is newer than this setup's CLI 0\.2\.252/);
  assert.match(result.fix, /paste a fresh setup prompt/); assert.doesNotMatch(result.fix, /npm exec/);
});

test('an older relay the upgrade would refuse reports that cause, not the upgrade command', async t => {
  const relay = await relayDevice(t, {installed: '0.2.251', registered: false}), f = await fixture('portal', relay.dependencies);
  const result = await f.ingress(f.flags);
  assert.deepEqual(f.counts, untouched);
  assert.equal(result.stage, 'startup_preflight'); assert.equal(result.code, 'relay_workspace_conflict');
  assert.equal(result.effects, false); assert.match(result.fix, /startup anchor does not match this device/);
  assert.doesNotMatch(JSON.stringify(result), /npm exec|\/fixtures/);
});

test('a container relay keeps the fixed upgrade message because its image owns the runtime', async () => {
  const f = await fixture('portal', {inspectOwnedRelayAutostart: async () => ({backend: 'container-entrypoint', version: '0.2.251'}),
    assertRelayStartupOwnership: async () => {throw new Error('relay_runtime_upgrade_required: private-placeholder');}});
  const result = await f.ingress(f.flags);
  assert.deepEqual(f.counts, untouched); assert.equal(result.code, 'relay_runtime_upgrade_required');
  assert.match(result.fix, /supported same-device update flow/); assert.doesNotMatch(result.fix, /npm exec|private-placeholder/);
});

test('no relay, a matching version, an unfinished registration and a dry run proceed as before', async t => {
  for (const [name, input] of [['no relay', {}], ['matching version', {installed: '0.2.252'}],
    ['unfinished registration', {installed: '0.2.251', managerAnswers: false}]] as const) {
    const relay = await relayDevice(t, input), f = await fixture('portal', relay.dependencies);
    const result = await f.ingress(f.flags);
    assert.equal(result.ok, true, name); assert.equal(f.counts.hosts, 1, name); assert.equal(f.counts.reserves, 1, name);
    if (name === 'unfinished registration') await assert.rejects(readFile(relay.receipt), {code: 'ENOENT'});
  }
  const planned = await fixture('stdin', (await relayDevice(t, {installed: '0.2.251'})).dependencies);
  planned.flags.set('dry-run', true);
  assert.equal((await planned.ingress(planned.flags)).stage, 'setup_host_plan');
});

test('a device enrolled to another organization keeps its own connection check', async t => {
  const relay = await relayDevice(t, {installed: '0.2.251'});
  const f = await fixture('portal', {...relay.dependencies,
    readDeviceConfig: async () => ({organizationId: 'org_other', deviceId, hqUrl: 'https://hq.example'})});
  const result = await f.ingress(f.flags);
  assert.equal(f.counts.hosts, 1); assert.equal(result.stage, 'setup_host_unconfirmed');
});

test('a startup refusal inside the owned session reaches the outer result with its own code and fix', async t => {
  const relay = await relayDevice(t, {installed: '0.2.251'});
  for (const [code, fix] of [['autostart_conflict', /startup entry owned by another installation/],
    ['relay_runtime_upgrade_required', /relay upgrade --workspace .* --apply/],
    ['relay_workspace_conflict', /startup anchor does not match this device/],
    ['wsl_host_startup_unavailable', /WSL host startup owner/],
    ['startup_preflight_unavailable', /Startup ownership could not be verified/]] as const) {
    // The registration changed after the preflight, so only the owned session saw the refusal.
    const f = await fixture('portal', {VERSION: '0.2.252', inspectOwnedRelayAutostart: relay.dependencies.inspectOwnedRelayAutostart});
    const refused = classifyCodexSetupFailure(new Error(`startup_preflight:${code}`), 'completion');
    f.setCompletion(undefined); f.setHostDiagnostics([refused]);
    const result = await f.ingress(f.flags);
    assert.equal(result.ok, false); assert.equal(result.stage, 'setup_host_unconfirmed'); assert.equal(result.code, code);
    assert.match(result.fix, fix); assert.match(result.fix, /paste a fresh setup prompt\./);
    assert.deepEqual(result.diagnostics, [refused]); assert.equal(refused.category, code);
    assert.equal(f.counts.resumes, 0);
  }
});
