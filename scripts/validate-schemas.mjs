import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

const root = resolve(import.meta.dirname, '..');
const schemaDir = resolve(root, 'schemas');
const names = (await readdir(schemaDir)).filter((name) => name.endsWith('.schema.json')).sort();
const ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: false });
addFormats(ajv);

for (const name of names) {
  const schema = JSON.parse(await readFile(resolve(schemaDir, name), 'utf8'));
  ajv.addSchema(schema);
}

const validateDemoWatch = ajv.getSchema('https://schemas.dharma-ai.io/demo-watch-registration/v1');
const demoWatch = { schema: 'dharma.demo-watch/v1', hqUrl: 'https://demo.example.test',
  organizationId: 'org_schematest', repositoryId: '00000000-0000-4000-8000-000000000001',
  normalizedRepository: 'github.com/example/repository', provider: 'codex', workspace: '/example/repository' };
if (!validateDemoWatch?.(demoWatch)) {
  throw new Error(`Demo watch registration is invalid: ${ajv.errorsText(validateDemoWatch?.errors)}`);
}

const validateDemoAutostart = ajv.getSchema('https://schemas.dharma-ai.io/relay-autostart/v2');
const demoAutostart = { schema: 'dharma.relay-autostart/v2', mode: 'demo-only', backend: 'systemd-user',
  launcher: '/example/bin/dharma', policy: null, workspace: '/example/repository', version: '0.2.103', taskName: null };
if (!validateDemoAutostart?.(demoAutostart)
  || !validateDemoAutostart({ ...demoAutostart, backend: 'windows-task', taskName: 'DharmaAgentFabric-012345abcdef' })) {
  throw new Error(`Demo startup registration is invalid: ${ajv.errorsText(validateDemoAutostart?.errors)}`);
}
for (const override of [{ grant: 'never-persist' }, { policy: '/unauthorized-policy' },
  { mode: 'standard' }, { launcher: '/bin/dharma\ncommand' },
  { backend: 'windows-task', taskName: null }, { backend: 'systemd-user', taskName: 'DharmaAgentFabric-012345abcdef' }]) {
  if (validateDemoAutostart({ ...demoAutostart, ...override })) {
    throw new Error('Demo startup schema accepted credentials, a mismatched mode/backend, or multiline path.');
  }
}
for (const override of [{ grant: 'never-persist' }, { provider: 'shell' }, { workspace: '/repo\ncommand' }]) {
  if (validateDemoWatch({ ...demoWatch, ...override })) {
    throw new Error('Demo watch schema accepted a credential, provider, or multiline path.');
  }
}

const validateDemoHealth = ajv.getSchema('https://schemas.dharma-ai.io/demo-watch-health/v1');
const demoHealth = { schema: 'dharma.demo-watch-health/v1', key: 'a'.repeat(64), pid: 123,
  version: '0.2.103', observedAt: '2026-09-26T03:00:00.000Z', state: 'completed',
  stage: 'demo_repository_package_installed', sourceState: 'unchanged', code: null };
if (!validateDemoHealth?.(demoHealth)
  || !validateDemoHealth({ ...demoHealth, state: 'timed_out', stage: null, sourceState: null,
    code: 'demo_watch_cycle_timeout' })) {
  throw new Error(`Demo health receipt is invalid: ${ajv.errorsText(validateDemoHealth?.errors)}`);
}
for (const override of [{ token: 'never-persist' }, { key: 'foreign' }, { pid: 0 },
  { observedAt: '2026-09-26' }, { state: 'ready' }, { stage: 'private content' },
  { code: 'failure_on_completed' }, { state: 'failed', stage: null, sourceState: null, code: null }]) {
  if (validateDemoHealth({ ...demoHealth, ...override })) {
    throw new Error('Demo health schema accepted credentials, malformed state, or unbounded content.');
  }
}

const validateDeviceCapabilities = ajv.getSchema('https://schemas.dharma-ai.io/device-capabilities/v1');
const validateWatchControl = ajv.getSchema('https://schemas.dharma-ai.io/demo-watch-control/v1');
const watchControl = { schema: 'dharma.demo-watch-control/v1', ok: true, version: '0.2.103',
  stage: 'demo_watch_cycle_observed', key: 'a'.repeat(64), registered: true, supervisor: 'running',
  autostart: 'enabled', observation: demoHealth, fullWorkflowReady: false };
if (!validateWatchControl?.(watchControl)
  || !validateWatchControl({ ...watchControl, stage: 'demo_watch_pending', observation: null })
  || !validateWatchControl({ ...watchControl, stage: 'demo_watch_disabled', registered: false, observation: null })) {
  throw new Error(`Demo watch control receipt is invalid: ${ajv.errorsText(validateWatchControl?.errors)}`);
}
for (const override of [{ grant: 'never-persist' }, { fullWorkflowReady: true },
  { stage: 'fully_ready' }, { registered: false }, { supervisor: 'stopped' }]) {
  if (validateWatchControl({ ...watchControl, ...override })) {
    throw new Error('Demo watch control accepted credentials, unsupported readiness, or a stale process observation.');
  }
}
const deviceCapabilities = {
  schema: 'dharma.device-capabilities/v1',
  deviceId: 'device_schema_test',
  organizationId: 'org_schema_test',
  platform: 'linux',
  environmentKind: 'wsl',
  relayVersion: '0.1.0',
  providers: [{
    provider: 'agy',
    version: '1.1.13',
    evidence: 'partial',
    configuredAssets: 'partial',
    taskExecution: 'partial',
    sessionContinuation: 'partial',
    skillInstall: 'partial',
    activation: 'unavailable',
    skillRollback: 'unavailable',
    usageEvidence: 'unavailable',
    actionDecisionReceipts: 'unavailable',
    actionDecisionReceiver: {
      protocol: 'action_decision_receipts_v1',
      protocolVersion: 1,
      journalSchema: 'dharma.action-execution-journal/v1',
      state: 'unavailable',
      selfTestedAt: '2026-08-18T00:00:00.000Z',
      freshUntil: '2026-08-18T00:00:00.000Z',
      trustedKeyVersions: [],
      reason: 'provider_task_execution_unavailable',
    },
  }],
  workspaces: ['workspace_schema_test'],
  observedAt: '2026-08-18T00:00:00.000Z',
};
if (!validateDeviceCapabilities?.(deviceCapabilities)) {
  throw new Error(`Device capabilities are invalid: ${ajv.errorsText(validateDeviceCapabilities?.errors)}`);
}
if (validateDeviceCapabilities({
  ...deviceCapabilities,
  providers: [{ ...deviceCapabilities.providers[0], skillRollback: 'unknown' }],
})) {
  throw new Error('Device capability schema accepted an invalid rollback capability.');
}

const validateAgentEvent = ajv.getSchema('https://schemas.dharma-ai.io/agent-event/v1');
const hermesAgentEvent = {
  schema: 'dharma.agent-event/v1',
  eventId: '11111111-1111-4111-8111-111111111111',
  organizationId: 'org_schema_test',
  deviceId: 'device_schema_test',
  workspaceId: 'workspace_schema_test',
  provider: 'hermes',
  sessionId: 'hermes-schema-test',
  sequence: 0,
  occurredAt: '2026-08-20T00:00:00.000Z',
  kind: 'agent_message',
  coverage: 'observed',
  payload: { contentOmitted: true },
};
if (!validateAgentEvent?.(hermesAgentEvent)) {
  throw new Error(`Hermes agent event is invalid: ${ajv.errorsText(validateAgentEvent?.errors)}`);
}
if (validateAgentEvent({ ...hermesAgentEvent, provider: 'unregistered-provider' })) {
  throw new Error('Agent event schema accepted an unregistered provider.');
}

const validateClaudeStartFailure = ajv.getSchema('https://schemas.dharma-ai.io/claude-session-start-failure/v1');
const claudeStartFailure = { schema: 'dharma.claude-session-start-failure/v1', sessionId: '11111111-1111-4111-8111-111111111111',
  cwd: '/example/project \'"$(x);& é', at: '2026-11-25T09:00:00.000Z', state: 'failed', reason: 'cli_exit_2' };
if (!validateClaudeStartFailure?.(claudeStartFailure)
  || !validateClaudeStartFailure({ ...claudeStartFailure, state: 'pending', reason: 'did_not_finish' })
  || !validateClaudeStartFailure({ ...claudeStartFailure, reason: 'cli_outdated' })) {
  throw new Error(`Claude SessionStart failure note is invalid: ${ajv.errorsText(validateClaudeStartFailure?.errors)}`);
}
for (const override of [{ recovery: "echo '{}' | dharma hook claude session-start" }, { state: 'pending' },
  { state: 'failed', reason: 'did_not_finish' }, { reason: 'see https://example.test' }, { sessionId: 'x;rm' },
  { at: 'yesterday' }, { cwd: '' }]) {
  if (validateClaudeStartFailure({ ...claudeStartFailure, ...override })) {
    throw new Error('Claude SessionStart failure note schema accepted shell text, an extra field, or a mismatched state and reason.');
  }
}

const runtimeTaskSchema = JSON.parse(await readFile(resolve(root, 'packages/contracts/src/task-envelope.schema.json'), 'utf8'));
const canonicalQuestion = JSON.parse(await readFile(resolve(root, 'packages/contracts/src/session-question.schema.json'), 'utf8'));
const runtimeQuestion = JSON.parse(await readFile(resolve(root, 'packages/provider-adapters/src/session-question.schema.json'), 'utf8'));
if (JSON.stringify(runtimeQuestion) !== JSON.stringify(canonicalQuestion)) {
  throw new Error('Runtime signed question schema is out of sync with the canonical contract.');
}
ajv.addSchema(canonicalQuestion);
const runtimeCooperativeTools = JSON.parse(await readFile(resolve(root, 'packages/provider-adapters/src/cooperative-session-tools-v1.schema.json'), 'utf8'));
const canonicalCooperativeTools = JSON.parse(await readFile(resolve(schemaDir, 'cooperative-session-tools-v1.schema.json'), 'utf8'));
if (JSON.stringify(runtimeCooperativeTools) !== JSON.stringify(canonicalCooperativeTools)) {
  throw new Error('Runtime cooperative tool schema is out of sync with the canonical schema.');
}
const canonicalTaskSchema = JSON.parse(await readFile(resolve(schemaDir, 'task-envelope.schema.json'), 'utf8'));
if (JSON.stringify(runtimeTaskSchema) !== JSON.stringify(canonicalTaskSchema)) {
  throw new Error('Runtime task-envelope schema copy is out of sync with the canonical schema.');
}
const runtimeTaskActionSchema = JSON.parse(await readFile(resolve(root, 'packages/contracts/src/task-action.schema.json'), 'utf8'));
const canonicalTaskActionSchema = JSON.parse(await readFile(resolve(schemaDir, 'task-action.schema.json'), 'utf8'));
if (JSON.stringify(runtimeTaskActionSchema) !== JSON.stringify(canonicalTaskActionSchema)) {
  throw new Error('Runtime task-action schema copy is out of sync with the canonical schema.');
}

for (const name of ['session-message-v1', 'session-message-delivery-v1', 'provider-session-registration-v2',
  'provider-session-registration-receipt-v2']) {
  const runtime = JSON.parse(await readFile(resolve(root, `packages/contracts/src/${name}.schema.json`), 'utf8'));
  const canonical = JSON.parse(await readFile(resolve(schemaDir, `${name}.schema.json`), 'utf8'));
  if (JSON.stringify(runtime) !== JSON.stringify(canonical)) {
    throw new Error(`Runtime ${name} schema copy is out of sync with the canonical schema.`);
  }
}

for (const name of names) {
  const schema = JSON.parse(await readFile(resolve(schemaDir, name), 'utf8'));
  if (!schema.$id || !ajv.getSchema(schema.$id)) {
    throw new Error(`Schema did not register correctly: ${name}`);
  }
}

const validateSkillBundle = ajv.getSchema('https://schemas.dharma-ai.io/skill-bundle/v2');
const inlineSkillBundle = {
  schema: 'dharma.skill-bundle/v2',
  bundleId: '11111111-1111-4111-8111-111111111111',
  organizationId: 'org_schema_test',
  version: '1.0.0',
  operation: 'install',
  skills: [{
    skillId: 'schema-test',
    version: '1.0.0',
    repository: 'https://github.com/dharma-ai-labs/schema-test.git',
    commit: 'a'.repeat(40),
    contentHash: `sha256:${'b'.repeat(64)}`,
    path: 'skills/schema-test',
    files: [{
      path: 'SKILL.md',
      contentBase64: 'IyBTY2hlbWEgdGVzdAo=',
      sha256: `sha256:${'c'.repeat(64)}`,
    }],
  }],
  riskClass: 'R3',
  targetSelectors: { organizationAgentIds: [], deviceIds: [], workspaceIds: [], providers: ['codex'] },
  activationPolicy: 'next_session',
  rollbackBundleId: '22222222-2222-4222-8222-222222222222',
  evaluationReceiptId: 'schema-test-evaluation',
  bundleHash: `sha256:${'d'.repeat(64)}`,
  createdAt: '2026-08-16T00:00:00.000Z',
  expiresAt: '2026-08-17T00:00:00.000Z',
  signature: 'schema-test-signature',
};
if (!validateSkillBundle?.(inlineSkillBundle)) {
  throw new Error(`Signed inline skill bundle is invalid: ${ajv.errorsText(validateSkillBundle?.errors)}`);
}
if (validateSkillBundle({ ...inlineSkillBundle, approval: { approvedBy: 'user' } })) {
  throw new Error('Skill bundle schema accepted undeclared approval metadata.');
}
if (validateSkillBundle({
  ...inlineSkillBundle,
  skills: [{ ...inlineSkillBundle.skills[0], files: [{ ...inlineSkillBundle.skills[0].files[0], path: '../SKILL.md' }] }],
})) {
  throw new Error('Skill bundle schema accepted a traversing inline file path.');
}
for (const path of ['./SKILL.md', 'nested//SKILL.md', 'nested/./SKILL.md', 'nested/../SKILL.md']) {
  if (validateSkillBundle({
    ...inlineSkillBundle,
    skills: [{ ...inlineSkillBundle.skills[0], files: [{ ...inlineSkillBundle.skills[0].files[0], path }] }],
  })) {
    throw new Error(`Skill bundle schema accepted a non-canonical inline file path: ${path}`);
  }
}
if (!validateSkillBundle({
  ...inlineSkillBundle,
  skills: [{ ...inlineSkillBundle.skills[0], path: 'skills/schema-test/nested' }],
})) {
  throw new Error(`Skill bundle schema rejected a canonical nested skill path: ${ajv.errorsText(validateSkillBundle?.errors)}`);
}

const validateKeysetTelemetry = ajv.getSchema('https://schemas.dharma-ai.io/device-keyset-telemetry/v1');
const keysetTelemetry = { schema: 'dharma.device-keyset-telemetry/v1', heldKeysetGeneration: 4,
  heldKeysetExpiresAt: '2026-11-26T18:35:00.000Z', relayAutostartEnabled: true };
if (!validateKeysetTelemetry?.(keysetTelemetry)
  || !validateKeysetTelemetry({ schema: 'dharma.device-keyset-telemetry/v1', heldKeysetGeneration: null, heldKeysetExpiresAt: null })) {
  throw new Error(`Device keyset telemetry is invalid: ${ajv.errorsText(validateKeysetTelemetry?.errors)}`);
}
for (const override of [{ heldKeysetGeneration: 0 }, { heldKeysetGeneration: 1.5 }, { heldKeysetGeneration: '4' },
  { heldKeysetExpiresAt: 'tomorrow' }, { relayAutostartEnabled: 'yes' }, { relayAutostartEnabled: null },
  { deviceSecret: 'never-persist' }]) {
  if (validateKeysetTelemetry({ ...keysetTelemetry, ...override })) {
    throw new Error('Device keyset telemetry schema accepted a malformed value or an unknown field.');
  }
}

// Task receipt revision 2: every receipt names the command sandbox the task was admitted with.
const validateTaskReceipt = ajv.getSchema('https://schemas.dharma-ai.io/task-receipt/v2');
const receiptTaskId = '33333333-3333-4333-8333-333333333333';
const sandboxedReceipt = {
  schema: 'dharma.task-receipt/v2', taskId: receiptTaskId, status: 'completed',
  worktree: '/home/relay/.dharma/relay/worktrees/33333333-3333-4333-8333-333333333333',
  branch: `dharma/task/${receiptTaskId}`,
  commandResults: [{ commandId: 'npm.test', exitCode: 0, signal: null, timedOut: false,
    stdoutSha256: `sha256:${'1'.repeat(64)}`, stderrSha256: `sha256:${'0'.repeat(64)}`, stdout: '', stderr: '' }],
  startedAt: '2026-11-28T00:00:00.000Z', completedAt: '2026-11-28T00:00:05.000Z',
  commandSandbox: { state: 'sandboxed', host: 'linux', bwrapPath: '/usr/bin/bwrap', bwrapVersion: '0.9.0',
    bwrapSha256: `sha256:${'a'.repeat(64)}`, policy: 'bwrap-policy/2',
    probe: { result: 'passed', checks: ['outside_canary_hidden', 'network_denied'], probedAt: '2026-11-27T23:59:59.000Z' } },
};
for (const valid of [sandboxedReceipt, { ...sandboxedReceipt, commandSandbox: { state: 'not_used' } },
  { ...sandboxedReceipt, commandSandbox: { state: 'unavailable' } },
  { ...sandboxedReceipt, commandSandbox: { ...sandboxedReceipt.commandSandbox, host: 'wsl2', bwrapPath: '/bin/bwrap' } }]) {
  if (!validateTaskReceipt?.(valid)) {
    throw new Error(`Task receipt is invalid: ${ajv.errorsText(validateTaskReceipt?.errors)}`);
  }
}
const tuple = sandboxedReceipt.commandSandbox;
for (const override of [{ schema: undefined }, { commandSandbox: undefined }, { commandSandbox: { ...tuple, bwrapPath: 'bwrap' } },
  { commandSandbox: { ...tuple, bwrapSha256: 'sha256:abc' } }, { commandSandbox: { ...tuple, host: 'darwin' } },
  { commandSandbox: { ...tuple, policy: 'custom' } }, { commandSandbox: { ...tuple, probe: { ...tuple.probe, result: 'failed' } } },
  { commandSandbox: { ...tuple, probe: { ...tuple.probe, checks: [] } } }, { commandSandbox: { ...tuple, layout: {} } },
  { commandSandbox: { state: 'not_used', bwrapPath: '/usr/bin/bwrap' } }, { deviceSecret: 'never-persist' }]) {
  if (validateTaskReceipt(JSON.parse(JSON.stringify({ ...sandboxedReceipt, ...override })))) {
    throw new Error('Task receipt schema accepted a receipt without a valid command sandbox, or an unknown field.');
  }
}

const returnIds = { request: '11111111-1111-4111-8111-111111111111', threadId: '22222222-2222-4222-8222-222222222222' };
const returnWake = { schema: 'dharma.local-return-wake/v1', ...returnIds, organizationId: 'org_schema_test',
  deviceId: '33333333-3333-4333-8333-333333333333', bindingId: '44444444-4444-4444-8444-444444444444',
  revision: 1, name: 'helper', foreground: true, sender: { name: 'lead',
    membershipId: '55555555-5555-4555-8555-555555555555', deviceId: '66666666-6666-4666-8666-666666666666' },
  consentedAt: '2026-12-31T09:00:00.000Z', issuedAt: '2026-12-31T10:00:00.000Z', expiresAt: '2026-12-31T10:04:00.000Z' };
const returnClaim = { schema: 'dharma.local-return-claim/v1', ...returnIds, at: '2026-12-31T10:01:00.000Z',
  messageId: '77777777-7777-4777-8777-777777777777', queueId: '88888888-8888-4888-8888-888888888888' };
for (const [name, record, overrides] of [
  ['local-return-wake', returnWake, [{ foreground: false }, { revision: 0 }, { name: 'Helper' }, { threadId: 'latest' },
    { expiresAt: 'tomorrow' }, { sender: { ...returnWake.sender, message: 'private text' } }]],
  ['local-return-claim', returnClaim, [{ queueId: 'latest' }, { at: '2026-12-31' }]],
]) {
  const validate = ajv.getSchema(`https://schemas.dharma-ai.io/${name}/v1`);
  if (!validate?.(record)) throw new Error(`${name} record is invalid: ${ajv.errorsText(validate?.errors)}`);
  const incomplete = Object.keys(record).map(key => Object.fromEntries(Object.entries(record).filter(([other]) => other !== key)));
  for (const wrong of [...incomplete, ...[{ schema: 'dharma.other/v1' }, { message: 'private text' }, ...overrides]
    .map(override => ({ ...record, ...override }))]) {
    if (validate(wrong)) throw new Error(`${name} schema accepted an incomplete, widened or malformed record.`);
  }
}

process.stdout.write(`${JSON.stringify({ ok: true, schemas: names.length })}\n`);
