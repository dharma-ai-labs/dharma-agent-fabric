import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { signCanonicalObject } from '@dharma-ai-labs/agent-fabric-contracts';
import type { TrajectoryCapsule } from '@dharma-ai-labs/agent-fabric-evidence-reduction';
import { verifyServerAuthorizedPolicy, type OrganizationPolicy } from '@dharma-ai-labs/agent-fabric-policy';
import { serializeRelayWork } from './repositoryRelaySupervisor.js';
import {
  RELAY_SESSION_CAPTURE_TICK_MS,
  captureSessionSegments,
  runRelaySessionCaptureTick,
  type SessionSegmentCaptureInput,
  type SessionSegmentCaptureReport,
} from './sessionSegmentCapture.js';

const ORGANIZATION = 'org_test';
const DEVICE = '22222222-2222-4222-8222-222222222222';
const WORKSPACE_ID = '33333333-3333-4333-8333-333333333333';

const policy = (maximumCapsuleBytes: number): OrganizationPolicy => ({
  schema: 'dharma.organization-policy/v1', organizationId: ORGANIZATION, revision: 'rev_segments',
  evidence: {
    defaultMode: 'deep', registeredWorkspaceOnly: true, excludePaths: [], maximumCapsuleBytes,
    maximumDailyUploadBytes: 500_000_000, maximumExpansionBytes: 100_000, pseudonymizeIdentity: true,
  },
  tasks: { defaultNetwork: 'deny', defaultGit: 'task_branch', allowedCommands: {}, writePaths: [], requireLocalConfirmationFor: [] },
  skills: { automaticInstall: true, automaticPromotionMaxRisk: 'R2', canaryPercent: 10 },
  retention: {}, budgets: {},
});

// A content-disclosure policy as the CLI holds it after verifying HQ's signed authorization.
function contentPolicy(maximumCapsuleBytes: number): OrganizationPolicy {
  const keys = generateKeyPairSync('ed25519');
  const disclosure = {
    mode: 'customer_authorized_content' as const, consentReceiptId: 'consent_segments_test',
    allowedContentClasses: ['native_provider_payload' as const],
  };
  const now = Date.now();
  const unsigned = {
    schema: 'dharma.workspace-policy-authorization/v1' as const, organizationId: ORGANIZATION, workspaceId: WORKSPACE_ID,
    policy: { revision: 'rev_segments', evidence: {
      automaticDisclosure: disclosure, maximumCapsuleBytes, maximumDailyUploadBytes: 500_000_000,
      maximumExpansionBytes: 100_000, excludePaths: [], pseudonymizeIdentity: true as const,
    } },
    issuedAt: new Date(now - 60_000).toISOString(), expiresAt: new Date(now + 3_600_000).toISOString(), keyVersion: 'test',
  };
  const base = policy(maximumCapsuleBytes);
  return verifyServerAuthorizedPolicy({
    policy: { ...base, schema: 'dharma.organization-policy/v2', evidence: { ...base.evidence, automaticDisclosure: disclosure },
      serverAuthorization: { ...unsigned, signature: signCanonicalObject(unsigned, keys.privateKey) } },
    publicKeyEd25519: keys.publicKey.export({ format: 'jwk' }).x!, organizationId: ORGANIZATION, workspaceId: WORKSPACE_ID,
    now: new Date(now),
  });
}

const at = (second: number) => new Date(Date.UTC(2026, 10, 18, 8, 0, 0) + second * 1_000).toISOString();

// One turn of many tool exchanges, as a long agent run writes it.
function longTurn(cwd: string, tools: number) {
  const records: Array<Record<string, unknown>> = [
    { type: 'user', cwd, timestamp: at(0), message: { role: 'user', content: 'start a long task' } },
  ];
  for (let tool = 0; tool < tools; tool += 1) {
    records.push(
      { type: 'assistant', cwd, timestamp: at(1 + tool * 2), message: { role: 'assistant', content: [
        { type: 'tool_use', id: `toolu_${tool}`, name: 'Read', input: { file_path: `src/module-${tool % 97}/file-${tool}.ts` } },
      ] } },
      { type: 'user', cwd, timestamp: at(2 + tool * 2), message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: `toolu_${tool}`, content: `line ${tool} ${'y'.repeat(100 + (tool % 50))}` },
      ] } },
    );
  }
  records.push({ type: 'assistant', cwd, timestamp: at(2 + tools * 2), message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } });
  return records;
}

async function longSession(prefix: string, tools: number) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const workspace = join(root, 'repo');
  await mkdir(workspace);
  const canonical = await realpath(workspace);
  const source = join(root, 'session.jsonl');
  await writeFile(source, `${longTurn(canonical, tools).map((record) => JSON.stringify(record)).join('\n')}\n`);
  return { root, workspace: canonical, source, ledgerRoot: join(root, 'ledger') };
}

function memoryStore() {
  const committed: TrajectoryCapsule[] = [];
  return {
    committed,
    store: {
      async commit(item: { capsule: TrajectoryCapsule }) { committed.push(item.capsule); },
      async head() { return null; },
      async sync() {},
    } as NonNullable<SessionSegmentCaptureInput['store']>,
  };
}

test('a capture pass over one very long turn returns near its deadline and the next pass continues inside the turn', async () => {
  const base = await longSession('dharma-capture-deadline-', 20_000);
  const { store, committed } = memoryStore();
  const budgetMs = 1_000;
  // Native payloads make every record its own event, as a content-consent workspace sends them.
  const content = contentPolicy(40_000);
  // The whole turn would take far longer to size than the budget allows.
  const pass = async () => {
    const started = Date.now();
    const report = await captureSessionSegments({
      organizationId: ORGANIZATION, deviceId: DEVICE, workspaceId: WORKSPACE_ID, workspacePath: base.workspace,
      provider: 'claude', sources: [base.source], policy: content, ledgerRoot: base.ledgerRoot,
      idleMinutes: 30, store, deadline: started + budgetMs,
    });
    return { report, elapsed: Date.now() - started };
  };

  const first = await pass();
  assert.equal(first.report.stoppedReason, 'time_budget_exhausted');
  assert.ok(first.report.segments.length >= 1, 'every pass adds at least one segment');
  assert.ok(first.elapsed < budgetMs + 4_000, `the first pass took ${first.elapsed} ms against a ${budgetMs} ms budget`);

  const second = await pass();
  assert.equal(second.report.stoppedReason, 'time_budget_exhausted');
  assert.ok(second.report.segments.length >= 1);
  assert.equal(second.report.segments[0]!.index, first.report.segments.length, 'the next pass continues the same sequence');
  assert.ok(second.elapsed < budgetMs + 4_000, `the second pass took ${second.elapsed} ms against a ${budgetMs} ms budget`);
  assert.equal(new Set(committed.map((capsule) => capsule.trajectoryId)).size, committed.length, 'no segment is written twice');
  for (const capsule of committed) {
    assert.equal(capsule.localAnalysis!.toolDiscipline.unmatchedCalls, 0, 'a piece never separates a call from its result');
    assert.equal(capsule.localAnalysis!.toolDiscipline.orphanResults, 0);
  }
});

function report(overrides: Partial<SessionSegmentCaptureReport> = {}): SessionSegmentCaptureReport {
  return {
    ok: true, provider: 'claude', mode: 'sync', uploadedBytes: 0, budgetExhausted: false, stoppedReason: null,
    sessions: [], segments: [], ...overrides,
  };
}

function segment(index: number): SessionSegmentCaptureReport['segments'][number] {
  return {
    sessionId: 'session', trajectoryId: `trajectory-${index}`, index, capsuleHash: `sha256:${'0'.repeat(64)}`,
    status: 'completed', coverage: 'observed', bytes: 1, recordCount: 1,
    timeRange: { start: at(0), end: at(1) }, outcome: 'synced',
  };
}

test('task polls of other workspaces go ahead while a capture pass still has segments to write', async () => {
  const serialized = serializeRelayWork();
  const order: string[] = [];
  let poll: Promise<void> | undefined;
  await runRelaySessionCaptureTick({
    workspaceId: WORKSPACE_ID, providers: ['claude'], exclusive: serialized,
    syncPending: async () => { order.push('pending'); },
    capture: async (_provider, _deadline, storeLock) => {
      const segments = [];
      for (let index = 0; index < 4; index += 1) {
        await new Promise<void>((resume) => setImmediate(resume));
        await storeLock(async () => { order.push(`segment-${index}`); });
        segments.push(segment(index));
        // Another workspace's loop asks for the same lock to poll for a task.
        if (index === 0) poll = serialized(async () => { order.push('poll'); });
      }
      return report({ segments });
    },
    stopping: () => false,
    log: () => undefined,
  });
  await poll;
  assert.ok(order.indexOf('poll') < order.indexOf('segment-3'), `the poll waited for the whole pass: ${order.join(', ')}`);
});

test('a capture pass that overruns its budget is logged with its own code', async () => {
  let clock = 1_000_000;
  const lines: Array<Record<string, unknown>> = [];
  await runRelaySessionCaptureTick({
    workspaceId: WORKSPACE_ID, providers: ['claude', 'codex'], exclusive: serializeRelayWork(),
    syncPending: async () => undefined,
    capture: async (provider, deadline) => {
      if (provider === 'codex') return report({ provider });
      clock = deadline + 90_000;
      return report({ stoppedReason: 'time_budget_exhausted', segments: [segment(0)] });
    },
    stopping: () => false,
    log: (line) => { lines.push(line); },
    now: () => clock,
  });
  const overrun = lines.find((line) => line.event === 'relay_session_capture_overrun');
  assert.ok(overrun, `no overrun line in ${JSON.stringify(lines)}`);
  assert.deepEqual(overrun, {
    event: 'relay_session_capture_overrun', workspaceId: WORKSPACE_ID, provider: 'claude',
    budgetMs: RELAY_SESSION_CAPTURE_TICK_MS, elapsedMs: RELAY_SESSION_CAPTURE_TICK_MS + 90_000, overrunMs: 90_000,
    segments: 1, stoppedReason: 'time_budget_exhausted',
  });

  // A pass that ends within its budget logs nothing.
  const quiet: Array<Record<string, unknown>> = [];
  await runRelaySessionCaptureTick({
    workspaceId: WORKSPACE_ID, providers: ['claude'], exclusive: serializeRelayWork(),
    syncPending: async () => undefined,
    capture: async () => report({ segments: [segment(0)] }),
    stopping: () => false,
    log: (line) => { quiet.push(line); },
    now: () => clock,
  });
  assert.deepEqual(quiet, []);
});
