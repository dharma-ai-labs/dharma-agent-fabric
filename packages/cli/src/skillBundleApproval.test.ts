import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { signCanonicalObject } from '@dharma-ai-labs/agent-fabric-contracts';
import { calculateBundleHash, contentHash, installSkillBundle, type SkillBundle } from '@dharma-ai-labs/agent-fabric-skill-manager';
import { organizationApprovalIdFor } from './skillBundleApproval.js';

const organizationAgentId = '11111111-1111-4111-8111-111111111111';

test('an approval inside the signature installs an R3 bundle, and nothing else does', async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'dharma-skill-approved-'));
  try {
    const source = resolve(root, 'source');
    await mkdir(resolve(source, 'skill'), { recursive: true });
    await writeFile(resolve(source, 'skill', 'SKILL.md'), '# Approved\n');
    const hash = await contentHash(resolve(source, 'skill'));
    const server = generateKeyPairSync('ed25519');
    const device = generateKeyPairSync('ed25519');
    const signed = (changes: Record<string, unknown>): SkillBundle => {
      const base = {
        schema: 'dharma.skill-bundle/v2', bundleId: randomUUID(), organizationId: 'org_test', version: '1.0.0', operation: 'install',
        skills: [{ skillId: 'dharma-lesson', version: '1.0.0', repository: 'https://github.com/synthetic/skills.git',
          commit: 'a'.repeat(40), contentHash: hash, path: 'skill' }],
        riskClass: 'R3', targetSelectors: { organizationAgentIds: [organizationAgentId], deviceIds: [], workspaceIds: [], providers: ['claude'] },
        activationPolicy: 'next_session', evaluationReceiptId: 'synthetic-lesson', rollbackBundleId: null,
        createdAt: new Date().toISOString(), expiresAt: null, ...changes,
      } as Omit<SkillBundle, 'signature' | 'bundleHash'>;
      const bundleHash = calculateBundleHash(base);
      return { ...base, bundleHash, signature: signCanonicalObject({ ...base, bundleHash }, server.privateKey) };
    };
    const install = (bundle: SkillBundle, given?: string, automaticInstall = true) => installSkillBundle({
      bundle, sourceDirectory: source, nativeSkillDirectory: resolve(root, randomUUID()),
      policy: { organizationId: 'org_test', skills: { automaticInstall } }, serverPublicKey: server.publicKey,
      devicePrivateKey: device.privateKey, deviceId: randomUUID(), organizationAgentId, workspaceId: randomUUID(), provider: 'claude',
      organizationApprovalId: organizationApprovalIdFor(bundle, given),
    });
    const organizationApproval = { id: randomUUID(), approvedAt: new Date().toISOString() };

    const approved = signed({ organizationApproval });
    assert.equal((await install(approved)).status, 'active');

    await assert.rejects(install(signed({ riskClass: 'R4', organizationApproval })), /require organization approval/);
    for (const incomplete of [undefined, null, true, 'approved', {}, { id: organizationApproval.id }, { ...organizationApproval, id: '' },
      { ...organizationApproval, approvedAt: 'yesterday' }]) {
      await assert.rejects(install(signed(incomplete === undefined ? {} : { organizationApproval: incomplete })), /require organization approval/);
    }
    // Somebody who can change the bundle on its way cannot add the approval.
    await assert.rejects(install({ ...signed({}), organizationApproval } as SkillBundle), /signature is invalid/);
    await assert.rejects(install(approved, undefined, false), /disabled by policy/);

    // The command with an approval id keeps working for both classes.
    for (const riskClass of ['R3', 'R4']) assert.equal((await install(signed({ riskClass }), randomUUID())).status, 'active');
  } finally { await rm(root, { recursive: true, force: true }); }
});
