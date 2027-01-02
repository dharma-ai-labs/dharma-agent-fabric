import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { signCanonicalObject, verifyCanonicalObject } from '@dharma-ai-labs/agent-fabric-contracts';
import { calculateBundleHash, installSkillBundle, type InstallReceipt, type SkillBundle } from '@dharma-ai-labs/agent-fabric-skill-manager';
import { AgentFabricRequestError, deleteActiveSkillAuthorizationAnchor, loadActiveSkillAuthorizationAnchor, loadOrCreateDeviceIdentity, saveActiveSkillAuthorizationAnchor,
  saveDeviceEnrollmentAnchor, type AgentFabricClient, type DeviceConfig, type SecureSecretStore } from '@dharma-ai-labs/agent-fabric-relay-client';
import { applyServerEvidencePolicy, materializeWorkspacePolicy, synchronizeLesson } from './index.js';
import { LESSON_PLACE_CHECK, showLessons } from './lessonPlace.js';
import { LESSON_MARKER } from './repositoryPackage.js';

// A release used to replace everything that the earlier release installed, so a lesson took the repository package away
// and a new package took the lesson away. The lesson now has its own place, and the package path does not change.

const WORKSPACE = '11111111-1111-4111-8111-111111111111';
const AGENT = '22222222-2222-4222-8222-222222222222';
const DEVICE = '33333333-3333-4333-8333-333333333333';
const LESSON = 'dharma-check-the-result-0123456789ab';
const digest = (text: string) => 'sha256:' + createHash('sha256').update(text).digest('hex');
const exists = (path: string) => stat(path).then(() => true, () => false);

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), 'af-lesson-'));
  const workspace = join(home, 'work');
  await mkdir(workspace);
  const server = generateKeyPairSync('ed25519');
  const serverKey = server.publicKey.export({ format: 'jwk' }).x!;
  const values = new Map<string, string>();
  const store: SecureSecretStore = { backend: 'linux-secret-service', get: async k => values.get(k) ?? null,
    put: async (k, v) => { values.set(k, v); }, delete: async k => { values.delete(k); } };
  const hqUrl = 'https://example.invalid';
  const identity = await loadOrCreateDeviceIdentity({ hqUrl, organizationId: 'org_test', store });
  const generated = await materializeWorkspacePolicy({ workspace, organizationId: 'org_test', revision: 'policy-test' });
  const unsigned = { schema: 'dharma.workspace-policy-authorization/v1', organizationId: 'org_test', workspaceId: WORKSPACE,
    policy: { revision: 'policy-test', evidence: generated.policy.evidence },
    issuedAt: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString(), keyVersion: 'fixture' };
  const authorization = { ...unsigned, signature: signCanonicalObject(unsigned, server.privateKey) };
  const policy = applyServerEvidencePolicy(generated.policy, authorization, serverKey, 'org_test', WORKSPACE);
  const policyPath = join(workspace, '.dharma', 'approved-policy.json');
  await writeFile(policyPath, JSON.stringify(policy));
  await mkdir(join(home, 'registry', 'workspace-authorizations'), { recursive: true });
  const record = { workspaceId: WORKSPACE, organizationId: 'org_test', name: 'Fixture', path: workspace, status: 'active' as const,
    routeHash: 'a'.repeat(64), repositoryRemoteHash: 'b'.repeat(64), repositoryAgentId: AGENT };
  await writeFile(join(home, 'registry', 'workspaces.json'), JSON.stringify([record]));
  await writeFile(join(home, 'registry', 'workspace-authorizations', WORKSPACE + '.json'),
    JSON.stringify({ issuedAt: unsigned.issuedAt, signature: authorization.signature }));
  const config = { schema: 'dharma.device-config/v1', organizationId: 'org_test', deviceId: DEVICE, deviceName: 'Fixture', platform: 'linux',
    hqUrl, relayUrl: 'wss://example.invalid', publicKeyEd25519: identity.publicKeyEd25519,
    serverPublicKeyEd25519: serverKey, enrolledAt: new Date().toISOString() } as DeviceConfig;
  await writeFile(join(home, 'device.json'), JSON.stringify(config));
  await saveDeviceEnrollmentAnchor({ config, store });

  /** A signed release with one skill, or the empty release that takes the earlier one away. */
  const release = (skillId: string | null, text = '# Lesson\n'): SkillBundle => {
    const name = skillId ?? '';
    const base = { schema: 'dharma.skill-bundle/v2', bundleId: randomUUID(), organizationId: 'org_test', version: 'fixture',
      operation: skillId ? 'install' : 'clear', riskClass: 'R0', activationPolicy: skillId ? 'next_session' : 'immediate_safe_reload',
      rollbackBundleId: null, evaluationReceiptId: randomUUID(), createdAt: new Date(Date.now() - 60_000).toISOString(), expiresAt: null,
      targetSelectors: { organizationAgentIds: [AGENT], deviceIds: [], workspaceIds: [], providers: ['claude'] },
      skills: skillId ? [{ skillId, version: 'fixture', repository: 'https://github.com/example/repository', commit: 'a'.repeat(40),
        path: `skills/${name}`, contentHash: digest(`${name}/SKILL.md\0${text}\0`),
        files: [{ path: 'SKILL.md', contentBase64: Buffer.from(text).toString('base64'), sha256: digest(text) }] }] : [] };
    const signed = { ...base, bundleHash: calculateBundleHash(base as Omit<SkillBundle, 'signature' | 'bundleHash'>) };
    return { ...signed, signature: signCanonicalObject(signed, server.privateKey) } as SkillBundle;
  };
  const skills = join(home, 'claude-config', 'skills');
  const devicePrivateKey = (await import('node:crypto')).createPrivateKey({ key: identity.privateJwk, format: 'jwk' });
  const scope = { config, workspaceId: WORKSPACE, organizationAgentId: AGENT, provider: 'claude' as const, store };
  /** Installs a release in the place of the repository package, as the program does today. */
  const installPackage = async (bundle: SkillBundle) => {
    const source = await mkdtemp(join(home, 'source-'));
    for (const skill of bundle.skills) {
      await mkdir(join(source, skill.path), { recursive: true });
      for (const file of (skill as { files?: Array<{ path: string; contentBase64: string }> }).files ?? []) {
        await writeFile(join(source, skill.path, file.path), Buffer.from(file.contentBase64, 'base64'));
      }
    }
    const receipt = await installSkillBundle({ bundle, sourceDirectory: source, nativeSkillDirectory: skills, policy,
      serverPublicKey: server.publicKey, devicePrivateKey, deviceId: DEVICE, organizationAgentId: AGENT, workspaceId: WORKSPACE, provider: 'claude' });
    await saveActiveSkillAuthorizationAnchor({ ...scope, bundleId: receipt.bundleId, receiptHash: receipt.receiptHash,
      activatedAt: receipt.completedAt, expiresAt: null });
  };

  // The server offers one lesson release until the computer holds it and has reported it. A report must name the release
  // that the server knows as the one before it.
  const polls: Array<Record<string, unknown>> = [];
  const receipts: Array<{ rolloutId: string; receipt: InstallReceipt }> = [];
  const hq = { offered: null as SkillBundle | null, answer: {} as Record<string, unknown>, rollout: {} as Record<string, unknown>,
    refuse: false, lose: false, loseReply: false, onReceipt: async () => {} };
  const fabric = { pollSkill: async (body: Record<string, unknown>) => {
    polls.push(body);
    const due = hq.offered && (hq.offered.bundleId !== body.installedBundleId
      || !receipts.some(({ receipt }) => receipt.bundleId === hq.offered!.bundleId));
    return { ok: true, organizationId: 'org_test', skillSlot: body.skillSlot, rollout: due
      ? { id: 'rollout-' + hq.offered!.bundleId, bundle: hq.offered, ...hq.rollout } : null, ...hq.answer };
  }, postInstallReceipt: async (_bundleId: string, rolloutId: string, receipt: InstallReceipt) => {
    await hq.onReceipt();
    if (hq.lose) throw new Error('connection lost');
    if (receipts.some(known => known.receipt.installationId === receipt.installationId)) return;
    if (hq.refuse || receipt.previousBundleId !== (receipts.at(-1)?.receipt.bundleId ?? null)) {
      throw new AgentFabricRequestError({ error: { code: 'refused', message: 'refused' } }, 409, true);
    }
    receipts.push({ rolloutId, receipt });
    if (hq.loseReply) throw new Error('connection lost');
  }, signedGet: async () => { throw new Error('Unexpected package transport.'); } } as unknown as AgentFabricClient;
  const synchronize = (provider: 'claude' | 'agy' = 'claude') => synchronizeLesson({ workspace: record as never, provider, policyPath, fabric, store });
  const offer = (bundle: SkillBundle) => { hq.offered = bundle; return synchronize(); };
  const text = (skillId: string) => readFile(join(skills, skillId, 'SKILL.md'), 'utf8').catch(() => null);
  const packageBundle = () => readFile(join(skills, '.dharma-managed', 'workspaces', WORKSPACE, 'ACTIVE_BUNDLE'), 'utf8').then(value => value.trim());
  const anchor = (lesson: boolean) => loadActiveSkillAuthorizationAnchor({ ...scope, ...(lesson ? { skillSlot: 'lesson' as const } : {}) })
    .then(value => value?.bundleId ?? null);
  /** The relay stopped after the files were in place and before the protected record was written. */
  const forgetLatest = async () => {
    const { receipt } = receipts.at(-1)!;
    await saveActiveSkillAuthorizationAnchor({ ...scope, skillSlot: 'lesson', bundleId: receipt.bundleId, receiptHash: receipt.receiptHash,
      activatedAt: receipt.completedAt, expiresAt: null });
  };
  const forgetRecord = () => deleteActiveSkillAuthorizationAnchor({ ...scope, skillSlot: 'lesson' });
  const managed = join(home, 'lessons', 'claude', WORKSPACE, '.dharma-managed', 'workspaces', WORKSPACE);
  return { forgetRecord, managed, home, workspace, skills, config, hq, polls, receipts, release, installPackage, synchronize, offer, text, packageBundle, anchor, forgetLatest };
}

const withFixture = (body: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) => async () => {
  const f = await fixture();
  const previous = { home: process.env.DHARMA_HOME, claude: process.env.CLAUDE_CONFIG_DIR };
  process.env.DHARMA_HOME = f.home;
  process.env.CLAUDE_CONFIG_DIR = join(f.home, 'claude-config');
  try { await body(f); }
  finally {
    if (previous.home === undefined) delete process.env.DHARMA_HOME; else process.env.DHARMA_HOME = previous.home;
    if (previous.claude === undefined) delete process.env.CLAUDE_CONFIG_DIR; else process.env.CLAUDE_CONFIG_DIR = previous.claude;
    await rm(f.home, { recursive: true, force: true });
  }
};

test('a lesson is installed beside the package, with its own signed receipt', withFixture(async f => {
  const shared = f.release('dharma-agent-fabric', '# Package\n');
  await f.installPackage(shared);
  const lesson = f.release(LESSON);
  assert.equal(await f.offer(lesson), lesson.bundleId);
  assert.deepEqual([await f.text('dharma-agent-fabric'), await f.text(LESSON)], ['# Package\n', '# Lesson\n']);
  assert.deepEqual([await f.packageBundle(), await f.anchor(false), await f.anchor(true)], [shared.bundleId, shared.bundleId, lesson.bundleId]);
  assert.equal(f.polls[0]!.skillSlot, 'lesson');
  assert.equal(f.polls[0]!.installedBundleId, null);
  const [{ rolloutId, receipt }] = f.receipts as [typeof f.receipts[number]];
  assert.equal(rolloutId, 'rollout-' + lesson.bundleId);
  assert.deepEqual([receipt.status, receipt.previousBundleId], ['active', null]);
  assert.deepEqual(receipt.checks.find(check => check.name === LESSON_PLACE_CHECK), { name: LESSON_PLACE_CHECK, status: 'pass', details: null });
  const { signature, ...signed } = receipt;
  assert.ok(verifyCanonicalObject(signed, signature, createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: f.config.publicKeyEd25519 }, format: 'jwk' })));
  // The next question names the lesson, and nothing is installed again.
  assert.equal(await f.synchronize(), null);
  assert.equal(f.polls[1]!.installedBundleId, lesson.bundleId);
  assert.equal(f.receipts.length, 1);
}));

test('an undone lesson goes away and the package stays', withFixture(async f => {
  const shared = f.release('dharma-agent-fabric', '# Package\n');
  await f.installPackage(shared);
  const lesson = f.release(LESSON);
  await f.offer(lesson);
  const empty = f.release(null);
  assert.equal(await f.offer(empty), empty.bundleId);
  assert.deepEqual([await f.text('dharma-agent-fabric'), await f.text(LESSON)], ['# Package\n', null]);
  assert.equal(await f.packageBundle(), shared.bundleId);
  const { receipt } = f.receipts[1]!;
  assert.deepEqual([receipt.status, receipt.previousBundleId, receipt.checks.some(check => check.name === LESSON_PLACE_CHECK)],
    ['active', lesson.bundleId, true]);
}));

test('a computer that never held the lesson confirms the empty release', withFixture(async f => {
  await f.installPackage(f.release('dharma-agent-fabric', '# Package\n'));
  const empty = f.release(null);
  assert.equal(await f.offer(empty), empty.bundleId);
  assert.deepEqual([await f.text('dharma-agent-fabric'), f.receipts[0]!.receipt.status, f.receipts[0]!.receipt.previousBundleId], ['# Package\n', 'active', null]);
  assert.equal(await f.synchronize(), null);
}));

test('a newer lesson replaces only the earlier lesson', withFixture(async f => {
  await f.installPackage(f.release('dharma-agent-fabric', '# Package\n'));
  const first = f.release(LESSON);
  await f.offer(first);
  await f.offer(f.release(LESSON, '# Better lesson\n'));
  assert.equal(await f.text(LESSON), '# Better lesson\n');
  const other = 'dharma-another-lesson-ba9876543210';
  await f.offer(f.release(other));
  assert.deepEqual([await f.text('dharma-agent-fabric'), await f.text(LESSON), await f.text(other)], ['# Package\n', null, '# Lesson\n']);
  assert.deepEqual((await readdir(f.skills)).filter(name => name.startsWith('.dharma-activation-')), []);
}));

test('a new or undone package leaves the lesson', withFixture(async f => {
  await f.installPackage(f.release('dharma-agent-fabric', '# Package\n'));
  const lesson = f.release(LESSON);
  await f.offer(lesson);
  await f.installPackage(f.release('dharma-agent-fabric', '# Package two\n'));
  assert.deepEqual([await f.text('dharma-agent-fabric'), await f.text(LESSON)], ['# Package two\n', '# Lesson\n']);
  await f.installPackage(f.release(null));
  assert.deepEqual([await f.text('dharma-agent-fabric'), await f.text(LESSON)], [null, '# Lesson\n']);
  // The lesson can still be undone without a package.
  await f.offer(f.release(null));
  assert.equal(await f.text(LESSON), null);
}));

test('the answer of a server that does not know the lesson place is ignored', withFixture(async f => {
  await f.installPackage(f.release('dharma-agent-fabric'));
  f.hq.answer = { skillSlot: undefined };
  assert.equal(await f.offer(f.release(LESSON)), null);
  assert.equal(await f.text(LESSON), null);
  assert.deepEqual(f.receipts, []);
}));

test('a repository package is refused in the lesson place', withFixture(async f => {
  await f.installPackage(f.release('dharma-agent-fabric', '# Package\n'));
  await assert.rejects(f.offer(f.release('dharma-agent-fabric', '# Other package\n')), /repository package cannot be installed as a lesson/);
  f.hq.rollout = { repositoryPackage: {} };
  await assert.rejects(f.offer(f.release(LESSON)), /repository package cannot be installed as a lesson/);
  assert.deepEqual([await f.text('dharma-agent-fabric'), await f.text(LESSON), f.receipts.length], ['# Package\n', null, 0]);
}));

test('a receipt that the server refuses brings the earlier lesson back', withFixture(async f => {
  await f.installPackage(f.release('dharma-agent-fabric', '# Package\n'));
  const first = f.release(LESSON);
  await f.offer(first);
  f.hq.refuse = true;
  const next = f.release(LESSON, '# Refused\n');
  await assert.rejects(f.offer(next), /refused/);
  assert.deepEqual([await f.text('dharma-agent-fabric'), await f.text(LESSON), await f.anchor(true)], ['# Package\n', '# Lesson\n', first.bundleId]);
  f.hq.refuse = false;
  assert.equal(await f.offer(next), next.bundleId);
  assert.equal(await f.text(LESSON), '# Refused\n');
}));

test('a refused first lesson leaves nothing behind', withFixture(async f => {
  await f.installPackage(f.release('dharma-agent-fabric', '# Package\n'));
  f.hq.refuse = true;
  await assert.rejects(f.offer(f.release(LESSON)), /refused/);
  assert.deepEqual([await f.text('dharma-agent-fabric'), await f.text(LESSON), await f.anchor(true)], ['# Package\n', null, null]);
}));

for (const [name, stopped] of [['a report that got lost', false], ['a stop before the lesson was recorded', true]] as const) {
  test(`${name} is made good with the right release before it`, withFixture(async f => {
    await f.installPackage(f.release('dharma-agent-fabric', '# Package\n'));
    const first = f.release(LESSON);
    await f.offer(first);
    f.hq.lose = true;
    const next = f.release(LESSON, '# Next\n');
    await assert.rejects(f.offer(next), /connection lost/);
    if (stopped) await f.forgetLatest();
    // The server may still refuse it: then the earlier lesson is back.
    f.hq.lose = false; f.hq.refuse = true;
    await assert.rejects(f.synchronize(), /refused/);
    assert.deepEqual([await f.text(LESSON), await f.anchor(true)], ['# Lesson\n', first.bundleId]);
    f.hq.refuse = false; f.hq.lose = true;
    await assert.rejects(f.synchronize(), /connection lost/);
    if (stopped) await f.forgetLatest();
    f.hq.lose = false;
    assert.equal(await f.synchronize(), next.bundleId);
    assert.deepEqual([await f.text('dharma-agent-fabric'), await f.text(LESSON), await f.anchor(true)], ['# Package\n', '# Next\n', next.bundleId]);
    assert.equal(f.receipts.at(-1)!.receipt.previousBundleId, first.bundleId);
    assert.equal(await f.synchronize(), null);
  }));
}

for (const [name, switchOn] of [['report', 'lose'], ['answer', 'loseReply']] as const) {
  for (const undo of [false, true]) {
    test(`a lost ${name} does not block ${undo ? 'the undo' : 'the next lesson'}`, withFixture(async f => {
      await f.installPackage(f.release('dharma-agent-fabric', '# Package\n'));
      const first = f.release(LESSON), next = f.release(LESSON, '# Next\n');
      await f.offer(first);
      f.hq[switchOn] = true;
      await assert.rejects(f.offer(next), /connection lost/);
      f.hq[switchOn] = false;
      const newest = undo ? f.release(null) : f.release(LESSON, '# Newest\n');
      assert.equal(await f.offer(newest), newest.bundleId);
      assert.deepEqual([await f.text(LESSON), await f.anchor(true)], [undo ? null : '# Newest\n', newest.bundleId]);
      assert.deepEqual(f.receipts.map(({ receipt }) => receipt.previousBundleId), [null, first.bundleId, next.bundleId]);
      assert.equal(await f.synchronize(), null);
    }));
  }
}

test('a confirmed lesson is not taken back when its protected record is gone', withFixture(async f => {
  await f.installPackage(f.release('dharma-agent-fabric', '# Package\n'));
  const first = f.release(LESSON), next = f.release(LESSON, '# Next\n');
  await f.offer(first);
  await f.forgetRecord();
  assert.equal(await f.offer(next), next.bundleId);
  assert.equal(f.receipts.at(-1)!.receipt.previousBundleId, first.bundleId);
}));

test('a stop while a refused lesson was taken back is made good', withFixture(async f => {
  await f.installPackage(f.release('dharma-agent-fabric', '# Package\n'));
  const first = f.release(LESSON), next = f.release(LESSON, '# Next\n');
  await f.offer(first);
  f.hq.lose = true;
  await assert.rejects(f.offer(next), /connection lost/);
  // The installer had moved the files away and had not put the earlier ones in their place.
  const stopped = join(f.managed, `.rollback-${randomUUID()}`);
  await mkdir(stopped);
  await writeFile(join(stopped, 'ROLLBACK_RECOVERY.json'), JSON.stringify({ schema: 'dharma.skill-rollback-recovery/v1',
    workspaceId: WORKSPACE, currentBundleId: next.bundleId, currentSkillIds: [LESSON] }));
  await rename(join(f.managed, 'active'), join(stopped, 'backup-active'));
  f.hq.lose = false; f.hq.refuse = true;
  await assert.rejects(f.synchronize(), /refused/);
  assert.deepEqual([await f.text(LESSON), await f.anchor(true)], ['# Lesson\n', first.bundleId]);
  f.hq.refuse = false;
  assert.equal(await f.synchronize(), next.bundleId);
  assert.equal(await f.text(LESSON), '# Next\n');
}));

test('a stop before the report was ready takes the lesson back and installs it again', withFixture(async f => {
  await f.installPackage(f.release('dharma-agent-fabric', '# Package\n'));
  const first = f.release(LESSON), next = f.release(LESSON, '# Next\n');
  await f.offer(first);
  f.hq.lose = true;
  await assert.rejects(f.offer(next), /connection lost/);
  const note = join(f.home, 'lessons', 'claude', WORKSPACE, 'UNCONFIRMED.json');
  await writeFile(note, JSON.stringify({ ...JSON.parse(await readFile(note, 'utf8')), report: null }));
  await f.forgetLatest();
  f.hq.lose = false;
  assert.equal(await f.synchronize(), next.bundleId);
  assert.deepEqual([await f.text(LESSON), await f.anchor(true), f.receipts.at(-1)!.receipt.previousBundleId], ['# Next\n', next.bundleId, first.bundleId]);
  assert.equal(await exists(note), false);
}));

// The installer shows the folders first and names the installed release last. These are the states that a stop leaves in between.
for (const stopped of ['after the folders were changed', 'before the new release was copied'] as const) {
  test(`a stop inside the installer ${stopped} brings the earlier lesson back, also when the newer one is undone`, withFixture(async f => {
    await f.installPackage(f.release('dharma-agent-fabric', '# Package\n'));
    const first = f.release(LESSON), next = f.release('dharma-newer-lesson', '# Next\n');
    await f.offer(first);
    f.hq.lose = true;
    await assert.rejects(f.offer(next), /connection lost/);
    const place = join(f.home, 'lessons', 'claude', WORKSPACE), managed = join(place, '.dharma-managed', 'workspaces', WORKSPACE);
    const note = join(place, 'UNCONFIRMED.json');
    await writeFile(note, JSON.stringify({ ...JSON.parse(await readFile(note, 'utf8')), report: null }));
    await writeFile(join(managed, 'ACTIVE_BUNDLE'), first.bundleId + '\n');
    if (stopped === 'before the new release was copied') await rm(join(managed, 'active'), { recursive: true });
    f.hq.lose = false;
    f.hq.offered = first;
    await f.synchronize();
    assert.deepEqual([await f.text(LESSON), await exists(join(f.skills, 'dharma-newer-lesson')), await f.text('dharma-agent-fabric')],
      ['# Lesson\n', false, '# Package\n']);
    assert.deepEqual([f.polls.at(-1)!.installedBundleId, await exists(note)], [first.bundleId, false]);
    const last = f.release(LESSON, '# Last\n');
    assert.equal(await f.offer(last), last.bundleId);
    assert.equal(await f.text(LESSON), '# Last\n');
  }));
}

test('a stop inside the installer does not leave a first lesson that is then undone', withFixture(async f => {
  await f.installPackage(f.release('dharma-agent-fabric', '# Package\n'));
  f.hq.lose = true;
  await assert.rejects(f.offer(f.release(LESSON)), /connection lost/);
  const place = join(f.home, 'lessons', 'claude', WORKSPACE), note = join(place, 'UNCONFIRMED.json');
  await writeFile(note, JSON.stringify({ ...JSON.parse(await readFile(note, 'utf8')), report: null }));
  await rm(join(place, '.dharma-managed', 'workspaces', WORKSPACE, 'ACTIVE_BUNDLE'));
  f.hq.lose = false;
  f.hq.offered = null;
  assert.equal(await f.synchronize(), null);
  assert.deepEqual([await exists(join(f.skills, LESSON)), await exists(join(place, LESSON)), await f.text('dharma-agent-fabric')], [false, false, '# Package\n']);
}));

for (const earlier of [true, false]) {
  test(`leftovers of a half-done clean-up do not stay ${earlier ? 'in the way of the earlier lesson' : 'after a first lesson'}`, withFixture(async f => {
    await f.installPackage(f.release('dharma-agent-fabric', '# Package\n'));
    const first = f.release(LESSON);
    if (earlier) await f.offer(first);
    f.hq.lose = true;
    await assert.rejects(f.offer(f.release(LESSON, '# Next\n')), /connection lost/);
    const place = join(f.home, 'lessons', 'claude', WORKSPACE), note = join(place, 'UNCONFIRMED.json');
    await writeFile(note, JSON.stringify({ ...JSON.parse(await readFile(note, 'utf8')), report: null }));
    const pointer = join(place, '.dharma-managed', 'workspaces', WORKSPACE, 'ACTIVE_BUNDLE');
    await (earlier ? writeFile(pointer, first.bundleId + '\n') : rm(pointer));
    // The marker is the first file that a stopped deletion takes away.
    await rm(join(place, LESSON, '.dharma-agent-fabric.json'));
    f.hq.lose = false;
    f.hq.offered = earlier ? first : null;
    await f.synchronize();
    assert.deepEqual([await f.text(LESSON), await exists(join(place, LESSON)), await exists(note)], [earlier ? '# Lesson\n' : null, earlier, false]);
    const last = f.release(LESSON, '# Last\n');
    assert.equal(await f.offer(last), last.bundleId);
  }));
}

test('a lost report of the first lesson is made good', withFixture(async f => {
  await f.installPackage(f.release('dharma-agent-fabric', '# Package\n'));
  f.hq.lose = true;
  const lesson = f.release(LESSON);
  await assert.rejects(f.offer(lesson), /connection lost/);
  f.hq.lose = false;
  assert.equal(await f.synchronize(), lesson.bundleId);
  assert.deepEqual([await f.text(LESSON), f.receipts[0]!.receipt.previousBundleId], ['# Lesson\n', null]);
}));

test('a refused lesson is not recorded as installed when its folder cannot be put back, and the next question puts it back', withFixture(async f => {
  await f.installPackage(f.release('dharma-agent-fabric', '# Package\n'));
  const first = f.release(LESSON);
  await f.offer(first);
  f.hq.refuse = true;
  f.hq.onReceipt = () => rm(join(f.skills, LESSON, LESSON_MARKER));
  await assert.rejects(f.offer(f.release(LESSON, '# Refused\n')), /recovery was incomplete/);
  assert.equal(await f.anchor(true), first.bundleId);
  await rm(join(f.skills, LESSON), { recursive: true });
  f.hq.offered = first;
  assert.equal(await f.synchronize(), null);
  assert.equal(await f.text(LESSON), '# Lesson\n');
}));

test('a copy that the user made of a lesson stays', withFixture(async f => {
  await f.installPackage(f.release('dharma-agent-fabric', '# Package\n'));
  await f.offer(f.release(LESSON));
  await cp(join(f.skills, LESSON), join(f.skills, 'my-version'), { recursive: true });
  await f.offer(f.release(null));
  assert.deepEqual([await f.text(LESSON), await f.text('my-version')], [null, '# Lesson\n']);
}));

test('a folder that is not ours is never replaced, and no failure is reported for the lesson', withFixture(async f => {
  await f.installPackage(f.release('dharma-agent-fabric'));
  await mkdir(join(f.skills, LESSON), { recursive: true });
  await writeFile(join(f.skills, LESSON, 'SKILL.md'), '# Mine\n');
  const lesson = f.release(LESSON);
  await assert.rejects(f.offer(lesson), /already holds a skill folder/);
  assert.deepEqual([await f.text(LESSON), await f.anchor(true), f.receipts.length], ['# Mine\n', null, 0]);
  await rm(join(f.skills, LESSON), { recursive: true });
  assert.equal(await f.offer(lesson), lesson.bundleId);
}));

test('a lesson that came before the package moves to its own place', withFixture(async f => {
  const before = f.release(LESSON);
  await f.installPackage(before);
  await f.installPackage(f.release('dharma-agent-fabric', '# Package\n'));
  assert.equal(await f.text(LESSON), null);
  await f.offer(before);
  assert.deepEqual([await f.text('dharma-agent-fabric'), await f.text(LESSON)], ['# Package\n', '# Lesson\n']);
}));

test('only a computer with a package or a lesson asks, and only for Codex and Claude', withFixture(async f => {
  f.hq.offered = f.release(LESSON);
  assert.equal(await f.synchronize(), null);
  await f.installPackage(f.release('some-skill'));
  assert.equal(await f.synchronize(), null);
  assert.equal(await f.synchronize('agy'), null);
  assert.deepEqual(f.polls, []);
}));

test('two folders of one agent share a lesson, and a different one is refused', withFixture(async f => {
  const place = async (name: string, workspaceId: string, bundleId: string) => {
    const folder = join(f.home, name, LESSON);
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'SKILL.md'), bundleId);
    await writeFile(join(folder, '.dharma-agent-fabric.json'), JSON.stringify({ bundleId, skillId: LESSON, workspaceId }));
    return { place: join(f.home, name), directory: f.skills, workspaceId };
  };
  const one = await place('one', WORKSPACE, 'bundle-a');
  await showLessons(one);
  assert.equal(await exists(join(f.skills, LESSON, '.dharma-agent-fabric.json')), false, 'the package path must not take the lesson for its own');
  assert.equal(JSON.parse(await readFile(join(f.skills, LESSON, LESSON_MARKER), 'utf8')).workspaceId, WORKSPACE);
  await showLessons(await place('two', 'another-workspace', 'bundle-a'));
  await assert.rejects(showLessons(await place('three', 'third-workspace', 'bundle-b')), /already holds a skill folder/);
  assert.equal(await f.text(LESSON), 'bundle-a');
  // Another folder that holds no lesson takes nothing away.
  await mkdir(join(f.home, 'four'));
  await showLessons({ place: join(f.home, 'four'), directory: f.skills, workspaceId: 'another-workspace' });
  assert.equal(await f.text(LESSON), 'bundle-a');
  // The folder that showed it first gives it up. The other one still holds it and shows it again.
  await rm(one.place, { recursive: true });
  await showLessons(one);
  assert.equal(await f.text(LESSON), null);
  await showLessons({ place: join(f.home, 'two'), directory: f.skills, workspaceId: 'another-workspace' });
  assert.equal(await f.text(LESSON), 'bundle-a');
}));

test('a lesson that another folder of the agent still holds in the place of the package counts as shown', withFixture(async f => {
  const marked = async (root: string, workspaceId: string) => {
    await mkdir(join(root, LESSON), { recursive: true });
    await writeFile(join(root, LESSON, 'SKILL.md'), '# Lesson\n');
    await writeFile(join(root, LESSON, '.dharma-agent-fabric.json'), JSON.stringify({ bundleId: 'bundle-a', skillId: LESSON, workspaceId }));
  };
  await marked(f.skills, 'another-workspace');
  const own = { place: join(f.home, 'own'), directory: f.skills, workspaceId: WORKSPACE };
  await marked(own.place, WORKSPACE);
  await showLessons(own);
  assert.equal(await exists(join(f.skills, LESSON, LESSON_MARKER)), false);
  await rm(join(f.skills, LESSON), { recursive: true });
  await showLessons(own);
  assert.equal(await exists(join(f.skills, LESSON, LESSON_MARKER)), true);
}));

test('the relay asks for the lesson after the package, and a failed lesson never counts as a failed package', async () => {
  const text = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8');
  const relay = text.slice(text.indexOf('async function relayWorkspaceLoop('), text.indexOf('export async function run('));
  const due = relay.indexOf('performance.now() >= nextLessonAt');
  assert.ok(due > relay.indexOf('nextSkillActivationAt = performance.now() + 60_000;'));
  const tick = relay.slice(due, relay.indexOf('nextLessonAt = performance.now() + 300_000;'));
  assert.match(tick, /withWorkspaceSkillActivationLock\([\s\S]*withSkillPreparationTransaction\([\s\S]*synchronizeLesson\(/);
  assert.match(tick, /event: 'relay_lesson_failed'[\s\S]*skillActivationErrorCode\(error, 'activation'\)/);
  assert.doesNotMatch(tick, /skillActivationResults|skillActivationFailures/);
});
