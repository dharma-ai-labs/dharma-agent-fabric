import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { compileFunction } from 'node:vm';
import test, { type TestContext } from 'node:test';
import ts from 'typescript';
import { sha256 } from '@dharma-ai-labs/agent-fabric-contracts';
import { LocalVault } from '@dharma-ai-labs/agent-fabric-local-vault';
import { AgentFabricRequestError, isDefinitiveAgentFabricRejection } from '@dharma-ai-labs/agent-fabric-relay-client';
import { assertRecoveredTaskWorkspacePolicy, isDailyContentLimit, recoveredTaskPolicyWasSuperseded } from './index.js';

const TASK = '11111111-1111-4111-8111-111111111111';
const RECEIPT = `sha256:${'b'.repeat(64)}`;
const LIMIT = 'content_daily_limit_exceeded';

// Runs the real recovery and upload of a finished signed task against a real local vault. The capsule contract,
// its policy check and the server are fixtures; their own tests cover them.
async function fixture(t: TestContext, failure: { ledger?: Error; server?: Error }) {
  const root = await mkdtemp(join(tmpdir(), 'dharma-task-daily-limit-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const masterKey = randomBytes(32);
  const open = () => LocalVault.open({ root, masterKey });
  const rawTurn = Buffer.from('synthetic finished task');
  const capsule = { schema: 'dharma.trajectory-capsule/v3', trajectoryId: 'trajectory-1', revision: 1,
    capsuleHash: `sha256:${'c'.repeat(64)}`, taskId: TASK, workspaceId: 'workspace', events: [], evidenceRefs: [],
    captureProvenance: {}, redactionReceipt: { policyRevision: 'policy-1' } };
  const vault = await open();
  await vault.stageTaskCompletionRecovery(TASK, Buffer.from(JSON.stringify({
    schema: 'dharma.signed-task-trajectory-recovery/v1', taskId: TASK, workspaceId: 'workspace',
    prepared: { capsule, rawTurnBase64: rawTurn.toString('base64'), rawContentId: sha256(rawTurn),
      session: { sessionId: `sha256:${'d'.repeat(64)}`, provider: 'codex', sourcePath: 'synthetic', coverage: 'complete',
        endedAt: '2026-12-23T12:00:00.000Z' } },
  })));
  vault.close();
  const acknowledged: string[] = [];
  const fabric = {
    listRecoveredTaskCompletions: () => [{ taskId: TASK, receiptHash: RECEIPT, trajectoryCapsuleHash: capsule.capsuleHash }],
    syncTrajectory: async () => { if (failure.server) throw failure.server; return { ok: true }; },
    acknowledgeRecoveredTaskCompletion: async (taskId: string, receiptHash: string) => {
      assert.equal(receiptHash, RECEIPT); acknowledged.push(taskId);
    },
  };
  const policy = { organizationId: 'org_test', revision: 'policy-1' };
  const dependencies: Record<string, unknown> = {
    resolve, sha256, Buffer, isDailyContentLimit, DAILY_CONTENT_LIMIT_CODE: LIMIT, SCHEMAS: 'schemas',
    dharmaHome: () => root, rawLocalRetentionDays: () => 30, openBootstrapVault: open,
    registry: async () => [{ workspaceId: 'workspace', organizationId: 'org_test', path: root }],
    refreshVerifiedWorkspacePolicyForTransmission: async () => policy,
    assertRecoveredTaskWorkspacePolicy, recoveredTaskPolicyWasSuperseded,
    assertCapsuleIntegrity: () => {}, assertCapsuleAuthorizedByCurrentPolicy: () => {},
    validateContract: async () => ({ ok: true }), trajectoryCapsuleSchemaId: () => 'synthetic',
    reserveDailyContentUpload: async () => { if (failure.ledger) throw failure.ledger; },
    isDefinitiveAgentFabricRejection, CAPSULE_CONTRACT_REJECTION_CODES: new Set(['skill_attribution_invalid']),
  };
  const source = ts.createSourceFile('index.ts', await readFile(new URL('../src/index.ts', import.meta.url), 'utf8'),
    ts.ScriptTarget.Latest, true);
  const functions = ['definitiveCapsuleContractRejection', 'syncSignedTaskTrajectory', 'finalizeRecoveredSignedTaskTrajectories'].map(name => {
    const matches = source.statements.filter(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
    assert.equal(matches.length, 1, name);
    return matches[0]!.getText(source);
  });
  const compiled = ts.transpileModule(functions.join('\n'), { compilerOptions: {
    target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.CommonJS } }).outputText.replaceAll('import.meta.dirname', 'SCHEMAS');
  const finalize = compileFunction(`${compiled}\nreturn finalizeRecoveredSignedTaskTrajectories;`,
    ['exports', ...Object.keys(dependencies)])({}, ...Object.values(dependencies)) as
    (fabric: unknown, policy: unknown) => Promise<Array<{ taskId: string; trajectory: Record<string, unknown> }>>;
  const state = async () => {
    const current = await open();
    try {
      return { queued: (await current.listPendingCapsuleSyncs()).map(item => item.trajectoryId),
        recovery: await current.getTaskCompletionRecovery(TASK) !== null, acknowledged: [...acknowledged] };
    } finally { current.close(); }
  };
  return { run: () => finalize(fabric, policy), state };
}

for (const [source, failure] of [
  ['the server', { server: Object.assign(new Error('synthetic limit'), { serverCode: LIMIT }) }],
  ['this device', { ledger: Object.assign(new Error('synthetic limit'), { code: LIMIT }) }],
] as const) {
  test(`a finished task waits in the upload queue when ${source} reports the used-up daily limit`, async t => {
    const f = await fixture(t, failure);
    assert.deepEqual(await f.run(), [{ taskId: TASK, trajectory: { ok: false, status: 'queued', reason: LIMIT,
      trajectoryId: 'trajectory-1', revision: 1 } }]);
    assert.deepEqual(await f.state(), { queued: ['trajectory-1'], recovery: false, acknowledged: [TASK] });
  });
}

test('a finished task whose session the server refuses for good is left to the upload queue, which retires it', async t => {
  const f = await fixture(t, { server: new AgentFabricRequestError({ error: { code: 'skill_attribution_invalid',
    message: 'the installation changed' } }, 409, true) });
  assert.deepEqual(await f.run(), [{ taskId: TASK, trajectory: { ok: false, status: 'queued', reason: 'skill_attribution_invalid',
    trajectoryId: 'trajectory-1', revision: 1 } }]);
  assert.deepEqual(await f.state(), { queued: ['trajectory-1'], recovery: false, acknowledged: [TASK] });
});

test('a finished task that another failure stops keeps its completion for the next start', async t => {
  const f = await fixture(t, { server: Object.assign(new Error('synthetic outage'), { serverCode: 'internal_error' }) });
  await assert.rejects(f.run(), /synthetic outage/);
  assert.deepEqual(await f.state(), { queued: ['trajectory-1'], recovery: true, acknowledged: [] });
});

test('a finished task whose upload is accepted leaves nothing behind', async t => {
  const f = await fixture(t, {});
  assert.deepEqual(await f.run(), [{ taskId: TASK, trajectory: { ok: true } }]);
  assert.deepEqual(await f.state(), { queued: [], recovery: false, acknowledged: [TASK] });
});
