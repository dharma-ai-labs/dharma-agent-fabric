import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { signCanonicalObject } from '@dharma-ai-labs/agent-fabric-contracts';
import { calculateBundleHash, type SkillBundle } from '@dharma-ai-labs/agent-fabric-skill-manager';
import { saveActiveSkillAuthorizationAnchor, saveDeviceEnrollmentAnchor, type AgentFabricClient, type DeviceConfig,
  type SecureSecretStore } from '@dharma-ai-labs/agent-fabric-relay-client';
import { applyServerEvidencePolicy, endpointAncestorBundleId, materializeWorkspacePolicy, prepareSkillUpdate, run } from './index.js';

// Issue #592: `skills sync` into a project Claude skill root polled and signed its receipt with no
// previous bundle, because that root had no active pointer, while the server had last accepted the
// endpoint's clear baseline from the user root. The server rejected the receipt as an ancestor change.

const WORKSPACE = '11111111-1111-4111-8111-111111111111';
const AGENT = '22222222-2222-4222-8222-222222222222';
const DEVICE = '33333333-3333-4333-8333-333333333333';
const BASELINE = '66666666-6666-4666-8666-666666666666';
const BASELINE_RECEIPT = 'sha256:' + createHash('sha256').update('baseline receipt').digest('hex');
const digest = (s: string) => 'sha256:' + createHash('sha256').update(s).digest('hex');
const git = (cwd: string, ...args: string[]) => promisify(execFile)('git', ['-C', cwd, ...args], { windowsHide: true });

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'af-install-scope-'));
  const workspace = join(home, 'work');
  await mkdir(workspace);
  const keys = generateKeyPairSync('ed25519');
  const publicKey = keys.publicKey.export({ format: 'jwk' }).x!;
  const generated = await materializeWorkspacePolicy({ workspace, organizationId: 'org_test', revision: 'policy-test' });
  const unsigned = { schema: 'dharma.workspace-policy-authorization/v1', organizationId: 'org_test', workspaceId: WORKSPACE,
    policy: { revision: 'policy-test', evidence: generated.policy.evidence },
    issuedAt: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString(), keyVersion: 'fixture' };
  const authorization = { ...unsigned, signature: signCanonicalObject(unsigned, keys.privateKey) };
  const policy = applyServerEvidencePolicy(generated.policy, authorization, publicKey, 'org_test', WORKSPACE);
  const policyPath = join(workspace, '.dharma', 'approved-policy.json');
  await writeFile(policyPath, JSON.stringify(policy));
  await mkdir(join(home, 'registry', 'workspace-authorizations'), { recursive: true });
  await writeFile(join(home, 'registry', 'workspaces.json'), JSON.stringify([{ workspaceId: WORKSPACE, organizationId: 'org_test',
    name: 'Fixture', path: workspace, status: 'active', routeHash: 'a'.repeat(64), repositoryRemoteHash: 'b'.repeat(64), repositoryAgentId: AGENT }]));
  await writeFile(join(home, 'registry', 'workspace-authorizations', WORKSPACE + '.json'),
    JSON.stringify({ issuedAt: unsigned.issuedAt, signature: authorization.signature }));
  const config = { schema: 'dharma.device-config/v1', organizationId: 'org_test', deviceId: DEVICE, deviceName: 'Fixture', platform: 'linux',
    hqUrl: 'https://example.invalid', relayUrl: 'wss://example.invalid', publicKeyEd25519: publicKey,
    serverPublicKeyEd25519: publicKey, enrolledAt: new Date().toISOString() } as DeviceConfig;
  await writeFile(join(home, 'device.json'), JSON.stringify(config));
  const values = new Map<string, string>();
  const store: SecureSecretStore = { backend: 'linux-secret-service', get: async k => values.get(k) ?? null,
    put: async (k, v) => { values.set(k, v); }, delete: async k => { values.delete(k); } };
  await saveDeviceEnrollmentAnchor({ config, store });
  const text = '# Candidate\n';
  const unsignedBundle = { schema: 'dharma.skill-bundle/v2', bundleId: '44444444-4444-4444-8444-444444444444', organizationId: 'org_test',
    version: 'fixture', operation: 'install', riskClass: 'R0', activationPolicy: 'next_session', rollbackBundleId: null,
    evaluationReceiptId: '55555555-5555-4555-8555-555555555555', createdAt: new Date(Date.now() - 60_000).toISOString(), expiresAt: unsigned.expiresAt,
    targetSelectors: { organizationAgentIds: [AGENT], deviceIds: [DEVICE], workspaceIds: [WORKSPACE], providers: ['claude'] },
    skills: [{ skillId: 'candidate', version: 'fixture', repository: 'https://github.com/example/repository', commit: 'a'.repeat(40), path: 'skills/candidate',
      contentHash: digest('candidate/SKILL.md\0' + text + '\0'), files: [{ path: 'SKILL.md', contentBase64: Buffer.from(text).toString('base64'), sha256: digest(text) }] }] };
  const signed = { ...unsignedBundle, bundleHash: calculateBundleHash(unsignedBundle as Omit<SkillBundle, 'signature' | 'bundleHash'>) };
  const bundle = { ...signed, signature: signCanonicalObject(signed, keys.privateKey) } as SkillBundle;
  const userRoot = join(home, 'claude-config', 'skills');
  const projectRoot = join(workspace, '.claude', 'skills');
  const polls: Array<Record<string, unknown>> = [];
  const fabric = { pollSkill: async (input: Record<string, unknown>) => {
    polls.push(input);
    return { ok: true, organizationId: 'org_test', rollout: { id: 'rollout', bundle } };
  }, signedGet: async () => { throw new Error('Unexpected package transport.'); } } as unknown as AgentFabricClient;
  // The user root holds the endpoint's clear baseline, as after a held-out rollback, with the
  // receipt the protected anchor records.
  const seedUserBaseline = async (skillIds: string[] = []) => {
    const managed = join(userRoot, '.dharma-managed', 'workspaces', WORKSPACE);
    await mkdir(join(managed, 'active'), { recursive: true });
    await writeFile(join(managed, 'ACTIVE_BUNDLE'), `${BASELINE}\n`);
    await writeFile(join(managed, 'active', 'BUNDLE.json'), JSON.stringify({ bundleId: BASELINE, workspaceId: WORKSPACE, skillIds }));
    await writeFile(join(managed, 'active', 'INSTALL_RECEIPT.json'), JSON.stringify({ bundleId: BASELINE, receiptHash: BASELINE_RECEIPT }));
  };
  const anchorBaseline = (receiptHash = BASELINE_RECEIPT) => saveActiveSkillAuthorizationAnchor({ config, workspaceId: WORKSPACE,
    organizationAgentId: AGENT, provider: 'claude', bundleId: BASELINE, receiptHash, activatedAt: new Date().toISOString(),
    expiresAt: null, store });
  return { home, workspace, policyPath, store, userRoot, projectRoot, polls, fabric, seedUserBaseline, anchorBaseline };
}

async function withFixture(body: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>, claudeConfig?: (f: Awaited<ReturnType<typeof fixture>>) => string) {
  const f = await fixture();
  const previous = { home: process.env.DHARMA_HOME, claude: process.env.CLAUDE_CONFIG_DIR };
  process.env.DHARMA_HOME = f.home;
  process.env.CLAUDE_CONFIG_DIR = claudeConfig ? claudeConfig(f) : join(f.home, 'claude-config');
  try { await body(f); }
  finally {
    if (previous.home === undefined) delete process.env.DHARMA_HOME; else process.env.DHARMA_HOME = previous.home;
    if (previous.claude === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous.claude;
    await rm(f.home, { recursive: true, force: true });
  }
}

const prepare = (f: Awaited<ReturnType<typeof fixture>>, scope: { installScope?: 'project' } = {}) => prepareSkillUpdate({
  workspaceId: WORKSPACE, provider: 'claude', policyPath: f.policyPath, fabric: f.fabric, store: f.store, ...scope });

test('project-scoped sync polls with the endpoint anchored bundle and installs under the workspace', () => withFixture(async f => {
  await f.seedUserBaseline();
  await f.anchorBaseline();
  const prepared = await prepare(f, { installScope: 'project' });
  assert.ok(prepared);
  assert.equal(f.polls.length, 1);
  assert.equal(f.polls[0]!.installedBundleId, BASELINE);
  assert.equal(f.polls[0]!.legacyBaselineMigrationRequested, false);
  assert.equal(resolve(prepared.destination), resolve(f.projectRoot));
  // Outside a Git checkout nothing is written for Git.
  await assert.rejects(stat(join(f.workspace, '.git')), /ENOENT/);
  await rm(prepared.sourceRoot, { recursive: true, force: true });
}));

test('project-scoped sync refuses when the endpoint anchor matches no visible skill root', () => withFixture(async f => {
  await f.seedUserBaseline();
  await f.anchorBaseline(digest('another receipt'));
  await assert.rejects(prepare(f, { installScope: 'project' }), /anchored previous bundle is not active in a visible skill root/);
  assert.equal(f.polls.length, 0);
}));

test('project-scoped sync refuses when another root is active and the endpoint anchor is unknown', () => withFixture(async f => {
  await f.seedUserBaseline();
  await assert.rejects(prepare(f, { installScope: 'project' }), /endpoint previous bundle is not anchored/);
  assert.equal(f.polls.length, 0);
}));

test('project-scoped sync refuses while the user root holds active skills for the workspace', () => withFixture(async f => {
  await f.seedUserBaseline(['still-active']);
  await f.anchorBaseline();
  await assert.rejects(prepare(f, { installScope: 'project' }), /user skill root still holds active skills/);
  assert.equal(f.polls.length, 0);
}));

// The anchored bundle's skill root is not visible through a redirected config root, so naming it as
// the previous bundle would let the server record it as replaced while it stays active.
test('a redirected Claude config root with no pointer refuses an anchored bundle it cannot see', () => withFixture(async f => {
  await f.seedUserBaseline();
  await f.anchorBaseline();
  await assert.rejects(prepare(f), /anchored previous bundle is not active in a visible skill root/);
  assert.equal(f.polls.length, 0);
}, f => join(f.workspace, '.claude')));

test('the anchored bundle is named as ancestor only when its skill root is a clear baseline', () => withFixture(async f => {
  const ancestor = endpointAncestorBundleId as unknown as (input: Record<string, unknown>) => Promise<string | null>;
  const input = { provider: 'claude', workspaceId: WORKSPACE, workspace: f.workspace, destination: f.projectRoot,
    anchor: { bundleId: BASELINE, receiptHash: BASELINE_RECEIPT } };
  await f.seedUserBaseline(['still-active']);
  await assert.rejects(ancestor(input), /anchored previous bundle still holds active skills/);
  await f.seedUserBaseline();
  assert.equal(await ancestor(input), BASELINE);
  await assert.rejects(ancestor({ ...input, anchor: { bundleId: BASELINE, receiptHash: digest('another receipt') } }),
    /anchored previous bundle is not active in a visible skill root/);
}));

test('project-scoped sync in a Git checkout keeps the managed skill state out of commits', () => withFixture(async f => {
  await git(f.workspace, 'init', '-q');
  const exclude = join(f.workspace, '.git', 'info', 'exclude');
  await mkdir(join(f.workspace, '.git', 'info'), { recursive: true });
  await writeFile(exclude, '# kept\n*.log');
  await f.seedUserBaseline();
  await f.anchorBaseline();
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const prepared = await prepare(f, { installScope: 'project' });
    assert.ok(prepared);
    await rm(prepared.sourceRoot, { recursive: true, force: true });
  }
  const lines = (await readFile(exclude, 'utf8')).split('\n');
  assert.deepEqual(lines.slice(0, 2), ['# kept', '*.log']);
  for (const entry of ['/.claude/skills/.dharma-managed/', '/.claude/skills/.dharma-activation-*', '/.claude/skills/candidate/']) {
    assert.equal(lines.filter(line => line === entry).length, 1, entry);
  }
  // Git now ignores a managed file and the installed skill folder.
  await mkdir(join(f.projectRoot, '.dharma-managed'), { recursive: true });
  await mkdir(join(f.projectRoot, 'candidate'), { recursive: true });
  await writeFile(join(f.projectRoot, '.dharma-managed', 'state.json'), '{}');
  await writeFile(join(f.projectRoot, 'candidate', 'SKILL.md'), '# Candidate\n');
  await writeFile(join(f.projectRoot, 'own-skill.md'), '# Own\n');
  const status = (await git(f.workspace, 'status', '--porcelain', '--untracked-files=all')).stdout;
  assert.match(status, /\.claude\/skills\/own-skill\.md/);
  assert.doesNotMatch(status, /dharma-managed|candidate/);
}));

test('default sync into the user root in a Git checkout leaves the exclude file alone', () => withFixture(async f => {
  await git(f.workspace, 'init', '-q');
  const exclude = join(f.workspace, '.git', 'info', 'exclude');
  const before = await readFile(exclude, 'utf8').catch(() => null);
  const prepared = await prepare(f);
  assert.ok(prepared);
  assert.equal(resolve(prepared.destination), resolve(f.userRoot));
  assert.equal(await readFile(exclude, 'utf8').catch(() => null), before);
  await rm(prepared.sourceRoot, { recursive: true, force: true });
}));

test('default sync on a fresh endpoint keeps the user root and polls with no installed bundle', () => withFixture(async f => {
  const prepared = await prepare(f);
  assert.ok(prepared);
  assert.equal(f.polls[0]!.installedBundleId, null);
  assert.equal(resolve(prepared.destination), resolve(f.userRoot));
  await rm(prepared.sourceRoot, { recursive: true, force: true });
}));

test('skill sync accepts only the project install scope, and only for providers with a project skill root', async () => {
  const base = ['skills', 'sync', '--workspace-id', WORKSPACE, '--policy', '/absent-policy.json', '--dry-run'];
  await assert.rejects(() => run([...base, '--provider', 'claude', '--install-scope', 'user']), /install scope must be project/i);
  await assert.rejects(() => run([...base, '--provider', 'hermes', '--install-scope', 'project']), /project install scope supports only/i);
});

async function source() {
  return readFile(new URL('../src/index.ts', import.meta.url), 'utf8');
}

test('actual activation signs the endpoint anchored bundle as the receipt ancestor of an empty root', async () => {
  const text = await source();
  const activation = text.slice(text.indexOf('async function activatePreparedSkillUpdate('), text.indexOf('export async function skillSync('));
  assert.match(activation, /const endpointPreviousBundleId = await endpointAncestorBundleId\(\{[^}]*destination,\s*anchor: previousAnchor\s*\}\)/);
  const ancestor = activation.indexOf('endpointAncestorBundleId(');
  const install = activation.indexOf('await installSkillBundle(');
  const reanchor = activation.indexOf('reanchorFirstInstallReceipt({ receipt, endpointPreviousBundleId,');
  const anchor = activation.indexOf('await saveActiveSkillAuthorizationAnchor({', reanchor);
  const post = activation.indexOf('await fabric.postInstallReceipt(bundle.bundleId, rollout.id, signedReceipt);');
  assert.ok(ancestor > 0 && ancestor < install && install < reanchor && reanchor < anchor && anchor < post);
  assert.match(activation.slice(anchor, post), /receiptHash: signedReceipt\.receiptHash/);
  // Local restore must use the receipt the skill manager wrote, whose ancestor is this root's own state.
  assert.match(activation, /rollbackUnconfirmedSkillBundle\(\{[^}]*nativeSkillDirectory: destination,[^}]*receipt,\s*\}\)/);
  const sync = text.slice(text.indexOf('export async function skillSync('), text.indexOf('async function installedRepositoryKnowledge('));
  assert.match(sync, /prepareSkillUpdate\(\{ workspaceId, provider, policyPath, installScope \}\)/);
});
