import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { access, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { signCanonicalObject, validateTaskEnvelopeContract } from '@dharma-ai-labs/agent-fabric-contracts';
import type { OrganizationPolicy } from '@dharma-ai-labs/agent-fabric-policy';
import * as taskRunner from './index.js';
import { executeTask, FileTaskReceiptStore, type TaskEnvelope } from './index.js';

// A contained task (taskClass "contained", capability contained_task_linux_v1) is dispatched without an
// action decision because every effect stays in its own task copy. The runner therefore admits it only on
// a Linux host with a usable command sandbox, network denied, Git limited to the local task branch and no
// write into Git metadata. Anything else is refused before a worktree, provider or command starts.

const REFUSAL_CODE = 'contained_task_refused';
const CAPABILITY = 'contained_task_linux_v1';

const USABLE_SANDBOX = {
  usable: true as const, host: 'linux' as const, bwrapPath: '/usr/bin/bwrap', bwrapVersion: '0.9.0',
  bwrapSha256: `sha256:${'a'.repeat(64)}`, policy: 'bwrap-policy/2',
  layout: { bin: 'symlink', sbin: 'symlink', lib: 'symlink', lib32: 'absent', lib64: 'symlink', libx32: 'absent' } as const,
  nodePrefix: '/usr', bindNodePrefix: false, nodeMounts: [], disableUserns: true,
  probe: { checks: ['network_denied'], probedAt: '2026-11-28T00:00:00.000Z' },
};

async function fixture(t: TestContext) {
  const root = await mkdtemp(resolve(tmpdir(), 'dharma-contained-task-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = resolve(root, 'workspace');
  await mkdir(workspace);
  for (const argv of [['init', '-q'], ['config', 'user.email', 'contained-fixture'],
    ['config', 'user.name', 'Contained Fixture'], ['commit', '--allow-empty', '-qm', 'initial']]) {
    assert.equal(spawnSync('git', argv, { cwd: workspace, windowsHide: true }).status, 0);
  }
  const policy: OrganizationPolicy = {
    schema: 'dharma.organization-policy/v1', organizationId: 'org_test', revision: '1',
    evidence: { defaultMode: 'deep', registeredWorkspaceOnly: true, excludePaths: [], maximumCapsuleBytes: 1,
      maximumDailyUploadBytes: 1, maximumExpansionBytes: 1 },
    tasks: {
      defaultNetwork: 'deny', defaultGit: 'task_branch', writePaths: ['src/**', '.git/**'], requireLocalConfirmationFor: [],
      allowedCommands: { 'test.unit': { argv: [process.execPath, '-e', '0'], timeoutSeconds: 5 } },
    },
    skills: { automaticInstall: true, automaticPromotionMaxRisk: 'R2', canaryPercent: 10 }, retention: {}, budgets: {},
  };
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const signed = (overrides: { authority?: Record<string, unknown>; envelope?: Record<string, unknown> } = {}) => {
    const unsigned = {
      schema: 'dharma.task/v1' as const, taskId: randomUUID(), organizationId: 'org_test', workspaceId: 'workspace',
      taskType: 'external_request' as const, taskClass: 'contained', target: { deviceId: 'device', provider: 'codex' },
      requiredCapabilities: [CAPABILITY],
      skillBundle: null, instructions: 'Fix the parser.', requiredSkills: [],
      authority: { readPaths: ['.'], writePaths: ['src/**'], commands: [], network: 'deny', git: 'task_branch',
        ...overrides.authority },
      execution: { isolation: 'git_worktree' as const, timeoutSeconds: 10, leaseSeconds: 20, maximumConcurrentAgents: 1 },
      acceptance: { commands: [], requiredArtifacts: [] },
      budget: { mode: 'byok_local' as const, maximumDharmaCostCents: 0 },
      createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(), nonce: randomUUID(),
      ...overrides.envelope,
    };
    for (const [key, value] of Object.entries(unsigned)) if (value === undefined) delete (unsigned as Record<string, unknown>)[key];
    return { ...unsigned, signature: signCanonicalObject(unsigned, privateKey) } as unknown as TaskEnvelope;
  };
  const relayStateDirectory = resolve(root, 'state');
  const receiptStore = new FileTaskReceiptStore(resolve(root, 'receipts'));
  return { signed, relayStateDirectory, receiptStore,
    input: { policy, workspace, relayStateDirectory, serverPublicKey: publicKey, receiptStore } };
}

const completed = async () => ({
  provider: 'codex' as const, exitCode: 0, signal: null, timedOut: false, stdout: 'done', stderr: '',
  stdoutSha256: `sha256:${'1'.repeat(64)}`, stderrSha256: `sha256:${'0'.repeat(64)}`,
});

const assertContainedRefusal = (reason: string) => (error: unknown) => {
  const RefusalError = Reflect.get(taskRunner, 'ContainedTaskRefusedError') as (new (...args: never[]) => Error) | undefined;
  assert.equal(typeof RefusalError, 'function', 'task-runner exports ContainedTaskRefusedError');
  assert.ok(error instanceof RefusalError!);
  assert.equal(Reflect.get(error, 'code'), REFUSAL_CODE);
  assert.equal(Reflect.get(error, 'reason'), reason);
  return true;
};

test('the task envelope contract accepts the contained class and its Linux capability', async (t) => {
  const f = await fixture(t);
  const unsigned = { ...(f.signed() as unknown as Record<string, unknown>) };
  delete unsigned.signature;
  assert.deepEqual(validateTaskEnvelopeContract(unsigned), { ok: true });
  assert.equal(validateTaskEnvelopeContract({ ...unsigned, taskClass: 'consequential' }).ok, false);
});

test('a contained task runs on a Linux host with a usable sandbox and its receipt names the class', async (t) => {
  const f = await fixture(t);
  const task = f.signed();
  const receipt = await executeTask({ ...f.input, task, registeredCommandSandbox: USABLE_SANDBOX, providerExecutor: completed });
  assert.equal(receipt.status, 'completed');
  assert.equal(Reflect.get(receipt, 'taskClass'), 'contained');
});

const PINNED_BUNDLE = { bundleId: randomUUID(), bundleHash: `sha256:${'a'.repeat(64)}` };
const REQUIRED_SKILL = { skillId: 'dharma-agent-fabric', version: '2.0.0', commit: 'b'.repeat(40), contentHash: `sha256:${'c'.repeat(64)}` };

test('a write task with a required skill is told that its copy is not the enrolled workspace', async (t) => {
  const f = await fixture(t);
  const task = f.signed({ envelope: { skillBundle: PINNED_BUNDLE, requiredSkills: [REQUIRED_SKILL] } });
  let instructions = '';
  const receipt = await executeTask({ ...f.input, task, registeredCommandSandbox: USABLE_SANDBOX,
    ...{ verifiedSkillBundle: PINNED_BUNDLE },
    providerExecutor: async (input) => { instructions = input.instructions; return completed(); } });
  assert.equal(receipt.status, 'completed');
  assert.match(instructions, /isolated temporary task worktree, not the enrolled repository workspace/);
  assert.match(instructions, /Do not run dharma skills verify/);
  assert.match(instructions, /not a reason to stop/);
  assert.ok(instructions.includes(PINNED_BUNDLE.bundleId));
  assert.ok(instructions.includes(PINNED_BUNDLE.bundleHash));
  assert.doesNotMatch(instructions, /dharma_task_knowledge/, 'a write task has no knowledge tools');
});

test('the runner claims a verified bundle only when the relay passed the one the task pins', async (t) => {
  const f = await fixture(t);
  let calls = 0, instructions = '';
  const providerExecutor = async (input: { instructions: string }) => { calls++; instructions = input.instructions; return completed(); };
  const envelope = { skillBundle: PINNED_BUNDLE, requiredSkills: [REQUIRED_SKILL] };
  await executeTask({ ...f.input, task: f.signed({ envelope }), registeredCommandSandbox: USABLE_SANDBOX, providerExecutor });
  assert.equal(calls, 1);
  assert.doesNotMatch(instructions, /relay verified/);
  for (const other of [{ ...PINNED_BUNDLE, bundleId: randomUUID() }, { ...PINNED_BUNDLE, bundleHash: `sha256:${'d'.repeat(64)}` }]) {
    await assert.rejects(executeTask({ ...f.input, task: f.signed({ envelope }), registeredCommandSandbox: USABLE_SANDBOX,
      ...{ verifiedSkillBundle: other }, providerExecutor }), /does not match the signed task/);
  }
  assert.equal(calls, 1, 'the provider does not start for a mismatched bundle');
});

test('a receipt counts the files the task changed, and shows zero when nothing changed', async (t) => {
  const f = await fixture(t);
  const idle = await executeTask({ ...f.input, task: f.signed(), registeredCommandSandbox: USABLE_SANDBOX, providerExecutor: completed });
  assert.equal(idle.status, 'completed');
  assert.equal(Reflect.get(idle, 'changedFileCount'), 0);
  const edited = await executeTask({ ...f.input, task: f.signed(), registeredCommandSandbox: USABLE_SANDBOX,
    providerExecutor: async ({ workspace }) => {
      await mkdir(resolve(workspace, 'src'));
      await writeFile(resolve(workspace, 'src', 'a.mjs'), 'export const a = 1;\n');
      await writeFile(resolve(workspace, 'src', 'b.mjs'), 'export const b = 2;\n');
      return completed();
    } });
  assert.equal(edited.status, 'completed');
  assert.equal(Reflect.get(edited, 'changedFileCount'), 2);
  await f.receiptStore.put(edited);
  for (const changedFileCount of [-1, 1.5, '2', null]) {
    await assert.rejects(f.receiptStore.put({ ...edited, changedFileCount } as unknown as typeof edited), /Task receipt is invalid/);
  }
});

for (const [name, sandbox, overrides, reason] of [
  ['no sandbox (Windows or macOS relay)', undefined, {}, 'linux_sandbox_unavailable'],
  ['an unusable sandbox', { usable: false, reason: 'platform_unsupported', detail: 'd', fix: 'f' }, {}, 'linux_sandbox_unavailable'],
  ['a WSL2 sandbox', { ...USABLE_SANDBOX, host: 'wsl2' }, {}, 'linux_sandbox_unavailable'],
  ['network beyond deny', USABLE_SANDBOX, { authority: { network: 'package_registry_only' } }, 'network_not_denied'],
  ['allowlisted domains', USABLE_SANDBOX, { authority: { allowlistedDomains: ['example.com'] } }, 'network_not_denied'],
  ['a write into Git metadata', USABLE_SANDBOX, { authority: { writePaths: ['.git/hooks/pre-commit'] } }, 'write_outside_task_copy'],
  ['a class without its capability', USABLE_SANDBOX, { envelope: { requiredCapabilities: undefined } }, 'class_capability_mismatch'],
  ['a capability without its class', USABLE_SANDBOX, { envelope: { taskClass: undefined } }, 'class_capability_mismatch'],
  // Claude loads host ~/.claude settings, MCP servers and hooks, which can push or write outside the copy.
  ['a Claude target', USABLE_SANDBOX, { envelope: { target: { deviceId: 'device', provider: 'claude' } } }, 'provider_not_contained'],
] as const) {
  test(`a contained task with ${name} is refused before the provider starts`, async (t) => {
    const f = await fixture(t);
    const task = f.signed(overrides as never);
    let providerCalls = 0;
    await assert.rejects(executeTask({ ...f.input, task, registeredCommandSandbox: sandbox as never,
      providerExecutor: async () => { providerCalls++; throw new Error('provider must not start'); } }),
    assertContainedRefusal(reason));
    assert.equal(providerCalls, 0);
    assert.equal(await access(resolve(f.relayStateDirectory, 'worktrees', task.taskId)).then(() => true, () => false), false);
    assert.equal(await f.receiptStore.get(task.taskId), null);
  });
}

test('the relay and the runner share one predicate for contained tasks', () => {
  const isContained = Reflect.get(taskRunner, 'isContainedTaskEnvelope') as ((task: unknown) => boolean) | undefined;
  assert.equal(typeof isContained, 'function', 'task-runner exports isContainedTaskEnvelope');
  assert.equal(isContained!({ taskClass: 'contained' }), true);
  assert.equal(isContained!({ requiredCapabilities: [CAPABILITY] }), true);
  assert.equal(isContained!({ requiredCapabilities: ['action_decision_receipts_v1'] }), false);
  assert.equal(isContained!({}), false);
});

test('a relay advertises the contained-task runner only for Codex on a usable Linux sandbox', async (t) => {
  const f = await fixture(t);
  const capability = Reflect.get(taskRunner, 'containedTaskRunnerCapability') as
    ((input: { provider: string; sandbox: unknown; policy: OrganizationPolicy; now: Date }) => Record<string, unknown> | null) | undefined;
  assert.equal(typeof capability, 'function', 'task-runner exports containedTaskRunnerCapability');
  const now = new Date('2026-12-20T00:00:00.000Z');
  assert.deepEqual(capability!({ provider: 'codex', sandbox: USABLE_SANDBOX, policy: f.input.policy, now }), {
    protocol: 'contained_tasks_v1', protocolVersion: 1, state: 'available', host: 'linux', commandSandbox: 'bubblewrap',
    registeredCommandIds: ['test.unit'], selfTestedAt: now.toISOString(), freshUntil: '2026-12-20T01:00:00.000Z',
  });
  assert.equal(capability!({ provider: 'claude', sandbox: USABLE_SANDBOX, policy: f.input.policy, now }), null);
  assert.equal(capability!({ provider: 'agy', sandbox: USABLE_SANDBOX, policy: f.input.policy, now }), null);
  assert.equal(capability!({ provider: 'codex', sandbox: undefined, policy: f.input.policy, now }), null);
  assert.equal(capability!({ provider: 'codex', sandbox: { ...USABLE_SANDBOX, host: 'wsl2' }, policy: f.input.policy, now }), null);
});

test('a contained write into Git metadata is refused whatever its case or separator', () => {
  const base = { taskClass: 'contained', requiredCapabilities: [CAPABILITY], target: { deviceId: 'device', provider: 'codex' } };
  const authority = (writePaths: string[]) => ({ writePaths, network: 'deny', git: 'task_branch' });
  type Admitted = Parameters<typeof taskRunner.assertContainedTaskAdmission>[0];
  for (const path of ['.GIT/config', 'vendor\\.git\\config', 'a/.Git/x', '.git', 'src/.gIt/HEAD']) {
    assert.throws(() => taskRunner.assertContainedTaskAdmission({ ...base, authority: authority([path]) } as Admitted, USABLE_SANDBOX),
      assertContainedRefusal('write_outside_task_copy'), path);
  }
  for (const path of ['src/.gitignore', 'src/git/x', '.github/workflows/ci.yml', 'a/.gitkeep']) {
    assert.doesNotThrow(() => taskRunner.assertContainedTaskAdmission({ ...base, authority: authority([path]) } as Admitted, USABLE_SANDBOX), path);
  }
});
