import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { signCanonicalObject } from '@dharma-ai-labs/agent-fabric-contracts';
import type { TrajectoryCapsule } from '@dharma-ai-labs/agent-fabric-evidence-reduction';
import { verifyServerAuthorizedPolicy, type OrganizationPolicy } from '@dharma-ai-labs/agent-fabric-policy';
import { captureSessionSegments, type SessionSegmentCaptureInput } from './sessionSegmentCapture.js';

const ORGANIZATION = 'org_test';
const DEVICE = '22222222-2222-4222-8222-222222222222';
const WORKSPACE_ID = '33333333-3333-4333-8333-333333333333';
// readSessionTurns yields a longer turn in parts of at most this many bytes.
const TURN_PART_BYTES = 32 * 1_048_576;

function contentPolicy(maximumCapsuleBytes: number): OrganizationPolicy {
  const keys = generateKeyPairSync('ed25519');
  const disclosure = {
    mode: 'customer_authorized_content' as const, consentReceiptId: 'consent_resume_test',
    allowedContentClasses: ['native_provider_payload' as const],
  };
  const now = Date.now();
  const evidence = {
    automaticDisclosure: disclosure, maximumCapsuleBytes, maximumDailyUploadBytes: 500_000_000,
    maximumExpansionBytes: 100_000, excludePaths: [], pseudonymizeIdentity: true as const,
  };
  const unsigned = {
    schema: 'dharma.workspace-policy-authorization/v1' as const, organizationId: ORGANIZATION, workspaceId: WORKSPACE_ID,
    policy: { revision: 'rev_resume', evidence },
    issuedAt: new Date(now - 60_000).toISOString(), expiresAt: new Date(now + 3_600_000).toISOString(), keyVersion: 'test',
  };
  return verifyServerAuthorizedPolicy({
    policy: {
      schema: 'dharma.organization-policy/v2', organizationId: ORGANIZATION, revision: 'rev_resume',
      evidence: { defaultMode: 'deep', registeredWorkspaceOnly: true, ...evidence },
      tasks: { defaultNetwork: 'deny', defaultGit: 'task_branch', allowedCommands: {}, writePaths: [], requireLocalConfirmationFor: [] },
      skills: { automaticInstall: true, automaticPromotionMaxRisk: 'R2', canaryPercent: 10 },
      retention: {}, budgets: {},
      serverAuthorization: { ...unsigned, signature: signCanonicalObject(unsigned, keys.privateKey) },
    },
    publicKeyEd25519: keys.publicKey.export({ format: 'jwk' }).x!, organizationId: ORGANIZATION, workspaceId: WORKSPACE_ID,
    now: new Date(now),
  });
}

const at = (second: number) => new Date(Date.UTC(2026, 10, 18, 8, 0, 0) + second * 1_000).toISOString();

// A short turn, one turn longer than a reader part, then two short turns.
async function longTurnSession() {
  const root = await mkdtemp(join(tmpdir(), 'dharma-segment-resume-'));
  const workspace = join(root, 'repo');
  await mkdir(workspace);
  const cwd = await realpath(workspace);
  const record = (value: Record<string, unknown>) => JSON.stringify({ cwd, ...value });
  const lines = [
    record({ type: 'user', timestamp: at(0), message: { role: 'user', content: 'first question' } }),
    record({ type: 'assistant', timestamp: at(1), message: { role: 'assistant', content: [{ type: 'text', text: 'first answer' }] } }),
    record({ type: 'user', timestamp: at(2), message: { role: 'user', content: 'read every file' } }),
  ];
  let second = 3;
  for (let tool = 0; tool < 128; tool += 1) {
    lines.push(
      record({ type: 'assistant', timestamp: at(second++), message: { role: 'assistant', content: [
        { type: 'text', text: `step ${tool} ${'note '.repeat(4_000)}` },
        { type: 'tool_use', id: `toolu_${tool}`, name: 'Read', input: { file_path: `src/file-${tool}.ts` } },
      ] } }),
      // Larger than half a capsule: its payload becomes a hash stub.
      record({ type: 'user', timestamp: at(second++), message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: `toolu_${tool}`, content: `${tool} ${'word '.repeat(52_000)}` },
      ] } }),
    );
  }
  lines.push(
    record({ type: 'assistant', timestamp: at(second++), message: { role: 'assistant', content: [{ type: 'text', text: 'read them all' }] } }),
    record({ type: 'user', timestamp: at(second++), message: { role: 'user', content: 'second question' } }),
    record({ type: 'assistant', timestamp: at(second++), message: { role: 'assistant', content: [{ type: 'text', text: 'second answer' }] } }),
    record({ type: 'user', timestamp: at(second++), message: { role: 'user', content: 'third question' } }),
    record({ type: 'assistant', timestamp: at(second++), message: { role: 'assistant', content: [{ type: 'text', text: 'third answer' }] } }),
  );
  const source = join(root, 'session.jsonl');
  await writeFile(source, `${lines.join('\n')}\n`);
  const longTurnBytes = lines.slice(2, -4).reduce((total, line) => total + Buffer.byteLength(line) + 1, 0);
  return { root, workspace: cwd, source, longTurnBytes };
}

// A vault keeps one capsule per segment: a different capsule for a committed segment is a conflict.
function vaultStore() {
  const committed = new Map<string, string>();
  let commits = 0;
  const store: NonNullable<SessionSegmentCaptureInput['store']> = {
    async commit(item: { capsule: TrajectoryCapsule }) {
      const existing = committed.get(item.capsule.trajectoryId);
      if (existing && existing !== item.capsule.capsuleHash) throw new Error('vault revision hash conflict');
      committed.set(item.capsule.trajectoryId, item.capsule.capsuleHash);
      commits += 1;
    },
    async head() { return null; },
    async sync() {},
  };
  return { store, commits: () => commits };
}

async function ledgerOf(ledgerRoot: string) {
  const [file] = await readdir(ledgerRoot);
  return JSON.parse(await readFile(join(ledgerRoot, file!), 'utf8')) as {
    nextOffset: number; segments: Array<{ index: number; capsuleHash: string; startOffset: number; endOffset: number }>;
  };
}

type CaptureRun = (ledgerRoot: string, store: NonNullable<SessionSegmentCaptureInput['store']>,
  extra: Partial<SessionSegmentCaptureInput>) => ReturnType<typeof captureSessionSegments>;

// Captures a session in one run, then again with every segment written by a new run
// resumed from the ledger, and compares the two ledgers' segments.
async function assertSameSegmentsHoweverCut(root: string, capture: CaptureRun, minimumSegments: number) {
  const whole = vaultStore();
  const uncutRoot = join(root, 'ledger-uncut');
  // A minute ahead, so a file written this millisecond is already idle.
  const uncut = await capture(uncutRoot, whole.store, { now: () => new Date(Date.now() + 60_000) });
  assert.equal(uncut.stoppedReason, null);
  assert.equal(uncut.sessions[0]!.failure, null);
  const uncutLedger = await ledgerOf(uncutRoot);
  assert.ok(uncutLedger.segments.length >= minimumSegments, `the uncut run wrote ${uncutLedger.segments.length} segments`);

  const cut = vaultStore();
  const cutRoot = join(root, 'ledger-cut');
  for (let run = 0; run <= uncutLedger.segments.length; run += 1) {
    const before = cut.commits();
    const report = await capture(cutRoot, cut.store, {
      deadline: Date.now() + 3_600_000,
      // The clock passes the deadline as soon as this run has written its segment.
      now: () => new Date(Date.now() + 60_000 + (cut.commits() > before ? 7_200_000 : 0)),
    });
    assert.equal(report.sessions[0]!.failure, null, `run ${run} failed`);
    if (report.segments.length === 0) break;
    assert.equal(report.segments.length, 1, `run ${run} wrote ${report.segments.length} segments`);
  }
  const cutLedger = await ledgerOf(cutRoot);
  const fields = (ledger: Awaited<ReturnType<typeof ledgerOf>>) => ledger.segments
    .map(({ index, startOffset, endOffset, capsuleHash }) => ({ index, startOffset, endOffset, capsuleHash }));
  assert.deepEqual(fields(cutLedger), fields(uncutLedger), 'cut runs wrote different segments than one uncut run');
  return uncutLedger;
}

test('a turn longer than one reader part becomes the same segments however the runs are cut', async () => {
  const base = await longTurnSession();
  assert.ok(base.longTurnBytes > TURN_PART_BYTES, `the long turn has ${base.longTurnBytes} bytes`);
  const policy = contentPolicy(500_000);
  const ledger = await assertSameSegmentsHoweverCut(base.root, (ledgerRoot, store, extra) => captureSessionSegments({
    organizationId: ORGANIZATION, deviceId: DEVICE, workspaceId: WORKSPACE_ID, workspacePath: base.workspace,
    provider: 'claude', sources: [base.source], policy, ledgerRoot, idleMinutes: 0, store, ...extra,
  }), 6);
  assert.equal(ledger.nextOffset, (await stat(base.source)).size, 'the uncut run covers the whole file');
});

test('a tool exchange captured record by record becomes the same segments however the runs are cut between its records', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-segment-resume-records-'));
  const workspace = join(root, 'repo');
  await mkdir(workspace);
  const cwd = await realpath(workspace);
  // Records without a working directory, so their sizes, and where segments end, do not depend on the temp path.
  const lines: string[] = [];
  let second = 0;
  // A seed whose runs are cut between the records of such an exchange.
  let seed = 5;
  const random = (limit: number) => { seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff; return seed % limit; };
  for (let turn = 0; turn < 40; turn += 1) {
    lines.push(JSON.stringify({ type: 'user', timestamp: at(second++), message: { role: 'user', content: `question ${turn}` } }));
    // Parallel calls, one record each as Claude writes them: together with their results
    // they are larger than a capsule, so the exchange is captured record by record.
    const ids = Array.from({ length: 2 + random(4) }, (_, call) => `toolu_${turn}_${call}`);
    for (const [call, id] of ids.entries()) {
      lines.push(JSON.stringify({ type: 'assistant', timestamp: at(second++), message: { role: 'assistant', content: [
        { type: 'tool_use', id, name: 'Write', input: { file_path: `src/${turn}-${call}.ts`, content: 'code '.repeat(400 + random(2_600)) } },
      ] } }));
    }
    for (const id of ids) {
      lines.push(JSON.stringify({ type: 'user', timestamp: at(second++), message: { role: 'user',
        content: [{ type: 'tool_result', tool_use_id: id, content: `${id} ${'data '.repeat(20 + random(1_500))}` }] } }));
    }
    lines.push(JSON.stringify({ type: 'assistant', timestamp: at(second++), message: { role: 'assistant', content: [{ type: 'text', text: `answer ${turn}` }] } }));
  }
  const source = join(root, 'session.jsonl');
  await writeFile(source, `${lines.join('\n')}\n`);
  const policy = contentPolicy(30_000);
  const ledger = await assertSameSegmentsHoweverCut(root, (ledgerRoot, store, extra) => captureSessionSegments({
    organizationId: ORGANIZATION, deviceId: DEVICE, workspaceId: WORKSPACE_ID, workspacePath: cwd,
    provider: 'claude', sources: [source], policy, ledgerRoot, idleMinutes: 0, store, ...extra,
  }), 20);
  assert.equal(ledger.nextOffset, (await stat(source)).size, 'the uncut run covers the whole file');
});
