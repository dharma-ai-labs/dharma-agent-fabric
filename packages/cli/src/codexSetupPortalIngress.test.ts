import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {posix} from 'node:path';
import {compileFunction} from 'node:vm';
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {EventEmitter} from 'node:events';
import test from 'node:test';
import ts from 'typescript';
import {commandExitCode, parseCliOptions} from './index.js';
import {canonicalize} from '@dharma-ai-labs/agent-fabric-contracts';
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

// Actual CLI composition; only filesystem, remote preparation and provider
// boundaries are synthetic. No enrolled client or model is used by these tests.
async function fixture(inputMode: 'stdin' | 'portal' = 'stdin') {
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
      if (cancelOnConfigRead) process_.emit('SIGINT');
      if (cancelDuringFinalCurrent) finalCurrentArmed = true;
      return {organizationId: 'org_fixture', hqUrl: 'https://hq.example',
        setupClaimReference: foreignConfig ? 'foreign' : reference, setupClaimRepositoryFingerprint: prepared.intent.repositoryFingerprint};
    },
    UUID_PATTERN: /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
    classifyCodexSetupFailure,
    canonicalize, parseCliOptions, bootstrap: async (flags: Map<string, any>) => {
      counts.resumes++; resumed = flags;
      resumeSignalListeners = ['SIGINT', 'SIGTERM'].map(signal => process_.listenerCount(signal));
      return reconcile ? reconcile() : result;
    },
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
  f.systemdUserManagerUnavailable(); f.unitBusStoreUnavailable();
  const result = await f.ingress(f.flags);
  assert.equal(result.ok, true); assert.equal(result.stage, 'setup_host_plan');
  assert.equal(f.storeChecks, 1); assert.equal(f.systemdChecks, 0); assert.equal(f.unitBusChecks, 0);
  const locked = await fixture(); locked.flags.set('dry-run', true); locked.secureStoreUnavailable();
  const stopped = await locked.ingress(locked.flags);
  assert.equal(stopped.ok, false); assert.equal(stopped.code, 'setup_secure_store_unavailable');
  assert.equal(locked.storeChecks, 1); assert.equal(locked.counts.preparations, 0);
});
