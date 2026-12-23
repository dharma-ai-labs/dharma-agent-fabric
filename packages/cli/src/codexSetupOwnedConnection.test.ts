import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {compileFunction} from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import {prepareCodexBootstrapHost} from './bootstrapHostScope.js';
import {captureCodexSetupUserPrompt, captureCodexSetupPromptBinding} from './codexSetupUserPrompt.js';
import {sourceRepositoryFingerprint} from './index.js';
import {classifyCodexSetupFailure} from './codexSetupDiagnostic.js';

// Actual declarations with explicitly synthetic provider/filesystem boundaries.
async function declaration(file: string, name: string, dependencies: Record<string, unknown>) {
  const source = await readFile(new URL(`../src/${file}`, import.meta.url), 'utf8');
  const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const matches = ast.statements.filter(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
  assert.equal(matches.length, 1);
  const compiled = ts.transpileModule(matches[0]!.getText(ast), {compilerOptions: {
    target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.CommonJS}, reportDiagnostics: true});
  assert.equal(compiled.diagnostics?.filter(d => d.category === ts.DiagnosticCategory.Error).length, 0);
  return compileFunction(`${compiled.outputText}\nreturn ${name};`, ['exports', ...Object.keys(dependencies)])(
    {}, ...Object.values(dependencies)) as (input: Record<string, unknown>) => Promise<any>;
}

// Absent before its implementation; the functions under test then still run without it.
const mcpHelper = './codexUserMcpServers.js';
const {openCodexWithoutUserMcpServers} = await import(mcpHelper).catch(() => ({})) as Record<string, unknown>;

async function connectionFixture() {
  const signal = new AbortController(); let allowed = true, account = 'synthetic@example.test';
  let launches = 0, closes = 0, profileFails = false, filesystemFails = false;
  let sessionBus: string | undefined;
  let launch: any, filesystem: any;
  let servers: Record<string, Record<string, unknown>> = {}, onConfigRead = () => {};
  const transport = {signal: new AbortController().signal,
    async request(method: string, params: unknown) {
      if (method === 'config/read') {
        assert.deepEqual(params, {includeLayers: false, cwd: resolve('synthetic-source')}); onConfigRead();
        const override = launch.argv.find((item: string) => item.startsWith('mcp_servers=')) ?? '';
        return {config: {mcp_servers: Object.fromEntries(Object.entries(servers).map(([name, server]) => [name,
          override.includes(`${JSON.stringify(name)}={enabled=false`) ? {...server, enabled: false} : server]))}};
      }
      assert.equal(method, 'account/read'); assert.deepEqual(params, {refreshToken: false});
      return {account: {type: 'chatgpt', email: account}};
    }, async close() {closes++;}};
  const open = await declaration('codexSetupOwnedConnection.ts', 'openCodexSetupOwnedConnection', {
    process: {platform: 'linux', env: {SYNTHETIC_SECRET: 'must-not-be-forwarded'}}, resolve,
    homedir: () => resolve('synthetic-provider-parent'),
    namedCodexEnvironment: () => ({PATH: '/synthetic/public/bin', CODEX_HOME: resolve('synthetic-provider-private'),
      ...(sessionBus ? {DBUS_SESSION_BUS_ADDRESS: sessionBus} : {})}),
    namedCodexFilesystem: async (input: unknown) => {
      filesystem = input; if (filesystemFails) throw new Error('synthetic filesystem failure');
      return {peer: 'synthetic-readonly-profile', additionalFilesystemRules: {synthetic: 'deny'}, providerExecutable: '/synthetic/verified-provider/codex',
        environment: {PATH: '/synthetic/verified-node/bin:/synthetic/public/bin', CODEX_HOME: resolve('synthetic-provider-private')}};
    },
    openCodexWithoutUserMcpServers,
    openCodexAppServerTransport: async (input: unknown) => {launch = input; launches++; return transport;},
    verifyCodexSetupReadOnlyProfile: async (_transport: unknown, _workspace: string, scope: any) => {
      assert.equal(_transport, transport); await scope.step(async () => {if (profileFails) throw new Error('private vendor exception');});
    },
  });
  const input = {workspace: resolve('synthetic-source'), deviceHome: resolve('synthetic-device-private'),
    expectedAccountEmail: 'synthetic@example.test', signal: signal.signal, current: async () => allowed};
  return {open, input, signal, transport, setAllowed(value: boolean) {allowed = value;},
    setServers(value: typeof servers) {servers = value;}, onConfigRead(value: () => void) {onConfigRead = value;},
    setAccount(value: string) {account = value;}, setSessionBus(value: string) {sessionBus = value;}, failProfile() {profileFails = true;}, failFilesystem() {filesystemFails = true;},
    get counts() {return {launches, closes};}, get launch() {return launch;}, get filesystem() {return filesystem;}};
}

test('owning connection uses fixed official readonly launch and denies private roots', async () => {
  const f = await connectionFixture(), connection = await f.open({...f.input, command: 'foreign', transport: 'foreign'});
  assert.equal(connection.transport, f.transport); assert.equal(f.launch.command, '/synthetic/verified-provider/codex');
  assert.equal(f.launch.environment.SYNTHETIC_SECRET, undefined);
  assert.equal(f.launch.environment.PATH, '/synthetic/verified-node/bin:/synthetic/public/bin');
  assert.deepEqual(f.filesystem.writeRoots, []); assert.ok(f.filesystem.privateRoots.includes(f.input.deviceHome));
  // The provider home is denied per entry so its sandbox launcher under tmp stays reachable.
  assert.equal(f.filesystem.codexHome, resolve('synthetic-provider-private'));
  assert.ok(!f.filesystem.privateRoots.includes(resolve('synthetic-provider-private')));
  assert.ok(f.launch.argv.includes('apps._default.enabled=false'));
  assert.ok(f.launch.argv.includes('allow_login_shell=false'));
  assert.ok(f.launch.argv.includes('permissions.dharma_bridge.network={enabled=false}'));
  assert.equal(await connection.current(), true);
  f.setAccount('foreign@example.test'); assert.equal(await connection.current(), false);
  await connection.close(); await connection.close(); assert.equal(f.counts.closes, 1);
});
test('owning connection starts Codex without the MCP servers of the user', async () => {
  const f = await connectionFixture(); f.setServers({mail: {command: 'synthetic', enabled: true}});
  const connection = await f.open(f.input);
  assert.deepEqual(f.counts, {launches: 2, closes: 1});
  assert.deepEqual(f.launch.argv.slice(-3), ['-c', 'mcp_servers={"mail"={enabled=false,command="disabled"}}', 'app-server']);
  assert.ok(f.launch.argv.includes('permissions.dharma_bridge.network={enabled=false}'));
  await connection.close(); assert.equal(f.counts.closes, 2);
});
test('owning connection does not start Codex again after its scope was withdrawn', async () => {
  const f = await connectionFixture(); f.setServers({mail: {command: 'synthetic', enabled: true}});
  f.onConfigRead(() => f.setAllowed(false));
  await assert.rejects(f.open(f.input), /codex_setup_host_scope_unavailable/);
  assert.deepEqual(f.counts, {launches: 1, closes: 1});
});
test('owning connection denies the session bus socket path, not its address parameters', async () => {
  const f = await connectionFixture(); f.setSessionBus(`unix:path=/run/user/1000/bus,guid=${'0123456789abcdef'.repeat(2)}`);
  const connection = await f.open(f.input);
  assert.ok(f.filesystem.privateRoots.includes('/run/user/1000/bus'));
  assert.ok(!f.filesystem.privateRoots.some((root: string) => root.includes(',')));
  await connection.close();
});
for (const cause of ['withdrawn', 'cancelled', 'filesystem'] as const) {
  test(`owning connection stops ${cause} before spawning`, async () => {
    const f = await connectionFixture();
    if (cause === 'withdrawn') f.setAllowed(false);
    if (cause === 'cancelled') f.signal.abort();
    if (cause === 'filesystem') f.failFilesystem();
    await assert.rejects(f.open(f.input)); assert.equal(f.counts.launches, 0);
  });
}
for (const cause of ['account', 'profile'] as const) {
  test(`owning connection closes its actual handle on ${cause} failure without exposing vendor details`, async () => {
    const f = await connectionFixture();
    if (cause === 'account') f.setAccount('foreign@example.test'); else f.failProfile();
    await assert.rejects(f.open(f.input), /^Error: codex_setup_owned_connection_unqualified$/);
    assert.deepEqual(f.counts, {launches: 1, closes: 1});
  });
}
test('owning connection cancellation cooperatively closes only its captured transport', async () => {
  const f = await connectionFixture(), connection = await f.open(f.input);
  f.signal.abort(); assert.equal(await connection.current(), false);
  await connection.close(); assert.equal(f.counts.closes, 1);
});

test('explicit current-account selection captures the official account and refuses a later switch', async () => {
  const f = await connectionFixture();
  const connection = await f.open({...f.input, expectedAccountEmail: undefined, accountSelection: 'current_authenticated'});
  assert.equal(connection.accountEmail, 'synthetic@example.test');
  f.setAccount('different@example.test'); assert.equal(await connection.current(), false);
  await connection.close(); assert.equal(f.counts.closes, 1);
});

test('current-account selection never accepts a conflicting empty exact-account option', async () => {
  const f = await connectionFixture();
  await assert.rejects(f.open({...f.input, expectedAccountEmail: '', accountSelection: 'current_authenticated'}));
  assert.equal(f.counts.launches, 0);
});

async function controllerFixture() {
  const now = Date.now(), id = (n: number) => `${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`;
  let allowed = true, connections = 0, starts = 0, connectionCloses = 0, hostCloses = 0;
  let startFailure: Error | undefined;
  let started: any, settle!: () => void, failStart = false, withdrawAfterStart = false, sourceMatches = true, contractMatches = true;
  const settled = new Promise<void>(done => {settle = done;});
  const connection = {transport: {original: true}, additionalFilesystemRules: {private: 'deny'},
    current: async () => allowed, close: async () => {connectionCloses++;}};
  const open = await declaration('index.ts', 'openCodexBootstrapNativeHost', {prepareCodexBootstrapHost,
    captureCodexSetupUserPrompt, captureCodexSetupPromptBinding, sourceRepositoryFingerprint,
    currentBootstrapHostScope: () => undefined, classifyCodexSetupFailure,
    preflightBootstrapWorkspaceIdentity: async () => ({fingerprint: sourceMatches
      ? sourceRepositoryFingerprint('https://example.test/source.git').fingerprint : `sha256:${'e'.repeat(64)}`}),
    loadAgentFabricOnboardingContract: async () => ({sha256: (contractMatches ? 'c' : 'e').repeat(64)}),
    dharmaHome: () => resolve('synthetic-device-private'),
    openCodexSetupOwnedConnection: async () => {connections++; return connection;},
    startCodexBootstrapNativeHost: async (input: unknown) => {
      starts++; started = input; if (startFailure) throw startFailure; if (failStart) throw new Error('secret provider details');
      if (withdrawAfterStart) allowed = false;
      return {threadId: 'fixture-thread', turnId: 'fixture-turn', settled, close: async () => {hostCloses++; settle();}};
    }});
  const input = {workspace: resolve('synthetic-source'), name: 'implementer', signal: new AbortController().signal,
    current: async () => allowed, reserve: async () => true, maximumProviderCostCents: 25,
    initialUserPromptBinding: {recipientEmail: 'synthetic@example.test', repositoryRemoteUrl: 'https://example.test/source.git'},
    expectedAccountEmail: 'synthetic@example.test', intent: {schema: 'dharma.codex-setup-intent/v1',
      operationId: id(1), setupReference: id(2), organizationId: 'org_demo', recipientMembershipId: id(3),
      hostContextId: id(4), origin: 'https://hq.example', repositoryFingerprint: sourceRepositoryFingerprint('https://example.test/source.git').fingerprint,
      scopeDigest: `sha256:${'b'.repeat(64)}`, contractDigest: `sha256:${'c'.repeat(64)}`, policyRevision: 'policy-v1',
      issuedAt: new Date(now - 1000).toISOString(), expiresAt: new Date(now + 60_000).toISOString()}};
  return {open, input, connection, settle, get started() {return started;},
    setAllowed(value: boolean) {allowed = value;}, failStart() {failStart = true;}, withdrawAfterStart() {withdrawAfterStart = true;},
    failStartWith(error: Error) {startFailure = error;}, failSource() {sourceMatches = false;}, failContract() {contractMatches = false;},
    get counts() {return {connections, starts, connectionCloses, hostCloses};}};
}
test('official controller carries only its owned connection and original budget into native composition', async () => {
  const f = await controllerFixture(), host = await f.open({...f.input, transport: {foreign: true}});
  assert.equal(f.started.transport, f.connection.transport); assert.equal(f.started.current, f.connection.current);
  assert.equal(f.started.reserve, f.input.reserve); assert.equal(f.started.maximumProviderCostCents, 25);
  assert.notEqual(f.started.intent, f.input.intent); assert.deepEqual(f.started.intent, f.input.intent);
  await host.close(); await host.settled;
  assert.deepEqual(f.counts, {connections: 1, starts: 1, connectionCloses: 1, hostCloses: 1});
});
test('terminal native turn releases its owning connection without caller cleanup', async () => {
  const f = await controllerFixture(), host = await f.open(f.input);
  f.settle(); await host.settled; assert.equal(f.counts.connectionCloses, 1);
});

function publicPrompt(intent: {organizationId: string; repositoryFingerprint: string; setupReference: string; expiresAt: string}) {
  return '# Dharma Agent Fabric \u2014 one-prompt source setup\n'
    + `Recipient: synthetic@example.test. Organization: ${intent.organizationId}.\n`
    + `Selected repository: https://example.test/source.git. Fingerprint: ${intent.repositoryFingerprint}.\n`
    + `Public setup reference: ${intent.setupReference}. Fixed expiry: ${intent.expiresAt}.\n`
    + 'Use the matching host-bound setup tool only.';
}

test('official controller forwards the original public user prompt to its native host', async () => {
  const f = await controllerFixture(), prompt = publicPrompt(f.input.intent);
  const host = await f.open({...f.input, expectedAccountEmail: 'provider-login@example.test', initialUserPrompt: prompt});
  try {
    assert.equal(f.started.initialUserPrompt, prompt);
    assert.equal(f.started.initialUserPromptBinding.recipientEmail, 'synthetic@example.test');
  }
  finally {await host.close(); await host.settled;}
});

test('controller refuses misleading public presentation and foreign source binding before provider effects', async () => {
  for (const kind of ['recipient', 'remote', 'missing-binding', 'foreign-source'] as const) {
    const f = await controllerFixture();
    const binding = {...f.input.initialUserPromptBinding};
    let prompt = publicPrompt(f.input.intent);
    if (kind === 'recipient') prompt = prompt.replace(binding.recipientEmail, 'foreign@example.test');
    if (kind === 'remote') prompt = prompt.replace(binding.repositoryRemoteUrl, 'https://foreign.example/other.git');
    if (kind === 'foreign-source') {
      binding.repositoryRemoteUrl = 'https://foreign.example/other.git';
      prompt = prompt.replace(f.input.initialUserPromptBinding.repositoryRemoteUrl, binding.repositoryRemoteUrl);
    }
    await assert.rejects(f.open({...f.input, initialUserPrompt: prompt,
      initialUserPromptBinding: kind === 'missing-binding' ? undefined : binding}), /public_prompt_invalid/);
    assert.equal(f.counts.connections, 0); assert.equal(f.counts.starts, 0);
  }
});

test('official controller refuses invalid public prompt before provider connection or host effects', async () => {
  const f = await controllerFixture();
  await assert.rejects(async () => {
    const host = await f.open({...f.input, initialUserPrompt: 'foreign-private-prompt'});
    await host.close();
  }, /^Error: codex_setup_public_prompt_invalid$/);
  assert.deepEqual(f.counts, {connections: 0, starts: 0, connectionCloses: 0, hostCloses: 0});
});

test('official controller snapshots public prompt before asynchronous source and account checks', async () => {
  const f = await controllerFixture(), prompt = publicPrompt(f.input.intent);
  const input = {...f.input, initialUserPrompt: prompt};
  input.current = async () => {
    input.initialUserPrompt = 'foreign replacement';
    input.initialUserPromptBinding.recipientEmail = 'foreign@example.test';
    return true;
  };
  const host = await f.open(input);
  try {
    assert.equal(f.started.initialUserPrompt, prompt);
    assert.equal(f.started.initialUserPromptBinding.recipientEmail, 'synthetic@example.test');
  }
  finally {await host.close(); await host.settled;}
});
for (const field of ['name', 'reserve', 'maximumProviderCostCents', 'intent'] as const) {
  test(`controller rejects invalid ${field} before connection effects`, async () => {
    const f = await controllerFixture();
    const changed = field === 'name' ? '../foreign' : field === 'reserve' ? undefined
      : field === 'maximumProviderCostCents' ? 0 : {...f.input.intent, setupReference: 'invalid'};
    await assert.rejects(f.open({...f.input, [field]: changed})); assert.equal(f.counts.connections, 0);
  });
}
test('controller refuses withdrawn scope before launching its native connection', async () => {
  const f = await controllerFixture(); f.setAllowed(false);
  await assert.rejects(f.open(f.input), /codex_setup_owned_start_unqualified/); assert.equal(f.counts.connections, 0);
});
for (const cause of ['source', 'contract'] as const) {
  test(`controller refuses mismatched ${cause} before any provider connection`, async () => {
    const f = await controllerFixture(); if (cause === 'source') f.failSource(); else f.failContract();
    await assert.rejects(f.open(f.input), /codex_setup_owned_start_unqualified/);
    assert.equal(f.counts.connections, 0);
  });
}
test('controller drains a captured connection after native startup failure', async () => {
  const f = await controllerFixture(); f.failStart();
  await assert.rejects(f.open(f.input), /^Error: codex_setup_owned_start_unqualified$/);
  assert.equal(f.counts.connectionCloses, 1);
});
test('controller drains both captured owners when authority withdraws during startup', async () => {
  const f = await controllerFixture(); f.withdrawAfterStart();
  await assert.rejects(f.open(f.input), /^Error: codex_setup_owned_start_unqualified$/);
  assert.equal(f.counts.connectionCloses, 1); assert.equal(f.counts.hostCloses, 1);
});

test('controller keeps the fixed cause code of a native startup failure without its private detail', async () => {
  const f = await controllerFixture();
  f.failStartWith(new Error('codex_setup_native_start_failed', {cause: new Error('setup_secure_store_unavailable',
    {cause: new Error('spawn secret-tool ENOENT')})}));
  const error = await f.open(f.input).then(() => assert.fail('controller start succeeded'), (caught: unknown) => caught);
  assert.equal((error as Error).message, 'codex_setup_owned_start_unqualified');
  assert.equal(classifyCodexSetupFailure(error, 'bootstrap').category, 'setup_secure_store_unavailable');
  let cause: unknown = error;
  for (let depth = 0; depth < 6 && cause instanceof Error; depth++, cause = cause.cause) {
    assert.doesNotMatch(cause.message, /secret-tool|ENOENT/);
  }
  assert.equal(f.counts.connectionCloses, 1);
  const unclassified = await controllerFixture(); unclassified.failStart();
  const hidden = await unclassified.open(unclassified.input).then(() => assert.fail('controller start succeeded'), (caught: unknown) => caught);
  assert.equal(classifyCodexSetupFailure(hidden, 'bootstrap').category, 'setup_runtime_unclassified');
  assert.equal((hidden as Error).cause, undefined);
});
