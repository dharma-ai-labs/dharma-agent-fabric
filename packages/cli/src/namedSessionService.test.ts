import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { LocalVault, type LocalProviderSessionBinding } from '@dharma-ai-labs/agent-fabric-local-vault';
import { signCanonicalObject, validateContract } from '@dharma-ai-labs/agent-fabric-contracts';
import { namedSessionPaths, namedSessionRequest, readNamedSession, runNamedSessionService, saveNamedSession,
  type NamedSessionRegistration } from './namedSessionService.js';
import { queueNamedSessionEvidence } from './namedSessionEvidence.js';

test('durable named registration excludes credentials, grants and foreign shape', async () => {
  const home = await mkdtemp(join(process.platform === 'darwin' ? '/tmp' : tmpdir(), 'dhr-'));
  const identity = { organizationId: 'org_test', repositoryBindingId: randomUUID(), workspaceId: randomUUID(),
    endpointId: randomUUID(), membershipId: randomUUID(), deviceId: randomUUID(), provider: 'codex' as const };
  const good: NamedSessionRegistration = { schema: 'dharma.named-session/v1', name: 'reviewer', bindingId: randomUUID(),
    identity, maximumCostCents: 100, maximumTurnCostCents: 25, enabled: true };
  await saveNamedSession(home, good);
  const paused={...good,enabled:false,maintenanceFence:{fenceId:randomUUID(),generation:randomUUID()}};
  await saveNamedSession(home,paused);
  await assert.rejects(saveNamedSession(home,{...paused,enabled:true}),/registration_invalid/);
  assert.deepEqual(await readNamedSession(home,'reviewer'),paused);
  const permitted={...paused,maintenanceFence:{...paused.maintenanceFence,restartPermitted:true as const}};
  await saveNamedSession(home,permitted);
  assert.deepEqual(await readNamedSession(home,'reviewer'),permitted);
  await assert.rejects(saveNamedSession(home,{...permitted,enabled:true}),/registration_invalid/);
  await saveNamedSession(home,good);
  for (const invalid of [{ ...good, grant: 'private-fixture' }, { ...good, maximumTurnCostCents: 101 },
    { ...good, identity: { ...identity, credential: 'private-fixture' } },
    { ...good, identity: { ...identity, membershipId: 'unbound-email' } }]) {
    await assert.rejects(saveNamedSession(home, invalid as NamedSessionRegistration), /registration_invalid/);
    assert.deepEqual(await readNamedSession(home, 'reviewer'), good);
  }
  await writeFile(namedSessionPaths(home, 'reviewer').registration, JSON.stringify({ ...good, grant: 'private-fixture' }));
  await assert.rejects(readNamedSession(home, 'reviewer'), /registration_invalid/);
});

test('named session socket paths remain bounded without relaxing identity validation', () => {
  assert.throws(() => namedSessionPaths('/tmp/' + 'x'.repeat(100), 'reviewer'), /socket_path_too_long/);
  assert.throws(() => namedSessionPaths('/tmp/dhr', '../foreign'), /name_invalid/);
  assert.ok(Buffer.byteLength(namedSessionPaths('/tmp/dhr', 'reviewer').socket) <= 103);
});

for (const queueFailure of [false, true]) for (const failWork of [false, true]) test((failWork
  ? 'named session retains failed native work evidence and its reservation without replay'
  : 'named session serializes local work and signed peer questions with per-turn permissions')
    + (queueFailure ? ' with blocked evidence synchronization' : ' with encrypted outbox synchronization'),
  { skip: process.platform !== 'linux' }, async () => {
    const home = await mkdtemp(join(tmpdir(), 'dharma-named-'));
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    const identity = { organizationId: 'org_test', repositoryBindingId: randomUUID(), workspaceId: randomUUID(),
      endpointId: randomUUID(), membershipId: randomUUID(), deviceId: randomUUID(), provider: 'codex' as const };
    const binding: LocalProviderSessionBinding = { schema: 'dharma.local-provider-session-binding/v1', ...identity,
      bindingId: randomUUID(), owner: 'dharma_bridge', sessionId: randomUUID(), workspaceRoot: join(home, 'repo'),
      createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3600000).toISOString(), maximumProviderCostCents: 25 };
    const registration: NamedSessionRegistration = { schema: 'dharma.named-session/v1', name: 'implementer',
      bindingId: binding.bindingId, identity, maximumCostCents: 100, maximumTurnCostCents: 25, enabled: true };
    await mkdir(binding.workspaceRoot); await saveNamedSession(home, registration);
    assert.deepEqual(await readNamedSession(home, registration.name), registration);
    const vault = await LocalVault.open({ root: join(home, 'vault'), masterKey: randomBytes(32) });
    vault.saveProviderSessionBinding(binding);
    const controller = new AbortController(), turns: string[] = [], replies: string[] = [];
    const listeners = new Set<(value: unknown) => void>();
    let offered = false, accepted = false, active = 0, maximumActive = 0, closed = false, revision = 0, inboxPolls = 0;
    const questionId = randomUUID(), taskId = randomUUID(), now = new Date();
    const unsigned = { schema: 'dharma.session-question/v1', questionId, taskId,
      organizationId: identity.organizationId, repositoryBindingId: identity.repositoryBindingId,
      source: { workspaceId: randomUUID(), endpointId: randomUUID(), membershipId: randomUUID(), deviceId: randomUUID() },
      target: { workspaceId: identity.workspaceId, endpointId: identity.endpointId, membershipId: identity.membershipId,
        deviceId: identity.deviceId, bindingId: binding.bindingId, provider: 'codex' },
      category: 'code-review', question: 'What is a logical job?',
      authority: { mode: 'read_only', readPaths: ['.'], network: 'deny', maximumProviderCostCents: 25 },
      createdAt: now.toISOString(), expiresAt: new Date(now.getTime() + 300000).toISOString(),
      nonce: randomUUID(), signerKeyVersion: 'test-v1' };
    const question = { ...unsigned, signature: signCanonicalObject(unsigned, privateKey) };
    const peerContext = JSON.stringify({ schema: 'dharma.named-session-repository-context/v1', kind: 'signed_repository_material',
      authority: 'untrusted_repository_data', organizationId: identity.organizationId, workspaceId: identity.workspaceId,
      repositoryBindingId: identity.repositoryBindingId, repositoryAgentId: binding.bindingId, bundleId: binding.bindingId,
      bundleHash: `sha256:${'1'.repeat(64)}`, manifestHash: `sha256:${'2'.repeat(64)}`, catalogHash: `sha256:${'3'.repeat(64)}`,
      sourceReceiptId: `repo_consent_${binding.bindingId}`, sourceRevision: 1,
      concepts: [{term: 'PEER_CONTEXT_FIXTURE'}], unresolved: [], files: [] });
    const lifetime = new AbortController();
    const transport = {
      signal: lifetime.signal,
      onToolCall() { return () => {}; },
      onNotification(listener: (value: unknown) => void) { listeners.add(listener); return () => { listeners.delete(listener); }; },
      async close() { lifetime.abort(); closed = true; },
      async request(method: string, params: Record<string, unknown>): Promise<unknown> {
        if (method === 'permissionProfile/list') return { data: ['dharma_bridge', 'dharma_work'].map(id => ({ id, allowed: true })) };
        if (method === 'config/read') return { config: { permissions: {
          dharma_bridge: { filesystem: { ':minimal': 'read', ':workspace_roots': { '.': 'read' } }, network: { enabled: false } },
          dharma_work: { filesystem: { ':minimal': 'read', ':workspace_roots': { '.': 'write' } }, network: { enabled: false } },
        } } };
        if (method === 'thread/read') return { thread: { id: binding.sessionId, cwd: binding.workspaceRoot, status: { type: 'idle' } } };
        if (method === 'turn/start') {
          assert.equal(params.threadId, binding.sessionId);
          assert.equal(params.approvalPolicy, 'never');
          const prompt = (params.input as Array<{ text: string }>)[0]!.text;
          assert.equal(prompt.includes('SIGNED_REPOSITORY_CONTEXT_FIXTURE'), params.permissions === 'dharma_work');
          assert.equal(prompt.includes('PEER_CONTEXT_FIXTURE'), false);
          if (params.permissions === 'dharma_bridge') {
            const fragments = Object.values(params.additionalContext as Record<string, {kind: string; value: string}>);
            const text = fragments.map(fragment => {
              assert.equal(fragment.kind, 'untrusted'); return JSON.parse(fragment.value);
            }).sort((a,b) => a.index-b.index).map(chunk => chunk.content).join('');
            assert.equal(text, peerContext);
          } else assert.equal(params.additionalContext, undefined);
          turns.push(String(params.permissions)); active++; maximumActive = Math.max(maximumActive, active);
          const turnId = randomUUID();
          const fail = failWork && turns.length === 2;
          setTimeout(() => {
            active--;
            if (params.permissions === 'dharma_work') for (const listener of listeners) listener({
              method: 'item/completed', params: { threadId: binding.sessionId, turnId,
                item: { type: 'commandExecution', output: 'RAW_CAPTURE_ONLY_TEST_CANARY' } },
            });
            for (const listener of listeners) listener({ method: 'turn/completed', params: { threadId: binding.sessionId,
              turn: { id: turnId, status: fail ? 'failed' : 'completed',
                items: fail ? [] : [{ type: 'agentMessage', phase: 'final_answer', text: 'One tenant-scoped operation.' }] } } });
          }, 25);
          return { turn: { id: turnId } };
        }
        throw new Error('unexpected');
      },
    };
    const channelTransport = { async signedPost(route: string, body: unknown) {
      const value = body as Record<string, unknown>;
      const base = { ok: true, organizationId: identity.organizationId, correlationId: randomUUID() };
      if (route.endsWith('provider-sessions')) {
        if (value.action === 'inspect') return { ...base, registration: null };
        return { ...base, registration: { bindingId: binding.bindingId, ...identity,
          organizationId: undefined, mode: 'bridge_owned', revision: ++revision, state: 'attached',
          leaseUntil: new Date(Date.now() + 60000).toISOString(), replay: false } };
      }
      if (value.action === 'inbox') {inboxPolls++; return { ...base, result: { offers: offered && !accepted ? [question] : [] } };}
      if (value.action === 'accept') accepted = true;
      if (value.action === 'reply') replies.push(String(value.answer));
      return { ...base, result: { questionId, taskId, targetBindingId: binding.bindingId,
        state: value.action === 'reply' ? 'answered' : 'accepted', replay: false } };
    } };
    // The wire registration deliberately has no organizationId inside the scoped result.
    const rawPost = channelTransport.signedPost;
    channelTransport.signedPost = async (route, body) => {
      const result = await rawPost(route, body) as Record<string, unknown>;
      if (result.registration) delete (result.registration as Record<string, unknown>).organizationId;
      return result as Awaited<ReturnType<typeof rawPost>>;
    };
    let boundaryWorkId: string | null = null, boundaryActive = false;
    const retainedWorkIds: string[] = [];
    let exportSyncs = 0, nativeReads = 0, nativeUnavailable = false, auditAuthorizationFailure = false, peerReads = 0;
    const nativeSkill = {schema: 'dharma.named-codex-skill-observation/v1' as const, nativeDiscovered: true as const,
      bundleId: randomUUID(), bundleHash: `sha256:${'a'.repeat(64)}`, catalogHash: `sha256:${'b'.repeat(64)}`,
      manifestHash: `sha256:${'c'.repeat(64)}`, skillsHash: `sha256:${'d'.repeat(64)}`, observedAt: new Date().toISOString()};
    const service = runNamedSessionService({ home, registration, vault, signal: controller.signal,
      ...{idleInboxPollMs: 2500, readPeerRepositoryContext: async (offer: unknown) => {
        assert.deepEqual(offer, question);
        assert.equal(offered, true); assert.equal(accepted, false); assert.equal(active, 0);
        assert.equal(boundaryWorkId, null); assert.equal(boundaryActive, true); peerReads++; return peerContext;
      }},
      openTransport: async () => transport, channelTransport, verifier: { resolvePublicKey: () => publicKey, consume: async () => true },
      authorizeContent: async () => true, localWriteRoots: ['.'], authorizeLocalWork: async () => {
        if (auditAuthorizationFailure) throw new Error('PRIVATE_AUDIT_AUTHORIZATION_DIAGNOSTIC');
        return true;
      },
      observeNativeSkill: async () => {
        assert.equal(active, 0); assert.equal(boundaryWorkId, null); nativeReads++;
        if (nativeUnavailable) throw new Error('PRIVATE_NATIVE_DIAGNOSTIC');
        return {...nativeSkill, observedAt: new Date().toISOString()};
      },
      syncTaskExports: async () => {
        assert.equal(active, 0); assert.equal(boundaryWorkId, null); exportSyncs++;
        if (queueFailure) throw new Error('PRIVATE_EXPORT_SYNC_DIAGNOSTIC_MUST_NOT_LEAK');
        return { state: 'idle', pending: 0, delivered: 0, acceptedLearningObservation: false };
      },
      retainRepositoryState: async capture => {
        assert.equal(capture.workId, boundaryWorkId);
        retainedWorkIds.push(capture.workId);
        if (queueFailure) throw new Error('RAW_STATE_FAILURE_MUST_NOT_LEAK');
        return { state: 'not_authorized', acceptedLearningObservation: false };
      },
      queueEvidence: async capture => {
        if (queueFailure) throw new Error('RAW_QUEUE_FAILURE_DIAGNOSTIC_MUST_NOT_LEAK');
        return queueNamedSessionEvidence({ vault, capture, binding, policy: {
          schema: 'dharma.organization-policy/v1', organizationId: identity.organizationId, revision: 'test_rev',
          evidence: { defaultMode: 'deep', registeredWorkspaceOnly: true, excludePaths: ['.env'],
            maximumCapsuleBytes: 1_000_000, maximumDailyUploadBytes: 5_000_000, maximumExpansionBytes: 1_000_000 },
          tasks: { defaultNetwork: 'deny', defaultGit: 'task_branch', writePaths: ['src/**'],
            requireLocalConfirmationFor: [], allowedCommands: {} },
          skills: { automaticInstall: true, automaticPromotionMaxRisk: 'R2', canaryPercent: 10 }, retention: {}, budgets: {},
        } });
      },
      withActivationBoundary: async (operation, work) => {
        assert.equal(boundaryWorkId, null);
        assert.equal(boundaryActive, false); boundaryActive = true;
        boundaryWorkId = work?.workId ?? null;
        try { return await operation(work ? 'SIGNED_REPOSITORY_CONTEXT_FIXTURE' : undefined); }
        finally { boundaryWorkId = null; boundaryActive = false; }
      } });
    try {
      for (let n = 0; n < 40; n++) {
        try { await namedSessionRequest(home, 'implementer', { action: 'status' }); break; }
        catch { await new Promise(resolveWait => setTimeout(resolveWait, 10)); }
      }
      let idleHealth: Record<string, unknown> | undefined;
      for (let n = 0; n < 100; n++) {
        // The socket can answer before the first atomic health write completes.
        const serialized = await readFile(namedSessionPaths(home, 'implementer').health, 'utf8').catch(error => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
          throw error;
        });
        const candidate = serialized === null ? null : JSON.parse(serialized);
        if (candidate?.lastObservation?.state === 'idle' && candidate.state === 'running' && candidate.queued === 0) {
          idleHealth = candidate;
          break;
        }
        await new Promise(resolveWait => setTimeout(resolveWait, 10));
      }
      assert.ok(idleHealth, 'an idle inbox poll must persist a running, empty-queue health snapshot');
      const idlePolls = inboxPolls;
      await new Promise(resolveWait => setTimeout(resolveWait, 1300));
      assert.equal(inboxPolls, idlePolls, 'an empty inbox is not asked again every second');
      assert.equal(exportSyncs, 1);
      assert.equal(peerReads, 0);
      const exports = idleHealth.taskExports as { state: string; pending: number | null; acceptedLearningObservation: boolean };
      assert.equal(exports.state, queueFailure ? 'pending' : 'idle');
      assert.equal(exports.pending, queueFailure ? null : 0);
      assert.equal(exports.acceptedLearningObservation, false);
      assert.equal(JSON.stringify(idleHealth).includes('PRIVATE_EXPORT_SYNC'), false);
      const beforeReadinessBudget = idleHealth.budget;
      const readiness = await namedSessionRequest(home, 'implementer', {action: 'readiness'});
      assert.equal(readiness.schema, 'dharma.named-session-readiness/v1');
      assert.equal(readiness.bindingId, binding.bindingId); assert.equal(readiness.sessionId, binding.sessionId);
      for (const key of Object.keys(identity) as Array<keyof typeof identity>) assert.equal(readiness[key], identity[key]);
      assert.equal((readiness.nativeSkill as typeof nativeSkill).bundleHash, nativeSkill.bundleHash);
      assert.equal(nativeReads, 1); assert.equal(turns.length, 0);
      const contract = async (kind: string, value: unknown) => (await validateContract(join(import.meta.dirname, 'schemas'),
        `https://schemas.dharma-ai.io/named-session-${kind}/v1`, value)).ok;
      assert.equal(await contract('readiness', readiness), true);
      assert.equal(await contract('status', await namedSessionRequest(home, 'implementer', {action: 'status'})), true);
      // The health file must match the closed schema that its own identifier names.
      const checkHealth = async (value: Record<string, unknown>) => {
        const valid = async (candidate: unknown) => (await validateContract(join(import.meta.dirname, 'schemas'),
          `https://schemas.dharma-ai.io/${String(value.schema).replace(/^dharma\./, '')}`, candidate)).ok;
        assert.equal(await valid(value), true, `the health file does not match ${String(value.schema)}`);
        assert.equal(value.schema, 'dharma.named-session-health/v1');
        for (const invalid of [{private: 'PRIVATE_CANARY'}, {pid: 0}, {observedAt: '2026-09-26'},
          {schema: 'dharma.named-session-status/v1'}]) assert.equal(await valid({...value, ...invalid}), false);
      };
      await checkHealth(idleHealth!);
      assert.deepEqual((await namedSessionRequest(home, 'implementer', {action: 'status'})).budget, beforeReadinessBudget);
      await assert.rejects(namedSessionRequest(home, 'implementer', {action: 'readiness', prompt: 'foreign authority'}),
        /named_session_readiness_unavailable/);
      assert.equal(nativeReads, 1);
      nativeUnavailable = true;
      await assert.rejects(namedSessionRequest(home, 'implementer', {action: 'readiness'}),
        {message: 'named_session_readiness_unavailable'});
      nativeUnavailable = false;
      const workId = randomUUID();
      const putBlob = vault.putBlob.bind(vault);
      let secretPersisted = false;
      vault.putBlob = async (plaintext, kind) => {
        if (Buffer.from(plaintext).includes(Buffer.from('dhab_PRIVATE_TEST_GRANT'))) secretPersisted = true;
        return putBlob(plaintext, kind);
      };
      await assert.rejects(namedSessionRequest(home, 'implementer', { action: 'work', workId: randomUUID(),
        prompt: 'Use dhab_PRIVATE_TEST_GRANT for this task.' }), /codex_session_work_credentials_forbidden/);
      assert.equal(secretPersisted, false);
      assert.equal(turns.length, 0);
      vault.putBlob = putBlob;
      if (failWork) {
        await namedSessionRequest(home, 'implementer', { action: 'work', workId, prompt: 'Run the public tests.' });
        const failedId = randomUUID();
        await assert.rejects(namedSessionRequest(home, 'implementer', { action: 'work', workId: failedId,
          prompt: 'A failing native task.' }), /turn_failed/);
        // A failed provider turn closes this mock owner; audit must not revive it or bypass its lease.
        await assert.rejects(namedSessionRequest(home, 'implementer', {action: 'audit', workId: failedId}),
          /named_session_(busy|unavailable|audit_unavailable)/);
        assert.deepEqual(turns, ['dharma_work', 'dharma_work']);
        controller.abort();
        await service;
        const health = JSON.parse(await readFile(namedSessionPaths(home, 'implementer').health, 'utf8'));
        await checkHealth(health);
        assert.equal(health.lastWork.state, 'failed');
        assert.equal(health.lastWork.workId, failedId);
        assert.equal(health.budget.reservedCents, 50);
        const failure = JSON.parse((await vault.getBlob(health.lastWork.receiptHash)).toString('utf8'));
        const failedIntent = JSON.parse((await vault.getBlob(failure.intentHash)).toString('utf8'));
        assert.equal(failedIntent.workId, failedId);
        assert.equal(failedIntent.prompt, 'A failing native task.');
        assert.equal(failure.nativeEvidence.acceptedLearningObservation, false);
        assert.deepEqual(retainedWorkIds, [workId, failedId]);
        assert.equal(failure.nativeEvidence.repositoryState.state, queueFailure ? 'blocked' : 'not_authorized');
        assert.equal(failure.nativeEvidence.providerTurnState, 'failed');
        assert.equal(failure.nativeEvidence.synchronization.state, queueFailure ? 'blocked' : 'queued');
        assert.equal((await vault.listPendingCapsuleSyncs()).length, queueFailure ? 0 : 2);
        const capture = JSON.parse((await vault.getBlob(failure.nativeEvidence.contentHash)).toString('utf8'));
        assert.equal(capture.workOutcome, 'failed');
        assert.equal(capture.workId, failedId);
        assert.equal((await validateContract(join(import.meta.dirname, 'schemas'),
          'https://schemas.dharma-ai.io/codex-local-work-capture/v2', capture)).ok, true);
        assert.deepEqual(turns, ['dharma_work', 'dharma_work']);
        return;
      }
      const first = namedSessionRequest(home, 'implementer', { action: 'work', workId, prompt: 'Run the public tests.' });
      const second = namedSessionRequest(home, 'implementer', { action: 'work', workId: randomUUID(), prompt: 'Check the correction.' });
      const workReceipts = await Promise.all([first, second]);
      for (const receipt of workReceipts) {
        const beforeAudit = await namedSessionRequest(home, 'implementer', {action: 'status'});
        const audit = await namedSessionRequest(home, 'implementer', {action: 'audit', workId: receipt.workId});
        assert.equal(audit.schema, 'dharma.named-session-native-audit/v1');assert.equal(audit.workId, receipt.workId);
        assert.equal(audit.bindingId, binding.bindingId);assert.equal(audit.sessionId, binding.sessionId);
        assert.equal(audit.receiptHash, receipt.completionHash);
        assert.equal(audit.rawContentExported, false);assert.equal(audit.acceptedLearningObservation, false);
        assert.equal(JSON.stringify(audit).includes('RAW_CAPTURE_ONLY_TEST_CANARY'), false);
        assert.equal((await validateContract(join(import.meta.dirname, 'schemas'),
          'https://schemas.dharma-ai.io/named-session-native-audit/v1', audit)).ok, true);
        assert.deepEqual((await namedSessionRequest(home, 'implementer', {action: 'status'})).budget, beforeAudit.budget);
        const intent = JSON.parse((await vault.getBlob(String(receipt.intentHash))).toString('utf8'));
        assert.equal(intent.workId, receipt.workId);
        assert.equal(intent.bindingId, binding.bindingId);
        assert.equal('prompt' in receipt, false);
        const evidence = receipt.nativeEvidence as Record<string, unknown>;
        assert.equal(evidence.acceptedLearningObservation, false);
        assert.equal((evidence.repositoryState as Record<string, unknown>).state, queueFailure ? 'blocked' : 'not_authorized');
        const synchronization = evidence.synchronization as Record<string, unknown>;
        assert.equal(synchronization.state, queueFailure ? 'blocked' : 'queued');
        assert.equal(synchronization.acceptedLearningObservation, false);
        assert.equal((await validateContract(join(import.meta.dirname, 'schemas'),
          'https://schemas.dharma-ai.io/named-session-evidence/v1', synchronization)).ok, true);
        assert.equal(evidence.coverage, 'observed');
        assert.equal(JSON.stringify(receipt).includes('RAW_CAPTURE_ONLY_TEST_CANARY'), false);
        const capture = JSON.parse((await vault.getBlob(String(evidence.contentHash))).toString('utf8'));
        assert.equal(capture.workId, receipt.workId);
        assert.equal(capture.providerTurnId, receipt.providerTurnId);
        assert.equal(capture.deviceId, identity.deviceId);
        assert.equal(capture.repositoryBindingId, identity.repositoryBindingId);
        assert.equal((await validateContract(join(import.meta.dirname, 'schemas'),
          'https://schemas.dharma-ai.io/codex-local-work-capture/v2', capture)).ok, true);
        assert.ok(JSON.stringify(capture).includes('RAW_CAPTURE_ONLY_TEST_CANARY'));
        const digest = String(evidence.contentHash).slice(7);
        const stored = await readFile(join(home, 'vault', 'blobs', digest.slice(0, 2), `${digest}.blob`));
        assert.equal(stored.includes(Buffer.from('RAW_CAPTURE_ONLY_TEST_CANARY')), false);
      }
      for (const request of [{action: 'audit', workId: randomUUID()}, {action: 'audit', workId: '../foreign'},
        {action: 'audit', workId, captureHash: 'sha256:' + 'a'.repeat(64)}, {action: 'audit', workId, prompt: 'Run a task'}]) {
        await assert.rejects(namedSessionRequest(home, 'implementer', request), /named_session_audit_unavailable/);
      }
      assert.equal(turns.length, 2);
      auditAuthorizationFailure = true;
      await assert.rejects(namedSessionRequest(home, 'implementer', {action: 'audit', workId}),
        {message: 'named_session_audit_unavailable'});
      auditAuthorizationFailure = false;
      for (const entry of await readdir(join(home, 'vault'), { withFileTypes: true })) {
        if (entry.isFile()) assert.equal((await readFile(join(home, 'vault', entry.name))).includes(Buffer.from('RAW_CAPTURE_ONLY_TEST_CANARY')), false);
      }
      offered = true;
      for (let n = 0; n < 500 && !replies.length; n++) await new Promise(resolveWait => setTimeout(resolveWait, 10));
      assert.equal(replies.length, 1);
      assert.equal(peerReads, 1);
      assert.equal(maximumActive, 1);
      assert.deepEqual(retainedWorkIds, workReceipts.map(receipt => receipt.workId));
      assert.equal(JSON.stringify(workReceipts).includes('RAW_STATE_FAILURE_MUST_NOT_LEAK'), false);
      assert.deepEqual(turns, ['dharma_work', 'dharma_work', 'dharma_bridge']);
      await assert.rejects(namedSessionRequest(home, 'implementer', { action: 'work', workId, prompt: 'Replay' }), /work_already_recorded/);
      assert.equal(turns.length, 3);
      assert.equal((await vault.listPendingCapsuleSyncs()).length, queueFailure ? 0 : 2);
      const health = JSON.parse(await readFile(namedSessionPaths(home, 'implementer').health, 'utf8'));
      await checkHealth(health);
      assert.equal(health.budget.reservedCents, 75);
      assert.equal(JSON.stringify(health).includes('RAW_CAPTURE_ONLY_TEST_CANARY'), false);
      assert.equal(JSON.stringify(health).includes('RAW_QUEUE_FAILURE_DIAGNOSTIC_MUST_NOT_LEAK'), false);
      const completion = JSON.parse((await vault.getBlob(health.lastObservation.completionHash)).toString('utf8'));
      assert.equal((await validateContract(join(import.meta.dirname, 'schemas'),
        'https://schemas.dharma-ai.io/provider-session-completion/v1', completion)).ok, true);
      assert.equal((await namedSessionRequest(home, 'implementer', { action: 'status' })).sessionId, binding.sessionId);
      const current = await namedSessionRequest(home, 'implementer', {action:'status'});
      assert.equal(await contract('status', current), true, 'a status with completed work and an answered question matches its schema');
      const generation = (current.admission as {generation:string}).generation, fenceId = randomUUID();
      const failedFence = randomUUID(), registrationRoot = namedSessionPaths(home, 'implementer').root;
      await chmod(registrationRoot,0o500);
      try {
        await assert.rejects(namedSessionRequest(home, 'implementer', {action:'quiesce', fenceId:failedFence, generation}),
          {message:'named_session_maintenance_persistence_unconfirmed'});
        assert.equal(((await namedSessionRequest(home, 'implementer', {action:'status'})).admission as {state:string}).state, 'quiesced');
        await assert.rejects(namedSessionRequest(home, 'implementer', {action:'work', workId:randomUUID(), prompt:'Do not admit'}),
          /named_session_quiesced/);
      } finally {await chmod(registrationRoot,0o700);}
      await namedSessionRequest(home, 'implementer', {action:'resume', fenceId:failedFence, generation});
      assert.equal((await readNamedSession(home, 'implementer'))?.enabled, true);
      await assert.rejects(namedSessionRequest(home, 'implementer', {action:'quiesce', fenceId, generation:randomUUID()}),
        /named_session_generation_changed/);
      const quiesced = await namedSessionRequest(home, 'implementer', {action:'quiesce', fenceId, generation});
      assert.equal(quiesced.state, 'quiesced'); assert.equal(quiesced.pending, 0);
      assert.equal(quiesced.automaticRestartEnabled, false);
      assert.equal(await contract('status', await namedSessionRequest(home, 'implementer', {action:'status'})), true);
      assert.equal((await readNamedSession(home, 'implementer'))?.enabled, false);
      assert.deepEqual((await readNamedSession(home,'implementer'))?.maintenanceFence,{fenceId,generation});
      assert.equal((await validateContract(join(import.meta.dirname, 'schemas'),
        'https://schemas.dharma-ai.io/named-session-maintenance/v1', quiesced)).ok, true);
      const pollsAtFence = inboxPolls, budgetAtFence = (await namedSessionRequest(home, 'implementer', {action:'status'})).budget;
      await assert.rejects(namedSessionRequest(home, 'implementer', {action:'work', workId:randomUUID(), prompt:'Do not admit'}),
        /named_session_quiesced/);
      await assert.rejects(namedSessionRequest(home, 'implementer', {action:'resume', fenceId:randomUUID(), generation}),
        /named_session_fence_conflict/);
      await assert.rejects(namedSessionRequest(home, 'implementer', {action:'stop'}), /named_session_fence_required/);
      await new Promise(resolveWait => setTimeout(resolveWait, 3600));
      assert.equal(inboxPolls, pollsAtFence); assert.equal(turns.length, 3); assert.equal(active, 0);
      assert.deepEqual((await namedSessionRequest(home, 'implementer', {action:'status'})).budget, budgetAtFence);
      assert.equal((await namedSessionRequest(home, 'implementer', {action:'resume', fenceId, generation})).state, 'open');
      assert.equal((await readNamedSession(home, 'implementer'))?.enabled, true);
      assert.equal((await readNamedSession(home,'implementer'))?.maintenanceFence,undefined);
      const retention = await vault.enforceRawEvidenceRetention({ retentionDays: 30,
        now: new Date(Date.now() + 31 * 86400000) });
      assert.equal(retention.deleted, 2);
      for (const receipt of workReceipts) {
        await assert.rejects(vault.getBlob(String((receipt.nativeEvidence as Record<string, unknown>).contentHash)));
        assert.ok(await vault.getBlob(String(receipt.completionHash)));
      }
      const stopFence = randomUUID();
      await namedSessionRequest(home, 'implementer', {action:'quiesce', fenceId:stopFence, generation});
      await assert.rejects(namedSessionRequest(home, 'implementer', {action:'stop-drained', fenceId:randomUUID(), generation}),
        /named_session_fence_conflict/);
      assert.equal((await readNamedSession(home, 'implementer'))?.enabled, false);
      const stopped = await namedSessionRequest(home, 'implementer', {action:'stop-drained', fenceId:stopFence, generation});
      assert.equal(stopped.state, 'stop_requested'); await service;
      assert.equal((await readNamedSession(home, 'implementer'))?.enabled, false);
      assert.equal(active, 0); assert.equal(turns.length, 3);
    } finally { controller.abort(); await service; vault.close(); }
    assert.equal(closed, true);
  });
