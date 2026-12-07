import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { signCanonicalObject } from '@dharma-ai-labs/agent-fabric-contracts';
import { calculateBundleHash, contentHash, installSkillBundle, rollbackUnconfirmedSkillBundle, type SkillBundle } from './index.js';

// Issue #592: a first install into a project skill root has no local active pointer, so the receipt
// named no ancestor while the server had last accepted the endpoint's clear baseline from the user root.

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
    deviceId: randomUUID(), organizationAgentId, workspaceId, provider: 'claude' as const };
  const userRoot = resolve(root, 'user', '.claude', 'skills');
  const projectRoot = resolve(root, 'repo', '.claude', 'skills');
  const managed = (nativeRoot: string) => resolve(nativeRoot, '.dharma-managed', 'workspaces', workspaceId);
  const pointer = async (nativeRoot: string) => (await readFile(resolve(managed(nativeRoot), 'ACTIVE_BUNDLE'), 'utf8')
    .catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; }))?.trim() ?? null;
  return { root, base, clear, candidate, userRoot, projectRoot, managed, pointer };
}

test('a first install into an empty project root names the endpoint anchored bundle as its ancestor', async () => {
  const f = await fixture();
  const baseline = f.clear();
  const first = await installSkillBundle({ ...f.base, bundle: baseline, nativeSkillDirectory: f.userRoot });
  // Global behaviour: the very first install on an endpoint has no ancestor.
  assert.equal(first.previousBundleId, null);
  const candidate = await f.candidate();
  const endpoint = { endpointPreviousBundleId: baseline.bundleId };
  const receipt = await installSkillBundle({ ...f.base, ...endpoint, bundle: candidate, nativeSkillDirectory: f.projectRoot });
  assert.equal(receipt.status, 'active');
  assert.equal(receipt.previousBundleId, baseline.bundleId);
  assert.equal(await f.pointer(f.projectRoot), candidate.bundleId);
  assert.match(await readFile(resolve(f.projectRoot, 'dharma-candidate', 'SKILL.md'), 'utf8'), /Candidate/);
  assert.equal(await f.pointer(f.userRoot), baseline.bundleId);
  await assert.rejects(stat(resolve(f.userRoot, 'dharma-candidate')), /ENOENT/);
});

test('a server-rejected first install into an empty project root removes the candidate and leaves no pointer', async () => {
  const f = await fixture();
  const baseline = f.clear();
  await installSkillBundle({ ...f.base, bundle: baseline, nativeSkillDirectory: f.userRoot });
  const endpoint = { endpointPreviousBundleId: baseline.bundleId };
  const receipt = await installSkillBundle({ ...f.base, ...endpoint, bundle: await f.candidate(), nativeSkillDirectory: f.projectRoot });
  await rollbackUnconfirmedSkillBundle({ nativeSkillDirectory: f.projectRoot, workspaceId: f.base.workspaceId, receipt });
  assert.equal(await f.pointer(f.projectRoot), null);
  await assert.rejects(stat(resolve(f.projectRoot, 'dharma-candidate')), /ENOENT/);
  assert.deepEqual((await readdir(f.managed(f.projectRoot))).filter(name => name.startsWith('.rollback-')), []);
  assert.equal(await f.pointer(f.userRoot), baseline.bundleId);
});

test('rollback to a clear baseline from the project root names the candidate as its ancestor', async () => {
  const f = await fixture();
  const baseline = f.clear();
  await installSkillBundle({ ...f.base, bundle: baseline, nativeSkillDirectory: f.userRoot });
  const candidate = await f.candidate();
  await installSkillBundle({ ...f.base, ...{ endpointPreviousBundleId: baseline.bundleId },
    bundle: candidate, nativeSkillDirectory: f.projectRoot });
  const rollback = f.clear();
  const receipt = await installSkillBundle({ ...f.base, ...{ endpointPreviousBundleId: candidate.bundleId },
    bundle: rollback, nativeSkillDirectory: f.projectRoot });
  assert.equal(receipt.status, 'active');
  assert.equal(receipt.previousBundleId, candidate.bundleId);
  assert.equal(await f.pointer(f.projectRoot), rollback.bundleId);
  await assert.rejects(stat(resolve(f.projectRoot, 'dharma-candidate')), /ENOENT/);
  assert.equal(await f.pointer(f.userRoot), baseline.bundleId);
});

test('a root that holds its own active bundle keeps it as the ancestor', async () => {
  const f = await fixture();
  const installed = await f.candidate();
  await installSkillBundle({ ...f.base, bundle: installed, nativeSkillDirectory: f.userRoot });
  const receipt = await installSkillBundle({ ...f.base, ...{ endpointPreviousBundleId: randomUUID() },
    bundle: f.clear(), nativeSkillDirectory: f.userRoot });
  assert.equal(receipt.previousBundleId, installed.bundleId);
});

test('a malformed endpoint ancestor is refused before the skill root changes', async () => {
  const f = await fixture();
  await assert.rejects(installSkillBundle({ ...f.base, ...{ endpointPreviousBundleId: '../outside' },
    bundle: await f.candidate(), nativeSkillDirectory: f.projectRoot }), /endpoint previous bundle/i);
  await assert.rejects(stat(f.projectRoot), /ENOENT/);
});
