import assert from 'node:assert/strict';
import {generateKeyPairSync, randomBytes, randomUUID} from 'node:crypto';
import {mkdir, mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import test from 'node:test';
import {compileFunction} from 'node:vm';
import ts from 'typescript';
import {signCanonicalObject, validateContract} from '@dharma-ai-labs/agent-fabric-contracts';
import {LocalVault, type LocalProviderSessionBinding} from '@dharma-ai-labs/agent-fabric-local-vault';
import {parseNamedCodexSkillObservation} from './namedCodexSkillDiscovery.js';
import * as service from './namedSessionService.js';

const {namedSessionRequest, runNamedSessionService, saveNamedSession} = service;
const notice = {state: 'read_only', reason: 'no_approved_top_level_write_folder',
  message: 'This session is read-only because no top-level write folder was approved when it started. '
    + 'It can answer questions and report readiness, but it cannot change files. '
    + 'To change files, use Codex directly in this repository.'};
const contract = async (kind: 'status' | 'readiness', value: unknown) => (await validateContract(
  join(import.meta.dirname, 'schemas'), `https://schemas.dharma-ai.io/named-session-${kind}/v1`, value)).ok;
const nativeSkill = () => ({schema: 'dharma.named-codex-skill-observation/v1' as const, nativeDiscovered: true as const,
  bundleId: '00000008-1111-4111-8111-111111111111', bundleHash: `sha256:${'a'.repeat(64)}`,
  catalogHash: `sha256:${'b'.repeat(64)}`, manifestHash: `sha256:${'c'.repeat(64)}`,
  skillsHash: `sha256:${'d'.repeat(64)}`, observedAt: new Date().toISOString()});

async function command() {
  const source = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8');
  const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
  const found = ast.statements.filter((node): node is ts.FunctionDeclaration =>
    ts.isFunctionDeclaration(node) && node.name?.text === 'namedSessionCommand');
  assert.equal(found.length, 1);
  return {ast, node: found[0]!};
}
function compile(source: string, dependencies: Record<string, unknown>) {
  const output = ts.transpileModule(source, {compilerOptions: {target: ts.ScriptTarget.ES2023,
    module: ts.ModuleKind.CommonJS}, reportDiagnostics: true});
  assert.equal(output.diagnostics?.filter(item => item.category === ts.DiagnosticCategory.Error).length, 0);
  return compileFunction(output.outputText.replaceAll('import.meta.url', '"file:///fixture/index.js"'),
    ['exports', ...Object.keys(dependencies)])({}, ...Object.values(dependencies));
}

// Runs the actual lifetime and local-work checks. Only the policy and the server reply are synthetic.
async function authorization(writeRoots: string[], policy: {writePaths: string[]}) {
  const {ast, node} = await command();
  let lifetime: string | undefined, work: string | undefined;
  const visit = (value: ts.Node) => {
    if (ts.isVariableDeclaration(value) && value.name.getText(ast) === 'authorizeLifetime') lifetime = value.initializer!.getText(ast);
    if (ts.isPropertyAssignment(value) && value.name.getText(ast) === 'authorizeLocalWork') work = value.initializer.getText(ast);
    ts.forEachChild(value, visit);
  };
  visit(node); assert.ok(lifetime); assert.ok(work);
  return compile(`const lifetime = ${lifetime}, work = ${work};\nreturn {lifetime, work};`, {writeRoots,
    refreshVerifiedWorkspacePolicyForTransmission: async () => ({tasks: {writePaths: [...policy.writePaths]}}),
    policyPath: '/fixture/policy.json', workspaceId: 'workspace', scope: {}, registration: {bindingId: 'binding', identity: {}},
    fabric: {signedPost: async () => ({})}, isNamedSessionOwnerReceipt: () => true,
  }) as {lifetime(): Promise<boolean>; work(): Promise<boolean>};
}

test('an empty write list never authorizes local work, while the read-only session stays alive', async () => {
  const policy = {writePaths: [] as string[]}, session = await authorization([], policy);
  assert.equal(await session.work(), false);
  assert.equal(await session.lifetime(), true);
  // The sandbox was fixed at start, so a folder approved later cannot open this running session.
  policy.writePaths = ['src/**'];
  assert.equal(await session.work(), false);
});

test('a session with approved folders keeps its rule: every folder must still be approved', async () => {
  const policy = {writePaths: ['src/**', 'tests/**']}, session = await authorization(['src', 'tests'], policy);
  assert.equal(await session.work(), true); assert.equal(await session.lifetime(), true);
  policy.writePaths = ['src/**'];
  assert.equal(await session.work(), false); assert.equal(await session.lifetime(), false);
});

test('a write list that becomes empty while running refuses new work and the next lifetime renewal', async () => {
  const policy = {writePaths: ['src/**']}, session = await authorization(['src'], policy);
  assert.equal(await session.work(), true); assert.equal(await session.lifetime(), true);
  policy.writePaths = [];
  assert.equal(await session.work(), false); assert.equal(await session.lifetime(), false);
});

test('the readiness command reports a read-only session with fixed text and refuses any other claim', async () => {
  const {ast, node} = await command();
  const identity = {organizationId: 'org_fixture', deviceId: 'device', workspaceId: 'workspace',
    repositoryBindingId: 'repository', endpointId: 'endpoint', membershipId: 'member', provider: 'codex'};
  let extra: Record<string, unknown> = {};
  const run = compile(`${node.getText(ast)}\nreturn namedSessionCommand;`, {process: {platform: 'linux'}, resolve,
    namedSessionReadinessDiagnosticRequested: () => false, currentBootstrapHostScope: () => undefined,
    currentAcceptedSetupSessionScope: () => undefined, currentNamedSessionChildOwner: () => undefined,
    dharmaHome: () => '/fixture/home', namedSessionPaths: () => ({root: '/fixture/home/sessions/reviewer'}),
    required: (flags: Map<string, unknown>, name: string) => flags.get(name),
    registry: async () => [{path: '/fixture/repository', ...identity}], readDeviceConfig: async () => identity,
    assertBootstrapHostSource: async () => {}, repositoryRoleScope: () => identity,
    readNamedSession: async () => ({bindingId: 'binding', identity, enabled: true}),
    namedSessionRequest: async () => ({ok: true, schema: 'dharma.named-session-readiness/v1', name: 'reviewer',
      bindingId: 'binding', sessionId: 'session', ...identity, nativeSkill: nativeSkill(), ...extra}),
    NamedSessionTransportFailure: class extends Error {}, parseNamedCodexSkillObservation,
    parseNamedSessionWriteAccess: Reflect.get(service, 'parseNamedSessionWriteAccess'),
  }) as (action: string, flags: Map<string, string | boolean>) => Promise<Record<string, unknown>>;
  const flags = new Map<string, string | boolean>([['name', 'reviewer'], ['workspace-id', 'workspace']]);
  assert.equal(Object.hasOwn(await run('readiness', flags), 'writeAccess'), false);
  extra = {writeAccess: {...notice, message: 'PRIVATE_CANARY'}};
  assert.deepEqual((await run('readiness', flags)).writeAccess, notice);
  for (const invalid of [{writeAccess: {state: 'workspace_write'}}, {writeAccess: null}, {foreign: true}]) {
    extra = invalid;
    await assert.rejects(run('readiness', flags), /named_session_readiness_scope_mismatch/);
  }
});

test('a planned start reports the access the approved policy gives', async () => {
  const {ast, node} = await command();
  const identity = {organizationId: 'org_fixture', deviceId: 'device', workspaceId: 'workspace',
    repositoryBindingId: 'repository', endpointId: 'endpoint'};
  for (const [writePaths, localWork] of [[['src/**'], 'workspace_write'], [['docs/guide/**', 'src/**'], 'workspace_write'],
    [[], 'read_only'], [['docs/guide/**'], 'read_only'], [null, 'unconfirmed']] as const) {
    const run = compile(`${node.getText(ast)}\nreturn namedSessionCommand;`, {process: {platform: 'linux'}, resolve,
      namedSessionReadinessDiagnosticRequested: () => false, currentBootstrapHostScope: () => undefined,
      currentAcceptedSetupSessionScope: () => undefined, currentNamedSessionChildOwner: () => undefined,
      dharmaHome: () => '/fixture/home', namedSessionPaths: () => ({root: '/fixture/home/sessions/reviewer'}),
      required: (flags: Map<string, unknown>, name: string) => flags.get(name),
      registry: async () => [{path: '/fixture/repository', ...identity}], readDeviceConfig: async () => identity,
      assertBootstrapHostSource: async () => {}, repositoryRoleScope: () => identity, readNamedSession: async () => null,
      loadOrganizationPolicy: async (path: string) => {
        assert.equal(path, resolve('/fixture/repository', '.dharma', 'approved-policy.json'));
        if (!writePaths) throw new Error('PRIVATE_POLICY_FAILURE');
        return {tasks: {writePaths: [...writePaths]}};
      }, namedSessionWriteRoots: Reflect.get(service, 'namedSessionWriteRoots'),
    }) as (action: string, flags: Map<string, string | boolean>) => Promise<Record<string, unknown>>;
    assert.deepEqual(await run('start', new Map([['name', 'reviewer'], ['workspace-id', 'workspace']])), {ok: true, planned: true,
      name: 'reviewer', workspaceId: 'workspace', provider: 'codex', localWork, peerQuestions: 'read_only', network: 'deny'});
  }
});

test('a session without write folders runs, says why it is read-only, answers a peer and refuses work',
  {skip: process.platform !== 'linux'}, async () => {
    const home = await mkdtemp(join(tmpdir(), 'dharma-read-only-'));
    const {privateKey, publicKey} = generateKeyPairSync('ed25519');
    const identity = {organizationId: 'org_test', repositoryBindingId: randomUUID(), workspaceId: randomUUID(),
      endpointId: randomUUID(), membershipId: randomUUID(), deviceId: randomUUID(), provider: 'codex' as const};
    const binding: LocalProviderSessionBinding = {schema: 'dharma.local-provider-session-binding/v1', ...identity,
      bindingId: randomUUID(), owner: 'dharma_bridge', sessionId: randomUUID(), workspaceRoot: join(home, 'repo'),
      createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3600000).toISOString(), maximumProviderCostCents: 25};
    const registration: service.NamedSessionRegistration = {schema: 'dharma.named-session/v1', name: 'reviewer',
      bindingId: binding.bindingId, identity, maximumCostCents: 100, maximumTurnCostCents: 25, enabled: true};
    await mkdir(binding.workspaceRoot); await saveNamedSession(home, registration);
    const vault = await LocalVault.open({root: join(home, 'vault'), masterKey: randomBytes(32)});
    vault.saveProviderSessionBinding(binding);
    const controller = new AbortController(), lifetime = new AbortController(), turns: string[] = [], replies: string[] = [];
    const listeners = new Set<(value: unknown) => void>();
    let offered = false, accepted = false, revision = 0;
    const questionId = randomUUID(), taskId = randomUUID(), now = new Date();
    const unsigned = {schema: 'dharma.session-question/v1', questionId, taskId,
      organizationId: identity.organizationId, repositoryBindingId: identity.repositoryBindingId,
      source: {workspaceId: randomUUID(), endpointId: randomUUID(), membershipId: randomUUID(), deviceId: randomUUID()},
      target: {workspaceId: identity.workspaceId, endpointId: identity.endpointId, membershipId: identity.membershipId,
        deviceId: identity.deviceId, bindingId: binding.bindingId, provider: 'codex'},
      category: 'code-review', question: 'What does the README describe?',
      authority: {mode: 'read_only', readPaths: ['.'], network: 'deny', maximumProviderCostCents: 25},
      createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + 300000).toISOString(),
      nonce: randomUUID(), signerKeyVersion: 'test-v1'};
    const question = {...unsigned, signature: signCanonicalObject(unsigned, privateKey)};
    const transport = {
      signal: lifetime.signal, onToolCall() {return () => {};},
      onNotification(listener: (value: unknown) => void) {listeners.add(listener); return () => {listeners.delete(listener);};},
      async close() {lifetime.abort();},
      async request(method: string, params: Record<string, unknown>): Promise<unknown> {
        const profile = {filesystem: {':minimal': 'read', ':workspace_roots': {'.': 'read'}}, network: {enabled: false}};
        if (method === 'permissionProfile/list') return {data: ['dharma_bridge', 'dharma_work'].map(id => ({id, allowed: true}))};
        if (method === 'config/read') return {config: {permissions: {dharma_bridge: profile, dharma_work: profile}}};
        if (method === 'thread/read') return {thread: {id: binding.sessionId, cwd: binding.workspaceRoot, status: {type: 'idle'}}};
        if (method !== 'turn/start') throw new Error('unexpected');
        turns.push(String(params.permissions));
        const turnId = randomUUID();
        setTimeout(() => {for (const listener of listeners) listener({method: 'turn/completed', params: {threadId: binding.sessionId,
          turn: {id: turnId, status: 'completed', items: [{type: 'agentMessage', phase: 'final_answer', text: 'A synthetic answer.'}]}}});}, 10);
        return {turn: {id: turnId}};
      },
    };
    const {organizationId, ...remoteIdentity} = identity;
    const channelTransport = {async signedPost(route: string, body: unknown): Promise<Record<string, unknown>> {
      const value = body as Record<string, unknown>, base = {ok: true, organizationId, correlationId: randomUUID()};
      if (route.endsWith('provider-sessions')) {
        return {...base, registration: value.action === 'inspect' ? null : {bindingId: binding.bindingId, ...remoteIdentity,
          mode: 'bridge_owned', revision: ++revision, state: 'attached',
          leaseUntil: new Date(Date.now() + 60000).toISOString(), replay: false}};
      }
      if (value.action === 'inbox') return {...base, result: {offers: offered && !accepted ? [question] : []}};
      if (value.action === 'accept') accepted = true;
      if (value.action === 'reply') replies.push(String(value.answer));
      return {...base, result: {questionId, taskId, targetBindingId: binding.bindingId,
        state: value.action === 'reply' ? 'answered' : 'accepted', replay: false}};
    }};
    const running = runNamedSessionService({home, registration, vault, signal: controller.signal,
      openTransport: async () => transport, channelTransport, verifier: {resolvePublicKey: () => publicKey, consume: async () => true},
      authorizeContent: async () => true, localWriteRoots: [], authorizeLocalWork: async () => false,
      observeNativeSkill: async () => nativeSkill(), withActivationBoundary: async operation => operation()});
    void running.catch(() => {});
    try {
      let status: Record<string, unknown> | undefined;
      for (let n = 0; n < 200 && !status; n++) {
        try {status = await namedSessionRequest(home, 'reviewer', {action: 'status'});}
        catch {await new Promise(done => setTimeout(done, 10));}
      }
      assert.ok(status, 'the read-only session must start');
      assert.equal(status.ok, true); assert.deepEqual(status.writeAccess, notice);
      const readiness = await namedSessionRequest(home, 'reviewer', {action: 'readiness'});
      assert.equal(readiness.ok, true); assert.deepEqual(readiness.writeAccess, notice);
      assert.equal(await contract('status', status), true); assert.equal(await contract('readiness', readiness), true);
      for (const invalid of [{private: 'PRIVATE_CANARY'}, {writeAccess: {...notice, state: 'workspace_write'}},
        {writeAccess: {...notice, path: 'PRIVATE_CANARY'}}, {writeAccess: {...notice, message: 'PRIVATE_CANARY'}}]) {
        assert.equal(await contract('status', {...status, ...invalid}), false);
        assert.equal(await contract('readiness', {...readiness, ...invalid}), false);
      }
      await assert.rejects(namedSessionRequest(home, 'reviewer', {action: 'work', workId: randomUUID(), prompt: 'Edit the README.'}),
        {message: 'named_session_workspace_write_not_authorized'});
      assert.deepEqual(turns, []);
      offered = true;
      for (let n = 0; n < 300 && !replies.length; n++) await new Promise(done => setTimeout(done, 10));
      assert.deepEqual(replies, ['A synthetic answer.']); assert.deepEqual(turns, ['dharma_bridge']);
    } finally {
      controller.abort(); await running.catch(() => {}); vault.close(); await rm(home, {recursive: true, force: true});
    }
  });
