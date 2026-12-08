import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { signCanonicalObject } from '@dharma-ai-labs/agent-fabric-contracts';
import { calculateBundleHash, contentHash, getActiveSkillBundleAuthorization, installSkillBundle, rollbackUnconfirmedSkillBundle,
  type SkillBundle } from '@dharma-ai-labs/agent-fabric-skill-manager';
import { reanchorFirstInstallReceipt } from './skillEndpointAncestor.js';

// Issue #592: a first install into a project skill root has no local active pointer, so the skill
// manager signed no ancestor while the server had last accepted the endpoint's clear baseline.

const organizationAgentId = '11111111-1111-4111-8111-111111111111';
const policy = { organizationId: 'org_test', skills: { automaticInstall: true } };

async function fixture() {
  const root = await mkdtemp(resolve(tmpdir(), 'dharma-skill-endpoint-ancestor-'));
  const source = resolve(root, 'source');
  await mkdir(resolve(source, 'skill'), { recursive: true });
  await writeFile(resolve(source, 'skill', 'SKILL.md'), '# Candidate\n');
  const server = generateKeyPairSync('ed25519');
  const device = generateKeyPairSync('ed25519');
  const workspaceId = randomUUID();
  const deviceId = randomUUID();
  const sign = (base: Omit<SkillBundle, 'signature' | 'bundleHash'>): SkillBundle => {
    const bundleHash = calculateBundleHash(base);
    return { ...base, bundleHash, signature: signCanonicalObject({ ...base, bundleHash }, server.privateKey) };
  };
  const common = {
    schema: 'dharma.skill-bundle/v2' as const, organizationId: 'org_test', version: '1.0.0', riskClass: 'R0' as const,
    targetSelectors: { organizationAgentIds: [organizationAgentId], deviceIds: [], workspaceIds: [], providers: ['claude' as const] },
    rollbackBundleId: null, createdAt: new Date().toISOString(), expiresAt: null,
  };
  const clear = () => sign({ ...common, bundleId: randomUUID(), operation: 'clear', skills: [],
    activationPolicy: 'immediate_safe_reload', evaluationReceiptId: 'baseline:no-managed-skills' });
  const candidate = async () => sign({ ...common, bundleId: randomUUID(), operation: 'install', activationPolicy: 'next_session',
    evaluationReceiptId: 'synthetic-held-out-candidate',
    skills: [{ skillId: 'dharma-candidate', version: '1.0.0', repository: 'https://github.com/synthetic/skills.git',
      commit: 'a'.repeat(40), contentHash: await contentHash(resolve(source, 'skill')), path: 'skill' }] });
  const base = { sourceDirectory: source, policy, serverPublicKey: server.publicKey, devicePrivateKey: device.privateKey,
    deviceId, organizationAgentId, workspaceId, provider: 'claude' as const };
  const userRoot = resolve(root, 'user', '.claude', 'skills');
  const projectRoot = resolve(root, 'repo', '.claude', 'skills');
  const managed = (nativeRoot: string) => resolve(nativeRoot, '.dharma-managed', 'workspaces', workspaceId);
  const pointer = async (nativeRoot: string) => (await readFile(resolve(managed(nativeRoot), 'ACTIVE_BUNDLE'), 'utf8')
    .catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; }))?.trim() ?? null;
  const reanchor = (receipt: Awaited<ReturnType<typeof installSkillBundle>>, endpointPreviousBundleId: string | null,
    nativeSkillDirectory = projectRoot) => reanchorFirstInstallReceipt({ receipt, endpointPreviousBundleId, nativeSkillDirectory,
    workspaceId, devicePrivateKey: device.privateKey });
  const authorization = (nativeSkillDirectory: string, expectedReceiptHash: string) => getActiveSkillBundleAuthorization({
    nativeSkillDirectory, workspaceId, provider: 'claude', organizationId: 'org_test', organizationAgentId, deviceId,
    serverPublicKey: server.publicKey, devicePublicKey: device.publicKey, expectedReceiptHash });
  return { root, base, clear, candidate, userRoot, projectRoot, managed, pointer, reanchor, authorization };
}

test('a first install into an empty project root is signed with the endpoint anchored bundle as its ancestor', async () => {
  const f = await fixture();
  try {
    const baseline = f.clear();
    const first = await installSkillBundle({ ...f.base, bundle: baseline, nativeSkillDirectory: f.userRoot });
    // A fresh endpoint has no ancestor, and re-anchoring leaves that receipt alone.
    assert.equal(first.previousBundleId, null);
    assert.equal(await f.reanchor(first, null, f.userRoot), first);
    const candidate = await f.candidate();
    const installed = await installSkillBundle({ ...f.base, bundle: candidate, nativeSkillDirectory: f.projectRoot });
    assert.equal(installed.previousBundleId, null);
    const signed = await f.reanchor(installed, baseline.bundleId);
    assert.equal(signed.status, 'active');
    assert.equal(signed.previousBundleId, baseline.bundleId);
    assert.notEqual(signed.receiptHash, installed.receiptHash);
    const { previousBundleId: _signedPrevious, receiptHash: _signedHash, signature: _signedSignature, ...signedRest } = signed;
    const { previousBundleId: _installedPrevious, receiptHash: _installedHash, signature: _installedSignature, ...installedRest } = installed;
    assert.deepEqual(signedRest, installedRest);
    for (const path of [resolve(f.managed(f.projectRoot), 'active', 'INSTALL_RECEIPT.json'),
      resolve(f.managed(f.projectRoot), 'releases', candidate.bundleId, 'INSTALL_RECEIPT.json')]) {
      assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), signed);
    }
    assert.equal((await f.authorization(f.projectRoot, signed.receiptHash))?.bundleId, candidate.bundleId);
    await assert.rejects(f.authorization(f.projectRoot, installed.receiptHash), /not the current protected authorization/);
    assert.equal(await f.pointer(f.projectRoot), candidate.bundleId);
    assert.equal(await f.pointer(f.userRoot), baseline.bundleId);
    await assert.rejects(stat(resolve(f.userRoot, 'dharma-candidate')), /ENOENT/);
    assert.deepEqual((await readdir(resolve(f.managed(f.projectRoot), 'active'))).filter(name => name.endsWith('.tmp')), []);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('a server-rejected first install into an empty project root removes the candidate and leaves no pointer', async () => {
  const f = await fixture();
  try {
    const baseline = f.clear();
    await installSkillBundle({ ...f.base, bundle: baseline, nativeSkillDirectory: f.userRoot });
    const installed = await installSkillBundle({ ...f.base, bundle: await f.candidate(), nativeSkillDirectory: f.projectRoot });
    await f.reanchor(installed, baseline.bundleId);
    await rollbackUnconfirmedSkillBundle({ nativeSkillDirectory: f.projectRoot, workspaceId: f.base.workspaceId, receipt: installed });
    assert.equal(await f.pointer(f.projectRoot), null);
    await assert.rejects(stat(resolve(f.projectRoot, 'dharma-candidate')), /ENOENT/);
    assert.deepEqual((await readdir(f.managed(f.projectRoot))).filter(name => name.startsWith('.rollback-')), []);
    assert.equal(await f.pointer(f.userRoot), baseline.bundleId);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('rollback to a clear baseline from the project root names the candidate as its ancestor', async () => {
  const f = await fixture();
  try {
    const baseline = f.clear();
    await installSkillBundle({ ...f.base, bundle: baseline, nativeSkillDirectory: f.userRoot });
    const candidate = await f.candidate();
    await f.reanchor(await installSkillBundle({ ...f.base, bundle: candidate, nativeSkillDirectory: f.projectRoot }), baseline.bundleId);
    const rollback = f.clear();
    const receipt = await installSkillBundle({ ...f.base, bundle: rollback, nativeSkillDirectory: f.projectRoot });
    assert.equal(receipt.previousBundleId, candidate.bundleId);
    assert.equal(await f.reanchor(receipt, candidate.bundleId), receipt);
    assert.equal((await f.authorization(f.projectRoot, receipt.receiptHash))?.bundleId, rollback.bundleId);
    assert.equal(await f.pointer(f.projectRoot), rollback.bundleId);
    await assert.rejects(stat(resolve(f.projectRoot, 'dharma-candidate')), /ENOENT/);
    assert.equal(await f.pointer(f.userRoot), baseline.bundleId);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('a root that holds its own active bundle keeps it as the ancestor', async () => {
  const f = await fixture();
  try {
    const installed = await f.candidate();
    await installSkillBundle({ ...f.base, bundle: installed, nativeSkillDirectory: f.userRoot });
    const receipt = await installSkillBundle({ ...f.base, bundle: f.clear(), nativeSkillDirectory: f.userRoot });
    assert.equal(receipt.previousBundleId, installed.bundleId);
    assert.equal(await f.reanchor(receipt, randomUUID(), f.userRoot), receipt);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('a malformed ancestor or a changed receipt file is refused without rewriting the receipt', async () => {
  const f = await fixture();
  try {
    const installed = await installSkillBundle({ ...f.base, bundle: await f.candidate(), nativeSkillDirectory: f.projectRoot });
    const active = resolve(f.managed(f.projectRoot), 'active', 'INSTALL_RECEIPT.json');
    const before = await readFile(active, 'utf8');
    await assert.rejects(f.reanchor(installed, '../outside'), /endpoint previous bundle identifier is invalid/);
    await assert.rejects(f.reanchor(installed, installed.bundleId), /endpoint previous bundle identifier is invalid/);
    assert.equal(await readFile(active, 'utf8'), before);
    await writeFile(active, `${JSON.stringify({ ...installed, completedAt: new Date(0).toISOString() })}\n`);
    await assert.rejects(f.reanchor(installed, randomUUID()), /installed receipt changed/);
    assert.deepEqual(JSON.parse(await readFile(resolve(f.managed(f.projectRoot), 'releases', installed.bundleId, 'INSTALL_RECEIPT.json'), 'utf8')), installed);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});
