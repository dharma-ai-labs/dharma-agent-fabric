import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import {generateKeyPairSync, randomUUID, type KeyObject} from 'node:crypto';
import {resolve} from 'node:path';
import {tmpdir} from 'node:os';
import {runInNewContext} from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import {loadOrganizationPolicy, type OrganizationPolicy} from '@dharma-ai-labs/agent-fabric-policy';
import {signCanonicalObject, type TrustedServerSigningKeyset} from '@dharma-ai-labs/agent-fabric-contracts';
import {loadDeviceConfig, loadDeviceEnrollmentAnchor, loadOrCreateDeviceIdentity, recoverDeviceEnrollmentConsistency,
  saveDeviceConfig, saveDeviceEnrollmentAnchor, type DeviceConfig, type SecureSecretStore} from '@dharma-ai-labs/agent-fabric-relay-client';
import {currentBootstrapHostScope} from './bootstrapHostScope.js';
import {applyServerEvidencePolicy, materializeWorkspacePolicy, pathExistsOrThrow} from './index.js';

// The relay trusts the server-signed workspace authorization only under the server pin
// recorded in the secure-store enrollment anchor. The plain device config is a file the
// relay user (and so an unsandboxed provider) can rewrite; a pin there that differs from
// the anchor must fail closed. The signature is verified in every disclosure mode, not
// only for content disclosure. The real function bodies run; the server, the registry and
// the replay check are ports, and the anchor check is the real relay-client one over an
// in-memory secure store.
const WORKSPACE = '00000009-1111-4111-8111-111111111111';
const DAY = 86_400_000;
const LIFTED = ['syncWorkspacePolicyHoldingRefreshLock', 'loadVerifiedWorkspacePolicy', 'workspaceAuthorizationStatePath'];
// Lifted too when index.ts defines it (the fix reads the anchor through it).
const OPTIONAL = ['anchoredServerSigningTrust'];
type Compiled = Record<string, (...args: any[]) => Promise<any>>;
type Mode = 'content' | 'local';

async function compile(context: Record<string, unknown>) {
  const source = await fs.readFile(new URL('../src/index.ts', import.meta.url), 'utf8');
  const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
  const functions = ast.statements.filter(ts.isFunctionDeclaration);
  const present = OPTIONAL.filter(name => functions.some(node => node.name?.text === name));
  const names = [...LIFTED, ...present];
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

function memoryStore(): SecureSecretStore {
  const values = new Map<string, string>();
  return {backend: 'linux-secret-service', async get(account) {return values.get(account) ?? null;},
    async put(account, value) {values.set(account, value);}, async delete(account) {values.delete(account);}};
}

const publicKeyOf = (key: {publicKey: KeyObject}) => key.publicKey.export({format: 'jwk'}).x!;

type Signer = {publicKey: KeyObject; privateKey: KeyObject};
// A server signing keyset signed by `signer`, with the signer's key as its only active key.
function signedKeyset(signer: Signer, organizationId: string, generation: number, issuedAt: number) {
  const now = Date.now(), unsigned = {schema: 'dharma.server-signing-keyset/v1' as const, organizationId, generation,
    keys: [{keyVersion: 'kms/1', publicKeyEd25519: publicKeyOf(signer), status: 'active' as const,
      notBefore: new Date(now - 90 * DAY).toISOString(), notAfter: new Date(now + 300 * DAY).toISOString()}],
    signedByKeyVersion: 'kms/1', issuedAt: new Date(issuedAt).toISOString(), expiresAt: new Date(now + 20 * DAY).toISOString()};
  return {...unsigned, signature: signCanonicalObject(unsigned, signer.privateKey)} as TrustedServerSigningKeyset;
}

// keysetAhead: device.json holds keyset generation 1 and the anchor holds generation 2. An interrupted keyset
// install leaves this state, because the anchor is its write-ahead record. With 'attacker', another key signed
// generation 2.
async function fixture(t: {after(fn: () => Promise<void>): void},
  options: {anchored?: boolean; keysetAhead?: 'server' | 'attacker'} = {}) {
  const root = await fs.realpath(await fs.mkdtemp(resolve(tmpdir(), 'dharma-policy-pin-')));
  t.after(() => fs.rm(root, {recursive: true, force: true}));
  const workspace = resolve(root, 'workspace'), home = resolve(root, 'home');
  await fs.mkdir(resolve(workspace, '.dharma'), {recursive: true});
  await fs.writeFile(resolve(workspace, 'package.json'), JSON.stringify({scripts: {test: 'node --test'}}));
  const organizationId = `org_pin${randomUUID().replaceAll('-', '')}`;
  const server = generateKeyPairSync('ed25519'), attacker = generateKeyPairSync('ed25519');
  const store = memoryStore(), hqUrl = 'https://hq.example';
  const identity = await loadOrCreateDeviceIdentity({hqUrl, organizationId, store});
  const enrolled: DeviceConfig = {schema: 'dharma.device-config/v1', hqUrl, organizationId, deviceId: randomUUID(),
    deviceName: 'Synthetic', platform: 'linux', publicKeyEd25519: identity.publicKeyEd25519,
    serverPublicKeyEd25519: publicKeyOf(server), relayUrl: 'wss://relay.example', enrolledAt: new Date().toISOString(),
    ...(options.keysetAhead ? {serverSigningKeyset: signedKeyset(server, organizationId, 1, Date.now() - 2 * DAY)} : {})};
  const anchoredConfig: DeviceConfig = options.keysetAhead ? {...enrolled, serverSigningKeyset:
    signedKeyset(options.keysetAhead === 'server' ? server : attacker, organizationId, 2, Date.now() - DAY)} : enrolled;
  if (options.anchored !== false) await saveDeviceEnrollmentAnchor({config: anchoredConfig, store});
  // device.json on disk. A test rewrites it as an attacker would.
  const configFile = resolve(home, 'device.json');
  await fs.mkdir(home, {recursive: true});
  await saveDeviceConfig(configFile, enrolled);
  const item = {workspaceId: WORKSPACE, organizationId, name: 'demo', path: workspace,
    routeHash: `sha256:${'a'.repeat(64)}`, repositoryRemoteHash: `sha256:${'b'.repeat(64)}`, status: 'active'};
  const policyPath = resolve(workspace, '.dharma', 'approved-policy.json');
  const statePath = resolve(home, 'registry', 'workspace-authorizations', `${WORKSPACE}.json`);
  const materialized: Array<{serverPublicKeyEd25519?: string}> = [];
  let replayChecks = 0;
  const compiled = await compile({
    structuredClone, resolve, Date, currentBootstrapHostScope, pathExistsOrThrow, loadOrganizationPolicy,
    applyServerEvidencePolicy, dharmaHome: () => home,
    readDeviceConfig: () => loadDeviceConfig(configFile),
    configPath: () => configFile,
    recoverDeviceEnrollmentConsistency: (input: Parameters<typeof recoverDeviceEnrollmentConsistency>[0]) =>
      recoverDeviceEnrollmentConsistency({...input, store}),
    registry: async () => [item],
    reconcileWorkspaceRegistration: () => item,
    assertWorkspaceAuthorizationCurrent: async () => {replayChecks += 1;},
    loadDeviceEnrollmentAnchor: (input: Parameters<typeof loadDeviceEnrollmentAnchor>[0]) =>
      loadDeviceEnrollmentAnchor({...input, store}),
    materializeWorkspacePolicy: async (input: {serverPublicKeyEd25519?: string}) => {
      materialized.push({serverPublicKeyEd25519: input.serverPublicKeyEd25519});
      return {relativePath: '.dharma/approved-policy.json', applied: true,
        policy: {revision: 'signed-rev', evidence: {automaticDisclosure: {mode: 'local_analysis'}}}};
    },
  });
  const base = (await materializeWorkspacePolicy({workspace, organizationId, revision: 'base', dryRun: true})).policy;
  const envelope = (key: {privateKey: KeyObject}, mode: Mode, window: {issuedAt: number; expiresAt: number}) => {
    const unsigned = {schema: 'dharma.workspace-policy-authorization/v1', organizationId, workspaceId: WORKSPACE,
      policy: {revision: 'signed-rev', evidence: {
        automaticDisclosure: mode === 'content' ? {mode: 'customer_authorized_content', consentReceiptId: 'synthetic-consent',
          allowedContentClasses: ['native_provider_payload']} : {mode: 'local_analysis'},
        maximumCapsuleBytes: 1000, maximumDailyUploadBytes: 10000, maximumExpansionBytes: 100,
        excludePaths: ['**/.env', '**/*.key'], pseudonymizeIdentity: true}},
      issuedAt: new Date(window.issuedAt).toISOString(), expiresAt: new Date(window.expiresAt).toISOString(),
      keyVersion: 'synthetic'};
    return {...unsigned, signature: signCanonicalObject(unsigned, key.privateKey)};
  };
  const current = () => ({issuedAt: Date.now() - 1000, expiresAt: Date.now() + DAY});
  const expired = () => ({issuedAt: Date.now() - 2 * DAY, expiresAt: Date.now() - DAY});
  // A policy file as the sync writes it: verified under `key` at a time inside the window.
  const signedPolicy = (key: {publicKey: KeyObject; privateKey: KeyObject}, mode: Mode, window = current()) =>
    applyServerEvidencePolicy(base, envelope(key, mode, window), publicKeyOf(key), organizationId, WORKSPACE,
      new Date(window.issuedAt + 1));
  const write = (policy: OrganizationPolicy) => fs.writeFile(policyPath, JSON.stringify(policy));
  return {server, attacker, organizationId, item, base, policyPath, statePath, materialized, envelope, current, expired,
    signedPolicy, write, replayChecks: () => replayChecks, anchoredConfig, deviceConfig: () => loadDeviceConfig(configFile),
    rewriteConfigPin: async (key: {publicKey: KeyObject}) =>
      saveDeviceConfig(configFile, {...await loadDeviceConfig(configFile), serverPublicKeyEd25519: publicKeyOf(key)}),
    load: () => compiled.loadVerifiedWorkspacePolicy!(policyPath, WORKSPACE) as Promise<OrganizationPolicy>,
    sync: (authorization: unknown) => compiled.syncWorkspacePolicyHoldingRefreshLock!({
      registerWorkspace: async () => ({ok: true, organizationId, organizationPolicyAuthorization: authorization,
        workspace: {id: WORKSPACE, status: 'active', policyRevision: 'signed-rev'}}),
    }, item, 'signed-rev', true, [], {})};
}

test('the policy sync verifies the server authorization with the anchored pin, not a rewritten config pin', async t => {
  const f = await fixture(t);
  await f.rewriteConfigPin(f.attacker);
  await assert.rejects(f.sync(f.envelope(f.attacker, 'content', f.current())), /does not match the secure enrollment anchor/);
  assert.deepEqual(f.materialized, [], 'nothing is verified or written under a pin the anchor does not hold');
});

test('the policy sync passes the anchored pin when the config agrees with the anchor', async t => {
  const f = await fixture(t);
  await f.sync(f.envelope(f.server, 'content', f.current()));
  assert.deepEqual(f.materialized, [{serverPublicKeyEd25519: publicKeyOf(f.server)}]);
});

test('a content policy signed under a rewritten config pin is refused', async t => {
  const f = await fixture(t);
  await f.rewriteConfigPin(f.attacker);
  await f.write(f.signedPolicy(f.attacker, 'content'));
  await assert.rejects(f.load(), /does not match the secure enrollment anchor/);
});

test('a content policy is refused on an enrolled device with no secure enrollment anchor', async t => {
  const f = await fixture(t, {anchored: false});
  await f.write(f.signedPolicy(f.server, 'content'));
  await assert.rejects(f.load(), /not anchored in secure storage/);
});

test('a no-content policy has its server authorization signature verified', async t => {
  const f = await fixture(t);
  await f.write(f.signedPolicy(f.attacker, 'local'));
  await assert.rejects(f.load(), /signature is invalid/);
});

test('a no-content policy signed under a rewritten config pin is refused', async t => {
  const f = await fixture(t);
  await f.rewriteConfigPin(f.attacker);
  await f.write(f.signedPolicy(f.attacker, 'local'));
  await assert.rejects(f.load(), /does not match the secure enrollment anchor/);
});

test('the server-derived fields of a no-content policy come from its signed authorization', async t => {
  const f = await fixture(t);
  const tampered = f.signedPolicy(f.server, 'local');
  tampered.evidence.excludePaths = ['nothing-excluded'];
  tampered.evidence.maximumCapsuleBytes = 999_999;
  tampered.revision = 'rewritten';
  await f.write(tampered);
  const loaded = await f.load();
  assert.deepEqual(loaded.evidence.excludePaths, ['**/.env', '**/*.key']);
  assert.equal(loaded.evidence.maximumCapsuleBytes, 1000);
  assert.equal(loaded.revision, 'signed-rev');
  assert.equal(loaded.evidence.automaticDisclosure?.mode, 'local_analysis');
});

test('an expired no-content authorization still loads offline, as before', async t => {
  const f = await fixture(t);
  await f.write(f.signedPolicy(f.server, 'local', f.expired()));
  const loaded = await f.load();
  assert.equal(loaded.evidence.automaticDisclosure?.mode, 'local_analysis');
  assert.equal(loaded.serverAuthorization?.policy.revision, 'signed-rev');
});

test('a file relabelled no-content cannot carry an expired content grant past the expiry check', async t => {
  const f = await fixture(t);
  // A content policy cannot be built from an expired grant, so the expired signed envelope is put in by hand.
  const relabelled = f.signedPolicy(f.server, 'content');
  relabelled.serverAuthorization = f.envelope(f.server, 'content', f.expired()) as OrganizationPolicy['serverAuthorization'];
  relabelled.evidence.automaticDisclosure = {mode: 'local_analysis'};
  await f.write(relabelled);
  await assert.rejects(f.load(), /invalid or expired/);
});

test('a workspace that accepted a server authorization refuses a policy file with it removed', async t => {
  const f = await fixture(t);
  await f.write(f.base);
  await fs.mkdir(resolve(f.statePath, '..'), {recursive: true});
  await fs.writeFile(f.statePath, JSON.stringify({issuedAt: new Date().toISOString(), signature: 'synthetic'}));
  await assert.rejects(f.load(), /lost its server authorization/);
});

test('a local policy that never had a server authorization still loads unchanged', async t => {
  const f = await fixture(t, {anchored: false});
  await f.write(f.base);
  assert.deepEqual(await f.load(), JSON.parse(JSON.stringify(f.base)));
});

// An interrupted keyset install leaves the anchor one keyset generation ahead of device.json, with the same pin.
// Session open completes the install. The policy check runs before session open, so it must not strand the relay.
test('a policy loads when an interrupted keyset install left the anchor one generation ahead, and the install completes', async t => {
  const f = await fixture(t, {keysetAhead: 'server'});
  await f.write(f.signedPolicy(f.server, 'content'));
  const loaded = await f.load();
  assert.equal(loaded.evidence.automaticDisclosure?.mode, 'customer_authorized_content');
  assert.deepEqual((await f.deviceConfig()).serverSigningKeyset, f.anchoredConfig.serverSigningKeyset);
});

test('a no-content policy loads when the anchor is one keyset generation ahead of device.json', async t => {
  const f = await fixture(t, {keysetAhead: 'server'});
  await f.write(f.signedPolicy(f.server, 'local'));
  assert.equal((await f.load()).serverAuthorization?.policy.revision, 'signed-rev');
});

test('the policy sync passes the anchored pin when the anchor is one keyset generation ahead of device.json', async t => {
  const f = await fixture(t, {keysetAhead: 'server'});
  await f.sync(f.envelope(f.server, 'content', f.current()));
  assert.deepEqual(f.materialized, [{serverPublicKeyEd25519: publicKeyOf(f.server)}]);
});

test('an anchor keyset ahead of device.json that the pinned server key did not sign is still refused', async t => {
  const f = await fixture(t, {keysetAhead: 'attacker'});
  await f.write(f.signedPolicy(f.server, 'content'));
  await assert.rejects(f.load(), /keyset installation could not be verified\. Run dharma login again\./);
  assert.equal((await f.deviceConfig()).serverSigningKeyset?.generation, 1, 'device.json keeps its keyset');
});

test('a rewritten config pin is refused even when the anchor is one keyset generation ahead', async t => {
  const f = await fixture(t, {keysetAhead: 'server'});
  await f.rewriteConfigPin(f.attacker);
  await f.write(f.signedPolicy(f.attacker, 'content'));
  await assert.rejects(f.load(), /does not match the secure enrollment anchor/);
  assert.equal((await f.deviceConfig()).serverSigningKeyset?.generation, 1, 'nothing is completed under a rewritten pin');
});
