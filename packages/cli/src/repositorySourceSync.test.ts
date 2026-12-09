import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { canonicalize } from '@dharma-ai-labs/agent-fabric-contracts';
import { initializeRepositoryKnowledge } from './repositoryKnowledge.js';
import { inventoryRepositoryPackage, readRepositoryPackageSnapshot, rebuildRepositoryPackageSnapshot,
  writeRepositoryPackageSnapshot } from './repositoryPackage.js';
import { advanceRepositorySourceBaseline, BlockedRepositorySourceRetry, fetchRepositorySourceAuthorization, recoverPublishedLocalSourceBaseline, repositorySourceComparisonBaseline, repositorySourcePollInvalidatesWatcher, RepositorySourceWatcher,
  scanRepositorySourceChanges, seedRepositorySourceWatcher } from './repositorySourceSync.js';
import { planRepositorySourceResolution, reconcileRepositorySourceSnapshot, type RepositorySourceResolution } from './repositorySourceReconciliation.js';
import { activateRepositorySourceResolution, readActiveRepositorySourceResolution,
  saveRepositorySourceResolutionPlan } from './repositorySourceResolutionStore.js';

const scope = { organizationId: 'org_source_sync_fixture', workspaceId: '056b63dc-ebed-48ed-85d8-02c72f623ea8',
  repositoryBindingId: '73a95988-fd64-41ba-a0b9-6c8867d03788', repositoryAgentId: '57f61652-a5eb-46e4-930c-9478cd4a9c31' };
const A = `sha256:${'a'.repeat(64)}`, B = `sha256:${'b'.repeat(64)}`;
function response() {
  const generation = '1a731db0-d1bb-469c-8ffd-e1f10bece914';
  const policy = { action: 'authorize', confirmed: true, requestId: '5ff2ee1b-6cb3-459e-a977-ea99c757bf30',
    repositoryBindingId: scope.repositoryBindingId, expectedRevision: 0,
    allowedContentClasses: ['approved_outputs', 'repository_content', 'repository_skills'],
    approvedRepositoryPaths: ['README.md', 'docs'], approvedOutputFolders: ['output/approved'],
    automaticValidatedPublication: true, retentionDays: 30, maximumFileBytes: 262144,
    maximumSnapshotBytes: 4194304, maximumDailyUploadBytes: 8388608, expiresAt: null as string | null };
  return { ok: true, organizationId: scope.organizationId, policy: {
    organizationId: scope.organizationId, repositoryBindingId: scope.repositoryBindingId, repositoryAgentId: scope.repositoryAgentId,
    current: { active: true, reason: 'authorized', revision: 1, generationId: generation,
      receiptId: `repo_consent_${generation}`, policyRevision: `repository-source-${generation}`,
      confirmedAt: '2020-01-01T00:00:00+00:00', policy,
      policyHash: `sha256:${createHash('sha256').update(canonicalize(policy)).digest('hex')}` } } };
}
async function fixture(t: TestContext) {
  const workspace = await mkdtemp(resolve(tmpdir(), 'repository-source-sync-'));
  t.after(() => rm(workspace, { recursive: true, force: true }));
  const put = async (path: string, text: string) => {
    await mkdir(dirname(resolve(workspace, path)), { recursive: true });
    await writeFile(resolve(workspace, path), text);
  };
  await put('.agents/skills/dharma-agent-fabric/.dharma-agent-fabric.json',
    JSON.stringify({ managedBy: 'dharma-agent-fabric', workspaceId: scope.workspaceId }));
  await initializeRepositoryKnowledge({ ...scope, workspace });
  await put('README.md', '# Shared repository');
  await put('.codex/skills/review/SKILL.md', '# Review');
  const watcher = new RepositorySourceWatcher(1000);
  let now = 0;
  const calls: string[] = [];
  let view = response();
  const transport = { signedGet: async (route: string) => { calls.push(route); return structuredClone(view); } };
  const input = { ...scope, workspace, watcher, transport, monotonicNow: () => now };
  return { input, put, calls, setNow: (value: number) => { now = value; }, setView: (value: ReturnType<typeof response>) => { view = value; } };
}

test('source policy fetch uses the enrolled signed GET and the bound workspace', async () => {
  const routes: string[] = [];
  const result = await fetchRepositorySourceAuthorization({ signedGet: async route => { routes.push(route); return response(); } }, scope);
  assert.deepEqual(routes, [`/agent-fabric/repository-source-policy?workspaceId=${scope.workspaceId}`]);
  assert.equal(result.repositoryBindingId, scope.repositoryBindingId);
  assert.equal(result.repositoryAgentId, scope.repositoryAgentId);
});

test('relay merges another workspace report before signing its own candidate', async t => {
  const f = await fixture(t);
  const authorization = await fetchRepositorySourceAuthorization(f.input.transport, scope);
  const baseline = await inventoryRepositoryPackage({ ...scope, workspace: f.input.workspace,
    sourceAuthorization: authorization });
  const remoteBytes = Buffer.from('# Remote approved report\n');
  const remoteFile = { path: 'output/approved/remote.md', role: 'approved_output' as const,
    sha256: `sha256:${createHash('sha256').update(remoteBytes).digest('hex')}`,
    sizeBytes: remoteBytes.length };
  const remote = rebuildRepositoryPackageSnapshot(baseline, {
    files: [...baseline.manifest.files, remoteFile], skills: baseline.manifest.skills,
    blobs: [...baseline.blobs, { sha256: remoteFile.sha256, contentBase64: remoteBytes.toString('base64') }],
  });
  const candidateId = '99999999-9999-4999-8999-999999999999';
  const metadata = { ok: true, organizationId: scope.organizationId,
    repositoryBindingId: scope.repositoryBindingId, repositoryAgentId: scope.repositoryAgentId,
    policyGenerationId: authorization.generationId, workspaceBaseline: null,
    source: { candidateId, workspaceId: '88888888-8888-4888-8888-888888888888',
      sourceSnapshotHash: remote.manifest.snapshotHash,
      sourceManifestHash: `sha256:${createHash('sha256').update(canonicalize(remote.manifest)).digest('hex')}`,
      sourceFingerprint: remote.manifest.sourceFingerprint,
      files: remote.manifest.files.filter(file => file.role !== 'knowledge'), skills: remote.manifest.skills } };
  const transport = { signedGet: async (route: string) => {
    if (route.startsWith('/agent-fabric/repository-source-policy')) return response();
    if (route.includes('/blobs/')) return { ok: true, organizationId: scope.organizationId,
      repositoryBindingId: scope.repositoryBindingId, repositoryAgentId: scope.repositoryAgentId,
      candidateId, sourceSnapshotHash: remote.manifest.snapshotHash,
      sourceFingerprint: remote.manifest.sourceFingerprint, path: remoteFile.path,
      role: remoteFile.role, sha256: remoteFile.sha256, sizeBytes: remoteFile.sizeBytes,
      contentBase64: remoteBytes.toString('base64') };
    return metadata;
  } };
  await f.put('output/approved/local.md', '# Local approved report\n');
  const submissions: Array<{ paths: string[]; parent: string | undefined; hash: string }> = [];
  const input = { ...f.input, transport,
    loadPublishedLocalBaseline: async () => baseline,
    loadResolution: async () => { throw new Error('Nonconflicting updates must not consult stale approvals.'); },
    submitCandidate: async (snapshot: Awaited<ReturnType<typeof inventoryRepositoryPackage>>,
      parent?: string) => {
      submissions.push({ paths: snapshot.manifest.files.filter(file => file.role !== 'knowledge').map(file => file.path),
        parent, hash: snapshot.manifest.snapshotHash });
      return { state: 'accepted', candidateId, operationId: A, snapshotHash: snapshot.manifest.snapshotHash };
    } };
  assert.equal((await scanRepositorySourceChanges(input)).state, 'debouncing');
  f.setNow(1000);
  assert.equal((await scanRepositorySourceChanges(input)).state, 'local_candidate_collected');
  assert.deepEqual({ paths: submissions[0]?.paths, parent: submissions[0]?.parent },
    { paths: ['.codex/skills/review/SKILL.md', 'README.md',
      'output/approved/local.md', 'output/approved/remote.md'], parent: remote.manifest.sourceFingerprint });
  assert.ok(submissions[0]);
  const durable = await readRepositoryPackageSnapshot(f.input.workspace, submissions[0].hash);
  assert.equal(durable.manifest.snapshotHash, submissions[0].hash);
});
test('an incomplete repository identity cannot dispatch a source-policy read', async () => {
  let calls = 0;
  await assert.rejects(fetchRepositorySourceAuthorization({ signedGet: async () => { calls++; return response(); } },
    { ...scope, repositoryBindingId: '' }), /complete bound identity/);
  assert.equal(calls, 0);
});

async function conflictFixture(t: TestContext) {
  const f = await fixture(t);
  const authorization = await fetchRepositorySourceAuthorization(f.input.transport, scope);
  const baseline = await inventoryRepositoryPackage({ ...scope, workspace: f.input.workspace, sourceAuthorization: authorization });
  const remoteBytes = Buffer.from('# Remote reviewed version\n');
  const remoteFile = { path: 'README.md', role: 'repository_content' as const,
    sha256: `sha256:${createHash('sha256').update(remoteBytes).digest('hex')}`, sizeBytes: remoteBytes.length };
  const remote = rebuildRepositoryPackageSnapshot(baseline, {
    files: baseline.manifest.files.map(file => file.path === remoteFile.path ? remoteFile : file), skills: baseline.manifest.skills,
    blobs: [...baseline.blobs.filter(blob => blob.sha256 !== baseline.manifest.files.find(file => file.path === remoteFile.path)!.sha256),
      { sha256: remoteFile.sha256, contentBase64: remoteBytes.toString('base64') }],
  });
  await f.put('README.md', '# Reviewed local merge\n');
  const local = await inventoryRepositoryPackage({ ...scope, workspace: f.input.workspace, sourceAuthorization: authorization });
  const candidateId = '99999999-9999-4999-8999-999999999999';
  const files = remote.manifest.files.filter(file => file.role !== 'knowledge');
  const published = { files, skills: remote.manifest.skills, blobs: remote.blobs.filter(blob => files.some(file => file.sha256 === blob.sha256)),
    sourceFingerprint: remote.manifest.sourceFingerprint! };
  const metadata = { ok: true, organizationId: scope.organizationId, repositoryBindingId: scope.repositoryBindingId,
    repositoryAgentId: scope.repositoryAgentId, policyGenerationId: authorization.generationId, workspaceBaseline: null,
    source: { candidateId, workspaceId: '88888888-8888-4888-8888-888888888888', sourceSnapshotHash: remote.manifest.snapshotHash,
      sourceManifestHash: `sha256:${createHash('sha256').update(canonicalize(remote.manifest)).digest('hex')}`,
      sourceFingerprint: remote.manifest.sourceFingerprint, files, skills: remote.manifest.skills } };
  const transport = { signedGet: async (route: string) => {
    if (route.startsWith('/agent-fabric/repository-source-policy')) return response();
    if (route.includes('/blobs/')) return { ok: true, organizationId: scope.organizationId,
      repositoryBindingId: scope.repositoryBindingId, repositoryAgentId: scope.repositoryAgentId,
      candidateId, sourceSnapshotHash: remote.manifest.snapshotHash, sourceFingerprint: remote.manifest.sourceFingerprint,
      ...remoteFile, contentBase64: remoteBytes.toString('base64') };
    return metadata;
  } };
  const approved = planRepositorySourceResolution({ local, previousLocal: baseline, published });
  let active: RepositorySourceResolution | null = approved;
  const submitted: Array<{ hash: string; parent: string | undefined }> = [];
  const input = { ...f.input, transport, loadPublishedLocalBaseline: async () => baseline,
    loadResolution: async () => active,
    submitCandidate: async (snapshot: typeof local, parent?: string) => {
      submitted.push({ hash: snapshot.manifest.snapshotHash, parent });return { state: 'accepted' };
    } };
  return { ...f, input, local, remote, approved, submitted, setActive: (value: RepositorySourceResolution | null) => { active = value; } };
}

test('relay accepts only the exact active resolution and keeps the remote CAS precondition', async t => {
  const f = await conflictFixture(t);
  assert.equal((await scanRepositorySourceChanges(f.input)).state, 'debouncing');
  f.setNow(1000);
  assert.equal((await scanRepositorySourceChanges(f.input)).state, 'local_candidate_collected');
  assert.equal(f.submitted.length, 1);
  assert.equal(f.submitted[0]!.parent, f.remote.manifest.sourceFingerprint);
  assert.equal((await scanRepositorySourceChanges(f.input)).state, 'unchanged');
  assert.equal(f.submitted.length, 1, 'Completed local fingerprints must not be resubmitted.');
});

test('prepared metadata stays inactive and durable activation survives a fresh reader without changing source inventory', async t => {
  const f = await conflictFixture(t);
  await saveRepositorySourceResolutionPlan(f.input.workspace, f.approved);
  assert.equal(await readActiveRepositorySourceResolution(f.input.workspace), null);
  const authorization = await fetchRepositorySourceAuthorization(f.input.transport, scope);
  const after = await inventoryRepositoryPackage({ ...scope, workspace: f.input.workspace, sourceAuthorization: authorization });
  assert.equal(after.manifest.snapshotHash, f.local.manifest.snapshotHash);
  await activateRepositorySourceResolution(f.input.workspace, f.approved);
  f.input.loadResolution = () => readActiveRepositorySourceResolution(f.input.workspace);
  await scanRepositorySourceChanges(f.input);f.setNow(1000);
  assert.equal((await scanRepositorySourceChanges(f.input)).state, 'local_candidate_collected');
  assert.equal(f.submitted.length, 1);
});

test('relay cannot submit missing, expired, modified or withdrawn resolution plans', async t => {
  for (const mode of ['missing', 'expired', 'modified', 'withdrawn']) await t.test(mode, async t => {
    const f = await conflictFixture(t);
    if (mode === 'missing') f.setActive(null);
    if (mode === 'expired') f.setActive({ ...f.approved, now: new Date(Date.parse(f.approved.plan.expiresAt)) });
    if (mode === 'modified') f.setActive({ ...f.approved, plan: { ...f.approved.plan, workspaceId: 'different' } });
    let reads = 0;
    if (mode === 'withdrawn') f.input.loadResolution = async () => ++reads === 1 ? f.approved : null;
    await scanRepositorySourceChanges(f.input);f.setNow(1000);
    await assert.rejects(scanRepositorySourceChanges(f.input), /changed concurrently|expired_or_invalid|context_changed|withdrawn/);
    assert.deepEqual(f.submitted, []);
    await assert.rejects(readRepositoryPackageSnapshot(f.input.workspace, f.local.manifest.snapshotHash), /ENOENT/);
  });
});

test('source changes during approval readback cannot be submitted', async t => {
  const f = await conflictFixture(t);let reads = 0;
  f.input.loadResolution = async () => {
    if (++reads === 2) await f.put('README.md', '# Changed after approval\n');
    return f.approved;
  };
  await scanRepositorySourceChanges(f.input);f.setNow(1000);
  await assert.rejects(scanRepositorySourceChanges(f.input), /context_changed/);
  assert.deepEqual(f.submitted, []);
});
test('source policy fetch rejects a foreign repository binding', async () => {
  const view = response(); view.policy.repositoryBindingId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  await assert.rejects(fetchRepositorySourceAuthorization({ signedGet: async () => view }, scope), /foreign|scope/);
});
test('source policy fetch rejects inactive or revoked grants rather than falling back', async () => {
  const view = response(); view.policy.current.active = false; view.policy.current.reason = 'revoked';
  await assert.rejects(fetchRepositorySourceAuthorization({ signedGet: async () => view }, scope), /inactive/);
});
test('source policy fetch rejects an expired current grant', async () => {
  const view = response(); view.policy.current.policy.expiresAt = '2021-01-01T00:00:00.000Z';
  view.policy.current.policyHash = `sha256:${createHash('sha256').update(canonicalize(view.policy.current.policy)).digest('hex')}`;
  await assert.rejects(fetchRepositorySourceAuthorization({ signedGet: async () => view }, scope), /expired/);
});
test('source policy fetch propagates transport failure without an unsigned fallback', async () => {
  const failure = new Error('fixture_offline');
  await assert.rejects(fetchRepositorySourceAuthorization({ signedGet: async () => { throw failure; } }, scope), failure);
});
test('watcher requires a stable debounce and suppresses completed fingerprints', () => {
  const watcher = new RepositorySourceWatcher(1000);
  assert.equal(watcher.observe(A, 0), 'debouncing');
  assert.throws(() => watcher.complete(A), /conflicts/);
  assert.equal(watcher.observe(A, 999), 'debouncing');
  assert.equal(watcher.observe(A, 1000), 'stable');
  watcher.complete(A);
  assert.equal(watcher.observe(A, 2000), 'unchanged');
  assert.equal(watcher.observe(B, 2001), 'debouncing');
});
test('published and blocked receipts advance only the matching pending local source baseline', () => {
  const pending = { localBaselineSnapshotHash: B, publishedLocalSnapshotHash: A,
    pendingLocalSnapshotHash: B, pendingLocalOperationId: 'operation-1' };
  assert.deepEqual(advanceRepositorySourceBaseline(pending,
    { state: 'processing', operationId: 'operation-1' }), pending);
  assert.deepEqual(advanceRepositorySourceBaseline(pending,
    { state: 'published', operationId: 'operation-1' }), {
    localBaselineSnapshotHash: B, publishedLocalSnapshotHash: B,
    pendingLocalSnapshotHash: null, pendingLocalOperationId: null,
  });
  assert.deepEqual(advanceRepositorySourceBaseline(pending,
    { state: 'blocked', operationId: 'operation-1' }), {
    localBaselineSnapshotHash: A, publishedLocalSnapshotHash: A,
    pendingLocalSnapshotHash: null, pendingLocalOperationId: null,
  });
  assert.throws(() => advanceRepositorySourceBaseline(pending,
    { state: 'published', operationId: 'other-operation' }), /does not match/);
  assert.deepEqual(advanceRepositorySourceBaseline({ localBaselineSnapshotHash: A,
    publishedLocalSnapshotHash: A }, { state: 'published', operationId: 'legacy-operation' }), {
    localBaselineSnapshotHash: A, publishedLocalSnapshotHash: A,
    pendingLocalSnapshotHash: null, pendingLocalOperationId: null,
  });
});

test('repeated blocked polls do not starve a later changed source debounce', () => {
  const watcher = new RepositorySourceWatcher();
  const record = { state: 'processing', operationId: A };
  const receipt = { state: 'blocked', operationId: A };
  assert.equal(repositorySourcePollInvalidatesWatcher(record, receipt), true);
  if (repositorySourcePollInvalidatesWatcher(record, receipt)) watcher.invalidate();
  record.state = 'blocked';
  assert.equal(watcher.observe(B, 0), 'debouncing');
  for (const now of [3000, 6000, 9000, 12000, 15000]) {
    if (repositorySourcePollInvalidatesWatcher(record, receipt)) watcher.invalidate();
    assert.equal(watcher.observe(B, now), now < 15000 ? 'debouncing' : 'stable');
  }
  watcher.complete(B);
  assert.equal(watcher.observe(B, 18000), 'unchanged');
});

test('terminal source polling invalidates once per newly blocked operation only', () => {
  assert.equal(repositorySourcePollInvalidatesWatcher({ state: 'blocked', operationId: A },
    { state: 'blocked', operationId: A }), false);
  assert.equal(repositorySourcePollInvalidatesWatcher({ state: 'blocked', operationId: A },
    { state: 'blocked', operationId: B }), true);
  for (const state of ['accepted', 'processing', 'published']) {
    assert.equal(repositorySourcePollInvalidatesWatcher({ state, operationId: A },
      { state: 'blocked', operationId: A }), true);
  }
  for (const state of ['accepted', 'processing', 'published']) {
    assert.equal(repositorySourcePollInvalidatesWatcher({ state: 'blocked', operationId: A },
      { state, operationId: A }), false);
  }
});
test('relay recovers a legacy verified same-workspace source baseline before watching deletions', async t => {
  const f = await fixture(t);
  const authorization = await fetchRepositorySourceAuthorization(f.input.transport, scope);
  const old = await inventoryRepositoryPackage({ ...scope, workspace: f.input.workspace,
    sourceAuthorization: authorization });
  await writeRepositoryPackageSnapshot({ workspace: f.input.workspace, snapshot: old, candidateOnly: true });
  const addedSkill = '.codex/skills/published-only/SKILL.md';
  await f.put(addedSkill, '# Published only');
  const published = await inventoryRepositoryPackage({ ...scope, workspace: f.input.workspace,
    sourceAuthorization: authorization });
  await writeRepositoryPackageSnapshot({ workspace: f.input.workspace, snapshot: published, candidateOnly: true });
  const record = { state: 'published', snapshotHash: published.manifest.snapshotHash,
    localBaselineSnapshotHash: old.manifest.snapshotHash, pendingLocalOperationId: null };
  const recovered = await recoverPublishedLocalSourceBaseline({ ...scope, workspace: f.input.workspace, record });
  assert.equal(recovered, published.manifest.snapshotHash);
  const watcher = new RepositorySourceWatcher(1000);
  await seedRepositorySourceWatcher({ ...scope, workspace: f.input.workspace,
    publishedHash: recovered!, localHash: recovered, watcher });
  await rm(resolve(f.input.workspace, addedSkill));
  const deleted = await inventoryRepositoryPackage({ ...scope, workspace: f.input.workspace,
    sourceAuthorization: authorization });
  assert.equal(watcher.observe(deleted.manifest.sourceFingerprint!, 0), 'debouncing');
  await assert.rejects(recoverPublishedLocalSourceBaseline({ ...scope,
    workspaceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', workspace: f.input.workspace, record }), /scope/);
  assert.equal(await recoverPublishedLocalSourceBaseline({ ...scope, workspace: f.input.workspace,
    record: { ...record, pendingLocalOperationId: 'pending' } }), null);
  assert.equal(await recoverPublishedLocalSourceBaseline({ ...scope, workspace: f.input.workspace,
    record: { ...record, state: 'blocked' } }), null);
  assert.equal(await recoverPublishedLocalSourceBaseline({ ...scope, workspace: f.input.workspace,
    record: { ...record, snapshotHash: B } }), null);
  await writeFile(resolve(f.input.workspace, '.dharma/repository-source/snapshots',
    `${published.manifest.snapshotHash.slice(7)}.json`), '{}');
  await assert.rejects(recoverPublishedLocalSourceBaseline({ ...scope, workspace: f.input.workspace, record }),
    /integrity/);
});

test('explicit published local baseline is checked without fallback to a merged candidate', async t => {
  const f = await fixture(t), authorization = await fetchRepositorySourceAuthorization(f.input.transport, scope);
  const snapshot = await inventoryRepositoryPackage({ ...scope, workspace: f.input.workspace, sourceAuthorization: authorization });
  await writeRepositoryPackageSnapshot({ workspace: f.input.workspace, snapshot, candidateOnly: true });
  const record = { state: 'published', snapshotHash: snapshot.manifest.snapshotHash, publishedLocalSnapshotHash: B };
  assert.equal(await recoverPublishedLocalSourceBaseline({ ...scope, workspace: f.input.workspace, record }), null);
  await assert.rejects(recoverPublishedLocalSourceBaseline({ ...scope, workspace: f.input.workspace,
    record: { ...record, publishedLocalSnapshotHash: 'invalid' } }), /baseline hash/);
  await assert.rejects(recoverPublishedLocalSourceBaseline({ ...scope, workspace: f.input.workspace,
    workspaceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    record: { ...record, publishedLocalSnapshotHash: snapshot.manifest.snapshotHash } }), /scope/);
});

test('explicitly absent published local baseline never adopts remote-only candidate files as local', async t => {
  const f = await fixture(t), authorization = await fetchRepositorySourceAuthorization(f.input.transport, scope);
  const local = await inventoryRepositoryPackage({ ...scope, workspace: f.input.workspace, sourceAuthorization: authorization });
  const bytes = Buffer.from('# Remote-only approved report\n');
  const file = { path: 'output/approved/remote-only.md', role: 'approved_output' as const,
    sha256: `sha256:${createHash('sha256').update(bytes).digest('hex')}`, sizeBytes: bytes.length };
  const merged = rebuildRepositoryPackageSnapshot(local, { files: [...local.manifest.files, file],
    skills: local.manifest.skills, blobs: [...local.blobs, { sha256: file.sha256, contentBase64: bytes.toString('base64') }] });
  await writeRepositoryPackageSnapshot({ workspace: f.input.workspace, snapshot: local, candidateOnly: true });
  await writeRepositoryPackageSnapshot({ workspace: f.input.workspace, snapshot: merged, candidateOnly: true });
  const record = { state: 'published', snapshotHash: merged.manifest.snapshotHash,
    publishedLocalSnapshotHash: null, localBaselineSnapshotHash: local.manifest.snapshotHash };
  const recovered = await recoverPublishedLocalSourceBaseline({ ...scope, workspace: f.input.workspace, record });
  assert.equal(recovered, null);
  const baseline = repositorySourceComparisonBaseline(record, recovered);
  assert.equal(baseline, local.manifest.snapshotHash);
  const next = reconcileRepositorySourceSnapshot({ local,
    previousLocal: await readRepositoryPackageSnapshot(f.input.workspace, baseline!), published: {
      files: merged.manifest.files.filter(value => value.role !== 'knowledge'), skills: merged.manifest.skills,
      blobs: merged.blobs, sourceFingerprint: merged.manifest.sourceFingerprint! } });
  assert.ok(next.manifest.files.some(value => value.path === file.path));
});
test('watcher resumes from an integrity-checked persisted source fingerprint', () => {
  const watcher = new RepositorySourceWatcher(1000);
  watcher.seed(A);
  assert.equal(watcher.observe(A, 0), 'unchanged');
  assert.equal(watcher.observe(B, 1), 'debouncing');
  assert.equal(watcher.observe(B, 1001), 'stable');
  assert.throws(() => watcher.seed(A), /Invalid repository source baseline/);
  assert.throws(() => new RepositorySourceWatcher(1000).seed('unverified'), /Invalid repository source baseline/);
});
test('a joining member seeds from its own scoped source snapshot when the shared hash is remote', async t => {
  const f = await fixture(t);
  const authorization = await fetchRepositorySourceAuthorization(f.input.transport, scope);
  const snapshot = await inventoryRepositoryPackage({ ...scope, workspace: f.input.workspace,
    sourceAuthorization: authorization });
  await writeRepositoryPackageSnapshot({ workspace: f.input.workspace, snapshot, candidateOnly: true });
  const watcher = new RepositorySourceWatcher(1000);
  await seedRepositorySourceWatcher({ ...scope, workspace: f.input.workspace, watcher,
    publishedHash: `sha256:${'f'.repeat(64)}`, localHash: snapshot.manifest.snapshotHash });
  assert.equal((await scanRepositorySourceChanges({ ...f.input, watcher })).state, 'unchanged');
  await f.put('README.md', '# Shared repository\n\nNew approved source.');
  f.setNow(1000);
  assert.equal((await scanRepositorySourceChanges({ ...f.input, watcher })).state, 'debouncing');
  const foreign = { ...scope, repositoryAgentId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' };
  await assert.rejects(seedRepositorySourceWatcher({ ...foreign, workspace: f.input.workspace,
    watcher: new RepositorySourceWatcher(1000), publishedHash: snapshot.manifest.snapshotHash,
    localHash: snapshot.manifest.snapshotHash }), /scope/);
  await assert.rejects(seedRepositorySourceWatcher({ ...scope, workspace: f.input.workspace,
    watcher: new RepositorySourceWatcher(1000), publishedHash: snapshot.manifest.snapshotHash,
    localHash: `sha256:${'e'.repeat(64)}` }), /ENOENT/);
});

test('joined published workspace uses its captured local comparison baseline without claiming publication', async t => {
  const f = await fixture(t);
  const authorization = await fetchRepositorySourceAuthorization(f.input.transport, scope);
  const snapshot = await inventoryRepositoryPackage({ ...scope, workspace: f.input.workspace,
    sourceAuthorization: authorization });
  await writeRepositoryPackageSnapshot({ workspace: f.input.workspace, snapshot, candidateOnly: true });
  const record = { state: 'published', snapshotHash: B,
    localBaselineSnapshotHash: snapshot.manifest.snapshotHash, pendingLocalOperationId: null };
  const published = await recoverPublishedLocalSourceBaseline({ ...scope, workspace: f.input.workspace, record });
  assert.equal(published, null, 'the remote snapshot is not a locally published snapshot');
  const comparison = repositorySourceComparisonBaseline(record, published);
  assert.equal(comparison, snapshot.manifest.snapshotHash);
  const watcher = new RepositorySourceWatcher(1000);
  await seedRepositorySourceWatcher({ ...scope, workspace: f.input.workspace, watcher,
    publishedHash: comparison!, localHash: comparison });
  assert.equal((await scanRepositorySourceChanges({ ...f.input, watcher })).state, 'unchanged');
  await f.put('output/approved/new.md', '# New local approved report\n');
  f.setNow(1000);
  assert.equal((await scanRepositorySourceChanges({ ...f.input, watcher })).state, 'debouncing');
});

test('source comparison baseline prefers actual publication and refuses unestablished or malformed fallback', () => {
  const joined = { state: 'published', localBaselineSnapshotHash: A, pendingLocalOperationId: null };
  assert.equal(repositorySourceComparisonBaseline(joined, B), B);
  assert.equal(repositorySourceComparisonBaseline(joined, null), A);
  for (const state of ['absent', 'accepted', 'processing', 'blocked']) {
    assert.equal(repositorySourceComparisonBaseline({ ...joined, state }, null), null);
  }
  assert.equal(repositorySourceComparisonBaseline({ ...joined, pendingLocalOperationId: 'pending' }, null), null);
  assert.equal(repositorySourceComparisonBaseline({ state: 'published' }, null), null);
  assert.throws(() => repositorySourceComparisonBaseline({ ...joined, localBaselineSnapshotHash: 'invalid' }, null), /baseline hash/);
  assert.throws(() => repositorySourceComparisonBaseline(joined, 'invalid'), /baseline hash/);
});

test('joined local baseline merges a new skill and report without overwriting a remotely updated skill', async t => {
  const f = await fixture(t);
  const authorization = await fetchRepositorySourceAuthorization(f.input.transport, scope);
  const baseline = await inventoryRepositoryPackage({ ...scope, workspace: f.input.workspace, sourceAuthorization: authorization });
  await writeRepositoryPackageSnapshot({ workspace: f.input.workspace, snapshot: baseline, candidateOnly: true });
  await f.put('.codex/skills/review/SKILL.md', '# Remote reviewed procedure\n');
  const remote = await inventoryRepositoryPackage({ ...scope, workspace: f.input.workspace, sourceAuthorization: authorization });
  await f.put('.codex/skills/review/SKILL.md', '# Review');
  await f.put('.codex/skills/reservation/SKILL.md', '# New reservation procedure\n');
  await f.put('output/approved/new.md', '# New repair report\n');
  const record = { state: 'published', snapshotHash: B, localBaselineSnapshotHash: baseline.manifest.snapshotHash };
  const publishedLocal = await recoverPublishedLocalSourceBaseline({ ...scope, workspace: f.input.workspace, record });
  assert.equal(publishedLocal, null);
  const comparison = repositorySourceComparisonBaseline(record, publishedLocal);
  assert.equal(comparison, baseline.manifest.snapshotHash);
  const candidateId = '99999999-9999-4999-8999-999999999999';
  const metadata = { ok: true, organizationId: scope.organizationId, repositoryBindingId: scope.repositoryBindingId,
    repositoryAgentId: scope.repositoryAgentId, policyGenerationId: authorization.generationId, workspaceBaseline: null,
    source: { candidateId, workspaceId: '88888888-8888-4888-8888-888888888888',
      sourceSnapshotHash: remote.manifest.snapshotHash,
      sourceManifestHash: `sha256:${createHash('sha256').update(canonicalize(remote.manifest)).digest('hex')}`,
      sourceFingerprint: remote.manifest.sourceFingerprint,
      files: remote.manifest.files.filter(file => file.role !== 'knowledge'), skills: remote.manifest.skills } };
  const transport = { signedGet: async (route: string) => {
    if (route.startsWith('/agent-fabric/repository-source-policy')) return response();
    if (!route.includes('/blobs/')) return metadata;
    const path = new URL('https://fixture.invalid' + route).searchParams.get('path');
    const file = remote.manifest.files.find(file => file.path === path)!;
    const blob = remote.blobs.find(blob => blob.sha256 === file.sha256)!;
    return { ok: true, organizationId: scope.organizationId, repositoryBindingId: scope.repositoryBindingId,
      repositoryAgentId: scope.repositoryAgentId, candidateId, sourceSnapshotHash: remote.manifest.snapshotHash,
      sourceFingerprint: remote.manifest.sourceFingerprint, path, role: file.role,
      sha256: file.sha256, sizeBytes: file.sizeBytes, contentBase64: blob.contentBase64 };
  } };
  let submitted: Awaited<ReturnType<typeof inventoryRepositoryPackage>> | null = null;
  const input = { ...f.input, transport, loadPublishedLocalBaseline: () => readRepositoryPackageSnapshot(f.input.workspace, comparison!),
    submitCandidate: async (snapshot: Awaited<ReturnType<typeof inventoryRepositoryPackage>>) => {
      submitted = snapshot;
      return { state: 'accepted', candidateId, operationId: A, snapshotHash: snapshot.manifest.snapshotHash };
    } };
  assert.equal((await scanRepositorySourceChanges(input)).state, 'debouncing');
  f.setNow(1000);
  assert.equal((await scanRepositorySourceChanges(input)).state, 'local_candidate_collected');
  assert.ok(submitted);
  const files = (submitted as Awaited<ReturnType<typeof inventoryRepositoryPackage>>).manifest.files;
  assert.equal(files.find(file => file.path === '.codex/skills/review/SKILL.md')?.sha256,
    remote.manifest.files.find(file => file.path === '.codex/skills/review/SKILL.md')?.sha256);
  assert.ok(files.some(file => file.path === '.codex/skills/reservation/SKILL.md'));
  assert.ok(files.some(file => file.path === 'output/approved/new.md'));
  await assert.rejects(seedRepositorySourceWatcher({ ...scope, workspace: f.input.workspace,
    workspaceId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', publishedHash: comparison!, localHash: comparison,
    watcher: new RepositorySourceWatcher(1000) }), /scope/);
});
test('blocked source retries once only after a distinct verified knowledge release is installed', () => {
  const gate = new BlockedRepositorySourceRetry();
  const local = { authority: 'locally_initialized_unsigned' as const };
  const first = { catalogBytes: Buffer.from('signed catalog 1'), manifestBytes: Buffer.from('signed manifest 1') };
  const second = { catalogBytes: Buffer.from('signed catalog 2'), manifestBytes: Buffer.from('signed manifest 2') };
  assert.equal(gate.consider('candidate-a', local, null), false);
  assert.equal(gate.consider('candidate-a', local, first), true);
  assert.equal(gate.consider('candidate-a', local, first), false);
  const retained = { authority: 'unverified_prior_release_reference' as const, priorRelease: {
    catalogHash: `sha256:${createHash('sha256').update(first.catalogBytes).digest('hex')}`,
    manifestHash: `sha256:${createHash('sha256').update(first.manifestBytes).digest('hex')}`,
  } };
  assert.equal(gate.consider('candidate-b', retained, first), false);
  assert.equal(gate.consider('candidate-b', retained, second), true);
  assert.equal(gate.consider('candidate-b', retained, second), false);
  assert.equal(gate.consider('candidate-c', retained, second), true);
});
test('changing content restarts debounce and rejects stale completion', () => {
  const watcher = new RepositorySourceWatcher(1000);
  watcher.observe(A, 0); watcher.observe(B, 999);
  assert.equal(watcher.observe(B, 1000), 'debouncing');
  assert.throws(() => watcher.complete(A), /conflicts/);
  assert.equal(watcher.observe(B, 1999), 'stable');
});
test('invalid fingerprints and backwards clocks reset watcher state', () => {
  const watcher = new RepositorySourceWatcher(1000);
  watcher.observe(A, 1000);
  assert.throws(() => watcher.observe(A, 999), /Invalid/);
  assert.equal(watcher.observe(A, 0), 'debouncing');
  assert.throws(() => watcher.observe(`${A}\n`, 1), /Invalid/);
  assert.throws(() => new RepositorySourceWatcher(0), /Invalid/);
});
test('relay source scan captures real approved sources only after stable observations', async t => {
  const f = await fixture(t);
  await f.put('output/approved/report.md', 'Canonical term: evidence ledger.');
  assert.equal((await scanRepositorySourceChanges(f.input)).state, 'debouncing');
  await assert.rejects(readFile(resolve(f.input.workspace, '.agents/skills/dharma-agent-fabric/MANIFEST.json')), /ENOENT/);
  f.setNow(1000);
  const collected = await scanRepositorySourceChanges(f.input);
  assert.equal(collected.state, 'local_candidate_collected');
  assert.equal(collected.sharedAuthority, 'pending');
  assert.equal(collected.localMutation, true);
  assert.equal(f.calls.length, 3);
  assert.ok(collected.persisted);
  assert.equal(collected.persisted.disposition, 'candidate_only');
  assert.equal(collected.persisted.managedCopiesPath, null);
  await assert.rejects(readFile(resolve(f.input.workspace, '.agents/skills/dharma-agent-fabric/MANIFEST.json')), /ENOENT/);
  const manifest = JSON.parse(await readFile(resolve(f.input.workspace, collected.persisted.manifestPath), 'utf8'));
  assert.equal(manifest.schema, 'dharma.repository-package/v2');
  assert.ok(manifest.knowledge);
  assert.ok(manifest.files.some((file: { path: string }) => file.path === 'output/approved/report.md'));
  f.setNow(2000);
  assert.equal((await scanRepositorySourceChanges(f.input)).state, 'unchanged');
});
test('a restarted relay does not submit unchanged source from its persisted snapshot', async t => {
  const f = await fixture(t);
  await scanRepositorySourceChanges(f.input);
  f.setNow(1000);
  const collected = await scanRepositorySourceChanges(f.input);
  assert.ok(collected.persisted);
  const previous = await readRepositoryPackageSnapshot(f.input.workspace, collected.persisted.snapshotHash);
  const restarted = new RepositorySourceWatcher(1000);
  restarted.seed(previous.manifest.sourceFingerprint!);
  let submissions = 0;
  const result = await scanRepositorySourceChanges({ ...f.input, watcher: restarted,
    submitCandidate: async () => { submissions++; return { state: 'accepted' }; } });
  assert.equal(result.state, 'unchanged');
  assert.equal(submissions, 0);
  await f.put('README.md', '# Shared repository\n\nNew approved source.');
  f.setNow(2000);
  assert.equal((await scanRepositorySourceChanges({ ...f.input, watcher: restarted })).state, 'debouncing');
});
test('candidate submission must succeed before a source fingerprint is completed', async t => {
  const f = await fixture(t);
  let submissions = 0;
  const input = { ...f.input, submitCandidate: async () => {
    submissions += 1;
    if (submissions === 1) throw new Error('candidate unavailable');
    return { state: 'accepted' };
  } };
  await scanRepositorySourceChanges(input); f.setNow(1000);
  await assert.rejects(scanRepositorySourceChanges(input), /candidate unavailable/);
  f.setNow(2000);
  assert.equal((await scanRepositorySourceChanges(input)).state, 'debouncing');
  f.setNow(3000);
  assert.equal((await scanRepositorySourceChanges(input)).state, 'local_candidate_collected');
  assert.equal(submissions, 2);
});
test('an uncommitted report edit is collected autonomously on later scans', async t => {
  const f = await fixture(t);
  await f.put('output/approved/report.md', 'First observation.');
  await scanRepositorySourceChanges(f.input); f.setNow(1000);
  const first = await scanRepositorySourceChanges(f.input);
  await f.put('output/approved/report.md', 'Second observation.'); f.setNow(2000);
  assert.equal((await scanRepositorySourceChanges(f.input)).state, 'debouncing');
  f.setNow(3000);
  const second = await scanRepositorySourceChanges(f.input);
  assert.notEqual(first.snapshotId, second.snapshotId);
});
test('revoked source permission prevents local capture and resets previous debounce', async t => {
  const f = await fixture(t);
  await scanRepositorySourceChanges(f.input);
  const revoked = response(); revoked.policy.current.active = false; revoked.policy.current.reason = 'revoked';
  f.setView(revoked); f.setNow(1000);
  await assert.rejects(scanRepositorySourceChanges(f.input), /inactive/);
  f.setView(response()); f.setNow(2000);
  assert.equal((await scanRepositorySourceChanges(f.input)).state, 'debouncing');
  await assert.rejects(readFile(resolve(f.input.workspace, '.agents/skills/dharma-agent-fabric/MANIFEST.json')), /ENOENT/);
});
test('permission change between collection and local persistence fails closed', async t => {
  const f = await fixture(t);
  await scanRepositorySourceChanges(f.input); f.setNow(1000);
  let calls = 0;
  const transport = { signedGet: async () => {
    const view = response();
    if (++calls === 2) {
      view.policy.current.policy.retentionDays = 31;
      view.policy.current.policyHash = `sha256:${createHash('sha256').update(canonicalize(view.policy.current.policy)).digest('hex')}`;
    }
    return view;
  } };
  await assert.rejects(scanRepositorySourceChanges({ ...f.input, transport }), /changed during collection/);
  await assert.rejects(readFile(resolve(f.input.workspace, '.agents/skills/dharma-agent-fabric/MANIFEST.json')), /ENOENT/);
});
test('unsupported secret files stay excluded in relay collection', async t => {
  const f = await fixture(t);
  await f.put('docs/.env.local', 'AUTH_TOKEN=secret_fixture');
  await scanRepositorySourceChanges(f.input); f.setNow(1000);
  const collected = await scanRepositorySourceChanges(f.input);
  assert.ok(collected.persisted);
  const manifest = JSON.parse(await readFile(resolve(f.input.workspace, collected.persisted.manifestPath), 'utf8'));
  assert.equal(manifest.files.some((file: { path: string }) => file.path.includes('.env')), false);
});

test('expiry during the second signed GET prevents persistence of a local candidate', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2030-01-01T00:00:00.000Z') });
  const f = await fixture(t);
  const view = response();
  view.policy.current.policy.expiresAt = '2030-01-01T00:00:00.500Z';
  view.policy.current.policyHash = `sha256:${createHash('sha256').update(canonicalize(view.policy.current.policy)).digest('hex')}`;
  let reads = 0;
  const transport = { signedGet: async () => {
    if (++reads === 3) t.mock.timers.tick(1000);
    return structuredClone(view);
  } };
  const input = { ...f.input, transport };
  assert.equal((await scanRepositorySourceChanges(input)).state, 'debouncing');
  f.setNow(1000);
  await assert.rejects(scanRepositorySourceChanges(input), /expired/);
  await assert.rejects(readFile(resolve(f.input.workspace, '.agents/skills/dharma-agent-fabric/MANIFEST.json')), /ENOENT/);
});

// A connected relay on a joined workspace that never published scans its source and reads the
// published head. When every published generation was rolled back the server names it with a
// typed conflict. The relay never re-initializes on its own: it reports the state and backs off,
// and only an explicit, reviewed restore with the relay stopped re-initializes the package.
test('relay source scan reports a fully rolled-back package as re-initialization required, not a failure', async () => {
  const sync = await import('./repositorySourceSync.js') as unknown as Record<string, unknown>;
  const classify = sync.repositorySourceScanFailure as ((error: unknown) => { state: string; retryMs: number }) | undefined;
  assert.equal(typeof classify, 'function');
  const typed = Object.assign(new Error('repository_package_reinitialization_required: Every published generation was rolled back.'),
    { name: 'AgentFabricRequestError', status: 409, definitive: true, serverCode: 'repository_package_reinitialization_required' });
  assert.deepEqual(classify!(typed), { state: 'reinitialization_required', retryMs: 600_000 });
  for (const other of [Object.assign(new Error('repository_source_rollout_unavailable'), { serverCode: 'repository_source_rollout_unavailable' }),
    new Error('repository_package_reinitialization_required'), null, 'repository_package_reinitialization_required']) {
    assert.deepEqual(classify!(other), { state: 'blocked', retryMs: 60_000 });
  }
});
