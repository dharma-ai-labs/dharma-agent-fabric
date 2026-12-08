import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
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
  const { cpuMs, ...fields } = overrun;
  assert.equal(typeof cpuMs, 'number');
  assert.deepEqual(fields, {
    event: 'relay_session_capture_overrun', workspaceId: WORKSPACE_ID, provider: 'claude',
    budgetMs: RELAY_SESSION_CAPTURE_TICK_MS, elapsedMs: RELAY_SESSION_CAPTURE_TICK_MS + 90_000, lockWaitMs: 0,
    captureMs: RELAY_SESSION_CAPTURE_TICK_MS + 90_000, overrunMs: 90_000, segments: 1, stoppedReason: 'time_budget_exhausted',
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

test('time spent waiting for the work lock behind other workspaces is not a capture overrun', async () => {
  let clock = 5_000_000;
  const serialized = serializeRelayWork();
  const lines: Array<Record<string, unknown>> = [];
  let release!: () => void;
  const released = new Promise<void>((resume) => { release = resume; });
  let held: Promise<void> | undefined;
  const tick = await runRelaySessionCaptureTick({
    workspaceId: WORKSPACE_ID, providers: ['claude'], exclusive: serialized,
    syncPending: async () => undefined,
    capture: async (_provider, deadline, storeLock) => {
      // The pass itself takes 2 s of its 30 s budget.
      clock += 2_000;
      // Another workspace's task holds the lock for 90 s; the pass waits for it to store its segment.
      held = serialized(async () => { await released; });
      setImmediate(() => { clock += 90_000; release(); });
      await storeLock(async () => undefined);
      clock += 1_000;
      assert.ok(clock - deadline > 5_000, 'the wall clock is past the deadline and its grace period');
      return report({ segments: [segment(0)] });
    },
    stopping: () => false,
    log: (line) => { lines.push(line); },
    now: () => clock,
  });
  await held;
  assert.deepEqual(lines.filter((line) => line.event === 'relay_session_capture_overrun'), [],
    `a lock wait was logged as an overrun: ${JSON.stringify(lines)}`);
  assert.equal(tick.overruns, 0);
});

test('an overrun line separates capture time from lock waits', async () => {
  let clock = 9_000_000;
  const serialized = serializeRelayWork();
  const lines: Array<Record<string, unknown>> = [];
  let release!: () => void;
  const released = new Promise<void>((resume) => { release = resume; });
  let held: Promise<void> | undefined;
  await runRelaySessionCaptureTick({
    workspaceId: WORKSPACE_ID, providers: ['claude'], exclusive: serialized,
    syncPending: async () => undefined,
    capture: async (_provider, deadline, storeLock) => {
      held = serialized(async () => { await released; });
      setImmediate(() => { clock += 20_000; release(); });
      await storeLock(async () => undefined);
      // The capture work itself runs 40 s past the deadline.
      clock = deadline + 20_000 + 40_000;
      return report({ stoppedReason: 'time_budget_exhausted', segments: [segment(0)] });
    },
    stopping: () => false,
    log: (line) => { lines.push(line); },
    now: () => clock,
  });
  await held;
  const overrun = lines.find((line) => line.event === 'relay_session_capture_overrun');
  assert.ok(overrun, `no overrun line in ${JSON.stringify(lines)}`);
  assert.equal(overrun.lockWaitMs, 20_000);
  assert.equal(overrun.elapsedMs, RELAY_SESSION_CAPTURE_TICK_MS + 60_000);
  assert.equal(overrun.captureMs, RELAY_SESSION_CAPTURE_TICK_MS + 40_000);
  assert.equal(overrun.overrunMs, 40_000);
  assert.equal(typeof overrun.cpuMs, 'number');
});

// One turn of tool results each larger than half a capsule. Each payload becomes a small
// hash stub, so the capsule size alone would let one segment cover the whole turn.
async function stubTurnSession(prefix: string, results: number, resultBytes: number) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const workspace = join(root, 'repo');
  await mkdir(workspace);
  const cwd = await realpath(workspace);
  const source = join(root, 'session.jsonl');
  const lines = [JSON.stringify({ type: 'user', cwd, timestamp: at(0), message: { role: 'user', content: 'read every file' } })];
  for (let tool = 0; tool < results; tool += 1) {
    lines.push(
      JSON.stringify({ type: 'assistant', cwd, timestamp: at(1 + tool * 2), message: { role: 'assistant', content: [
        { type: 'tool_use', id: `toolu_${tool}`, name: 'Read', input: { file_path: `src/file-${tool}.ts` } },
      ] } }),
      JSON.stringify({ type: 'user', cwd, timestamp: at(2 + tool * 2), message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: `toolu_${tool}`, content: `${tool} ${'word '.repeat(resultBytes / 5)}` },
      ] } }),
    );
  }
  lines.push(JSON.stringify({ type: 'assistant', cwd, timestamp: at(3 + results * 2), message: { role: 'assistant', content: [{ type: 'text', text: 'done' }] } }));
  await writeFile(source, `${lines.join('\n')}\n`);
  return { root, workspace: cwd, source, ledgerRoot: join(root, 'ledger') };
}

// A segment covers at most this much session source, plus the step that reached it.
const SEGMENT_SOURCE_LIMIT = 4 * 1_048_576;

test('a pass over one turn of oversized tool results sizes a bounded source span between deadline checks', async () => {
  const base = await stubTurnSession('dharma-capture-stubs-', 90, 300_000);
  const { store } = memoryStore();
  const budgetMs = 1_000;
  let last: number | null = null;
  let longestStretch = 0;
  const now = () => {
    const value = Date.now();
    if (last !== null) longestStretch = Math.max(longestStretch, value - last);
    last = value;
    return new Date(value);
  };
  const started = Date.now();
  const result = await captureSessionSegments({
    organizationId: ORGANIZATION, deviceId: DEVICE, workspaceId: WORKSPACE_ID, workspacePath: base.workspace,
    provider: 'claude', sources: [base.source], policy: contentPolicy(500_000), ledgerRoot: base.ledgerRoot,
    idleMinutes: 0, store, deadline: started + budgetMs, now,
  });
  const elapsed = Date.now() - started;
  assert.equal(result.stoppedReason, 'time_budget_exhausted', `the pass ended with ${result.stoppedReason}`);
  assert.ok(result.segments.length >= 1);
  const [ledgerFile] = await readdir(base.ledgerRoot);
  const ledger = JSON.parse(await readFile(join(base.ledgerRoot, ledgerFile!), 'utf8')) as {
    segments: Array<{ startOffset: number; endOffset: number }>;
  };
  for (const written of ledger.segments) {
    assert.ok(written.endOffset - written.startOffset <= SEGMENT_SOURCE_LIMIT + 400_000,
      `one segment covers ${written.endOffset - written.startOffset} source bytes`);
  }
  assert.ok(elapsed < budgetMs + 6_000, `the pass took ${elapsed} ms against a ${budgetMs} ms budget`);
  assert.ok(longestStretch < 6_000, `${longestStretch} ms passed between two deadline checks`);
});

test('a pass past its deadline stops before the next session once it has finished one', async () => {
  const sessions = await Promise.all([0, 1, 2].map((index) => longSession(`dharma-capture-late-${index}-`, 30)));
  const { store } = memoryStore();
  // Every session is still being written, so none of them adds a segment: only the
  // finished first session counts as this run's progress.
  const result = await captureSessionSegments({
    organizationId: ORGANIZATION, deviceId: DEVICE, workspaceId: WORKSPACE_ID, workspacePath: sessions[0]!.workspace,
    provider: 'claude', sources: sessions.map((session) => session.source), policy: contentPolicy(40_000),
    ledgerRoot: sessions[0]!.ledgerRoot, idleMinutes: 60, store, deadline: Date.now() - 1,
  });
  assert.equal(result.stoppedReason, 'time_budget_exhausted');
  assert.equal(result.sessions.length, 1, `the pass went on to ${result.sessions.length} sessions`);
});
