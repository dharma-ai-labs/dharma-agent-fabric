import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFile} from 'node:fs/promises';
import {compileFunction} from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import {Ajv2020} from 'ajv/dist/2020.js';
import {classifyCodexSetupFailure, reportCodexSetupFailure, type CodexSetupFailureDiagnostic} from './codexSetupDiagnostic.js';
import {withOnboardingStage} from './onboardingStage.js';

test('diagnostics retain a known stage and category but never the wrapped reason or command', async () => {
  let wrapped: unknown;
  try {await withOnboardingStage('named_session', 'synthetic-workspace', 'sensitive-command-placeholder',
    async () => {throw new Error('setup_session_start_unconfirmed');});} catch (error) {wrapped = error;}
  const diagnostic = classifyCodexSetupFailure(wrapped, 'bootstrap');
  assert.deepEqual(diagnostic, {schema: 'dharma.codex-setup-failure-diagnostic/v1',
    stage: 'named_session', category: 'setup_session_start_unconfirmed'});
  assert.ok(Object.isFrozen(diagnostic));
  assert.equal(JSON.stringify(diagnostic).includes('sensitive-command-placeholder'), false);
  assert.equal(JSON.stringify(diagnostic).includes('synthetic-workspace'), false);
});

test('unknown secret-bearing messages and causes only produce fixed unknown classifications', () => {
  const error = new Error('private-password-placeholder https://example.test/?token=private-token-placeholder',
    {cause: new Error('signature=private-signature-placeholder')});
  assert.deepEqual(classifyCodexSetupFailure(error, 'completion'), {
    schema: 'dharma.codex-setup-failure-diagnostic/v1', stage: 'completion', category: 'setup_runtime_unclassified'});
  assert.equal(classifyCodexSetupFailure(new Error('first_learning_pending'), 'completion').category, 'first_learning_pending');
});

test('every fixed completion runtime gate preserves its category without leaking a wrapped private cause', async () => {
  const source = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8');
  const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
  const observe = ast.statements.find(value => ts.isFunctionDeclaration(value) && value.name?.text === 'observeCodexBootstrapRuntime');
  assert.ok(observe);
  const categories = new Set<string>();
  const visit = (node: ts.Node) => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Error'
      && node.arguments?.[0] && ts.isStringLiteral(node.arguments[0])
      && /^(?:setup_runtime_|setup_readiness_)/.test(node.arguments[0].text)) categories.add(node.arguments[0].text);
    ts.forEachChild(node, visit);
  };
  visit(observe);
  const stateReader = ast.statements.find(value => ts.isFunctionDeclaration(value) && value.name?.text === 'readBootstrapRuntimeJson');
  assert.ok(stateReader); visit(stateReader);
  for (const path of [new URL('../src/codexSetupReadiness.ts', import.meta.url),
    new URL('../../../packages/local-vault/src/setupReadiness.ts', import.meta.url)]) {
    visit(ts.createSourceFile(path.pathname, await readFile(path, 'utf8'), ts.ScriptTarget.Latest, true));
  }
  assert.ok(categories.size >= 10);
  assert.ok(categories.has('setup_runtime_session_unconfirmed'));
  assert.ok(categories.has('setup_runtime_startup_unconfirmed'));
  const schema = JSON.parse(await readFile(new URL('../../../schemas/codex-setup-failure-diagnostic.schema.json', import.meta.url), 'utf8'));
  const validate = new Ajv2020({strict: true}).compile(schema);
  for (const category of categories) {
    const diagnostic = classifyCodexSetupFailure(new Error('private-grant-placeholder', {cause: new Error(category)}), 'completion');
    assert.equal(diagnostic.category, category);
    assert.equal(validate(diagnostic), true);
    for (const privateValue of ['private-grant-placeholder', 'cause', 'message']) assert.equal(JSON.stringify(diagnostic).includes(privateValue), false);
    assert.equal(classifyCodexSetupFailure(new Error(category + ': private-token-placeholder'), 'completion').category, 'setup_runtime_unclassified');
  }
});

test('a proof stopped by the authorization record, the session handoff or the native skill names its cause', async () => {
  const schema = JSON.parse(await readFile(new URL('../../../schemas/codex-setup-failure-diagnostic.schema.json', import.meta.url), 'utf8'));
  const validate = new Ajv2020({strict: true}).compile(schema);
  for (const category of ['workspace_authorization_replay_superseded', 'workspace_authorization_replay_state_invalid',
    'workspace_authorization_replay_failed', 'setup_session_post_commit_unconfirmed', 'setup_session_timing_unavailable',
    'named_session_native_skill_invalid']) {
    const diagnostic = classifyCodexSetupFailure(new Error(category), 'completion');
    assert.equal(diagnostic.category, category);
    assert.equal(validate(diagnostic), true);
  }
});

test('a named-session step names every fixed code its start and readiness can refuse with', async () => {
  const ast = ts.createSourceFile('index.ts', await readFile(new URL('../src/index.ts', import.meta.url), 'utf8'), ts.ScriptTarget.Latest, true);
  const command = ast.statements.find(value => ts.isFunctionDeclaration(value) && value.name?.text === 'namedSessionCommand');
  assert.ok(command);
  // The two lock waits pass their code as an argument, so they are listed here.
  const codes = new Set(['named_session_startup_busy', 'named_session_already_running']);
  const visit = (node: ts.Node) => {
    if (ts.isNewExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'Error'
      && node.arguments?.[0] && ts.isStringLiteral(node.arguments[0])
      && /^(?:named|codex)_session_/.test(node.arguments[0].text)) codes.add(node.arguments[0].text);
    ts.forEachChild(node, visit);
  };
  visit(command);
  assert.ok(codes.has('named_session_registration_invalid'));
  const schema = JSON.parse(await readFile(new URL('../../../schemas/codex-setup-failure-diagnostic.schema.json', import.meta.url), 'utf8'));
  const validate = new Ajv2020({strict: true}).compile(schema);
  const unnamed: string[] = [];
  for (const code of codes) {
    let wrapped: unknown;
    try {await withOnboardingStage('named_session', 'synthetic-workspace', 'sensitive-command-placeholder',
      async () => {throw new Error(code);});} catch (error) {wrapped = error;}
    const diagnostic = classifyCodexSetupFailure(wrapped, 'bootstrap');
    if (diagnostic.stage !== 'named_session' || diagnostic.category !== code || !validate(diagnostic)) unnamed.push(code);
  }
  assert.deepEqual(unnamed, []);
});

test('diagnostics do not invoke accessors, proxies or cyclic causes', () => {
  let reads = 0;
  const accessor = Object.defineProperties({}, {message: {get() {reads++; throw new Error('private');}},
    cause: {get() {reads++; throw new Error('private');}}});
  const proxy = new Proxy({}, {getOwnPropertyDescriptor() {reads++; throw new Error('private');}});
  for (const value of [accessor, proxy]) assert.equal(classifyCodexSetupFailure(value, 'bootstrap').category, 'setup_runtime_unclassified');
  const cycle: {message: string; cause?: unknown} = {message: 'private'}; cycle.cause = cycle;
  assert.equal(classifyCodexSetupFailure(cycle, 'bootstrap').category, 'setup_runtime_unclassified');
  assert.equal(reads, 0);
});

test('an observer failure cannot replace the original execution failure', () => {
  assert.doesNotThrow(() => reportCodexSetupFailure(() => {throw new Error('observer failure');},
    new Error('setup_session_scope_changed'), 'bootstrap'));
});

test('async and thenable observer rejections cannot prevent cleanup under strict rejection handling', () => {
  const source = `import {reportCodexSetupFailure} from ${JSON.stringify(new URL('./codexSetupDiagnostic.js', import.meta.url).href)};
    for (const observer of [async () => {throw new Error('synthetic rejection');},
      () => ({then(_resolve, reject) {reject(new Error('synthetic rejection'));}}),
      () => Object.defineProperty({}, 'then', {get() {throw new Error('synthetic rejection');}})]) {
      reportCodexSetupFailure(observer, new Error('setup_session_scope_changed'), 'bootstrap');
    }
    await new Promise(resolve => setImmediate(resolve));
    console.log('cleanup-reached');`;
  assert.equal(execFileSync(process.execPath, ['--unhandled-rejections=strict', '--input-type=module', '-e', source],
    {encoding: 'utf8', timeout: 10000, windowsHide: true}).trim(), 'cleanup-reached');
});

test('actual bootstrap continuation reports fixed owner diagnostics while preserving its redacted error', async () => {
  const baseline = process.env.DHARMA_SETUP_DIAGNOSTIC_BASELINE;
  if (baseline && baseline !== '1b16513ed36984831f6467355c329618c5dc70ff') throw new Error('fixture_source_unqualified');
  const source = baseline ? execFileSync('git', ['show', `${baseline}:packages/cli/src/index.ts`], {encoding: 'utf8', windowsHide: true})
    : await readFile(new URL('../src/index.ts', import.meta.url), 'utf8');
  const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
  const node = ast.statements.find(value => ts.isFunctionDeclaration(value) && value.name?.text === 'bootstrapFromCodexSetupScope');
  assert.ok(node);
  const code = ts.transpileModule(node.getText(ast), {compilerOptions: {target: ts.ScriptTarget.ES2023,
    module: ts.ModuleKind.CommonJS}}).outputText;
  const secret = 'private-grant-placeholder';
  const root = new Error('setup_session_scope_changed');
  const failure = new Error(`agent_fabric_onboarding_named_session: ${secret}`, {cause: root});
  const observations: Readonly<CodexSetupFailureDiagnostic>[] = [];
  const continuation = compileFunction(code+'\nreturn bootstrapFromCodexSetupScope;',
    ['exports', 'runCodexBootstrapHostScope', 'run', 'reportCodexSetupFailure'])({},
    async (_scope: unknown, operation: (value: unknown) => Promise<unknown>) => operation({flags: new Map()}),
    async () => {throw failure;}, reportCodexSetupFailure);
  await assert.rejects(continuation({}, (event: Readonly<CodexSetupFailureDiagnostic>) => observations.push(event)),
    {message: 'codex_setup_host_operation_failed'});
  assert.deepEqual(observations, [{schema: 'dharma.codex-setup-failure-diagnostic/v1',
    stage: 'named_session', category: 'setup_session_scope_changed'}]);
  assert.equal(JSON.stringify(observations).includes(secret), false);
});

test('runtime classifications agree with the closed schema and reject private fields', async () => {
  const schema = JSON.parse(await readFile(new URL('../../../schemas/codex-setup-failure-diagnostic.schema.json', import.meta.url), 'utf8'));
  const validate = new Ajv2020({strict: true}).compile(schema);
  // A startup code is accepted only in the form a startup preflight refusal reports.
  const refusalOnly: string[] = [];
  for (const category of schema.properties.category.anyOf[1].enum) {
    let event = classifyCodexSetupFailure(new Error(category), 'completion');
    if (event.category !== category) {
      refusalOnly.push(category);
      event = classifyCodexSetupFailure(new Error(`startup_preflight:${category}`), 'completion');
    }
    assert.equal(event.category, category); assert.equal(validate(event), true);
  }
  assert.deepEqual(refusalOnly, ['autostart_conflict', 'relay_runtime_upgrade_required', 'relay_workspace_conflict',
    'wsl_host_startup_unavailable', 'startup_preflight_unavailable']);
  for (const stage of schema.properties.stage.enum) {
    const event = classifyCodexSetupFailure(new Error(`agent_fabric_onboarding_${stage}: private-placeholder`),
      stage === 'completion' ? 'completion' : 'bootstrap');
    assert.equal(event.stage, stage); assert.equal(validate(event), true);
  }
  const event = classifyCodexSetupFailure(new Error('private-placeholder'), 'bootstrap');
  for (const delta of [{message: 'private'}, {cause: 'private'}, {token: 'private'}, {category: 'private'}, {stage: 'private'}]) {
    assert.equal(validate({...event, ...delta}), false);
  }
});

test('fixed startup phase diagnostics satisfy the closed schema without private suffixes', async () => {
  const schema = JSON.parse(await readFile(new URL('../../../schemas/codex-setup-failure-diagnostic.schema.json', import.meta.url), 'utf8'));
  const validate = new Ajv2020({strict: true}).compile(schema);
  for (const phase of ['vault', 'lock', 'client', 'trust', 'session', 'policy', 'registration',
    'environment', 'filesystem', 'transport', 'account', 'thread', 'binding', 'lifetime', 'service']) {
    for (const reason of ['unclassified', 'missing', 'permission', 'conflict', 'timeout', 'connection', 'aborted']) {
      const category = `named_session_startup_phase_${phase}_${reason}`;
      const diagnostic = classifyCodexSetupFailure(new Error(category), 'bootstrap');
      assert.equal(diagnostic.category, category); assert.equal(validate(diagnostic), true);
      assert.equal(validate({...diagnostic, category: category+'\n'}), false);
      assert.equal(validate({...diagnostic, category: category+' private-placeholder'}), false);
    }
  }
});

test('setup codes that name their own fix are classified and allowed by the closed schema', async () => {
  const schema = JSON.parse(await readFile(new URL('../../../schemas/codex-setup-failure-diagnostic.schema.json', import.meta.url), 'utf8'));
  const validate = new Ajv2020({strict: true}).compile(schema);
  for (const category of ['setup_secure_store_unavailable', 'setup_vault_unavailable', 'named_session_os_transport_invalid',
    'codex_setup_intent_expired', 'setup_systemd_user_unavailable', 'setup_relay_identity_store_unavailable',
    'setup_approval_expired']) {
    const diagnostic = classifyCodexSetupFailure(new Error('private-placeholder', {cause: new Error(category)}), 'bootstrap');
    assert.equal(diagnostic.category, category); assert.equal(validate(diagnostic), true, category);
  }
});

test('startup codes are classified only from a startup preflight refusal, never from a later failure', async () => {
  const schema = JSON.parse(await readFile(new URL('../../../schemas/codex-setup-failure-diagnostic.schema.json', import.meta.url), 'utf8'));
  const validate = new Ajv2020({strict: true}).compile(schema);
  for (const code of ['autostart_conflict', 'relay_runtime_upgrade_required', 'relay_workspace_conflict',
    'wsl_host_startup_unavailable', 'startup_preflight_unavailable']) {
    const refused = classifyCodexSetupFailure(new Error(`startup_preflight:${code}`), 'completion');
    assert.equal(refused.category, code); assert.equal(validate(refused), true, code);
    const late = classifyCodexSetupFailure(new Error('agent_fabric_onboarding_autostart: private-placeholder',
      {cause: new Error(code)}), 'bootstrap');
    assert.equal(late.stage, 'autostart'); assert.equal(late.category, 'setup_runtime_unclassified', code);
  }
  assert.equal(classifyCodexSetupFailure(new Error('startup_preflight:private_placeholder'), 'completion').category,
    'setup_runtime_unclassified');
});

test('a first learning sync that could not send names its cause', async () => {
  const schema = JSON.parse(await readFile(new URL('../../../schemas/codex-setup-failure-diagnostic.schema.json', import.meta.url), 'utf8'));
  const validate = new Ajv2020({strict: true}).compile(schema);
  for (const category of ['connection_anchor_busy', 'connection_anchor_lock_unavailable', 'relay_retry_after_recovery',
    'relay_response_timeout', 'relay_connect_timeout', 'workspace_policy_materialization_failed',
    'workspace_policy_activation_failed', 'evidence_capture_failed']) {
    let wrapped: unknown;
    try {await withOnboardingStage('first_learning_sync', 'synthetic-workspace', 'sensitive-command-placeholder', async () => {
      throw new Error('Bootstrap evidence synchronization did not complete.', {cause: new Error(category)});});} catch (error) {wrapped = error;}
    const diagnostic = classifyCodexSetupFailure(wrapped, 'completion');
    assert.deepEqual(diagnostic, {schema: 'dharma.codex-setup-failure-diagnostic/v1', stage: 'first_learning_sync', category});
    assert.equal(validate(diagnostic), true);
  }
});
