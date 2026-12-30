import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {runInNewContext} from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import {canonicalize} from '@dharma-ai-labs/agent-fabric-contracts';
import {generateKeyPairSync, sign, randomUUID} from 'node:crypto';
import {verifyServerAuthorizedPolicy} from '@dharma-ai-labs/agent-fabric-policy';
import {AgentFabricClient, parseDeviceConfig, readDeviceConnectionPreference, saveDeviceConnectionPreference, loadOrCreateDeviceIdentity, saveDeviceEnrollmentAnchor, assertDeviceEnrollmentAnchorAbsent, loadDeviceEnrollmentAnchor, installTrustedServerSigningKeyset, type DeviceConfig, type SecureSecretStore} from '@dharma-ai-labs/agent-fabric-relay-client';
import {isIsolatedDeviceSession, runInIsolatedDeviceSession} from './connectionSessionScope.js';
import {admitSignedRequests} from './signedRequestAdmission.js';
import {assertConnectionScope, assertInstallationContinuity, assertUnenrolledHome, assertReauthenticationSigningTrust, connectionPreference, resumeDeviceConnection} from './deviceConnection.js';
import {automaticBootstrapResume} from './deviceConnection.js';
import {bootstrapGrantMode} from './privateGrantInput.js';
import {selectDeviceWorkspace, workspaceIdForDevice} from './onboardingWorkspace.js';

// Execute the actual CLI caller. Only browser, network and OS-keychain effects
// are replaced; configuration reads/writes use real isolated filesystem state.
async function caller(name: string, deps: Record<string, unknown>, file = 'index.ts') {
  const source = await readFile(new URL(`../src/${file}`, import.meta.url), 'utf8');
  const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
  const declaration = ast.statements.find(n => ts.isFunctionDeclaration(n) && n.name?.text === name);
  assert.ok(declaration);
  const compiled = ts.transpileModule(declaration.getText(ast).replace(/^export\s+/, ''), {
    compilerOptions: {target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.None}, reportDiagnostics: true,
  });
  assert.equal(compiled.diagnostics?.filter(d => d.category === ts.DiagnosticCategory.Error).length, 0);
  return runInNewContext(`${compiled.outputText}\n${name}`, deps, {timeout: 1000}) as
    (...args: unknown[]) => Promise<Record<string, unknown> | null>;
}

async function fixture(t: {after(fn: () => Promise<void>): void}) {
  const home = await mkdtemp(join(tmpdir(), 'dharma-resume-login-'));
  t.after(() => rm(home, {recursive: true, force: true}));
  const configPath = join(home, 'device.json');
  const config = {schema: 'dharma.device-config/v1', hqUrl: 'https://hq.example',
    organizationId: 'org_fixture', deviceId: '22222222-2222-4222-8222-222222222222', installationId: '11111111-1111-4111-8111-111111111111',
    deviceName: 'synthetic device', platform: 'linux', publicKeyEd25519: 'A'.repeat(43),
    serverPublicKeyEd25519: 'B'.repeat(43), relayUrl: 'wss://relay.example',
    enrolledAt: '2026-10-01T00:00:00.000Z', connectionMode: 'resume'};
  await writeFile(configPath, JSON.stringify(config), {mode: 0o600});
  const installationPath = join(home, 'installation.json');
  await writeFile(installationPath, JSON.stringify({schema: 'dharma.installation-identity/v1', installationId: config.installationId}));
  const effects: string[] = [];
  const deps: Record<string, unknown> = {
    readFile, writeFile, resolve, mkdir: async () => {}, rm: async () => {}, randomUUID, AbortSignal, fetch, setTimeout, URL, Buffer,
    isIsolatedDeviceSession, runInIsolatedDeviceSession, saveDeviceConnectionPreference, admitSignedRequests,
    configPath: () => configPath, pendingEnrollmentPath: () => join(home, 'pending.json'),
    workspaceRegistryPath: () => join(home, 'workspaces.json'), dharmaHome: () => home,
    // No workspace in these fixtures has a recorded connect provider selection.
    connectedProviderScope: async () => null,
    currentBootstrapHostScope: () => undefined,
    installationIdentityPath: () => installationPath, protocolStatePath: () => join(home, 'state.json'),
    connectionPreference, assertConnectionScope, assertInstallationContinuity, assertUnenrolledHome, assertReauthenticationSigningTrust, canonicalize,
    VERSION: '0.1.synthetic',
    resumeDeviceConnection: (input: Parameters<typeof resumeDeviceConnection>[0]) => resumeDeviceConnection({...input,
      openClient: async () => {
        const saved = parseDeviceConfig(await readFile(configPath, 'utf8'));
        return {config: saved, openSession: async () => ({ok: true, organizationId: saved.organizationId,
          relayUrl: saved.relayUrl, serverPublicKeyEd25519: saved.serverPublicKeyEd25519,
          deviceAuthority: {schema: 'dharma.device-admission/v1', deviceId: saved.deviceId,
            ownerMembershipId: '44444444-4444-4444-8444-444444444444', deviceStatus: 'active', memberStatus: 'active'}})};
      }}),
    acquirePidLock: async () => async () => {},
    assertDeviceEnrollmentAnchorAbsent: async () => {},
    normalizeHqUrl: (url: string) => url.replace(/\/$/, ''),
    portalUrl: () => config.hqUrl,
    required: (flags: Map<string, unknown>, key: string) => {
      const value = flags.get(key); if (!value) throw Error(`missing ${key}`); return value;
    },
    platform: async () => 'linux', loadOrCreateInstallationId: async () => config.installationId,
    loadOrCreateDeviceIdentity: async () => {effects.push('key-create-path'); return {publicKeyEd25519: config.publicKeyEd25519};},
    beginEnrollment: async () => {effects.push('enrollment'); return {deviceCode: 'synthetic', verificationUri: 'https://hq.example/approve', browserCode: 'synthetic', expiresInSeconds: 60};},
    openVerificationUri: async () => {effects.push('browser'); return true;},
    pollEnrollment: async () => ({status: 'approved', deviceId: '33333333-3333-4333-8333-333333333333', relayUrl: config.relayUrl, serverPublicKeyEd25519: config.serverPublicKeyEd25519}),
    saveDeviceConfig: async (_path: string, value: unknown) => writeFile(configPath, JSON.stringify(value)),
    saveDeviceEnrollmentAnchor: async () => {effects.push('anchor-write');},
    process: {env: {}, stderr: {write: () => {}}},
  };
  // Execute the real read helper with only filesystem read failures injectable.
  deps.readExistingDeviceConfig = async (path: string) => (await caller('readExistingDeviceConfig',
    {readFile: deps.readFile, parseDeviceConfig, readDeviceConnectionPreference}, 'deviceConnection.ts'))(path);
  deps.readDeviceConfig = async () => (await caller('readDeviceConfig', deps))();
  deps.reauthenticateExistingDevice = await caller('reauthenticateExistingDevice', deps);
  return {home, configPath, config, effects, deps};
}

test('ordinary opted-in login resumes the original identity without enrollment, keys or browser', async t => {
  const f = await fixture(t);
  const login = await caller('login', f.deps);
  const result = await login(new Map([['organization-id', f.config.organizationId]]));
  assert.equal(result?.status, 'resumed');
  assert.equal(result?.deviceId, f.config.deviceId);
  assert.equal(f.effects.includes('enrollment'), false);
  assert.equal(f.effects.includes('key-create-path'), false);
  assert.equal(f.effects.includes('browser'), false);
  assert.equal((JSON.parse(await readFile(f.configPath, 'utf8')) as {deviceId: string}).deviceId, f.config.deviceId);
});

test('corrupt existing config is a recovery failure instead of an absent installation', async t => {
  const f = await fixture(t);
  await writeFile(f.configPath, '{broken');
  const read = await caller('readDeviceConfig', f.deps);
  await assert.rejects(read(), /connection_config_corrupt/);
  assert.equal(await readFile(f.configPath, 'utf8'), '{broken');
});

test('an unreadable existing config cannot become first enrollment', async t => {
  const f = await fixture(t);
  f.deps.readFile = async () => {throw Object.assign(Error('synthetic denied'), {code: 'EACCES'});};
  const read = await caller('readDeviceConfig', f.deps);
  await assert.rejects(read(), /connection_config_unreadable/);
});

test('a foreign organization cannot silently re-enroll an opted-in installation', async t => {
  const f = await fixture(t);
  const login = await caller('login', f.deps);
  await assert.rejects(login(new Map([['organization-id', 'org_other']])), /connection_scope_mismatch/);
  assert.deepEqual(f.effects, []);
});

test('manual mode requires explicit resume or opt-in and never replaces the device', async t => {
  const f = await fixture(t);
  await writeFile(f.configPath, JSON.stringify({...f.config, connectionMode: 'manual'}));
  const login = await caller('login', f.deps);
  await assert.rejects(login(new Map()), /connection_resume_opt_in_required/);
  assert.deepEqual(f.effects, []);
});

test('returning dry-run has no enrollment, browser, key or configuration effects', async t => {
  const f = await fixture(t);
  const before = await readFile(f.configPath, 'utf8');
  const login = await caller('login', f.deps);
  const result = await login(new Map<string, string | boolean>([['dry-run', true], ['organization-id', f.config.organizationId]]));
  assert.equal(result?.status, 'plan');
  assert.deepEqual(f.effects, []);
  assert.equal(await readFile(f.configPath, 'utf8'), before);
});

test('ordinary opted-in bootstrap selects resume before demanding a new grant', async t => {
  const f = await fixture(t);
  f.deps.automaticBootstrapResume = automaticBootstrapResume;
  f.deps.bootstrapGrantMode = bootstrapGrantMode;
  f.deps.realpath = async () => {throw Error('reached_existing_scope_preflight');};
  const bootstrap = await caller('bootstrap', f.deps);
  const result = await bootstrap(new Map<string, string | boolean>([['organization-id', f.config.organizationId], ['complete', true]]));
  assert.equal(result?.stage, 'repository_selection');
  assert.equal(result?.message, 'Selected repository could not be verified; the grant was not redeemed.');
  assert.deepEqual(f.effects, []);
});

test('explicit opt-in and opt-out preserve the enrolled authority fields', async t => {
  const f = await fixture(t);
  await writeFile(f.configPath, JSON.stringify({...f.config, connectionMode: 'manual'}));
  const login = await caller('login', f.deps);
  const enabled = await login(new Map([['unattended', true]]));
  assert.equal(enabled?.status, 'resumed');
  assert.equal(enabled?.connectionMode, 'resume');
  const disabled = await login(new Map([['no-unattended', true]]));
  assert.equal(disabled?.connectionMode, 'manual');
  assert.equal(disabled?.connected, false);
  assert.deepEqual(JSON.parse(await readFile(f.configPath, 'utf8')), {...f.config, connectionMode: 'manual'});
  assert.deepEqual(f.effects, []);
});

test('two first-login callers serialize enrollment and the second reuses its approved result', async t => {
  const f = await fixture(t);
  await rm(f.configPath);
  await rm(join(f.home, 'installation.json'));
  f.deps.rm = rm;
  f.deps.loadOrCreateInstallationId = async () => {
    await writeFile(join(f.home, 'installation.json'), JSON.stringify({schema: 'dharma.installation-identity/v1', installationId: f.config.installationId}));
    return f.config.installationId;
  };
  const locks = new Map<string, Promise<void>>();
  f.deps.acquirePidLock = async (path: string) => {
    let release!: () => void;
    const next = new Promise<void>(resolve => {release = resolve;});
    const previous = locks.get(path) ?? Promise.resolve();
    locks.set(path, previous.then(() => next));
    await previous;
    return async () => release();
  };
  const login = await caller('login', f.deps);
  const flags = new Map<string, string | boolean>([['organization-id', f.config.organizationId], ['unattended', true], ['no-browser', true]]);
  const results = await Promise.all([login(flags), login(flags)]);
  assert.equal(f.effects.filter(effect => effect === 'enrollment').length, 1);
  assert.equal(f.effects.filter(effect => effect === 'key-create-path').length, 1);
  assert.deepEqual(results.map(result => result?.status).sort(), ['approved', 'resumed']);
});

async function bootstrapFixture(t: {after(fn: () => Promise<void>): void}) {
  const f = await fixture(t);
  const server = generateKeyPairSync('ed25519');
  const config = {...f.config, serverPublicKeyEd25519: server.publicKey.export({format: 'jwk'}).x!};
  await writeFile(f.configPath, JSON.stringify(config));
  const fingerprint = `sha256:${'a'.repeat(64)}`;
  const workspaceId = workspaceIdForDevice({organizationId: config.organizationId, deviceId: config.deviceId, path: f.home});
  const row = {workspaceId, organizationId: config.organizationId, path: f.home, repositoryRemoteHash: fingerprint,
    repositoryBindingId: 'binding-existing', endpointId: 'endpoint-existing'};
  const evidence = {automaticDisclosure: {mode: 'metadata_only'}, maximumCapsuleBytes: 1024,
    maximumDailyUploadBytes: 4096, maximumExpansionBytes: 1024, excludePaths: ['.git/**'], pseudonymizeIdentity: true};
  const authorization = {schema: 'dharma.workspace-policy-authorization/v1', organizationId: config.organizationId, workspaceId,
    policy: {revision: 'approved-1', evidence}, issuedAt: new Date(Date.now() - 1000).toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(), keyVersion: 'origin'};
  const policy = {organizationId: config.organizationId, revision: 'approved-1', evidence,
    serverAuthorization: {...authorization, signature: sign(null, Buffer.from(canonicalize(authorization)), server.privateKey).toString('base64url')}};
  Object.assign(f.deps, {automaticBootstrapResume, bootstrapGrantMode, selectDeviceWorkspace, verifyServerAuthorizedPolicy,
    realpath: async () => f.home, preflightBootstrapWorkspaceIdentity: async () => ({fingerprint}),
    assertBootstrapHostSource: async () => {}, detectBootstrapProvider: async () => 'codex', isLocalProviderId: () => true,
    registry: async () => [row], loadVerifiedWorkspacePolicy: async () => policy,
    assertWorkspaceAuthorizationCurrent: async () => {}, loadOrganizationApiToken: async () => null});
  f.deps.assertBootstrapResumeAuthority = await caller('assertBootstrapResumeAuthority', f.deps);
  const flags = new Map<string, string | boolean>([['organization-id', config.organizationId], ['complete', true],
    ['workspace', f.home], ['policy-revision', policy.revision]]);
  return {...f, flags, row, policy};
}

test('ordinary bootstrap keeps accepted identity and reaches existing credential recovery without enrollment', async t => {
  const f = await bootstrapFixture(t);
  const bootstrap = await caller('bootstrap', f.deps);
  const result = await bootstrap(f.flags);
  assert.equal(result?.stage, 'organization_api_credentials');
  assert.equal((result?.enrollment as {deviceId: string}).deviceId, f.config.deviceId);
  assert.deepEqual(f.effects, []);
});

test('automatic bootstrap rejects new repository, missing endpoint and new policy revision before setup effects', async t => {
  for (const state of ['repository', 'endpoint', 'revision']) {
    const f = await bootstrapFixture(t);
    if (state === 'repository') f.row.repositoryRemoteHash = `sha256:${'b'.repeat(64)}`;
    if (state === 'endpoint') f.row.endpointId = '';
    if (state === 'revision') f.flags.set('policy-revision', 'new-permissions');
    const bootstrap = await caller('bootstrap', f.deps);
    await assert.rejects(bootstrap(f.flags), /connection_new_scope_requires_approval/);
    assert.deepEqual(f.effects, []);
  }
});

test('automatic bootstrap dry-run verifies approved scope without connecting or changing credentials', async t => {
  const f = await bootstrapFixture(t);
  f.flags.set('dry-run', true);
  f.deps.resumeDeviceConnection = async () => {throw Error('unexpected_device_connection');};
  f.deps.loadOrganizationApiToken = async () => {throw Error('unexpected_credential_access');};
  const bootstrap = await caller('bootstrap', f.deps);
  const result = await bootstrap(f.flags);
  assert.equal(result?.stage, 'plan');
  assert.equal(result?.effects, false);
  assert.deepEqual(f.effects, []);
});

test('explicit browser-approved legacy reauthentication preserves the original identity', async t => {
  const f = await fixture(t);
  await writeFile(f.configPath, JSON.stringify({...f.config, connectionMode: 'manual'}));
  f.deps.enrolledDeviceIdentity = async () => ({publicKeyEd25519: f.config.publicKeyEd25519});
  f.deps.pollEnrollment = async () => ({status: 'approved', organizationId: f.config.organizationId, deviceId: f.config.deviceId,
    relayUrl: f.config.relayUrl, serverPublicKeyEd25519: f.config.serverPublicKeyEd25519});
  const login = await caller('login', f.deps);
  const result = await login(new Map([['reauthenticate', true]]));
  assert.equal(result?.status, 'reauthenticated');
  assert.equal(result?.deviceId, f.config.deviceId);
  assert.deepEqual(f.effects, ['enrollment', 'browser', 'anchor-write']);
  assert.deepEqual(JSON.parse(await readFile(f.configPath, 'utf8')), {...f.config, connectionMode: 'manual'});
});

test('explicit reauthentication fails closed on missing private key or changed approval identity', async t => {
  for (const state of ['missing_key', 'replacement', 'denied'] as const) {
    const f = await fixture(t), bytes = await readFile(f.configPath, 'utf8');
    f.deps.enrolledDeviceIdentity = async () => {
      if (state === 'missing_key') throw Error('private-store-detail');
      return {publicKeyEd25519: f.config.publicKeyEd25519};
    };
    if (state === 'denied') f.deps.pollEnrollment = async () => ({status: 'denied'});
    const login = await caller('login', f.deps);
    await assert.rejects(login(new Map([['reauthenticate', true]])),
      state === 'missing_key' ? /connection_identity_requires_recovery/
        : state === 'denied' ? /connection_reauthentication_rejected/ : /connection_reauthentication_identity_mismatch/);
    assert.equal(await readFile(f.configPath, 'utf8'), bytes);
    assert.equal(f.effects.includes('anchor-write'), false);
    assert.equal(f.effects.includes('key-create-path'), false);
    if (state === 'missing_key') assert.deepEqual(f.effects, []);
  }
});

test('a delayed protected keyset installation cannot undo actual CLI opt-out', async t => {
  const f = await fixture(t), rootKey = generateKeyPairSync('ed25519');
  const config = {...f.config, serverPublicKeyEd25519: rootKey.publicKey.export({format: 'jwk'}).x!} as DeviceConfig;
  await writeFile(f.configPath, JSON.stringify(config));
  const values = new Map<string, string>();
  let notify!: () => void, unblock!: () => void;
  const delayed = new Promise<void>(resolve => {notify = resolve;}), released = new Promise<void>(resolve => {unblock = resolve;});
  const store: SecureSecretStore = {backend: 'windows-credential-manager',
    compareAndPutEnrollmentAnchor: async input => {
      if ((values.get(input.account) ?? null) !== input.expectedCurrent
        || (values.get(input.legacyAccount) ?? null) !== input.expectedLegacy) return false;
      await store.put(input.account, input.secret); return true;
    }, get: async account => values.get(account) ?? null,
    delete: async account => {values.delete(account);},
    put: async (account, value) => {
      if (JSON.parse(value).serverSigningKeyset) {notify(); await released;}
      values.set(account, value);
    }};
  await saveDeviceEnrollmentAnchor({config, store});
  const now = new Date(), unsigned = {schema: 'dharma.server-signing-keyset/v1' as const,
    organizationId: config.organizationId, generation: 1,
    keys: [{keyVersion: 'origin', publicKeyEd25519: config.serverPublicKeyEd25519, status: 'active' as const,
      notBefore: new Date(now.getTime() - 1000).toISOString(), notAfter: new Date(now.getTime() + 60_000).toISOString()}],
    signedByKeyVersion: 'origin', issuedAt: now.toISOString(), expiresAt: new Date(now.getTime() + 60_000).toISOString()};
  const candidate = {...unsigned, signature: sign(null, Buffer.from(canonicalize(unsigned)), rootKey.privateKey).toString('base64url')};
  const rotation = installTrustedServerSigningKeyset({configPath: f.configPath, candidate, store, now});
  await delayed;
  try {
    const login = await caller('login', f.deps);
    assert.equal((await login(new Map([['no-unattended', true]])))?.connectionMode, 'manual');
  } finally {unblock();}
  await rotation;
  const current = await (f.deps.readDeviceConfig as () => Promise<DeviceConfig>)();
  assert.equal(current.connectionMode, 'manual');
  assert.deepEqual(current.serverSigningKeyset, candidate);
  assert.equal(current.deviceId, config.deviceId);
});

test('concurrent actual bootstrap-to-onboard clients preserve a sibling durable outbox', async t => {
  const f = await bootstrapFixture(t), values = new Map<string, string>();
  const store: SecureSecretStore = {backend: 'windows-credential-manager',
    compareAndPutEnrollmentAnchor: async input => {
      if ((values.get(input.account) ?? null) !== input.expectedCurrent
        || (values.get(input.legacyAccount) ?? null) !== input.expectedLegacy) return false;
      await store.put(input.account, input.secret); return true;
    }, get: async account => values.get(account) ?? null,
    put: async (account, value) => {values.set(account, value);}, delete: async account => {values.delete(account);}};
  const identity = await loadOrCreateDeviceIdentity({hqUrl: f.config.hqUrl, organizationId: f.config.organizationId,
    installationId: f.config.installationId, store});
  const config = {...parseDeviceConfig(await readFile(f.configPath, 'utf8')), publicKeyEd25519: identity.publicKeyEd25519};
  await writeFile(f.configPath, JSON.stringify(config));
  await saveDeviceEnrollmentAnchor({config, store});
  const statePath = join(f.home, 'state.json'), pending = JSON.stringify({schema: 'dharma.protocol-state/v1',
    sessionId: 'sibling-original', nextSequence: 7, pending: {method: 'POST',
      pathname: `/api/v1/orgs/${config.organizationId}/agent-fabric/tasks/poll`, body: '{"leaseSeconds":120}', headers: {}}});
  await writeFile(statePath, pending);
  const protectedBefore = new Map(values);
  const requests: Array<{path: string; sessionId: string | null}> = [];
  Object.assign(f.deps, {
    AgentFabricClient: {open: (input: Parameters<typeof AgentFabricClient.open>[0]) => AgentFabricClient.open({...input, store,
      fetcher: async (url, init) => {
        requests.push({path: new URL(String(url)).pathname, sessionId: new Headers(init?.headers).get('x-dharma-session-id')});
        return new Response(JSON.stringify({ok: true}), {status: 201});
      }})},
    loadOrganizationApiToken: async () => 'synthetic-existing-token',
    parseSelectedProviderIds: () => ['codex'], inspectRegistryRecoveryFile: async () => ({kind: 'valid'}),
    registerWorkspaceBeforeRepositoryBind: async (fabric: AgentFabricClient) => {
      await fabric.registerWorkspace({workspaceId: f.row.workspaceId});
      return {registered: {...f.row, repositoryAgentId: 'agent-existing'}, synchronized: {localPolicy: f.policy}};
    },
    fetchRepositorySourceAuthorization: async () => {throw Error('bounded_scope_read_stop');},
    retryBootstrapOnboarding: (operation: () => unknown) => operation(),
  });
  f.deps.client = await caller('client', f.deps);
  f.deps.onboard = await caller('onboard', f.deps);
  const bootstrap = await caller('bootstrap', f.deps);
  const results = await Promise.all(Array.from({length: 4}, () => bootstrap(f.flags)));
  assert.equal(results.every(result => result?.stage === 'repository_source_authorization_required'), true);
  assert.equal(requests.some(request => request.path.endsWith('/tasks/poll')), false, 'No replay of the sibling request');
  const admissions = requests.filter(request => request.path.endsWith('/agent-fabric/sessions'));
  assert.equal(admissions.length, 4);
  assert.equal(new Set(admissions.map(request => request.sessionId)).size, 4);
  assert.equal(await readFile(statePath, 'utf8'), pending);
  assert.deepEqual(values, protectedBefore);
  assert.deepEqual(f.effects, []);
});

test('a surviving preference sidecar prevents first enrollment after a legacy config disappears', async t => {
  const f = await fixture(t);
  await saveDeviceConnectionPreference({configPath: f.configPath, config: f.config as DeviceConfig, connectionMode: 'resume'});
  const preference = await readFile(f.configPath + '.connection.json', 'utf8');
  await rm(f.configPath);
  await rm(join(f.home, 'installation.json'));
  const login = await caller('login', f.deps);
  await assert.rejects(login(new Map([['organization-id', f.config.organizationId]])), /connection_prior_state_requires_recovery/);
  assert.deepEqual(f.effects, []);
  assert.equal(await readFile(f.configPath + '.connection.json', 'utf8'), preference);
  await assert.rejects(readFile(f.configPath), {code: 'ENOENT'});
});

test('explicit reauthentication preserves every pre-existing or unavailable protected anchor', async t => {
  for (const state of ['existing', 'mismatched', 'corrupt', 'unavailable']) {
    const f = await fixture(t), before = await readFile(f.configPath, 'utf8');
    f.deps.enrolledDeviceIdentity = async () => ({publicKeyEd25519: f.config.publicKeyEd25519});
    f.deps.pollEnrollment = async () => ({status: 'approved', organizationId: f.config.organizationId,
      deviceId: f.config.deviceId, relayUrl: f.config.relayUrl, serverPublicKeyEd25519: f.config.serverPublicKeyEd25519});
    f.deps.assertDeviceEnrollmentAnchorAbsent = async () => {throw Error('connection_existing_anchor_requires_recovery');};
    const login = await caller('login', f.deps);
    await assert.rejects(login(new Map([['reauthenticate', true]])), /connection_existing_anchor_requires_recovery/);
    assert.equal(await readFile(f.configPath, 'utf8'), before);
    assert.deepEqual(f.effects, [], state);
  }
});

test('a protected anchor appearing during browser approval is preserved', async t => {
  const f = await fixture(t), before = await readFile(f.configPath, 'utf8');
  let present = false;
  f.deps.enrolledDeviceIdentity = async () => ({publicKeyEd25519: f.config.publicKeyEd25519});
  f.deps.assertDeviceEnrollmentAnchorAbsent = async () => {
    if (present) throw Error('connection_existing_anchor_requires_recovery');
  };
  f.deps.pollEnrollment = async () => {
    present = true;
    return {status: 'approved', organizationId: f.config.organizationId, deviceId: f.config.deviceId,
      relayUrl: f.config.relayUrl, serverPublicKeyEd25519: f.config.serverPublicKeyEd25519};
  };
  const login = await caller('login', f.deps);
  await assert.rejects(login(new Map([['reauthenticate', true]])), /connection_existing_anchor_requires_recovery/);
  assert.equal(await readFile(f.configPath, 'utf8'), before);
  assert.equal(f.effects.includes('anchor-write'), false);
});

test('legacy no-keyset recovery accepts a current root-signed approval without replacing legacy trust', async t => {
  const f = await fixture(t), root = generateKeyPairSync('ed25519'), now = Date.now();
  const config = {...f.config, serverPublicKeyEd25519: root.publicKey.export({format: 'jwk'}).x!};
  await writeFile(f.configPath, JSON.stringify(config));
  const before = await readFile(f.configPath, 'utf8');
  const unsigned = {schema: 'dharma.server-signing-keyset/v1', organizationId: config.organizationId, generation: 1,
    keys: [{keyVersion: 'origin', publicKeyEd25519: config.serverPublicKeyEd25519, status: 'active',
      notBefore: new Date(now - 1000).toISOString(), notAfter: new Date(now + 60_000).toISOString()}],
    signedByKeyVersion: 'origin', issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + 60_000).toISOString()};
  const keyset = {...unsigned, signature: sign(null, Buffer.from(canonicalize(unsigned)), root.privateKey).toString('base64url')};
  f.deps.enrolledDeviceIdentity = async () => ({publicKeyEd25519: config.publicKeyEd25519});
  f.deps.pollEnrollment = async () => ({status: 'approved', organizationId: config.organizationId,
    deviceId: config.deviceId, relayUrl: config.relayUrl, serverPublicKeyEd25519: config.serverPublicKeyEd25519,
    serverSigningKeyset: keyset});
  const login = await caller('login', f.deps);
  assert.equal((await login(new Map([['reauthenticate', true]])))?.status, 'reauthenticated');
  assert.equal(await readFile(f.configPath, 'utf8'), before);
  assert.equal(f.effects.includes('anchor-write'), true);
});

test('legacy recovery rejects untrusted approval keysets before writing an anchor', async t => {
  for (const state of ['signature', 'organization', 'expired', 'root', 'malformed']) {
    const f = await fixture(t), root = generateKeyPairSync('ed25519'), now = Date.now();
    const config = {...f.config, serverPublicKeyEd25519: root.publicKey.export({format: 'jwk'}).x!};
    await writeFile(f.configPath, JSON.stringify(config));
    const before = await readFile(f.configPath, 'utf8');
    const unsigned = {schema: 'dharma.server-signing-keyset/v1', organizationId: config.organizationId, generation: 1,
      keys: [{keyVersion: 'origin', publicKeyEd25519: config.serverPublicKeyEd25519, status: 'active',
        notBefore: new Date(now - 1000).toISOString(), notAfter: new Date(now + 60_000).toISOString()}],
      signedByKeyVersion: 'origin', issuedAt: new Date(now).toISOString(), expiresAt: new Date(now + 60_000).toISOString()};
    if (state === 'organization') unsigned.organizationId = 'org_other';
    if (state === 'expired') {unsigned.issuedAt = new Date(now - 60_000).toISOString(); unsigned.expiresAt = new Date(now - 1000).toISOString();}
    if (state === 'root') unsigned.keys[0]!.publicKeyEd25519 = generateKeyPairSync('ed25519').publicKey.export({format: 'jwk'}).x!;
    let keyset: unknown = {...unsigned, signature: sign(null, Buffer.from(canonicalize(unsigned)), root.privateKey).toString('base64url')};
    if (state === 'signature') keyset = {...keyset as object, signature: 'A'.repeat(86)};
    if (state === 'malformed') keyset = {};
    f.deps.enrolledDeviceIdentity = async () => ({publicKeyEd25519: config.publicKeyEd25519});
    f.deps.pollEnrollment = async () => ({status: 'approved', organizationId: config.organizationId, deviceId: config.deviceId,
      relayUrl: config.relayUrl, serverPublicKeyEd25519: config.serverPublicKeyEd25519, serverSigningKeyset: keyset});
    const login = await caller('login', f.deps);
    await assert.rejects(login(new Map([['reauthenticate', true]])), /connection_reauthentication_trust_rejected/);
    assert.equal(await readFile(f.configPath, 'utf8'), before);
    assert.equal(f.effects.includes('anchor-write'), false);
  }
});

// C9 (a) and (c): browser authorization of the same device admits a verified
// successor keyset. It chains from the stored keyset, or the pinned root signed
// it at a higher generation, even after the stored keyset expired.
const C9_DAY = 24 * 60 * 60_000;
type C9Signer = {privateKey: import('node:crypto').KeyObject; publicKey: import('node:crypto').KeyObject};
function c9Keyset(signer: C9Signer, generation: number, issuedAt: number, expiresAt: number, organizationId = 'org_fixture') {
  const now = Date.now(), unsigned = {schema: 'dharma.server-signing-keyset/v1' as const, organizationId, generation,
    keys: [{keyVersion: 'kms/1', publicKeyEd25519: signer.publicKey.export({format: 'jwk'}).x!, status: 'active' as const,
      notBefore: new Date(now - 90 * C9_DAY).toISOString(), notAfter: new Date(now + 300 * C9_DAY).toISOString()}],
    signedByKeyVersion: 'kms/1', issuedAt: new Date(issuedAt).toISOString(), expiresAt: new Date(expiresAt).toISOString()};
  return {...unsigned, signature: sign(null, Buffer.from(canonicalize(unsigned)), signer.privateKey).toString('base64url')};
}

async function c9Reauthentication(t: {after(fn: () => Promise<void>): void}, stored: (root: C9Signer) => unknown,
  approved: (root: C9Signer) => unknown) {
  const f = await fixture(t), root = generateKeyPairSync('ed25519');
  const config = {...f.config, serverPublicKeyEd25519: root.publicKey.export({format: 'jwk'}).x!, serverSigningKeyset: stored(root)};
  await writeFile(f.configPath, JSON.stringify(config));
  const anchors: Array<{config: DeviceConfig; requireAbsent?: boolean}> = [];
  const keyset = approved(root);
  f.deps.enrolledDeviceIdentity = async () => ({publicKeyEd25519: config.publicKeyEd25519});
  f.deps.pollEnrollment = async () => ({status: 'approved', organizationId: config.organizationId, deviceId: config.deviceId,
    relayUrl: config.relayUrl, serverPublicKeyEd25519: config.serverPublicKeyEd25519, serverSigningKeyset: keyset});
  f.deps.saveDeviceEnrollmentAnchor = async (input: {config: DeviceConfig; requireAbsent?: boolean}) => {
    f.effects.push('anchor-write'); anchors.push(input);
  };
  f.deps.saveDeviceConfig = async (_path: string, value: unknown) => {
    f.effects.push('config-write'); await writeFile(f.configPath, JSON.stringify(value));
  };
  return {...f, config, keyset, anchors, before: await readFile(f.configPath, 'utf8')};
}

test('anchor lost after two renewals: browser reauthentication installs the verified successor and keeps the device id', async t => {
  const now = Date.now();
  const f = await c9Reauthentication(t, root => c9Keyset(root, 1, now - 14 * C9_DAY, now + 15 * C9_DAY),
    root => c9Keyset(root, 3, now - 60_000, now + 29 * C9_DAY));
  const login = await caller('login', f.deps);
  const result = await login(new Map([['reauthenticate', true]]));
  assert.equal(result?.status, 'reauthenticated');
  assert.equal(result?.deviceId, f.config.deviceId);
  assert.deepEqual(f.effects, ['enrollment', 'browser', 'anchor-write', 'config-write'], 'The anchor is written ahead of device.json');
  assert.equal(f.anchors[0]!.requireAbsent, true);
  assert.deepEqual(f.anchors[0]!.config.serverSigningKeyset, f.keyset);
  const saved = JSON.parse(await readFile(f.configPath, 'utf8'));
  assert.deepEqual(saved.serverSigningKeyset, f.keyset);
  assert.equal(saved.deviceId, f.config.deviceId);
});

test('an expired device plus browser authorization of the same device is re-admitted', async t => {
  const now = Date.now();
  const f = await c9Reauthentication(t, root => c9Keyset(root, 2, now - 31 * C9_DAY, now - 2 * C9_DAY),
    root => c9Keyset(root, 7, now - 60_000, now + 29 * C9_DAY));
  const login = await caller('login', f.deps);
  assert.equal((await login(new Map([['reauthenticate', true]])))?.status, 'reauthenticated');
  assert.deepEqual(JSON.parse(await readFile(f.configPath, 'utf8')).serverSigningKeyset, f.keyset);
  assert.equal(JSON.parse(await readFile(f.configPath, 'utf8')).deviceId, f.config.deviceId);
});

// The real protected-store calls. A stubbed "absent" answer hid that an expired device still holds its anchor.
async function offlineDevice(t: {after(fn: () => Promise<void>): void}, storedExpiry: number) {
  const now = Date.now(), values = new Map<string, string>();
  const f = await c9Reauthentication(t, root => c9Keyset(root, 2, storedExpiry - 29 * C9_DAY, storedExpiry),
    root => c9Keyset(root, 12, now - 60_000, now + 29 * C9_DAY));
  const store: SecureSecretStore = {backend: 'windows-credential-manager', get: async account => values.get(account) ?? null,
    put: async (account, value) => {values.set(account, value);}, delete: async () => {throw Error('unexpected delete');},
    compareAndPutEnrollmentAnchor: async input => {
      if ((values.get(input.account) ?? null) !== input.expectedCurrent
        || (values.get(input.legacyAccount) ?? null) !== input.expectedLegacy) return false;
      values.set(input.account, input.secret); return true;
    }};
  await saveDeviceEnrollmentAnchor({config: f.config as DeviceConfig, store});
  f.deps.assertDeviceEnrollmentAnchorAbsent = (input: Parameters<typeof assertDeviceEnrollmentAnchorAbsent>[0]) =>
    assertDeviceEnrollmentAnchorAbsent({...input, store});
  f.deps.saveDeviceEnrollmentAnchor = (input: Parameters<typeof saveDeviceEnrollmentAnchor>[0]) => {
    f.effects.push('anchor-write'); return saveDeviceEnrollmentAnchor({...input, store});
  };
  return {...f, store, values, protectedBefore: new Map(values)};
}

test('a computer that was off past its signing trust comes back with browser approval and keeps its device', async t => {
  const f = await offlineDevice(t, Date.now() - 11 * C9_DAY);
  const login = await caller('login', f.deps);
  assert.equal((await login(new Map([['reauthenticate', true]])))?.status, 'reauthenticated');
  assert.deepEqual(f.effects, ['enrollment', 'browser', 'anchor-write', 'config-write']);
  const saved = JSON.parse(await readFile(f.configPath, 'utf8')) as DeviceConfig;
  assert.deepEqual(saved, {...f.config, serverSigningKeyset: f.keyset});
  assert.deepEqual((await loadDeviceEnrollmentAnchor({config: saved, store: f.store})).serverSigningKeyset, f.keyset);
});

test('an expired computer changes nothing when the owner denies the approval', async t => {
  const f = await offlineDevice(t, Date.now() - 11 * C9_DAY);
  f.deps.pollEnrollment = async () => ({status: 'denied'});
  const login = await caller('login', f.deps);
  await assert.rejects(login(new Map([['reauthenticate', true]])), /connection_reauthentication_rejected/);
  assert.equal(await readFile(f.configPath, 'utf8'), f.before);
  assert.deepEqual(f.values, f.protectedBefore);
});

test('a computer with current signing trust and its anchor is refused before the browser opens', async t => {
  const f = await offlineDevice(t, Date.now() + 5 * C9_DAY);
  const login = await caller('login', f.deps);
  await assert.rejects(login(new Map([['reauthenticate', true]])), /connection_existing_anchor_requires_recovery/);
  assert.deepEqual(f.effects, []);
  assert.deepEqual(f.values, f.protectedBefore);
});

test('a byte-identical current keyset still reauthenticates without rewriting device.json', async t => {
  const now = Date.now();
  let stored: unknown;
  const f = await c9Reauthentication(t, root => (stored = c9Keyset(root, 2, now - C9_DAY, now + 20 * C9_DAY)), () => stored);
  const login = await caller('login', f.deps);
  assert.equal((await login(new Map([['reauthenticate', true]])))?.status, 'reauthenticated');
  assert.deepEqual(f.effects, ['enrollment', 'browser', 'anchor-write']);
  assert.equal(await readFile(f.configPath, 'utf8'), f.before);
});

for (const [variant, expired] of [['different root', false], ['different root', true], ['lower generation', false],
  ['lower generation', true], ['equal generation', false], ['equal generation', true], ['tampered signature', false], ['tampered signature', true],
  ['other organization', true]] as const) {
  test(`browser reauthentication rejects a ${variant} keyset (stored ${expired ? 'expired' : 'current'}) before any write`, async t => {
    const now = Date.now(), other = generateKeyPairSync('ed25519');
    const f = await c9Reauthentication(t,
      root => expired ? c9Keyset(root, 3, now - 31 * C9_DAY, now - 2 * C9_DAY) : c9Keyset(root, 3, now - C9_DAY, now + 20 * C9_DAY),
      root => {
        if (variant === 'different root') return c9Keyset(other, 4, now - 60_000, now + 29 * C9_DAY);
        if (variant === 'lower generation') return c9Keyset(root, 2, now - 60_000, now + 29 * C9_DAY);
        if (variant === 'equal generation') return c9Keyset(root, 3, now - 60_000, now + 29 * C9_DAY);
        if (variant === 'other organization') return c9Keyset(root, 4, now - 60_000, now + 29 * C9_DAY, 'org_other');
        return {...c9Keyset(root, 4, now - 60_000, now + 29 * C9_DAY), expiresAt: new Date(now + 28 * C9_DAY).toISOString()};
      });
    const login = await caller('login', f.deps);
    await assert.rejects(login(new Map([['reauthenticate', true]])), /connection_reauthentication_trust_rejected/);
    assert.equal(await readFile(f.configPath, 'utf8'), f.before);
    assert.equal(f.effects.includes('anchor-write'), false);
    assert.equal(f.effects.includes('config-write'), false);
  });
}

// C9-T1: with the stored keyset expired, only the pinned-root fallback can admit
// the approved keyset. That fallback still refuses a candidate that is itself
// expired or issued beyond the five-minute contract tolerance.
for (const variant of ['expired candidate', 'future-issued candidate', 'valid successor (control)'] as const) {
  test(`stored keyset expired: browser reauthentication handles a root-signed higher-generation ${variant}`, async t => {
    const now = Date.now();
    const f = await c9Reauthentication(t, root => c9Keyset(root, 3, now - 31 * C9_DAY, now - 2 * C9_DAY),
      root => variant === 'expired candidate' ? c9Keyset(root, 4, now - 20 * C9_DAY, now - 30 * 60_000)
        : variant === 'future-issued candidate' ? c9Keyset(root, 4, now + 10 * 60_000, now + 20 * C9_DAY)
        : c9Keyset(root, 4, now - 60_000, now + 20 * C9_DAY));
    const login = await caller('login', f.deps);
    if (variant === 'valid successor (control)') {
      const result = await login(new Map([['reauthenticate', true]]));
      assert.equal(result?.status, 'reauthenticated');
      assert.equal(result?.deviceId, f.config.deviceId);
      assert.deepEqual(f.effects, ['enrollment', 'browser', 'anchor-write', 'config-write']);
      assert.deepEqual(JSON.parse(await readFile(f.configPath, 'utf8')).serverSigningKeyset, f.keyset);
      return;
    }
    assert.throws(() => assertReauthenticationSigningTrust(f.config as DeviceConfig, f.keyset),
      /connection_reauthentication_trust_rejected/);
    await assert.rejects(login(new Map([['reauthenticate', true]])), /connection_reauthentication_trust_rejected/);
    assert.equal(await readFile(f.configPath, 'utf8'), f.before, 'device.json is byte-identical');
    assert.deepEqual(f.anchors, [], 'The protected anchor is never written');
    assert.deepEqual(f.effects, ['enrollment', 'browser'], 'No anchor or config write');
  });
}

// A home with no device yet, as in the first-login test above.
async function firstEnrollmentFixture(t: {after(fn: () => Promise<void>): void}) {
  const f = await fixture(t);
  await rm(f.configPath);
  await rm(join(f.home, 'installation.json'));
  f.deps.rm = rm;
  f.deps.loadOrCreateInstallationId = async () => {
    await writeFile(join(f.home, 'installation.json'), JSON.stringify({schema: 'dharma.installation-identity/v1',
      installationId: f.config.installationId}));
    return f.config.installationId;
  };
  const flags = new Map<string, string | boolean>([['organization-id', f.config.organizationId], ['no-wait', true], ['no-browser', true]]);
  return {...f, flags, pendingPath: join(f.home, 'pending.json')};
}

const claimFor = (expiresAtSeconds: number) => `dfe1.${Buffer.from(JSON.stringify({o: 'org_fixture', e: expiresAtSeconds,
  n: 'synthetic-nonce'})).toString('base64url')}.${'d'.repeat(43)}`;
const PORTAL_CLAIM = claimFor(Math.floor(Date.now() / 1_000) + 1_800);

test('first enrollment passes the portal enrollment claim to the enrollment start', async t => {
  const f = await firstEnrollmentFixture(t);
  f.flags.set('enrollment-claim', PORTAL_CLAIM);
  const starts: Array<Record<string, unknown>> = [];
  f.deps.beginEnrollment = async (input: Record<string, unknown>) => {
    starts.push(input);
    return {deviceCode: 'synthetic', browserCode: 'synthetic', verificationUri: 'https://hq.example/approve', expiresInSeconds: 60};
  };
  const login = await caller('login', f.deps);
  assert.equal((await login(f.flags))?.status, 'pending');
  assert.equal(starts.length, 1);
  assert.equal(starts[0]!.enrollmentClaim, PORTAL_CLAIM);
  assert.equal(JSON.stringify(JSON.parse(await readFile(f.pendingPath, 'utf8'))).includes(PORTAL_CLAIM), false,
    'the claim is not kept with the pending enrollment');
});

test('a malformed enrollment claim is refused before any key, request or file', async t => {
  for (const claim of ['not-a-claim', true, `dfe1.${'c'.repeat(40)}.short`]) {
    const f = await firstEnrollmentFixture(t);
    f.flags.set('enrollment-claim', claim);
    f.deps.beginEnrollment = async () => {throw Error('unexpected_enrollment');};
    const login = await caller('login', f.deps);
    await assert.rejects(login(f.flags), /connection_enrollment_claim_invalid/);
    assert.deepEqual(f.effects, []);
    await assert.rejects(readFile(f.pendingPath), {code: 'ENOENT'});
  }
});

test('reauthentication passes the enrollment claim and reports when the portal requires one', async t => {
  const f = await fixture(t);
  await writeFile(f.configPath, JSON.stringify({...f.config, connectionMode: 'manual'}));
  f.deps.enrolledDeviceIdentity = async () => ({publicKeyEd25519: f.config.publicKeyEd25519});
  const starts: Array<Record<string, unknown>> = [];
  f.deps.beginEnrollment = async (input: Record<string, unknown>) => {
    starts.push(input);
    throw Error('enrollment_claim_required: Copy the login command from the portal to enroll this device.');
  };
  const login = await caller('login', f.deps);
  await assert.rejects(login(new Map<string, string | boolean>([['reauthenticate', true], ['enrollment-claim', PORTAL_CLAIM]])),
    /^Error: enrollment_claim_required: /);
  assert.equal(starts[0]!.enrollmentClaim, PORTAL_CLAIM);
  f.deps.beginEnrollment = async () => {throw Error('socket hang up');};
  await assert.rejects((await caller('login', f.deps))(new Map([['reauthenticate', true]])), /connection_reauthentication_transport_unavailable/);
});

test('an expired enrollment claim is refused before any key, request or file', async t => {
  const f = await firstEnrollmentFixture(t);
  f.flags.set('enrollment-claim', claimFor(Math.floor(Date.now() / 1_000) - 60));
  f.deps.beginEnrollment = async () => {throw Error('unexpected_enrollment');};
  const login = await caller('login', f.deps);
  await assert.rejects(login(f.flags), /connection_enrollment_claim_expired/);
  assert.deepEqual(f.effects, []);
  await assert.rejects(readFile(join(f.home, 'installation.json')), {code: 'ENOENT'});
});

test('a start the portal refuses for its claim leaves no state, so the next login starts over', async t => {
  const f = await firstEnrollmentFixture(t);
  f.flags.set('enrollment-claim', PORTAL_CLAIM);
  f.deps.beginEnrollment = async () => {throw Error('enrollment_claim_invalid: The enrollment claim is invalid or expired.');};
  await assert.rejects((await caller('login', f.deps))(f.flags), /^Error: enrollment_claim_invalid: /);
  await assert.rejects(readFile(join(f.home, 'installation.json')), {code: 'ENOENT'});
  await assert.rejects(readFile(f.pendingPath), {code: 'ENOENT'});
  f.deps.beginEnrollment = async () => ({deviceCode: 'synthetic', browserCode: 'synthetic',
    verificationUri: 'https://hq.example/approve', expiresInSeconds: 60});
  assert.equal((await (await caller('login', f.deps))(f.flags))?.status, 'pending', 'a new login proceeds');
});

