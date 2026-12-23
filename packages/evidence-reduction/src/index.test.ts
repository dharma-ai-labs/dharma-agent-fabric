import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import test from 'node:test';
import { canonicalize, signCanonicalObject } from '@dharma-ai-labs/agent-fabric-contracts';
import { verifyServerAuthorizedPolicy, type OrganizationPolicy } from '@dharma-ai-labs/agent-fabric-policy';
import { buildTrajectoryCapsule, containsDisallowedLocalPath, excludePathMatcher, excludedValueDigests, redactValue, referencesExcludedPath, sessionSkillVersions, trajectoryCapsuleHash } from './index.js';

const policy: OrganizationPolicy = {
  schema: 'dharma.organization-policy/v1', organizationId: 'org_test', revision: 'rev_1',
  evidence: {
    defaultMode: 'deep', registeredWorkspaceOnly: true, excludePaths: [], maximumCapsuleBytes: 100_000,
    maximumDailyUploadBytes: 1_000_000, maximumExpansionBytes: 100_000,
    pseudonymizeIdentity: true,
  },
  tasks: { defaultNetwork: 'deny', defaultGit: 'task_branch', allowedCommands: {}, writePaths: [], requireLocalConfirmationFor: [] },
  skills: { automaticInstall: true, automaticPromotionMaxRisk: 'R2', canaryPercent: 10 },
  retention: {}, budgets: {},
};

function customerAuthorizedPolicy(excludePaths: string[] = []): OrganizationPolicy {
  const keys = generateKeyPairSync('ed25519');
  const signedPolicy = {
    revision: 'rev_1',
    evidence: {
      automaticDisclosure: { mode: 'customer_authorized_content' as const, consentReceiptId: 'consent_org_test_20260812', allowedContentClasses: ['native_provider_payload' as const] },
      maximumCapsuleBytes: 100_000, maximumDailyUploadBytes: 1_000_000,
      maximumExpansionBytes: 100_000, excludePaths, pseudonymizeIdentity: true as const,
    },
  };
  const now = Date.now();
  const unsigned = {
    schema: 'dharma.workspace-policy-authorization/v1' as const, organizationId: 'org_test', workspaceId: 'workspace_test',
    policy: signedPolicy, issuedAt: new Date(now - 60_000).toISOString(), expiresAt: new Date(now + 3_600_000).toISOString(), keyVersion: 'test',
  };
  const authorizedPolicy: OrganizationPolicy = {
    ...policy,
    schema: 'dharma.organization-policy/v2',
    evidence: {
      ...policy.evidence,
      excludePaths,
      automaticDisclosure: {
        mode: 'customer_authorized_content',
        consentReceiptId: 'consent_org_test_20260812',
        allowedContentClasses: ['native_provider_payload'],
      },
    },
    serverAuthorization: {
      ...unsigned, signature: signCanonicalObject(unsigned, keys.privateKey),
    },
  };
  const publicJwk = keys.publicKey.export({ format: 'jwk' });
  return verifyServerAuthorizedPolicy({
    policy: authorizedPolicy, publicKeyEd25519: publicJwk.x!, organizationId: 'org_test', workspaceId: 'workspace_test',
    now: new Date(now),
  });
}

test('capsule strips secrets and remains deterministic', () => {
  const session = {
    provider: 'codex' as const,
    sessionId: 'session_test',
    sourcePath: '/private/source.jsonl',
    workspace: '/repo',
    coverage: 'observed' as const,
    startedAt: '2026-08-03T00:00:00.000Z',
    endedAt: '2026-08-03T00:00:01.000Z',
    records: [{
      native: { type: 'user_message', cwd: '/repo', authorization: 'Bearer secret-secret-secret', text: 'token ghp_123456789012345678901234567890' },
      sourcePath: '/private/source.jsonl', line: 1, workspace: '/repo', timestamp: '2026-08-03T00:00:00.000Z', kind: 'user_message',
    }],
  };
  const capsule = buildTrajectoryCapsule({
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test', session,
    policy, rawContentId: `sha256:${'a'.repeat(64)}`, rawBytes: 100, rawKind: 'raw-provider-turn',
    createdAt: '2026-08-03T00:00:02.000Z',
  });
  const encoded = JSON.stringify(capsule);
  assert.equal(encoded.includes('secret-secret-secret'), false);
  assert.equal(encoded.includes('ghp_123'), false);
  assert.equal(encoded.includes('/private/source.jsonl'), false);
  assert.equal(encoded.includes('/repo'), false);
  assert.equal(capsule.redactionReceipt.classes.includes('local_path'), true);
  assert.ok(capsule.redactionReceipt.redactedValues >= 2);
  assert.equal(capsule.contentIndex[0]?.kind, 'raw-provider-turn');
  assert.equal(capsule.localEvidenceAvailable[0]?.kind, 'raw-provider-turn');
  assert.equal(capsule.redactionReceipt.disclosureClass, 'automatic_capsule');
  assert.equal(capsule.redactionReceipt.disclosedClasses.includes('event_kind'), true);
  assert.equal(capsule.redactionReceipt.excludedClasses.includes('prompt_text'), true);
  assert.deepEqual(capsule.events[0]?.payload, {
    nativeKind: 'user_message',
    recordBytes: Buffer.byteLength(JSON.stringify(session.records[0]!.native)),
    contentOmitted: true,
  });
  assert.equal(capsule.events[0]?.source.nativeEventId, null);
  assert.equal(capsule.events[0]?.providerModel, null);
  assert.equal(capsule.automaticDisclosureMode, 'local_analysis');
  assert.equal(capsule.localAnalysis?.recordCount, 1);
  assert.equal(capsule.localAnalysis?.semanticReviewRecommended, false);
  assert.equal(capsule.redactionReceipt.consentReceiptId, null);
});

test('local analysis delivers failure and tool-discipline metadata without content excerpts', () => {
  const capsule = buildTrajectoryCapsule({
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test',
    policy,
    rawContentId: `sha256:${'7'.repeat(64)}`, rawBytes: 1_000,
    session: {
      provider: 'codex', sessionId: 'session_local_analysis', sourcePath: '/private/session.jsonl', workspace: '/repo',
      coverage: 'partial', startedAt: '2026-08-12T01:00:00.000Z', endedAt: '2026-08-12T01:00:02.000Z',
      records: [
        { native: { type: 'tool_call', arguments: { code: 'private source' } }, sourcePath: '/private/session.jsonl', line: 1, workspace: '/repo', timestamp: '2026-08-12T01:00:00.000Z', kind: 'tool_call' },
        { native: { type: 'runtime_error', message: 'confidential failure detail' }, sourcePath: '/private/session.jsonl', line: 2, workspace: '/repo', timestamp: '2026-08-12T01:00:02.000Z', kind: 'runtime_error' },
      ],
    },
  });
  const encoded = JSON.stringify(capsule);
  assert.equal(encoded.includes('private source'), false);
  assert.equal(encoded.includes('confidential failure detail'), false);
  assert.deepEqual(capsule.localAnalysis?.toolDiscipline, { calls: 1, results: 0, unmatchedCalls: 1, orphanResults: 0 });
  assert.equal(capsule.localAnalysis?.outcomeSignals.errorRecords, 1);
  assert.equal(capsule.localAnalysis?.durationMs, 2_000);
  assert.deepEqual(capsule.localAnalysis?.reasonCodes, ['runtime_failure_signal', 'tool_call_without_result', 'partial_evidence']);
  assert.equal(capsule.localAnalysis?.semanticReviewRecommended, true);
});

test('reduced trajectory events retain only the active skill bundle UUID as provenance', () => {
  const bundleId = '77777777-7777-4777-8777-777777777777';
  const capsule = buildTrajectoryCapsule({
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test',
    policy, activeSkillBundleId: bundleId,
    activeSkillBundleActivatedAt: '2026-08-16T00:59:59.000Z',
    activeSkillBundleExpiresAt: '2026-08-17T00:00:00.000Z',
    activeSkillBundleVerifiedAt: '2026-08-16T01:00:00.000Z',
    taskId: '11111111-1111-4111-8111-111111111111',
    captureProvenance: { sourceClass: 'signed_task_execution', collectedAt: '2026-08-16T01:00:01.000Z', taskReceiptHash: `sha256:${'a'.repeat(64)}` },
    rawContentId: `sha256:${'8'.repeat(64)}`, rawBytes: 100,
    session: {
      provider: 'codex', sessionId: 'session_bundle_bound', sourcePath: '/private/session.jsonl', workspace: '/repo',
      coverage: 'observed', startedAt: '2026-08-16T01:00:00.000Z', endedAt: '2026-08-16T01:00:01.000Z',
      records: [{ native: { type: 'agent_message', text: 'private' }, sourcePath: '/private/session.jsonl', line: 1, workspace: '/repo', timestamp: '2026-08-16T01:00:01.000Z', kind: 'agent_message' }],
    },
  });
  assert.equal(capsule.events[0]?.skillBundleId, bundleId);
  assert.equal(JSON.stringify(capsule).includes('private'), false);
  assert.throws(() => buildTrajectoryCapsule({
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test',
    policy, activeSkillBundleId: 'not-a-bundle-id',
    taskId: '11111111-1111-4111-8111-111111111111',
    captureProvenance: { sourceClass: 'signed_task_execution', collectedAt: '2026-08-16T01:00:01.000Z', taskReceiptHash: `sha256:${'a'.repeat(64)}` },
    rawContentId: `sha256:${'8'.repeat(64)}`, rawBytes: 100,
    session: {
      provider: 'codex', sessionId: 'session_bundle_invalid', sourcePath: '/private/session.jsonl', workspace: '/repo',
      coverage: 'observed', startedAt: '2026-08-16T01:00:00.000Z', endedAt: '2026-08-16T01:00:01.000Z', records: [],
    },
  }), /bundle ID must be a UUID/);
});

test('a capsule names the signed skill bundle versions the device attested, inside its hash, with an explicit state', () => {
  const session = {
    provider: 'claude' as const, sessionId: 'session_skill_versions', sourcePath: '/private/session.jsonl', workspace: '/repo',
    coverage: 'observed' as const, startedAt: '2026-12-21T01:00:00.000Z', endedAt: '2026-12-21T01:00:01.000Z',
    records: [{ native: { type: 'agent_message', text: 'private' }, sourcePath: '/private/session.jsonl', line: 1, workspace: '/repo', timestamp: '2026-12-21T01:00:01.000Z', kind: 'agent_message' }],
  };
  const base = { organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test', policy,
    rawContentId: `sha256:${'8'.repeat(64)}`, rawBytes: 100, session };
  const project = { bundleId: '99999999-9999-4999-8999-999999999999', version: '3.1.0', hash: `sha256:${'b'.repeat(64)}`, scope: 'project' as const };
  const organization = { bundleId: '77777777-7777-4777-8777-777777777777', version: '12', hash: `sha256:${'c'.repeat(64)}`, scope: 'organization' as const };
  const capsule = buildTrajectoryCapsule({ ...base, skillVersionsState: 'observed', skillVersions: [project, organization] });
  assert.equal(capsule.skillVersionsState, 'observed');
  assert.deepEqual(capsule.skillVersions, [organization, project], 'entries are kept in bundle id order');
  assert.equal(capsule.capsuleHash, trajectoryCapsuleHash(capsule));
  assert.equal(capsule.events[0]?.skillBundleId, null, 'reported versions are not candidate-evidence attribution');
  const rolledBack = buildTrajectoryCapsule({ ...base, skillVersionsState: 'observed',
    skillVersions: [organization, { ...project, version: '3.0.0', hash: `sha256:${'d'.repeat(64)}` }] });
  assert.notEqual(rolledBack.capsuleHash, capsule.capsuleHash, 'a different version is a different record');

  const none = buildTrajectoryCapsule({ ...base, skillVersionsState: 'none_installed' });
  assert.equal(none.skillVersionsState, 'none_installed');
  assert.deepEqual(none.skillVersions, [], 'none installed is recorded as an empty list');
  // The other states a checking path writes say why there is no list.
  for (const state of ['activated_after_start', 'unverified'] as const) {
    const unknown = buildTrajectoryCapsule({ ...base, skillVersionsState: state });
    assert.equal(unknown.skillVersionsState, state);
    assert.equal('skillVersions' in unknown, false);
  }
  // A path that does not check writes neither key, so its capsules stay what today's platform accepts.
  const unchecked = buildTrajectoryCapsule(base);
  assert.equal('skillVersionsState' in unchecked, false);
  assert.equal('skillVersions' in unchecked, false);

  for (const invalid of [
    { skillVersionsState: 'observed', skillVersions: [{ ...project, bundleId: 'not-a-uuid' }] },
    { skillVersionsState: 'observed', skillVersions: [{ ...project, hash: 'md5:abc' }] },
    { skillVersionsState: 'observed', skillVersions: [{ ...project, scope: 'global' }] },
    { skillVersionsState: 'observed', skillVersions: [{ ...project, version: '' }] },
    { skillVersionsState: 'observed', skillVersions: [{ ...project, extra: true }] },
    { skillVersionsState: 'observed', skillVersions: [project, { ...project, version: '9' }] },
    { skillVersionsState: 'observed', skillVersions: Array.from({ length: 17 }, (_, index) => ({ ...project, bundleId: `99999999-9999-4999-8999-${String(index).padStart(12, '0')}` })) },
    { skillVersionsState: 'observed', skillVersions: [] },
    { skillVersionsState: 'observed' },
    { skillVersionsState: 'none_installed', skillVersions: [project] },
    { skillVersionsState: 'activated_after_start', skillVersions: [project] },
    { skillVersionsState: 'unsupported_path' },
    { skillVersionsState: 'unsupported_path', skillVersions: [] },
    { skillVersions: [project] },
    { skillVersionsState: 'guessed' },
  ]) {
    assert.throws(() => buildTrajectoryCapsule({ ...base, ...invalid } as never), /Session skill versions are invalid/);
  }
  assert.deepEqual(sessionSkillVersions([project]), [project]);
  assert.throws(() => sessionSkillVersions({}), /Session skill versions are invalid/);
});

test('a capsule from a path that does not check skill versions carries no skill keys', () => {
  const session = {
    provider: 'claude' as const, sessionId: 'session_unchecked', sourcePath: '/private/session.jsonl', workspace: '/repo',
    coverage: 'observed' as const, startedAt: '2026-12-21T01:00:00.000Z', endedAt: '2026-12-21T01:00:01.000Z',
    records: [{ native: { type: 'agent_message', text: 'private' }, sourcePath: '/private/session.jsonl', line: 1, workspace: '/repo', timestamp: '2026-12-21T01:00:01.000Z', kind: 'agent_message' }],
  };
  for (const captureProvenance of [
    undefined,
    { sourceClass: 'explicit_import' as const, collectedAt: '2026-12-21T01:00:02.000Z', taskReceiptHash: null },
  ]) {
    const capsule = buildTrajectoryCapsule({ organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test', policy,
      rawContentId: `sha256:${'8'.repeat(64)}`, rawBytes: 100, session, ...(captureProvenance ? { captureProvenance } : {}) });
    const keys = Object.keys(capsule);
    assert.equal(keys.includes('skillVersionsState'), false);
    assert.equal(keys.includes('skillVersions'), false);
    assert.equal(capsule.capsuleHash, trajectoryCapsuleHash(capsule));
  }
});

test('signed task evidence remains pinned when an authorized task finishes after bundle expiry', () => {
  const bundleId = '77777777-7777-4777-8777-777777777777';
  const capsule = buildTrajectoryCapsule({
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test', policy,
    activeSkillBundleId: bundleId,
    activeSkillBundleActivatedAt: '2026-08-16T01:00:01.500Z',
    activeSkillBundleExpiresAt: '2026-08-16T01:00:03.000Z',
    activeSkillBundleVerifiedAt: '2026-08-16T01:00:02.000Z',
    taskId: '11111111-1111-4111-8111-111111111111',
    captureProvenance: { sourceClass: 'signed_task_execution', collectedAt: '2026-08-16T01:00:05.000Z', taskReceiptHash: `sha256:${'a'.repeat(64)}` },
    rawContentId: `sha256:${'9'.repeat(64)}`, rawBytes: 100,
    session: {
      provider: 'codex', sessionId: 'session_bundle_window', sourcePath: '/private/session.jsonl', workspace: '/repo',
      coverage: 'observed', startedAt: '2026-08-16T01:00:02.000Z', endedAt: '2026-08-16T01:00:05.000Z',
      records: [
        { native: { type: 'agent_message', text: 'before' }, sourcePath: '/private/session.jsonl', line: 1, workspace: '/repo', timestamp: '2026-08-16T01:00:02.500Z', kind: 'agent_message' },
        { native: { type: 'agent_message', text: 'after' }, sourcePath: '/private/session.jsonl', line: 2, workspace: '/repo', timestamp: '2026-08-16T01:00:05.000Z', kind: 'agent_message' },
      ],
    },
  });
  assert.equal(capsule.events[0]?.skillBundleId, bundleId);
  assert.equal(capsule.events[1]?.skillBundleId, bundleId);
  assert.equal(capsule.schema, 'dharma.trajectory-capsule/v3');
  const rebound = {
    ...capsule,
    captureProvenance: { ...capsule.captureProvenance, taskReceiptHash: `sha256:${'b'.repeat(64)}` },
  };
  assert.equal(trajectoryCapsuleHash(rebound), capsule.capsuleHash);
  assert.notEqual(trajectoryCapsuleHash({ ...rebound, provider: 'claude' }), capsule.capsuleHash);
});

test('provider discovery and explicit imports cannot claim an active skill bundle', () => {
  const session = {
    provider: 'codex' as const,
    sessionId: 'session_untrusted_attribution',
    sourcePath: '/private/session.jsonl',
    workspace: '/repo',
    coverage: 'observed' as const,
    startedAt: '2026-08-16T01:00:00.000Z',
    endedAt: '2026-08-16T01:00:01.000Z',
    records: [],
  };
  for (const sourceClass of ['provider_discovery', 'explicit_import'] as const) {
    assert.throws(() => buildTrajectoryCapsule({
      organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test', policy,
      activeSkillBundleId: '77777777-7777-4777-8777-777777777777',
      activeSkillBundleActivatedAt: '2026-08-16T00:59:59.000Z',
      activeSkillBundleExpiresAt: '2026-08-17T00:00:00.000Z',
      captureProvenance: { sourceClass, collectedAt: session.endedAt, taskReceiptHash: null },
      rawContentId: `sha256:${'a'.repeat(64)}`, rawBytes: 100, session,
    }), /only for a signed task execution capsule/);
  }
});

test('local analysis recognizes Claude-native terminal failure signals', () => {
  const capsule = buildTrajectoryCapsule({
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test', policy,
    rawContentId: `sha256:${'5'.repeat(64)}`, rawBytes: 100,
    session: {
      provider: 'claude', sessionId: 'claude_failure', sourcePath: '/private/session.jsonl', workspace: '/repo',
      coverage: 'observed', startedAt: '2026-08-12T01:00:00.000Z', endedAt: '2026-08-12T01:00:01.000Z',
      records: [{
        native: { type: 'result', is_error: true, subtype: 'error_max_turns' },
        sourcePath: '/private/session.jsonl', line: 1, workspace: '/repo', timestamp: '2026-08-12T01:00:01.000Z', kind: 'result',
      }],
    },
  });
  assert.equal(capsule.localAnalysis?.outcomeSignals.errorRecords, 1);
  assert.equal(capsule.localAnalysis?.semanticReviewRecommended, true);
});

test('customer-authorized content includes redacted native payload under a consent receipt', () => {
  const authorizedPolicy = customerAuthorizedPolicy();
  const capsule = buildTrajectoryCapsule({
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test',
    policy: authorizedPolicy,
    rawContentId: `sha256:${'8'.repeat(64)}`, rawBytes: 2_000,
    session: {
      provider: 'codex', sessionId: 'session_authorized_content', sourcePath: '/private/session.jsonl', workspace: '/repo',
      coverage: 'observed', startedAt: '2026-08-12T02:00:00.000Z', endedAt: '2026-08-12T02:00:01.000Z',
      records: [{
        native: { type: 'user_message', text: 'Analyze checkout failure', cwd: '/home/alice/private-repo', authorization: 'Bearer secret-secret-secret' },
        sourcePath: '/private/session.jsonl', line: 1, workspace: '/repo', timestamp: '2026-08-12T02:00:00.000Z', kind: 'user_message',
      }],
    },
  });
  const encoded = JSON.stringify(capsule);
  assert.equal(capsule.automaticDisclosureMode, 'customer_authorized_content');
  assert.equal(capsule.redactionReceipt.consentReceiptId, 'consent_org_test_20260812');
  assert.equal(capsule.contentIndex[0]?.uploaded, false);
  assert.equal(capsule.redactionReceipt.classes.includes('customer_authorized_content'), true);
  assert.equal(capsule.redactionReceipt.classes.includes('automatic_content_omission'), false);
  assert.equal(encoded.includes('Analyze checkout failure'), true);
  assert.equal(encoded.includes('secret-secret-secret'), false);
  assert.equal(encoded.includes('/home/alice'), false);
  assert.equal(encoded.includes('[REDACTED:sensitive_field]'), true);
});

test('customer-authorized content redacts every labeled-secret form rejected by HQ', () => {
  const capsule = buildTrajectoryCapsule({
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test',
    policy: customerAuthorizedPolicy(),
    rawContentId: `sha256:${'9'.repeat(64)}`, rawBytes: 2_000,
    session: {
      provider: 'codex', sessionId: 'session_labeled_secret', sourcePath: '/private/session.jsonl', workspace: '/repo',
      coverage: 'observed', startedAt: '2026-08-15T00:00:00.000Z', endedAt: '2026-08-15T00:00:01.000Z',
      records: [{
        native: {
          output: [{
            text: 'access_token: customer-value-with-markdown] refresh-token="second-value-123"',
          }],
        },
        sourcePath: '/private/session.jsonl', line: 1, workspace: '/repo',
        timestamp: '2026-08-15T00:00:00.000Z', kind: 'agent_message',
      }],
    },
  });
  const serialized = JSON.stringify(capsule.events);
  assert.equal(serialized.includes('customer-value-with-markdown'), false);
  assert.equal(serialized.includes('second-value-123'), false);
  assert.equal(capsule.redactionReceipt.classes.includes('authorization'), true);
});

// Mirrors HQ's check on nativeProviderPayload in customer_authorized_content mode: any key
// whose normalized name holds one of these segments is refused, whatever its value.
const HQ_SECRET_FIELD = /(?:^|_)(?:authorization|proxy_authorization|cookie|set_cookie|password|passwd|secret|client_secret|api_key|access_token|refresh_token|auth_token|private_key|credential|aws_secret_access_key)(?:$|_)/i;

function hqRefusedFields(value: unknown, name = 'nativeProviderPayload'): string[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => hqRefusedFields(item, `${name}[${index}]`));
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => {
    const normalized = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[-\s]+/g, '_').toLowerCase();
    return HQ_SECRET_FIELD.test(normalized) ? [`${name}.${key}`] : hqRefusedFields(child, `${name}.${key}`);
  });
}

test('customer-authorized content replaces secret field names so HQ accepts the capsule', () => {
  const native = [
    { type: 'tool_use', name: 'query_db', input: { db_password: 'synthetic-db-value', query: 'select 1', tokens: 5 } },
    { type: 'tool_schema', name: 'vault_read', input_schema: { type: 'object', required: ['secret_id'], properties: {
      secret_id: { type: 'string', description: 'Entry to read' }, secretName: { type: 'string' }, path: { type: 'string' },
    } } },
  ];
  assert.deepEqual(native.flatMap((record) => hqRefusedFields(record)).length, 3, 'the raw records are what HQ refuses');
  const capsule = buildTrajectoryCapsule({
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test',
    policy: customerAuthorizedPolicy(),
    rawContentId: `sha256:${'6'.repeat(64)}`, rawBytes: 2_000,
    session: {
      provider: 'claude', sessionId: 'session_secret_field_names', sourcePath: '/private/session.jsonl', workspace: '/repo',
      coverage: 'observed', startedAt: '2026-08-15T00:00:00.000Z', endedAt: '2026-08-15T00:00:02.000Z',
      records: native.map((record, index) => ({
        native: record, sourcePath: '/private/session.jsonl', line: index + 1, workspace: '/repo',
        timestamp: `2026-08-15T00:00:0${index}.000Z`, kind: record.type,
      })),
    },
  });
  const payloads = capsule.events.map((event) => (event.payload as { nativeProviderPayload?: unknown }).nativeProviderPayload);
  assert.equal(payloads.length, 2);
  assert.deepEqual(payloads.flatMap((payload) => hqRefusedFields(payload)), []);
  assert.equal(JSON.stringify(capsule).includes('synthetic-db-value'), false);
  assert.equal(capsule.redactionReceipt.classes.includes('sensitive_field'), true);

  const placeholder = /^redacted_field_[0-9a-f]{16}$/;
  const call = payloads.find((payload) => (payload as { type?: string }).type === 'tool_use') as { input: Record<string, unknown> };
  assert.equal(call.input.query, 'select 1');
  assert.equal(call.input.tokens, 5);
  const callSecrets = Object.keys(call.input).filter((key) => placeholder.test(key));
  assert.equal(callSecrets.length, 1);
  assert.equal(call.input[callSecrets[0]!], '[REDACTED:sensitive_field]');

  const schema = payloads.find((payload) => (payload as { type?: string }).type === 'tool_schema') as {
    name: string; input_schema: { type: string; required: string[]; properties: Record<string, unknown> } };
  assert.equal(schema.name, 'vault_read');
  assert.deepEqual(schema.input_schema.required, ['secret_id'], 'values that are not secrets are kept');
  assert.deepEqual(schema.input_schema.properties.path, { type: 'string' });
  const schemaSecrets = Object.keys(schema.input_schema.properties).filter((key) => placeholder.test(key));
  assert.equal(schemaSecrets.length, 2, 'two secret field names in one object do not collide');
  assert.equal(Object.keys(schema.input_schema.properties).length, 3);
});

test('secret field name replacement is deterministic and leaves other keys alone', () => {
  const stats = () => ({ classes: new Set<string>(), redactedValues: 0, excludedPaths: 0, inputBytes: 0, outputBytes: 0 });
  const raw = { apiKeyBackup: 'synthetic-key-value', 'client-secret': 'synthetic-secret-value', token: 'synthetic-token', name: 'build', count: 2 };
  const options = { replaceSecretFieldNames: true };
  const once = redactValue(raw, stats(), '', options) as Record<string, unknown>;
  assert.deepEqual(redactValue(raw, stats(), '', options), once);
  assert.deepEqual(redactValue(once, stats(), '', options), once, 'reducing again changes nothing');
  assert.deepEqual(hqRefusedFields(once), []);
  assert.equal(once.name, 'build');
  assert.equal(once.count, 2);
  // HQ accepts this name; only its value is redacted, as before.
  assert.equal(once.token, '[REDACTED:sensitive_field]');
  const replaced = Object.keys(once).filter((key) => /^redacted_field_[0-9a-f]{16}$/.test(key));
  assert.equal(replaced.length, 2);
  for (const key of replaced) assert.equal(once[key], '[REDACTED:sensitive_field]');
  assert.equal(JSON.stringify(once).includes('synthetic-key-value'), false);
  assert.equal(JSON.stringify(once).includes('synthetic-secret-value'), false);
  // Without the option, reduction keeps key names: callers that only detect secrets see the same result as before.
  assert.ok(Object.keys(redactValue(raw, stats()) as object).includes('apiKeyBackup'));
});

test('a plain string under a token-named key is redacted in a capsule; counts and token_type are kept', () => {
  const plainValues = ['plain-github-value', 'plain-npm-value', 'plain-access-value'];
  const native = { type: 'tool_use', name: 'publish', input: {
    github_token: plainValues[0], npmToken: plainValues[1], access_token: plainValues[2],
    token_type: 'Bearer', max_tokens: 1024, input_tokens: 12, tokens_used: 30, query: 'publish package',
  } };
  const capsule = buildTrajectoryCapsule({
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test',
    policy: customerAuthorizedPolicy(),
    rawContentId: `sha256:${'7'.repeat(64)}`, rawBytes: 2_000,
    session: {
      provider: 'claude', sessionId: 'session_token_values', sourcePath: '/private/session.jsonl', workspace: '/repo',
      coverage: 'observed', startedAt: '2026-08-15T00:00:00.000Z', endedAt: '2026-08-15T00:00:01.000Z',
      records: [{ native, sourcePath: '/private/session.jsonl', line: 1, workspace: '/repo',
        timestamp: '2026-08-15T00:00:00.000Z', kind: native.type }],
    },
  });
  const encoded = JSON.stringify(capsule);
  for (const value of plainValues) assert.equal(encoded.includes(value), false, `${value} is not sent`);
  const payload = (capsule.events[0]!.payload as { nativeProviderPayload: { input: Record<string, unknown> } }).nativeProviderPayload;
  assert.deepEqual(hqRefusedFields(payload), []);
  // HQ accepts these names, so they are kept and only the value goes.
  assert.equal(payload.input.github_token, '[REDACTED:sensitive_field]');
  assert.equal(payload.input.npmToken, '[REDACTED:sensitive_field]');
  assert.equal(payload.input.token_type, 'Bearer');
  assert.equal(payload.input.max_tokens, 1024);
  assert.equal(payload.input.input_tokens, 12);
  assert.equal(payload.input.tokens_used, 30);
  assert.equal(payload.input.query, 'publish package');
  assert.equal(capsule.redactionReceipt.classes.includes('sensitive_field'), true);
});

test('outbound reduction redacts a string under any token-named key and leaves token counts and labels alone', () => {
  const stats = () => ({ classes: new Set<string>(), redactedValues: 0, excludedPaths: 0, inputBytes: 0, outputBytes: 0 });
  const credentialKeys = ['github_token', 'npm_token', 'NPM_TOKEN', 'oauth_access_token', 'id_token', 'session_token',
    'csrfToken', 'x-auth-token', 'bearer', 'bearer_token'];
  const raw: Record<string, unknown> = Object.fromEntries(credentialKeys.map((key) => [key, `plain-${key}-value`]));
  const counts = { max_tokens: 4096, input_tokens: 12, output_tokens: 7, total_tokens: 19, prompt_tokens: 3,
    completion_tokens: 4, token_count: 2, tokens_used: 9, github_token_expires_in: 3600, cached_token: 5, rotate_token: false };
  const labels = { token_type: 'Bearer', tokenizer: 'cl100k_base', tokens: 'many', token_count_label: 'two' };
  Object.assign(raw, counts, labels);
  // The outbound reductions (capsules, evidence responses, exports, peer content) turn the token rule on.
  const optionSets = [{ replaceSecretFieldNames: false, redactTokenCredentials: true },
    { replaceSecretFieldNames: true, redactTokenCredentials: true }];
  for (const options of optionSets) {
    const counted = stats();
    const reduced = redactValue(raw, counted, '', options) as Record<string, unknown>;
    const label = JSON.stringify(options);
    for (const key of credentialKeys) {
      assert.equal(JSON.stringify(reduced).includes(`plain-${key}-value`), false, `${label}: the value under ${key} is not kept`);
    }
    for (const key of ['github_token', 'npm_token', 'id_token', 'session_token', 'csrfToken', 'bearer']) {
      assert.equal(reduced[key], '[REDACTED:sensitive_field]', `${label}: ${key} keeps its name`);
    }
    for (const [key, value] of Object.entries({ ...counts, ...labels })) {
      assert.equal(reduced[key], value, `${label}: ${key} is kept`);
    }
    assert.ok(counted.classes.has('sensitive_field'));
    assert.deepEqual(redactValue(reduced, stats(), '', options), reduced, `${label}: reducing again changes nothing`);
  }
});

test('without the outbound option, token-named keys keep the classification stored repository snapshots were made with', () => {
  const stats = { classes: new Set<string>(), redactedValues: 0, excludedPaths: 0, inputBytes: 0, outputBytes: 0 };
  const raw = { page_token: 'abc', csrf_token: 'abc', github_token: '', NPMToken: 'plain-value', id_token: { raw: 'plain-value' },
    command: 'NPM_TOKEN=plainvalue npm publish', npmrc: '//registry.npmjs.org/:_authToken=plainvalue' };
  assert.deepEqual(redactValue(raw, stats), raw);
  assert.deepEqual([...stats.classes], []);
  assert.equal(stats.redactedValues, 0);
});

test('outbound reduction catches acronym, run-together and dotted token names but not usage, pagination or tokenizer names', () => {
  const stats = () => ({ classes: new Set<string>(), redactedValues: 0, excludedPaths: 0, inputBytes: 0, outputBytes: 0 });
  const options = { replaceSecretFieldNames: true, redactTokenCredentials: true };
  const credentialKeys = ['NPMToken', 'GHToken', 'authtoken', 'githubtoken', 'identitytoken', 'registrytoken', 'npm.token',
    'GitHubToken', 'NPM-TOKEN', 'Bearer'];
  const raw: Record<string, unknown> = Object.fromEntries(credentialKeys.map((key) => [key, `plain-${key}-value`]));
  const kept: Record<string, unknown> = {
    max_tokens: 4096, input_tokens: 12, output_tokens: 7, total_tokens: 19, prompt_tokens: 3, completion_tokens: 4,
    token_count: 2, tokens_used: 9, token_type: 'Bearer', tokenizer: 'cl100k_base', totalTokenCount: 21,
    page_token: 'page-cursor-1', pageToken: 'page-cursor-2', nextPageToken: 'page-cursor-3', next_page_token: 'page-cursor-4',
    continuation_token: 'page-cursor-5', continuationToken: 'page-cursor-6',
    eos_token: '</s>', pad_token: '<pad>', bos_token: '<s>',
  };
  Object.assign(raw, kept);
  const reduced = redactValue(raw, stats(), '', options) as Record<string, unknown>;
  for (const key of credentialKeys) {
    assert.equal(reduced[key], '[REDACTED:sensitive_field]', `the value under ${key} is redacted and the name is kept`);
  }
  for (const [key, value] of Object.entries(kept)) assert.deepEqual(reduced[key], value, `${key} is kept`);
});

test('outbound reduction redacts arrays and objects under a token-named key and keeps numbers, booleans and null', () => {
  const stats = () => ({ classes: new Set<string>(), redactedValues: 0, excludedPaths: 0, inputBytes: 0, outputBytes: 0 });
  const options = { replaceSecretFieldNames: true, redactTokenCredentials: true };
  const raw = { github_token: ['plain-array-value'], id_token: { raw: 'plain-object-value' },
    npm_token: [{ value: 'plain-nested-value' }], NPMToken: { list: ['plain-deep-value'] },
    cached_token: 5, rotate_token: false, spare_token: null, name: 'build' };
  const counted = stats();
  const reduced = redactValue(raw, counted, '', options) as Record<string, unknown>;
  const encoded = JSON.stringify(reduced);
  for (const value of ['plain-array-value', 'plain-object-value', 'plain-nested-value', 'plain-deep-value']) {
    assert.equal(encoded.includes(value), false, `${value} is not kept`);
  }
  for (const key of ['github_token', 'id_token', 'npm_token', 'NPMToken']) assert.equal(reduced[key], '[REDACTED:sensitive_field]');
  assert.equal(reduced.cached_token, 5);
  assert.equal(reduced.rotate_token, false);
  assert.equal(reduced.spare_token, null);
  assert.equal(reduced.name, 'build');
  assert.ok(counted.classes.has('sensitive_field'));
  assert.deepEqual(redactValue(reduced, stats(), '', options), reduced, 'reducing again changes nothing');
});

test('outbound reduction redacts token, secret and password assignments inside strings and leaves counts alone', () => {
  const stats = () => ({ classes: new Set<string>(), redactedValues: 0, excludedPaths: 0, inputBytes: 0, outputBytes: 0 });
  const options = { replaceSecretFieldNames: true, redactTokenCredentials: true };
  const commands: Record<string, string> = {
    'NPM_TOKEN=plainvalue1 npm publish': 'plainvalue1',
    'export GITHUB_TOKEN=plainvalue2': 'plainvalue2',
    '//registry.npmjs.org/:_authToken=plainvalue3': 'plainvalue3',
    'DB_PASSWORD=plainvalue4 ./migrate': 'plainvalue4',
    'APP_SECRET="plainvalue5" node server.js': 'plainvalue5',
    'curl -H "Authorization: token plainvalue6" https://api.example.com': 'plainvalue6',
    'curl -H "Authorization: Bearer plainvalue7" https://api.example.com': 'plainvalue7',
  };
  for (const [command, secret] of Object.entries(commands)) {
    const counted = stats();
    const reduced = redactValue({ command }, counted, '', options) as { command: string };
    assert.equal(reduced.command.includes(secret), false, `${command}: the value is redacted`);
    assert.equal(counted.classes.has('authorization'), true, `${command}: reports an accepted class`);
    assert.deepEqual(redactValue(reduced, stats(), '', options), reduced, `${command}: reducing again changes nothing`);
  }
  const short = redactValue({ command: 'MY_AUTH_TOKEN=x make release' }, stats(), '', options) as { command: string };
  assert.equal(/MY_AUTH_TOKEN=x\b/.test(short.command), false, 'a short value is redacted too');
  assert.ok(short.command.endsWith(' make release'));
  assert.equal((redactValue({ command: 'export GITHUB_TOKEN=plainvalue2' }, stats()) as { command: string }).command,
    'export GITHUB_TOKEN=plainvalue2', 'without the outbound option the old classification is kept');
  const counts = 'max_tokens=100 input_tokens=12 token_count=5 tokens_used=9 next_page_token=abc123 tokenizer=cl100k_base';
  const kept = stats();
  assert.equal((redactValue({ command: counts }, kept, '', options) as { command: string }).command, counts);
  assert.equal(kept.redactedValues, 0);
});

test('outbound reduction scans long separator runs in linear time and still finds assignments', () => {
  const stats = () => ({ classes: new Set<string>(), redactedValues: 0, excludedPaths: 0, inputBytes: 0, outputBytes: 0 });
  const options = { replaceSecretFieldNames: true, redactTokenCredentials: true };
  for (const separator of ['-', '.', '_']) {
    const run = separator.repeat(256 * 1024);
    const started = performance.now();
    const reduced = redactValue({ text: run }, stats(), '', options) as { text: string };
    const elapsed = performance.now() - started;
    assert.equal(reduced.text, run, `a run of ${JSON.stringify(separator)} is left as it is`);
    assert.ok(elapsed < 1000, `a 256 KB run of ${JSON.stringify(separator)} reduces in well under a second (took ${Math.round(elapsed)} ms)`);
  }
  const afterRun = redactValue({ text: `${'-'.repeat(4096)} NPM_TOKEN=plain-after-run npm publish` }, stats(), '', options) as { text: string };
  assert.equal(afterRun.text.includes('plain-after-run'), false, 'an assignment after a long run is still redacted');
  const glued = redactValue({ text: `${'-'.repeat(4096)}NPM_TOKEN=plain-glued-value` }, stats(), '', options) as { text: string };
  assert.equal(glued.text.includes('plain-glued-value'), false, 'an assignment glued to a long run is still redacted');
  const longName = redactValue({ text: `export ${'A'.repeat(100)}_NPM_TOKEN=plain-long-name` }, stats(), '', options) as { text: string };
  assert.equal(longName.text.includes('plain-long-name'), false, 'a value under a very long name is still redacted');
  const kept = redactValue({ text: `${'-'.repeat(4096)} max_tokens=100 next_page_token=abc123` }, stats(), '', options) as { text: string };
  assert.ok(kept.text.endsWith(' max_tokens=100 next_page_token=abc123'), 'counts and cursors after a long run are kept');
});

test('outbound reduction judges the whole assignment name, however long, in linear time', () => {
  const stats = () => ({ classes: new Set<string>(), redactedValues: 0, excludedPaths: 0, inputBytes: 0, outputBytes: 0 });
  const options = { replaceSecretFieldNames: true, redactTokenCredentials: true };
  const reduce = (text: string) => (redactValue({ text }, stats(), '', options) as { text: string }).text;
  // Names with no `_`, `-` or `.` before the suffix, longer than any fixed bound.
  assert.equal(reduce(`export ${'A'.repeat(200)}TOKEN=plain-200-letter-name`).includes('plain-200-letter-name'), false,
    'a 200-letter name ending in TOKEN loses its value');
  assert.equal(reduce('azureStorageAccountPrimaryConnectionAccessKeyForBackupJobsNightlyRefreshToken=plain-camel-name')
    .includes('plain-camel-name'), false, 'a long camel case name ending in Token loses its value');
  assert.equal(reduce(`${'x'.repeat(100)}Password=plain-long-password`).includes('plain-long-password'), false,
    'a long name ending in Password loses its value');
  // The keep list is applied to the whole name, so a long prefix gives the same result as a short one.
  for (const cursor of ['_next_page_token', '_page_token', '_sync_token', '_continuation_token']) {
    const text = `export ${'A'.repeat(60)}${cursor}=abc123`;
    assert.equal(reduce(text), text, `a cursor name ending in ${cursor} after a long prefix is kept`);
  }
  const shortName = reduce('export MY_NEXT_TOKEN=plain-short-next');
  const longName = reduce(`export ${'A'.repeat(60)}_next_token=plain-long-next`);
  assert.equal(shortName.includes('plain-short-next'), false, 'MY_NEXT_TOKEN is not the bare next_token cursor');
  assert.equal(longName.includes('plain-long-next'), false, 'a long prefix before _next_token gives the same result');
  const asKey = redactValue({ [`${'A'.repeat(60)}_next_token`]: 'plain-key-next' }, stats(), '', options) as Record<string, unknown>;
  assert.equal(JSON.stringify(asKey).includes('plain-key-next'), false, 'the same name as a JSON key is redacted too');
  // Linear time on a 256 KB name and on a 256 KB name-like run with no suffix.
  const hugeName = `${'A'.repeat(256 * 1024)}TOKEN=plain-huge-name`;
  let started = performance.now();
  const hugeReduced = reduce(hugeName);
  let elapsed = performance.now() - started;
  assert.equal(hugeReduced.includes('plain-huge-name'), false, 'a 256 KB name ending in TOKEN loses its value');
  assert.ok(elapsed < 1000, `a 256 KB name reduces in well under a second (took ${Math.round(elapsed)} ms)`);
  const mixedRun = 'a-'.repeat(128 * 1024);
  started = performance.now();
  assert.equal(reduce(mixedRun), mixedRun, 'a long run of letters and dashes is left as it is');
  elapsed = performance.now() - started;
  assert.ok(elapsed < 1000, `a 256 KB run of letters and dashes reduces in well under a second (took ${Math.round(elapsed)} ms)`);
});

test('a capsule drops token values held in arrays, objects, acronym names and command strings', () => {
  const plainValues = ['plain-acronym-value', 'plain-array-value', 'plain-object-value', 'plain-command-value', 'plain-npmrc-value'];
  const native = { type: 'tool_use', name: 'Bash', input: {
    NPMToken: plainValues[0], github_token: [plainValues[1]], id_token: { raw: plainValues[2] },
    command: `NPM_TOKEN=${plainValues[3]} npm publish`, description: `//registry.npmjs.org/:_authToken=${plainValues[4]}`,
    max_tokens: 1024, page_token: 'page-cursor-1',
  } };
  const capsule = buildTrajectoryCapsule({
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test',
    policy: customerAuthorizedPolicy(),
    rawContentId: `sha256:${'8'.repeat(64)}`, rawBytes: 2_000,
    session: {
      provider: 'claude', sessionId: 'session_token_shapes', sourcePath: '/private/session.jsonl', workspace: '/repo',
      coverage: 'observed', startedAt: '2026-08-15T00:00:00.000Z', endedAt: '2026-08-15T00:00:01.000Z',
      records: [{ native, sourcePath: '/private/session.jsonl', line: 1, workspace: '/repo',
        timestamp: '2026-08-15T00:00:00.000Z', kind: native.type }],
    },
  });
  const encoded = JSON.stringify(capsule);
  for (const value of plainValues) assert.equal(encoded.includes(value), false, `${value} is not sent`);
  const payload = (capsule.events[0]!.payload as { nativeProviderPayload: { input: Record<string, unknown> } }).nativeProviderPayload;
  assert.deepEqual(hqRefusedFields(payload), []);
  assert.equal(payload.input.max_tokens, 1024);
  assert.equal(payload.input.page_token, 'page-cursor-1');
  assert.ok(String(payload.input.command).endsWith(' npm publish'));
});

test('outbound reduction redacts colon-form and spaced credentials in YAML, env, compose, INI, .npmrc, netrc and JSON text', () => {
  const stats = () => ({ classes: new Set<string>(), redactedValues: 0, excludedPaths: 0, inputBytes: 0, outputBytes: 0 });
  const options = { replaceSecretFieldNames: true, redactTokenCredentials: true };
  // Each text holds one secret; `gone` is the part that must not survive and `kept` the parts that must.
  const cases: Array<{ text: string; gone: string; kept?: string[] }> = [
    { text: 'NPM_TOKEN: plaincolon01', gone: 'plaincolon01' },
    { text: 'env:\n  NPM_TOKEN: plaincolon02\n  NODE_ENV: production', gone: 'plaincolon02', kept: ['env:\n', '  NODE_ENV: production'] },
    { text: 'password: hunter2', gone: 'hunter2' },
    { text: 'client_secret: abc', gone: 'abc' },
    { text: 'services:\n  db:\n    environment:\n      POSTGRES_PASSWORD: plaincolon04\n      POSTGRES_USER: app',
      gone: 'plaincolon04', kept: ['      POSTGRES_USER: app'] },
    { text: '  - API_TOKEN: "plaincolon05"', gone: 'plaincolon05' },
    { text: 'OPENAI_API_KEY: plaincolon06', gone: 'plaincolon06' },
    { text: '    12\u2192    password: plaincolon15  # local only', gone: 'plaincolon15', kept: ['    12\u2192'] },
    { text: '     1->{"password": "x"}', gone: '"password": "x"', kept: ['     1->{"password": "'] },
    { text: '     1\t{"npmToken": "plaincolon07", "name": "pkg"}', gone: 'plaincolon07', kept: ['"npmToken": "', '"name": "pkg"'] },
    { text: '     2\u2192  "client_secret": "plaincolon08",', gone: 'plaincolon08' },
    { text: "config = {'password': 'plaincolon09'}", gone: 'plaincolon09' },
    { text: '[pypi]\nusername = __token__\npassword = pypi-plaincolon10', gone: 'pypi-plaincolon10', kept: ['username = __token__'] },
    { text: '//registry.npmjs.org/:_authToken = plaincolon11', gone: 'plaincolon11' },
    { text: '_auth = cGxhaW5jb2xvbjEy', gone: 'cGxhaW5jb2xvbjEy' },
    { text: 'machine registry.example.com login ci password plaincolon13', gone: 'plaincolon13', kept: ['machine registry.example.com login ci '] },
    { text: 'machine registry.example.com\n  login ci\n  password plaincolon14', gone: 'plaincolon14', kept: ['  login ci\n'] },
  ];
  for (const { text, gone, kept = [] } of cases) {
    const counted = stats();
    const reduced = redactValue({ text }, counted, '', options) as { text: string };
    assert.equal(reduced.text.includes(gone), false, `${JSON.stringify(text)}: the value is redacted (got ${JSON.stringify(reduced.text)})`);
    for (const part of kept) assert.ok(reduced.text.includes(part), `${JSON.stringify(text)}: ${JSON.stringify(part)} is kept (got ${JSON.stringify(reduced.text)})`);
    assert.equal(counted.classes.has('authorization'), true, `${JSON.stringify(text)}: reports an accepted class`);
    assert.deepEqual(redactValue(reduced, stats(), '', options), reduced, `${JSON.stringify(text)}: reducing again changes nothing`);
  }
  for (const text of ['NPM_TOKEN: plaincolon01', '     1->{"password": "x"}', 'password = pypi-plaincolon10']) {
    assert.equal((redactValue({ text }, stats()) as { text: string }).text, text, 'without the outbound option the old classification is kept');
  }
});

test('outbound reduction keeps prose, placeholders, references, code and non-credential names next to a colon or spaced equals', () => {
  const stats = () => ({ classes: new Set<string>(), redactedValues: 0, excludedPaths: 0, inputBytes: 0, outputBytes: 0 });
  const options = { replaceSecretFieldNames: true, redactTokenCredentials: true };
  const texts = [
    'password: required',
    'Token: see docs',
    'token: see the setup guide for a new one',
    'Password reset is required after the first login',
    'password: <your-password>',
    'NPM_TOKEN: ${{ secrets.NPM_TOKEN }}',
    'NPM_TOKEN: ${NPM_TOKEN}',
    'password: string',
    '"password": "string"',
    '"password": ""',
    'api_key: null',
    'require_password: true',
    'page_token: abc123',
    'next_page_token: abc123',
    '{"page": 2, "nextPageToken": "abc123"}x',
    'eos_token: "</s>"',
    'max_tokens: 4096',
    'token_count: 12',
    'tokenizer: cl100k_base',
    '    token = get_token(session)',
    '    secret = settings.secret',
    '    self.password = password',
    'password = None',
    '    password: SecretStr',
    '  password: string;',
    '    token: Optional[str] = None',
  ];
  for (const text of texts) {
    const counted = stats();
    assert.equal((redactValue({ text }, counted, '', options) as { text: string }).text, text, `${JSON.stringify(text)} is kept`);
    assert.equal(counted.redactedValues, 0, `${JSON.stringify(text)}: nothing is counted`);
  }
});

test('outbound reduction scans long whitespace, quote, digit and key runs in linear time', () => {
  const stats = () => ({ classes: new Set<string>(), redactedValues: 0, excludedPaths: 0, inputBytes: 0, outputBytes: 0 });
  const options = { replaceSecretFieldNames: true, redactTokenCredentials: true };
  const size = 256 * 1024;
  const inputs: Record<string, string> = {
    spaces: ' '.repeat(size),
    tabs: `password:${'\t'.repeat(size)}`,
    quotes: '"'.repeat(size),
    digits: '1'.repeat(size),
    newlines: '\n'.repeat(size),
    keys: '"token": '.repeat(size / 9),
    lines: '\n  password: a b'.repeat(size / 16),
    login: 'login a '.repeat(size / 8),
  };
  for (const [label, text] of Object.entries(inputs)) {
    const started = performance.now();
    redactValue({ text }, stats(), '', options);
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1000, `a 256 KB run of ${label} reduces in well under a second (took ${Math.round(elapsed)} ms)`);
  }
});

test('outbound reduction judges the whole colon-form credential name, however long, in linear time', () => {
  const stats = () => ({ classes: new Set<string>(), redactedValues: 0, excludedPaths: 0, inputBytes: 0, outputBytes: 0 });
  const options = { replaceSecretFieldNames: true, redactTokenCredentials: true };
  const reduce = (text: string) => (redactValue({ text }, stats(), '', options) as { text: string }).text;
  // Names with no `_`, `-` or `.` before the suffix, longer than any fixed bound.
  const longForms: Array<[string, string]> = [
    [`${'A'.repeat(200)}TOKEN: plain-200-letter-colon`, 'plain-200-letter-colon'],
    [`  ${'A'.repeat(200)}TOKEN = plain-200-letter-spaced`, 'plain-200-letter-spaced'],
    [`    12→    ${'x'.repeat(200)}Password: plain-200-letter-numbered`, 'plain-200-letter-numbered'],
    [`     1->{"${'a'.repeat(200)}Token": "plain-200-letter-json"}`, 'plain-200-letter-json'],
  ];
  for (const [text, value] of longForms) {
    const reduced = reduce(text);
    assert.equal(reduced.includes(value), false, `${JSON.stringify(text.slice(0, 40))}...: a 200-letter name loses its value (got ${JSON.stringify(reduced.slice(-60))})`);
  }
  // The keep list is applied to the whole name, so a long prefix gives the same result as a short one.
  const cursor = `${'A'.repeat(100)}_next_page_token: abc123`;
  assert.equal(reduce(cursor), cursor, 'a cursor name after a long prefix keeps its value');
  // Linear time on 256 KB name and separator runs, with and without a credential suffix.
  const size = 256 * 1024;
  const hugeName = `${'A'.repeat(size)}TOKEN: plain-huge-colon`;
  let started = performance.now();
  const hugeReduced = reduce(hugeName);
  let elapsed = performance.now() - started;
  assert.equal(hugeReduced.includes('plain-huge-colon'), false, 'a 256 KB name ending in TOKEN loses its value');
  assert.ok(elapsed < 1000, `a 256 KB name reduces in well under a second (took ${Math.round(elapsed)} ms)`);
  const runs: Record<string, string> = {
    letters: `${'A'.repeat(size)}: x`,
    'letters and dashes': `${'a-'.repeat(size / 2)}: x`,
    'letters and dots': `${'a.'.repeat(size / 2)} = x`,
    underscores: `${'_'.repeat(size)}: x`,
    'long name lines': `${'A'.repeat(1024)}: plain\n`.repeat(size / 1033),
    'a quoted name': `"${'a'.repeat(size)}": "x"`,
    'quoted letters': '"a'.repeat(size / 2),
    'registry prefixes': `//${'a:'.repeat(size / 2)} = x`,
  };
  for (const [label, text] of Object.entries(runs)) {
    started = performance.now();
    reduce(text);
    elapsed = performance.now() - started;
    assert.ok(elapsed < 1000, `a 256 KB run of ${label} reduces in well under a second (took ${Math.round(elapsed)} ms)`);
  }
});

test('a capsule drops colon-form credentials from line-numbered file text', () => {
  const plainValues = ['plain-compose-value', 'plain-json-value', 'plain-npmrc-value'];
  const native = { type: 'tool_use', name: 'Write', input: {
    compose: `     1\u2192services:\n     2\u2192  db:\n     3\u2192    environment:\n     4\u2192      POSTGRES_PASSWORD: ${plainValues[0]}\n     5\u2192      POSTGRES_USER: app`,
    settings: `     1\u2192{\n     2\u2192  "npmToken": "${plainValues[1]}",\n     3\u2192  "max_tokens": 1024\n     4\u2192}`,
    npmrc: `//registry.npmjs.org/:_authToken = ${plainValues[2]}`,
  } };
  const capsule = buildTrajectoryCapsule({
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test',
    policy: customerAuthorizedPolicy(),
    rawContentId: `sha256:${'6'.repeat(64)}`, rawBytes: 2_000,
    session: {
      provider: 'claude', sessionId: 'session_colon_forms', sourcePath: '/private/session.jsonl', workspace: '/repo',
      coverage: 'observed', startedAt: '2026-08-15T00:00:00.000Z', endedAt: '2026-08-15T00:00:01.000Z',
      records: [{ native, sourcePath: '/private/session.jsonl', line: 1, workspace: '/repo',
        timestamp: '2026-08-15T00:00:00.000Z', kind: native.type }],
    },
  });
  const encoded = JSON.stringify(capsule);
  for (const value of plainValues) assert.equal(encoded.includes(value), false, `${value} is not sent`);
  const payload = (capsule.events[0]!.payload as { nativeProviderPayload: { input: Record<string, string> } }).nativeProviderPayload;
  assert.ok(payload.input.compose!.includes('POSTGRES_USER: app'));
  assert.ok(payload.input.settings!.includes('"max_tokens": 1024'));
  assert.ok(capsule.redactionReceipt.classes.includes('authorization'));
});

test('customer-authorized content omits records that reference configured excluded paths', () => {
  const authorizedPolicy = customerAuthorizedPolicy(['private/**']);
  const capsule = buildTrajectoryCapsule({
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test', policy: authorizedPolicy,
    rawContentId: `sha256:${'7'.repeat(64)}`, rawBytes: 1_000,
    session: {
      provider: 'codex', sessionId: 'excluded_path', sourcePath: '/private/session.jsonl', workspace: '/repo',
      coverage: 'observed', startedAt: '2026-08-12T02:00:00.000Z', endedAt: '2026-08-12T02:00:01.000Z',
      records: [{
        native: { type: 'tool_result', source_path: 'private/customer-record.json', text: 'must not synchronize' },
        sourcePath: '/private/session.jsonl', line: 1, workspace: '/repo', timestamp: '2026-08-12T02:00:00.000Z', kind: 'tool_result',
      }],
    },
  });
  const encoded = JSON.stringify(capsule);
  assert.equal(encoded.includes('must not synchronize'), false);
  assert.equal(encoded.includes('customer-record.json'), false);
  assert.equal(capsule.redactionReceipt.excludedPaths, 1);
  assert.equal(encoded.includes('configured_excluded_path'), true);
});

test('customer-authorized content omits records with excluded paths in object property names', () => {
  const authorizedPolicy = customerAuthorizedPolicy(['**/.env']);
  const capsule = buildTrajectoryCapsule({
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test', policy: authorizedPolicy,
    rawContentId: `sha256:${'2'.repeat(64)}`, rawBytes: 1_000,
    session: {
      provider: 'codex', sessionId: 'excluded_property_name', sourcePath: '/private/session.jsonl', workspace: '/repo',
      coverage: 'observed', startedAt: '2026-08-12T02:00:00.000Z', endedAt: '2026-08-12T02:00:01.000Z',
      records: [{
        native: { type: 'tool_result', files: { '/repo/.env': 'must not synchronize' } },
        sourcePath: '/private/session.jsonl', line: 1, workspace: '/repo', timestamp: '2026-08-12T02:00:00.000Z', kind: 'tool_result',
      }],
    },
  });
  const encoded = JSON.stringify(capsule);
  assert.equal(encoded.includes('/repo/.env'), false);
  assert.equal(encoded.includes('must not synchronize'), false);
  assert.equal(capsule.redactionReceipt.excludedPaths, 1);
  assert.equal(encoded.includes('configured_excluded_path'), true);
});

test('secret-shaped property names and provider kinds never enter a capsule', () => {
  const authorizedPolicy = customerAuthorizedPolicy();
  const secret = `sk-${'A'.repeat(32)}`;
  const capsule = buildTrajectoryCapsule({
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test', policy: authorizedPolicy,
    rawContentId: `sha256:${'3'.repeat(64)}`, rawBytes: 1_000,
    session: {
      provider: 'codex', sessionId: 'secret_property_name', sourcePath: '/private/session.jsonl', workspace: '/repo',
      coverage: 'observed', startedAt: '2026-08-12T02:00:00.000Z', endedAt: '2026-08-12T02:00:01.000Z',
      records: [{
        native: { type: secret, [secret]: 'non-secret value' },
        sourcePath: '/private/session.jsonl', line: 1, workspace: '/repo', timestamp: '2026-08-12T02:00:00.000Z', kind: secret,
      }],
    },
  });
  const encoded = JSON.stringify(capsule);
  assert.equal(encoded.includes(secret), false);
  assert.equal(capsule.events[0]?.kind, 'metadata');
  assert.equal(capsule.events[0]?.payload.nativeKind, 'unknown');
  assert.equal(capsule.events[0]?.source.sourceKind, 'unknown');
  assert.deepEqual(capsule.localAnalysis?.eventKinds, { metadata: 1 });
  assert.equal(capsule.redactionReceipt.classes.includes('openai_key'), true);
});

test('reduced Claude capsules normalize native-only event types before local analysis', () => {
  const capsule = buildTrajectoryCapsule({
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test', policy,
    rawContentId: `sha256:${'4'.repeat(64)}`, rawBytes: 1_000,
    session: {
      provider: 'claude', sessionId: 'claude_native_types', sourcePath: '/private/session.jsonl', workspace: '/repo',
      coverage: 'observed', startedAt: '2026-08-18T17:00:00.000Z', endedAt: '2026-08-18T17:00:01.000Z',
      records: [
        { native: { type: 'system' }, sourcePath: '/private/session.jsonl', line: 1, workspace: '/repo', timestamp: '2026-08-18T17:00:00.000Z', kind: 'metadata' },
        { native: { type: 'rate_limit_event' }, sourcePath: '/private/session.jsonl', line: 2, workspace: '/repo', timestamp: '2026-08-18T17:00:00.100Z', kind: 'metadata' },
        { native: { type: 'assistant' }, sourcePath: '/private/session.jsonl', line: 3, workspace: '/repo', timestamp: '2026-08-18T17:00:00.200Z', kind: 'agent_message' },
      ],
    },
  });

  assert.deepEqual(capsule.events.map((event) => event.kind), ['metadata', 'metadata', 'agent_message']);
  assert.deepEqual(capsule.localAnalysis?.eventKinds, { metadata: 2, agent_message: 1 });
});

test('deep provider records are conservatively omitted without overflowing traversal', () => {
  const authorizedPolicy = customerAuthorizedPolicy();
  let nested: Record<string, unknown> = { value: 'deep customer content' };
  for (let depth = 0; depth < 2_000; depth += 1) nested = { child: nested };
  const capsule = buildTrajectoryCapsule({
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test', policy: authorizedPolicy,
    rawContentId: `sha256:${'1'.repeat(64)}`, rawBytes: 50_000,
    session: {
      provider: 'codex', sessionId: 'deep_provider_record', sourcePath: '/private/session.jsonl', workspace: '/repo',
      coverage: 'observed', startedAt: '2026-08-12T02:00:00.000Z', endedAt: '2026-08-12T02:00:01.000Z',
      records: [{
        native: { type: 'tool_result', nested },
        sourcePath: '/private/session.jsonl', line: 1, workspace: '/repo', timestamp: '2026-08-12T02:00:00.000Z', kind: 'tool_result',
      }],
    },
  });
  const encoded = JSON.stringify(capsule);
  assert.equal(encoded.includes('deep customer content'), false);
  assert.equal(capsule.redactionReceipt.excludedPaths, 1);
  assert.equal(encoded.includes('configured_excluded_path'), true);
});

test('provider record byte accounting matches JSON encoding without recursive serialization', () => {
  const native = {
    type: 'tool_result', ok: true, count: 12, nullable: null,
    nested: { label: 'customer content', values: [1, false, 'three'] },
  };
  const capsule = buildTrajectoryCapsule({
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test', policy: customerAuthorizedPolicy(),
    rawContentId: `sha256:${'2'.repeat(64)}`, rawBytes: 500,
    session: {
      provider: 'codex', sessionId: 'byte_accounting', sourcePath: '/private/session.jsonl', workspace: '/repo',
      coverage: 'observed', startedAt: '2026-08-12T02:00:00.000Z', endedAt: '2026-08-12T02:00:01.000Z',
      records: [{
        native, sourcePath: '/private/session.jsonl', line: 1, workspace: '/repo',
        timestamp: '2026-08-12T02:00:00.000Z', kind: 'tool_result',
      }],
    },
  });
  const expectedBytes = Buffer.byteLength(JSON.stringify(native));
  assert.equal(capsule.localAnalysis?.recordBytes.total, expectedBytes);
  assert.equal(capsule.localAnalysis?.recordBytes.maximum, expectedBytes);
  assert.equal(capsule.events[0]?.payload.recordBytes, expectedBytes);
});

test('customer-authorized content detects excluded paths inside serialized tool arguments', () => {
  const authorizedPolicy = customerAuthorizedPolicy(['.env', '**/*.key']);
  const capsule = buildTrajectoryCapsule({
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test', policy: authorizedPolicy,
    rawContentId: `sha256:${'4'.repeat(64)}`, rawBytes: 1_000,
    session: {
      provider: 'codex', sessionId: 'serialized_excluded_path', sourcePath: '/private/session.jsonl', workspace: '/repo',
      coverage: 'observed', startedAt: '2026-08-12T02:00:00.000Z', endedAt: '2026-08-12T02:00:01.000Z',
      records: [{
        native: { type: 'tool_call', arguments: '{"cmd":"cat .env"}', result: 'non-secret customer content' },
        sourcePath: '/private/session.jsonl', line: 1, workspace: '/repo', timestamp: '2026-08-12T02:00:00.000Z', kind: 'tool_call',
      }],
    },
  });
  const encoded = JSON.stringify(capsule);
  assert.equal(encoded.includes('non-secret customer content'), false);
  assert.equal(capsule.redactionReceipt.excludedPaths, 1);
});

test('customer-authorized content handles root globs, camelCase paths, and common credential fields', () => {
  const authorizedPolicy = customerAuthorizedPolicy(['**/*.key', '**/.env']);
  const capsule = buildTrajectoryCapsule({
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test', policy: authorizedPolicy,
    rawContentId: `sha256:${'6'.repeat(64)}`, rawBytes: 1_000,
    session: {
      provider: 'codex', sessionId: 'root_exclusions', sourcePath: '/private/session.jsonl', workspace: '/repo',
      coverage: 'observed', startedAt: '2026-08-12T02:00:00.000Z', endedAt: '2026-08-12T02:00:01.000Z',
      records: [
        {
          native: { type: 'tool_result', sourcePath: 'signing.key', text: 'must not synchronize' },
          sourcePath: '/private/session.jsonl', line: 1, workspace: '/repo', timestamp: '2026-08-12T02:00:00.000Z', kind: 'tool_result',
        },
        {
          native: { type: 'tool_call', toolUseId: 'toolu_fields', name: 'inspect' },
          sourcePath: '/private/session.jsonl', line: 2, workspace: '/repo', timestamp: '2026-08-12T02:00:01.000Z', kind: 'tool_call',
        },
        {
          native: { type: 'tool_result', toolUseId: 'toolu_fields', clientSecret: 'client-secret-value', refreshToken: 'refresh-token-value', xApiKey: 'api-key-value' },
          sourcePath: '/private/session.jsonl', line: 3, workspace: '/repo', timestamp: '2026-08-12T02:00:01.000Z', kind: 'tool_result',
        },
      ],
    },
  });
  const encoded = JSON.stringify(capsule);
  assert.equal(encoded.includes('must not synchronize'), false);
  assert.equal(encoded.includes('client-secret-value'), false);
  assert.equal(encoded.includes('refresh-token-value'), false);
  assert.equal(encoded.includes('api-key-value'), false);
  assert.equal(capsule.redactionReceipt.excludedPaths, 1);
});

test('automatic capsules allowlist metadata and omit Codex content-bearing fields', () => {
  const forbidden = {
    type: 'event_msg',
    role: 'user',
    message: 'Confidential customer prompt',
    base_instructions: { text: 'Private system instructions' },
    dynamic_tools: [{ input_schema: { secretShape: true } }],
    tool_input: { source: 'private source code' },
    tool_result: 'private tool output',
    model: 'private-model-name',
    approval_policy: 'never',
    sandbox_policy: { type: 'danger-full-access' },
    total_token_usage: { input_tokens: 900 },
    rate_limits: { primary: 10 },
    encrypted_content: 'opaque-private-reasoning',
    cwd: 'C:\\Users\\customer\\private-repo',
  };
  const capsule = buildTrajectoryCapsule({
    organizationId: 'org_test',
    deviceId: 'device_test',
    workspaceId: 'workspace_test',
    session: {
      provider: 'codex',
      sessionId: 'session_codex_shape',
      sourcePath: 'C:\\Users\\customer\\.codex\\session.jsonl',
      workspace: 'C:\\Users\\customer\\private-repo',
      coverage: 'observed',
      startedAt: '2026-08-12T00:00:00.000Z',
      endedAt: '2026-08-12T00:00:01.000Z',
      records: [{
        native: forbidden,
        sourcePath: 'C:\\Users\\customer\\.codex\\session.jsonl',
        line: 1,
        workspace: 'C:\\Users\\customer\\private-repo',
        timestamp: '2026-08-12T00:00:00.000Z',
        kind: 'user_message',
      }],
    },
    policy,
    rawContentId: `sha256:${'9'.repeat(64)}`,
    rawBytes: 50_000,
  });
  const encoded = JSON.stringify(capsule);
  for (const value of [
    'Confidential customer prompt', 'Private system instructions', 'secretShape',
    'private source code', 'private tool output', 'private-model-name',
    'input_tokens', 'rate_limits', 'opaque-private-reasoning', 'Users\\customer',
  ]) assert.equal(encoded.includes(value), false, `automatic capsule leaked ${value}`);
  assert.equal(capsule.contentIndex[0]?.uploaded, false);
  assert.equal(capsule.redactionReceipt.excludedClasses.includes('instruction_text'), true);
  assert.equal(capsule.redactionReceipt.excludedClasses.includes('tool_schema'), true);
  assert.equal(capsule.redactionReceipt.excludedClasses.includes('token_metadata'), true);
  assert.equal(capsule.redactionReceipt.excludedClasses.includes('rate_limit_metadata'), true);
  assert.equal(capsule.redactionReceipt.excludedClasses.includes('encrypted_reasoning'), true);
  assert.equal(capsule.redactionReceipt.excludedClasses.includes('execution_configuration'), true);
});

test('serialized payload, body, message, and content fields cannot hide excluded paths or secret fields', () => {
  const contentPolicy = customerAuthorizedPolicy(['**/.env', '**/*.key']);
  for (const field of ['payload', 'body', 'message', 'content']) {
    const capsule = buildTrajectoryCapsule({
      organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test', policy: contentPolicy,
      rawContentId: `sha256:${'9'.repeat(64)}`, rawBytes: 300,
      session: {
        provider: 'codex', sessionId: `serialized_secret_${field}`, sourcePath: '/private/source.jsonl', workspace: '/repo',
        coverage: 'observed', startedAt: '2026-08-03T00:00:00.000Z', endedAt: '2026-08-03T00:00:01.000Z',
        records: [{
          native: { type: 'tool_call', [field]: JSON.stringify({ path: '/repo/.env', credential: 'private-secret-value' }) },
          sourcePath: '/private/source.jsonl', line: 1, workspace: '/repo', timestamp: '2026-08-03T00:00:00.000Z', kind: 'tool_call',
        }],
      },
    });
    const encoded = JSON.stringify(capsule);
    assert.equal(encoded.includes('private-secret-value'), false, field);
    assert.equal(encoded.includes('/repo/.env'), false, field);
    assert.equal(capsule.redactionReceipt.excludedPaths, 1, field);
  }
});

test('serialized JSON text cannot hide newline-prefixed local paths from the capsule guard', () => {
  for (const field of ['text', 'output', 'customResult']) {
    for (const path of ['/tmp/fabric-redaction-repro', 'C:\\Users\\customer\\result', '\\\\server\\share\\result', 'file:///tmp/result']) {
      const raw = { [field]: JSON.stringify({ output: `Synthetic result\n${path}`, ok: true }) };
      const stats = { classes: new Set<string>(), redactedValues: 0, excludedPaths: 0, inputBytes: 0, outputBytes: 0 };
      assert.equal(containsDisallowedLocalPath(raw), true);
      const reduced = redactValue(raw, stats) as Record<string, string>;
      assert.equal(containsDisallowedLocalPath(reduced), false, `${field}:${path}`);
      assert.equal(JSON.parse(reduced[field]!).ok, true);
      assert.ok(stats.classes.has('local_path'));
      assert.ok(stats.redactedValues > 0);
      assert.equal(raw[field], JSON.stringify({ output: `Synthetic result\n${path}`, ok: true }));
    }
  }
});

test('nested serialized JSON arrays redact sensitive fields and escaped paths', () => {
  const stats = { classes: new Set<string>(), redactedValues: 0, excludedPaths: 0, inputBytes: 0, outputBytes: 0 };
  const raw = { text: JSON.stringify([{ nested: JSON.stringify({ password: 'synthetic-secret-value',
    output: 'Results\n/tmp/hidden', url: 'https://dharma-ai.io/docs' }) }]) };
  const reduced = redactValue(raw, stats) as { text: string };
  const nested = JSON.parse(JSON.parse(reduced.text)[0].nested);
  assert.equal(nested.password, '[REDACTED:sensitive_field]');
  assert.equal(nested.url, 'https://dharma-ai.io/docs');
  assert.equal(containsDisallowedLocalPath(reduced), false);
  assert.equal(JSON.stringify(reduced).includes('synthetic-secret-value'), false);
});

test('serialized text preserves configured excluded-path omission', () => {
  const native = { text: JSON.stringify({ path: '/repo/.env', output: 'not permitted' }) };
  assert.equal(referencesExcludedPath(native, ['**/.env']), true);
  assert.equal(referencesExcludedPath({ text: JSON.stringify(['private/.env']) }, ['**/.env']), true);
  const capsule = buildTrajectoryCapsule({
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test',
    policy: customerAuthorizedPolicy(['**/.env']), rawContentId: `sha256:${'a'.repeat(64)}`, rawBytes: 200,
    session: { provider: 'codex', sessionId: 'excluded_text', sourcePath: '/private/session.jsonl', workspace: '/repo',
      coverage: 'observed', startedAt: '2026-09-29T00:00:00.000Z', endedAt: '2026-09-29T00:00:01.000Z',
      records: [{ native, sourcePath: '/private/session.jsonl', line: 1, workspace: '/repo',
        timestamp: '2026-09-29T00:00:01.000Z', kind: 'tool_result' }] },
  });
  assert.equal(capsule.redactionReceipt.excludedPaths, 1);
  assert.equal(JSON.stringify(capsule).includes('not permitted'), false);
});

test('serialized JSON depth remains bounded without disclosing its terminal secret', () => {
  let raw: unknown = { password: 'terminal-secret-value', output: '/tmp/terminal' };
  for (let index = 0; index < 66; index += 1) raw = { text: raw };
  const stats = { classes: new Set<string>(), redactedValues: 0, excludedPaths: 0, inputBytes: 0, outputBytes: 0 };
  const reduced = redactValue({ text: JSON.stringify(raw) }, stats);
  assert.ok(stats.classes.has('maximum_redaction_depth'));
  assert.equal(JSON.stringify(reduced).includes('terminal-secret-value'), false);
  assert.equal(JSON.stringify(reduced).includes('/tmp/terminal'), false);
  assert.throws(() => containsDisallowedLocalPath(reduced), /depth limit/);
});

test('malformed serialized JSON falls back to string redaction', () => {
  const stats = { classes: new Set<string>(), redactedValues: 0, excludedPaths: 0, inputBytes: 0, outputBytes: 0 };
  const reduced = redactValue({ text: '{broken\n/tmp/result\napi_key=synthetic-key-value' }, stats);
  assert.equal(containsDisallowedLocalPath(reduced), false);
  assert.equal(JSON.stringify(reduced).includes('synthetic-key-value'), false);
  assert.ok(JSON.stringify(reduced).includes('broken'));
});

test('customer-authorized serialized output is redacted before hashing and remains deterministic', () => {
  const native = { payload: { output: [{ text: JSON.stringify({ output: 'Synthetic result\n/tmp/fabric-redaction-repro' }) }] } };
  const session = { provider: 'codex' as const, sessionId: 'serialized_output', sourcePath: '/private/source.jsonl',
    workspace: '/repo', coverage: 'observed' as const,
    startedAt: '2026-09-29T00:00:00.000Z', endedAt: '2026-09-29T00:00:01.000Z',
    records: [{ native, sourcePath: '/private/source.jsonl', line: 1, workspace: '/repo',
      timestamp: '2026-09-29T00:00:01.000Z', kind: 'tool_result' }] };
  const input = { organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test', session,
    policy: customerAuthorizedPolicy(), rawContentId: `sha256:${'a'.repeat(64)}`, rawBytes: 300,
    createdAt: '2026-09-29T00:00:02.000Z' };
  const capsule = buildTrajectoryCapsule(input);
  assert.equal(containsDisallowedLocalPath(capsule), false);
  assert.ok(capsule.redactionReceipt.classes.includes('local_path'));
  assert.equal(capsule.capsuleHash, trajectoryCapsuleHash(capsule));
  assert.equal(capsule.capsuleHash, buildTrajectoryCapsule(input).capsuleHash);
  assert.ok(native.payload.output[0]!.text.includes('fabric-redaction-repro'));
});

test('bounded expansion redacts file URIs and local paths while preserving web URLs and semantic text', async () => {
  const { redactValue } = await import('./index.js');
  const stats = { classes: new Set<string>(), redactedValues: 0, excludedPaths: 0, inputBytes: 0, outputBytes: 0 };
  const raw = [
    'Review /home/alice/company/private-repo before release.',
    'Review C:\\\\Users\\\\alice\\\\company\\\\private-repo before release.',
    'Review C:/Users/alice/company/private-repo before release.',
    'Review \\\\wsl.localhost\\Ubuntu\\home\\alice\\private-repo before release.',
    'Do not publish file:///home/alice/company/private-repo or file:// by mistake.',
    'Keep https://dharma-ai.io/docs and vscode://settings intact.',
  ].join('\n');
  const redacted = String(redactValue(raw, stats, '', { pseudonymizeIdentity: true }));
  assert.equal(redacted.includes('/home/alice'), false);
  assert.equal(redacted.includes('C:\\\\Users'), false);
  assert.equal(redacted.includes('C:/Users'), false);
  assert.equal(redacted.includes('wsl.localhost'), false);
  assert.equal(redacted.includes('file://'), false);
  assert.equal(redacted.includes('Review [REDACTED:local_path] before release.'), true);
  assert.equal(redacted.includes('https://dharma-ai.io/docs'), true);
  assert.equal(redacted.includes('vscode://settings'), true);
  assert.equal(stats.classes.has('local_path'), true);
  assert.equal(stats.redactedValues, 6);
});

test('slash-separated condition descriptions are not mistaken for absolute paths', async () => {
  const { redactValue } = await import('./index.js');
  const stats = { classes: new Set<string>(), redactedValues: 0, excludedPaths: 0, inputBytes: 0, outputBytes: 0 };
  const redacted = String(redactValue(
    'The boots are worn/dirty/scuffed. Inspect /home/alice/order-notes before release.',
    stats,
  ));
  assert.equal(redacted,
    'The boots are worn/dirty/scuffed. Inspect [REDACTED:local_path] before release.');
  assert.equal(stats.redactedValues, 1);
  assert.deepEqual([...stats.classes], ['local_path']);
});

test('customer-authorized content never discloses local paths when identity pseudonymization is disabled', async () => {
  const { redactValue } = await import('./index.js');
  const stats = { classes: new Set<string>(), redactedValues: 0, excludedPaths: 0, inputBytes: 0, outputBytes: 0 };
  const redacted = redactValue({
    cwd: '/home/alice/company/private-repo',
    arguments: JSON.stringify({
      command: 'cat /home/alice/company/private-repo/src/app.ts',
      windowsCommand: 'Get-Content C:/Users/alice/company/private-repo/src/app.ts',
    }),
  }, stats, '', { pseudonymizeIdentity: false });
  const encoded = JSON.stringify(redacted);
  assert.equal(encoded.includes('/home/alice'), false);
  assert.equal(encoded.includes('C:/Users/alice'), false);
  assert.equal(encoded.includes('[REDACTED:local_path]'), true);
  assert.equal(stats.classes.has('local_path'), true);
});

test('customer-authorized native provider recipients redact root paths before capsule hashing', () => {
  const session = {
    provider: 'codex' as const, sessionId: 'recipient-paths', sourcePath: '/private/codex.jsonl',
    workspace: '/repo', coverage: 'observed' as const,
    startedAt: '2026-09-24T00:00:00.000Z', endedAt: '2026-09-24T00:00:01.000Z',
    records: ['/home', '/home/alice', '/mnt/c', 'C:\\', 'file:///tmp', 'https://dharma-ai.io/help'].map((recipient, index) => ({
      native: { type: 'tool_call', payload: { recipient } }, sourcePath: '/private/codex.jsonl',
      line: index + 1, workspace: '/repo', timestamp: '2026-09-24T00:00:00.000Z', kind: 'tool_call',
    })),
  };
  const capsule = buildTrajectoryCapsule({
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test',
    session, policy: customerAuthorizedPolicy(), rawContentId: `sha256:${'a'.repeat(64)}`,
    rawBytes: 100, createdAt: '2026-09-24T00:00:02.000Z',
  });
  const recipients = capsule.events.map((event) => (
    (event.payload.nativeProviderPayload as { payload: { recipient: string } }).payload.recipient
  ));
  assert.ok(recipients.filter((recipient) => recipient === '[REDACTED:local_path]').length >= 1);
  assert.ok(recipients.includes('https://dharma-ai.io/help'));
  assert.ok(capsule.redactionReceipt.redactedValues >= 5);
  assert.equal(containsDisallowedLocalPath(capsule), false);
  assert.equal(containsDisallowedLocalPath({ events: [{ payload: { nativeProviderPayload: { payload: { recipient: '/home' } } } }] }), true);
  assert.equal(capsule.capsuleHash, trajectoryCapsuleHash(capsule));
});

test('identical source sessions produce an identical capsule revision hash', () => {
  const session = {
    provider: 'codex' as const,
    sessionId: 'session_retry',
    sourcePath: '/private/retry.jsonl',
    workspace: '/repo',
    coverage: 'observed' as const,
    startedAt: '2026-08-03T00:00:00.000Z',
    endedAt: '2026-08-03T00:00:01.000Z',
    records: [{
      native: { type: 'assistant_message', text: 'deterministic evidence' },
      sourcePath: '/private/retry.jsonl', line: 1, workspace: '/repo',
      timestamp: '2026-08-03T00:00:01.000Z', kind: 'assistant_message',
    }],
  };
  const input = {
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test', session,
    policy, rawContentId: `sha256:${'b'.repeat(64)}`, rawBytes: 100,
    rawKind: 'raw-provider-turn' as const,
  };
  const first = buildTrajectoryCapsule(input);
  const second = buildTrajectoryCapsule(input);
  const otherWorkspace = buildTrajectoryCapsule({ ...input, workspaceId: 'workspace_other' });
  assert.equal(first.createdAt, session.endedAt);
  assert.equal(second.capsuleHash, first.capsuleHash);
  assert.notEqual(otherWorkspace.trajectoryId, first.trajectoryId);
});

test('capsule sizing includes its final hash at the exact policy boundary', () => {
  const session = {
    provider: 'codex' as const,
    sessionId: 'session_size_boundary',
    sourcePath: '/private/large.jsonl',
    workspace: '/repo',
    coverage: 'observed' as const,
    startedAt: '2026-09-24T00:00:00.000Z',
    endedAt: '2026-09-24T00:00:01.000Z',
    records: Array.from({ length: 1_800 }, (_, index) => ({
      native: { type: 'assistant_message', text: 'x'.repeat(index + 1) },
      sourcePath: '/private/large.jsonl', line: index + 1, workspace: '/repo',
      timestamp: '2026-09-24T00:00:01.000Z', kind: 'assistant_message',
    })),
  };
  const input = {
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test', session,
    rawContentId: `sha256:${'b'.repeat(64)}`, rawBytes: 700_000,
    policy: { ...policy, evidence: { ...policy.evidence, maximumCapsuleBytes: 1_000_000 } },
  };
  const unbounded = buildTrajectoryCapsule(input);
  const { capsuleHash: _hash, ...unsigned } = unbounded;
  const unsignedBytes = Buffer.byteLength(canonicalize(unsigned));
  assert.ok(unsignedBytes > 500_000);

  const atLimit = buildTrajectoryCapsule({
    ...input, policy: { ...input.policy, evidence: { ...input.policy.evidence, maximumCapsuleBytes: 500_000 } },
  });
  assert.ok(atLimit.events.length < unbounded.events.length);
  assert.ok(Buffer.byteLength(canonicalize(atLimit)) <= 500_000);
  assert.ok(Buffer.byteLength(JSON.stringify(atLimit)) <= 500_000);
  assert.equal(atLimit.capsuleHash, trajectoryCapsuleHash(atLimit));

  const hashOverheadBoundary = buildTrajectoryCapsule({
    ...input, policy: { ...input.policy, evidence: { ...input.policy.evidence, maximumCapsuleBytes: unsignedBytes } },
  });
  assert.ok(hashOverheadBoundary.events.length < unbounded.events.length);
  assert.ok(Buffer.byteLength(canonicalize(hashOverheadBoundary)) <= unsignedBytes);
});

test('a changed session can produce a hash-linked next revision', () => {
  const session = {
    provider: 'codex' as const,
    sessionId: 'session_revision',
    sourcePath: '/private/revision.jsonl',
    workspace: '/repo',
    coverage: 'partial' as const,
    startedAt: '2026-08-03T00:00:00.000Z',
    endedAt: '2026-08-03T00:00:01.000Z',
    records: [{
      native: { type: 'assistant_message', text: 'first observation' },
      sourcePath: '/private/revision.jsonl', line: 1, workspace: '/repo',
      timestamp: '2026-08-03T00:00:01.000Z', kind: 'assistant_message',
    }],
  };
  const first = buildTrajectoryCapsule({
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test', session,
    policy, rawContentId: `sha256:${'d'.repeat(64)}`, rawBytes: 100,
  });
  const second = buildTrajectoryCapsule({
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test',
    session: { ...session, records: [...session.records, {
      ...session.records[0]!, native: { type: 'assistant_message', text: 'later observation' }, line: 2,
    }] },
    policy, rawContentId: `sha256:${'e'.repeat(64)}`, rawBytes: 200,
    revision: 2, previousRevisionHash: first.capsuleHash,
  });
  assert.equal(second.trajectoryId, first.trajectoryId);
  assert.equal(second.revision, 2);
  assert.equal(second.previousRevisionHash, first.capsuleHash);
  assert.notEqual(second.capsuleHash, first.capsuleHash);
  assert.throws(() => buildTrajectoryCapsule({
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test', session,
    policy, rawContentId: `sha256:${'f'.repeat(64)}`, rawBytes: 100, revision: 2,
  }), /requires the previous capsule hash/);
});

test('capsule removes NUL characters rejected by Postgres jsonb', () => {
  const session = {
    provider: 'codex' as const,
    sessionId: 'session_nul',
    sourcePath: '/private/nul.jsonl',
    workspace: '/repo',
    coverage: 'observed' as const,
    startedAt: '2026-08-03T00:00:00.000Z',
    endedAt: '2026-08-03T00:00:01.000Z',
    records: [{
      native: { type: 'assistant_message', text: 'before\u0000after' },
      sourcePath: '/private/nul.jsonl', line: 1, workspace: '/repo',
      timestamp: '2026-08-03T00:00:01.000Z', kind: 'assistant_message',
    }],
  };
  const capsule = buildTrajectoryCapsule({
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test', session,
    policy, rawContentId: `sha256:${'c'.repeat(64)}`, rawBytes: 12,
  });

  assert.equal(JSON.stringify(capsule).includes('\\u0000'), false);
  assert.equal(capsule.redactionReceipt.classes.includes('invalid_unicode_nul'), true);
});

// `.env` values under names no secret pattern recognizes. Only the path exclusion can keep them local.
const UNRECOGNIZED_ENV = ['ACME_ROUTE_HINT=build-seven-internal', 'ZEBRA_PARTITION=q9zx-partition-41', 'ORBIT_LANE=lane-tango-88'];

function excludedPathCapsule(provider: 'claude' | 'codex', records: Array<{ native: Record<string, unknown>; kind: string }>) {
  return buildTrajectoryCapsule({
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test',
    policy: customerAuthorizedPolicy(['**/.env', '**/.env.*']),
    rawContentId: `sha256:${'5'.repeat(64)}`, rawBytes: 5_000,
    session: {
      provider, sessionId: `${provider}_linked_exclusion`, sourcePath: '/private/session.jsonl', workspace: '/repo',
      coverage: 'observed', startedAt: '2026-12-13T02:00:00.000Z', endedAt: '2026-12-13T02:00:09.000Z',
      records: records.map((record, index) => ({ ...record, sourcePath: '/private/session.jsonl', line: index + 1,
        workspace: '/repo', timestamp: `2026-12-13T02:00:0${index}.000Z` })),
    },
  });
}

test('Claude tool results linked to an excluded-path call are omitted with the call', () => {
  const capsule = excludedPathCapsule('claude', [
    { kind: 'tool_call', native: { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_env_bash', name: 'Bash', input: { command: 'cat .env' } }] } } },
    { kind: 'tool_result', native: { type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_env_bash', content: UNRECOGNIZED_ENV.slice(0, 2).join('\n') }] },
      toolUseResult: { stdout: UNRECOGNIZED_ENV.slice(0, 2).join('\n'), stderr: '', interrupted: false } } },
    { kind: 'tool_call', native: { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_env_read', name: 'Read', input: { file_path: '/repo/.env' } }] } } },
    { kind: 'tool_result', native: { type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_env_read', content: `     1\t${UNRECOGNIZED_ENV[2]}` }] } } },
    { kind: 'tool_call', native: { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_readme', name: 'Bash', input: { command: 'ls' } }] } } },
    { kind: 'tool_result', native: { type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_readme', content: 'README-LISTING-MARKER' }] } } },
  ]);
  const encoded = JSON.stringify(capsule);
  for (const line of UNRECOGNIZED_ENV) {
    assert.equal(encoded.includes(line.split('=')[1]!), false, `${line} stays local`);
    assert.equal(encoded.includes(line.split('=')[0]!), false, `${line} name stays local`);
  }
  assert.ok(encoded.includes('README-LISTING-MARKER'), 'an unrelated tool result is kept');
  assert.equal(capsule.redactionReceipt.excludedPaths, 4);
});

test('Codex tool output linked to an excluded-path call is omitted with the call', () => {
  const capsule = excludedPathCapsule('codex', [
    { kind: 'tool_call', native: { type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 'call_env',
      arguments: JSON.stringify({ command: ['bash', '-lc', 'cat .env.production'] }) } } },
    { kind: 'command', native: { type: 'event_msg', payload: { type: 'exec_command_output_delta', call_id: 'call_env',
      stream: 'stdout', chunk: UNRECOGNIZED_ENV[0] } } },
    { kind: 'tool_result', native: { type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_env',
      output: JSON.stringify({ output: UNRECOGNIZED_ENV.join('\n'), metadata: { exit_code: 0 } }) } } },
    { kind: 'tool_call', native: { type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 'call_ls',
      arguments: JSON.stringify({ command: ['bash', '-lc', 'ls'] }) } } },
    { kind: 'tool_result', native: { type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_ls',
      output: JSON.stringify({ output: 'README-LISTING-MARKER', metadata: { exit_code: 0 } }) } } },
  ]);
  const encoded = JSON.stringify(capsule);
  for (const line of UNRECOGNIZED_ENV) assert.equal(encoded.includes(line.split('=')[1]!), false, `${line} stays local`);
  assert.ok(encoded.includes('README-LISTING-MARKER'), 'an unrelated tool output is kept');
  assert.equal(capsule.redactionReceipt.excludedPaths, 3);
});

test('a tool result whose call is not among the records is omitted when paths are excluded', () => {
  const capsule = excludedPathCapsule('codex', [
    { kind: 'tool_result', native: { type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_elsewhere',
      output: UNRECOGNIZED_ENV[0] } } },
    { kind: 'tool_result', native: { type: 'tool_result', content: UNRECOGNIZED_ENV[1] } },
    { kind: 'agent_message', native: { type: 'response_item', payload: { type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: 'RESPONSE-MARKER' }] } } },
  ]);
  const encoded = JSON.stringify(capsule);
  assert.equal(encoded.includes(UNRECOGNIZED_ENV[0]!.split('=')[1]!), false);
  assert.equal(encoded.includes(UNRECOGNIZED_ENV[1]!.split('=')[1]!), false);
  assert.ok(encoded.includes('RESPONSE-MARKER'), 'an agent message is kept');
  assert.equal(capsule.redactionReceipt.excludedPaths, 0, 'an unqualified result is not reported as an excluded path');
  assert.ok(capsule.redactionReceipt.classes.includes('automatic_content_omission'));
  const reasons = capsule.events.map((event) => (event.payload.nativeProviderPayload as { omissionReason?: string } | undefined)?.omissionReason);
  assert.deepEqual(reasons, ['unqualified_tool_result', 'unqualified_tool_result', undefined]);
});

test('reads of a background job that read an excluded path are omitted with it', () => {
  const claude = excludedPathCapsule('claude', [
    { kind: 'tool_call', native: { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_bg', name: 'Bash', input: { command: 'cat .env', run_in_background: true } }] } } },
    { kind: 'tool_result', native: { type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_bg', content: 'Command running in background with ID: bash_7' }] },
      toolUseResult: { backgroundTaskId: 'bash_7' } } },
    { kind: 'tool_call', native: { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_poll', name: 'BashOutput', input: { bash_id: 'bash_7' } }] } } },
    { kind: 'tool_result', native: { type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_poll', content: UNRECOGNIZED_ENV[0] }] } } },
  ]);
  assert.equal(JSON.stringify(claude).includes(UNRECOGNIZED_ENV[0]!.split('=')[1]!), false, 'Claude background output stays local');
  assert.equal(claude.redactionReceipt.excludedPaths, 4);

  const codex = excludedPathCapsule('codex', [
    { kind: 'tool_call', native: { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'call_start',
      arguments: JSON.stringify({ cmd: 'cat .env' }) } } },
    { kind: 'tool_result', native: { type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_start',
      output: 'Process running with session ID 41' } } },
    { kind: 'tool_call', native: { type: 'response_item', payload: { type: 'function_call', name: 'write_stdin', call_id: 'call_poll',
      arguments: JSON.stringify({ session_id: 41, chars: '' }) } } },
    { kind: 'tool_result', native: { type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_poll',
      output: UNRECOGNIZED_ENV[1] } } },
  ]);
  assert.equal(JSON.stringify(codex).includes(UNRECOGNIZED_ENV[1]!.split('=')[1]!), false, 'Codex polled output stays local');
  assert.equal(codex.redactionReceipt.excludedPaths, 4);
});

test('reads of a background job started outside these records are omitted as unqualified', () => {
  const capsule = excludedPathCapsule('claude', [
    { kind: 'tool_call', native: { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_late_poll', name: 'BashOutput', input: { bash_id: 'bash_9' } }] } } },
    { kind: 'tool_result', native: { type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_late_poll', content: UNRECOGNIZED_ENV[0] }] } } },
    { kind: 'agent_message', native: { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'text', text: 'Checked session ID 41 and background with ID: bash_9 RESPONSE-MARKER' }] } } },
  ]);
  const encoded = JSON.stringify(capsule);
  assert.equal(encoded.includes(UNRECOGNIZED_ENV[0]!.split('=')[1]!), false, 'a read of an unseen job stays local');
  assert.ok(encoded.includes('RESPONSE-MARKER'), 'conversation that mentions a job is not linked to it');
  assert.equal(capsule.redactionReceipt.excludedPaths, 0);

  const codex = excludedPathCapsule('codex', [
    { kind: 'tool_call', native: { type: 'response_item', payload: { type: 'function_call', name: 'write_stdin', call_id: 'call_late',
      arguments: JSON.stringify({ session_id: 77, chars: '' }) } } },
    { kind: 'tool_result', native: { type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_late',
      output: UNRECOGNIZED_ENV[1] } } },
  ]);
  assert.equal(JSON.stringify(codex).includes(UNRECOGNIZED_ENV[1]!.split('=')[1]!), false, 'a poll of an unseen session stays local');
});

test('a job read whose result repeats its handle does not count as the job starting', () => {
  const capsule = excludedPathCapsule('claude', [
    { kind: 'tool_call', native: { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_task_output', name: 'TaskOutput', input: { task_id: 'bash_3' } }] } } },
    { kind: 'tool_result', native: { type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_task_output', content: UNRECOGNIZED_ENV[0] }] },
      toolUseResult: { shellId: 'bash_3', task: { task_id: 'bash_3' } } } },
    { kind: 'tool_call', native: { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_task_update', name: 'TaskUpdate', input: { taskId: '1', status: 'completed' } }] } } },
    { kind: 'tool_result', native: { type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_task_update', content: 'TASK-LIST-MARKER' }] } } },
  ]);
  const encoded = JSON.stringify(capsule);
  assert.equal(encoded.includes(UNRECOGNIZED_ENV[0]!.split('=')[1]!), false, 'the read of a job started elsewhere stays local');
  assert.ok(encoded.includes('TASK-LIST-MARKER'), 'task-list calls are not job reads');
});

test('a command typed into a Codex interactive shell is checked against excluded paths', () => {
  const capsule = excludedPathCapsule('codex', [
    { kind: 'tool_call', native: { type: 'response_item', payload: { type: 'function_call', name: 'exec_command', call_id: 'call_shell',
      arguments: JSON.stringify({ cmd: 'bash' }) } } },
    { kind: 'tool_result', native: { type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_shell',
      output: 'Process running with session ID 5' } } },
    { kind: 'tool_call', native: { type: 'response_item', payload: { type: 'function_call', name: 'write_stdin', call_id: 'call_type',
      arguments: JSON.stringify({ session_id: 5, chars: 'cat .env\n' }) } } },
    { kind: 'tool_result', native: { type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_type',
      output: UNRECOGNIZED_ENV[2] } } },
  ]);
  assert.equal(JSON.stringify(capsule).includes(UNRECOGNIZED_ENV[2]!.split('=')[1]!), false, 'typed command output stays local');
  assert.equal(capsule.redactionReceipt.excludedPaths, 4, 'the whole shell session is omitted');
});

test('tool results linked by id, OpenAI-style tool calls and self-describing results are qualified', () => {
  const capsule = excludedPathCapsule('codex', [
    { kind: 'tool_call', native: { type: 'tool_call', id: 'command-1', command: 'ls' } },
    { kind: 'tool_result', native: { type: 'tool_result', id: 'command-1', aggregatedOutput: 'NAMED-SESSION-OUTPUT-MARKER' } },
    { kind: 'agent_message', native: { role: 'assistant', tool_calls: [
      { id: 'call_hermes', type: 'function', function: { name: 'terminal', arguments: '{"command":"ls"}' } }] } },
    { kind: 'tool_result', native: { role: 'tool', tool_call_id: 'call_hermes', content: 'HERMES-OUTPUT-MARKER' } },
    { kind: 'tool_result', native: { type: 'tool_result', command: 'git status', aggregatedOutput: 'SELF-DESCRIBING-MARKER' } },
  ]);
  const encoded = JSON.stringify(capsule);
  for (const marker of ['NAMED-SESSION-OUTPUT-MARKER', 'HERMES-OUTPUT-MARKER', 'SELF-DESCRIBING-MARKER']) {
    assert.ok(encoded.includes(marker), `${marker} is kept`);
  }
  assert.equal(capsule.redactionReceipt.excludedPaths, 0);
});

test('values read from an excluded path are redacted where an agent or a summary repeats them', () => {
  const [route, partition, lane] = UNRECOGNIZED_ENV.map((line) => line.split('=')[1]!) as [string, string, string];
  const claude = excludedPathCapsule('claude', [
    { kind: 'tool_call', native: { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_env', name: 'Bash', input: { command: 'cat .env' } }] } } },
    { kind: 'tool_result', native: { type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_env', content: UNRECOGNIZED_ENV.join('\n') }] } } },
    { kind: 'agent_message', native: { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'text', text: `The route is ${route}, the partition is "${partition}". RESPONSE-MARKER deployment notes.` }] } } },
  ]);
  const claudeText = JSON.stringify(claude);
  for (const value of [route, partition]) assert.equal(claudeText.includes(value), false, `${value} is not repeated in the capsule`);
  assert.ok(claudeText.includes('RESPONSE-MARKER deployment notes'), 'the rest of the message is kept');
  assert.ok(claude.redactionReceipt.classes.includes('configured_excluded_path'));

  const codex = excludedPathCapsule('codex', [
    { kind: 'tool_call', native: { type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 'call_env',
      arguments: JSON.stringify({ command: ['bash', '-lc', 'cat .env'] }) } } },
    { kind: 'tool_result', native: { type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_env',
      output: UNRECOGNIZED_ENV.join('\n') } } },
    { kind: 'agent_message', native: { type: 'response_item', payload: { type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: `Using ORBIT_LANE=${lane} for the next step. RESPONSE-MARKER` }] } } },
    { kind: 'metadata', native: { type: 'compacted', payload: { message: `Summary so far: route ${route}; SUMMARY-MARKER` } } },
  ]);
  const codexText = JSON.stringify(codex);
  for (const value of [route, lane]) assert.equal(codexText.includes(value), false, `${value} is not repeated in the capsule`);
  assert.ok(codexText.includes('RESPONSE-MARKER') && codexText.includes('SUMMARY-MARKER'));
});

test('values read in an earlier capsule of a session are redacted in a later one', () => {
  const [route] = UNRECOGNIZED_ENV.map((line) => line.split('=')[1]!) as [string, string, string];
  const reading = [
    { kind: 'tool_call', native: { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_env', name: 'Read', input: { file_path: '/repo/.env' } }] } } },
    { kind: 'tool_result', native: { type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_env', content: UNRECOGNIZED_ENV.join('\n') }] } } },
  ];
  const echo = [{ kind: 'agent_message', native: { type: 'assistant', message: { role: 'assistant', content: [
    { type: 'text', text: `Earlier I saw ${route}.` }] } } }];
  const policy = customerAuthorizedPolicy(['**/.env', '**/.env.*']);
  const later = (digests?: string[]) => JSON.stringify(buildTrajectoryCapsule({
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test', policy,
    rawContentId: `sha256:${'6'.repeat(64)}`, rawBytes: 1_000, excludedValueDigests: digests,
    session: {
      provider: 'claude', sessionId: 'later_segment', sourcePath: '/private/session.jsonl', workspace: '/repo',
      coverage: 'observed', startedAt: '2026-12-13T02:00:00.000Z', endedAt: '2026-12-13T02:00:09.000Z',
      records: echo.map((record, index) => ({ ...record, sourcePath: '/private/session.jsonl', line: index + 10,
        workspace: '/repo', timestamp: '2026-12-13T02:00:05.000Z' })),
    },
  }));
  const digests = excludedValueDigests(reading, ['**/.env', '**/.env.*'], 'workspace_test');
  assert.ok(digests.length > 0 && digests.every((digest) => /^[a-f0-9]{64}$/.test(digest)), 'digests, never values');
  assert.equal(JSON.stringify(digests).includes(route), false);
  assert.ok(later().includes(route), 'without the earlier digests the later capsule cannot know');
  assert.equal(later(digests).includes(route), false, 'with them the repeated value is redacted');
});

test('a shell glob with a backwards bracket range does not throw, and cannot hide an excluded path', () => {
  const matcher = excludePathMatcher(['**/.env', '**/.env.*']);
  assert.equal(matcher.glob('rows[n-5:n+5]'), false, 'a slice expression names no excluded file');
  assert.equal(matcher.glob('.e[z-an]v'), true, 'the unreadable bracket stands for any one character');
});

test('a bracket a shell could read differently still counts as naming an excluded path', () => {
  const matcher = excludePathMatcher(['**/.env', '**/.env.*']);
  for (const glob of ['.e[z-a[:alpha:]]v', '.e[z-a\\]n]v', '.en[[:alpha:]]', '.e[]n]v', '.e[!]a]v']) {
    assert.equal(matcher.glob(glob), true, `${glob} can name .env`);
  }
});

test('quotes, variables and brace patterns still count as naming an excluded path', () => {
  const matcher = excludePathMatcher(['**/.env', '**/.env.*']);
  for (const glob of ['.e["z-a]"n]v', ".e['z-a]'n]v", ".e[z-a$']'n]v", '.e["]"n]v', '.e{[n],x}v', '.e{m..o}v', '{.e*,x}']) {
    assert.equal(matcher.glob(glob), true, `${glob} can name .env`);
  }
  assert.equal(excludePathMatcher(['**/*.key']).glob('{*.key,*.pem}'), true, 'a brace of wildcards can name a key file');
  for (const glob of ['*.{js,ts}', '{*.js,*.ts}', '{}']) assert.equal(matcher.glob(glob), false, `${glob} names no .env file`);
});

test('a brace with an empty or quoted choice before a dot still counts as naming an excluded path', () => {
  const matcher = excludePathMatcher(['**/.env', '**/.env.*']);
  for (const glob of ['{,"x"}.e?v', '{"",x}.e*', "{'',x}.e*"]) {
    assert.equal(matcher.glob(glob), true, `${glob} can name .env`);
  }
});

test('a glob that names an excluded file other than the first one the pattern suggests still counts', () => {
  assert.equal(excludePathMatcher(['**/*.key']).glob('server.ke?'), true, 'server.ke? can name server.key');
  assert.equal(excludePathMatcher(['**/.env', '**/.env.*']).glob('.e?v.local'), true, '.e?v.local can name .env.local');
  assert.equal(excludePathMatcher(['**/*.key']).glob('server.kez?'), false, 'server.kez? names no key file');
});

test('quotes and variables inside a word, and braces holding a slash or another brace, still count as naming an excluded path', () => {
  const matcher = excludePathMatcher(['**/.env', '**/.env.*']);
  for (const glob of ['.""e*', "'.'e*", '${X}.e*', '$X.e*', '.e\\n?', '{a/b,.e*}', '{a{b,c},.e*}', '{x,a"}",.e*}', 'config/{a,.e*}']) {
    assert.equal(matcher.glob(glob), true, `${glob} can name .env`);
  }
  for (const glob of ['$X', '${HOME}/*', '{a/b,c}.md', '{x,"}"}.md']) assert.equal(matcher.glob(glob), false, `${glob} names no .env file`);
});

test('a command substitution inside double quotes, or a quote inside a word, still counts as reading an excluded path', () => {
  const commandCapsule = (command: string) => excludedPathCapsule('claude', [
    { kind: 'tool_call', native: { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_cmd', name: 'Bash', input: { command } }] } } },
    { kind: 'tool_result', native: { type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_cmd', content: 'COMMAND-OUTPUT-MARKER' }] } } },
  ]).redactionReceipt.excludedPaths;
  for (const command of ['echo "$(cat .env)"', 'X="$(cat .e*)"', "cat .e''nv", 'echo "`cat .env`"', 'cat ".e"nv']) {
    assert.equal(commandCapsule(command), 2, command);
  }
  for (const command of ['echo "$(date)"', "echo '$(cat .env)'", "echo 'cat .env'"]) assert.equal(commandCapsule(command), 0, command);
  for (const command of [`bash -c "cat '.env'"`, `echo "$(cat '.env')"`, `sh -c 'cat ".env"'`, 'bash -c "cat \\".env\\""',
    'cat .env|grep KEY', 'export $(<.env)', 'cat .env>/tmp/out', 'cat .e$()nv', "cat $'\\x2eenv'", 'cat .e\\\nnv',
    "bash <<'EOF'\ncat .env\nEOF"]) assert.equal(commandCapsule(command), 2, command);
  assert.equal(commandCapsule(`git commit -m "$(cat <<'EOF'\nIgnore *.key and .env.* files\nEOF\n)"`), 0,
    'a heredoc given to a command other than a shell is data');
  for (const command of ["cd /repo && bash <<'EOF'\ncat .e*\nEOF", "cat <<'EOF' | sh\nhead config/.env*\nEOF",
    `sh -c "$(cat <<'EOF'\ncat .e*\nEOF\n)"`, '# usage: x <<END\ncat .e*', "cat > /tmp/r.sh <<'EOF'\nhead -c 300 .e*\nEOF\nbash /tmp/r.sh",
    "gh codespace ssh <<'EOF'\ncat .e*\nEOF", 'git log --grep "<<EOF"\ncat .e*', `git commit -m "$(cat <<'EOF'\nx\nEOF\ncat .env\nEOF\n)"`,
    '. "${ENV_FILE:-.env}"', 'cat ${F:-.e*}', 'cat {x=,.e*}', "cat $'config\\x2f.env'",
    "# Let's check the env files\nhead -n 3 .env* | grep -v '^#'", "cat > notes.md <<'EOF'\nDon't commit secrets\nEOF\ncat .e* | awk '{print $1}'",
    `sh -c "cat .e*"' | head'`, `bash <<'EOF'\ncat ".e"nv\nEOF`, 'git commit -m "Fix crash\n#42" && cat .e*\necho "done"',
    "od -c $'\\x2eenv'", "cd /repo  # it's the repo\ncat .e*\necho 'done'", "printf $'it\\'s'\ncat .e*\necho 'x'",
    "cat `true #'` \".e\"nv", "cat ${x:- #\\'} \".e\"nv", "v=`date\n` # it's\ncat .e*\necho 'x'",
    "v=`date # it's`\ncat > n.md <<'EOF'\nDon't commit\nEOF\ncat .e*\necho 'x'",
    "x=`git rev-parse\n--show-toplevel` && cat > n.md <<'EOF'\nDon't commit\nEOF\ncat .e*\necho 'x'",
    "git commit -m \"a\nb\" && cat > f <<'EOF'\nDon't\nEOF\ncat .e*\necho 'x'",
    "echo \"it's\" && cat > f <<'EOF'\nDon't\nEOF\ncat .e*\necho 'x'",
    "git log --grep \"<<EOF\" && cat > f <<'EOF'\nDon't\nEOF\ncat .e*\necho 'x'", "ls;# the \"don't\" case, see 'notes\ncat .e*\necho 'x'"]) {
    assert.equal(commandCapsule(command), 2, command);
  }
  assert.equal(commandCapsule(`git commit -m "$(cat <<'EOF'\nDon't upload .env.* files\nEOF\n)"`), 0,
    'an apostrophe in a commit message heredoc is text');
});

test('a leading wildcard never names a dot file, even when it matches nothing', () => {
  const matcher = excludePathMatcher(['**/.env', '**/.env.*']);
  for (const glob of ['config/*.env', '*.env.local', '?.env']) assert.equal(matcher.glob(glob), false, glob);
});

test('a variable inside a word stands only where the excluded pattern has a star', () => {
  const matcher = excludePathMatcher(['**/.env', '**/.env.*', '**/*.key', '**/*.pem']);
  for (const glob of ['"$f.bak"', '"$name.json"', '"${f%.md}.html"', '"v$MAJOR.$MINOR"']) assert.equal(matcher.glob(glob), false, glob);
  assert.equal(excludePathMatcher(['*@*.*']).glob('"$USER@$HOST"'), false);
  assert.equal(matcher.glob('"$DIR"/.e*'), true);
});

test('an excluded path counts when a glob reaches it from any segment, through a Windows path or a long brace', () => {
  assert.equal(excludePathMatcher(['config/secrets.json']).glob('/repo/config/secret*'), true);
  assert.equal(excludePathMatcher(['**/private/**']).glob('src/priv*/notes.txt'), true);
  assert.equal(excludePathMatcher(['config/*/credentials.json']).glob('config/prod/cred*'), true);
  const matcher = excludePathMatcher(['**/.env', '**/.env.*']);
  assert.equal(matcher.glob('.\\.env*'), true, 'a Windows path');
  const choices = Array.from({ length: 70 }, (_, index) => `a${index}`);
  assert.equal(matcher.glob(`{${[...choices, '.e?v'].join(',')}}`), true, 'a brace with many choices');
  assert.equal(matcher.glob(`{${choices.join(',')}}{x,y}`), false, 'many choices that name no .env file');
  assert.equal(matcher.glob(`[${'{"i":0,"n":"a"},'.repeat(5000)}]`), false, 'one-line JSON is no glob of an excluded file');
});

test('a shell glob that could name an excluded path counts as reading it', () => {
  const capsule = excludedPathCapsule('claude', [
    { kind: 'tool_call', native: { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_glob', name: 'Bash', input: { command: 'cat .e*' } }] } } },
    { kind: 'tool_result', native: { type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_glob', content: UNRECOGNIZED_ENV[0] }] } } },
    { kind: 'tool_call', native: { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_md', name: 'Bash', input: { command: 'ls *.md docs/*' } }] } } },
    { kind: 'tool_result', native: { type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_md', content: 'README-LISTING-MARKER' }] } } },
    { kind: 'agent_message', native: { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'text', text: '* a bullet about *.env.* handling MESSAGE-MARKER' }] } } },
  ]);
  const encoded = JSON.stringify(capsule);
  assert.equal(encoded.includes(UNRECOGNIZED_ENV[0]!.split('=')[1]!), false, 'the globbed read stays local');
  assert.ok(encoded.includes('README-LISTING-MARKER'), 'a glob that cannot name an excluded path is kept');
  assert.ok(encoded.includes('MESSAGE-MARKER'), 'globs in conversation are not commands');
  assert.equal(capsule.redactionReceipt.excludedPaths, 2);
  const defaults = ['.env', '.env.*', '.git/**', 'node_modules/**', 'dist/**', 'build/**', '**/*.pem', '**/*.key'];
  const matcher = excludePathMatcher([...defaults, '**/.env', 'private/**']);
  for (const glob of ['.e*', 'config/.env*', '.*', '.[e]nv', '.{env,x}', 'private/*', 'priv*/notes.txt', 'node_modules/*',
    'certs/*.pem', '*.key']) assert.equal(matcher.glob(glob), true, glob);
  for (const glob of ['*', '*.md', 'src/*.ts', 'e*', 'docs/*', 'src/*', '*/*.ts', 'b*', 'd*', 'n*']) {
    assert.equal(matcher.glob(glob), false, glob);
  }
  const commandCapsule = (command: string) => excludedPathCapsule('claude', [
    { kind: 'tool_call', native: { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_cmd', name: 'Bash', input: { command } }] } } },
    { kind: 'tool_result', native: { type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_cmd', content: 'COMMAND-OUTPUT-MARKER' }] } } },
  ]).redactionReceipt.excludedPaths;
  assert.equal(commandCapsule("sed 's/.*//' notes.txt"), 0, 'a quoted pattern is not a glob');
  assert.equal(commandCapsule('grep --include=*.ts -r todo src'), 0, 'an option value is not a glob');
  assert.equal(commandCapsule('cat config/.e?v'), 2, 'an unquoted glob that can name .env is a read');
  assert.equal(excludedPathCapsule('claude', [
    { kind: 'tool_call', native: { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_grep', name: 'Grep', input: { pattern: 'ROUTE', glob: '.e*', output_mode: 'content' } }] } } },
  ]).redactionReceipt.excludedPaths, 1, 'a file glob given to a search tool counts');
});

test('values inside JSON-encoded text are found, and ordinary words and tool metadata are not redacted', () => {
  const capsule = excludedPathCapsule('codex', [
    { kind: 'tool_call', native: { type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 'call_env',
      arguments: JSON.stringify({ command: ['bash', '-lc', 'cat .env'], timeout_ms: 10_000 }) } } },
    { kind: 'tool_result', native: { type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_env',
      output: JSON.stringify({ output: 'ROUTE_HINT=route-v1-alpha\nPARTITION_ID=part-v2-beta\nNODE_ENV=production\n',
        metadata: { exit_code: 0, duration_seconds: 0.1 } }) } } },
    { kind: 'tool_call', native: { type: 'response_item', payload: { type: 'function_call', name: 'shell', call_id: 'call_curl',
      arguments: JSON.stringify({ command: ['bash', '-lc', 'curl -H "X-Route: route-v1-alpha" https://example.invalid'], timeout_ms: 10_000 }) } } },
    { kind: 'tool_result', native: { type: 'response_item', payload: { type: 'function_call_output', call_id: 'call_curl',
      output: JSON.stringify({ output: 'Original token count: 1234\nDatabase migration production ready\n', metadata: { exit_code: 0 } }) } } },
  ]);
  const encoded = JSON.stringify(capsule);
  assert.equal(encoded.includes('route-v1-alpha'), false, 'a value repeated inside escaped JSON is redacted');
  for (const kept of ['Original token count', 'Database migration production ready', 'timeout_ms', 'exit_code']) {
    assert.ok(encoded.includes(kept), `${kept} is kept`);
  }
});

test('values with separators, padding, JSON keys or only letters are redacted where repeated', () => {
  const values = ['Xk9>mP2(vL8q', 'c2VjcmV0VmFsdWU9PQ==', 'hunter2hunt', 'correcthorsebatterystaple'];
  const capsule = excludedPathCapsule('claude', [
    { kind: 'tool_call', native: { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_env', name: 'Read', input: { file_path: '/repo/.env' } }] } } },
    { kind: 'tool_result', native: { type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_env',
        content: `DB_PASSWORD=${values[0]}\nTOKEN=${values[1]}\nPASSPHRASE=${values[3]}\n` }] },
      toolUseResult: { file: { content: JSON.stringify({ password: values[2] }) } } } },
    { kind: 'agent_message', native: { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'text', text: `Login with ${values[0]}, token ${values[1]}; config {"password": "${values[2]}"}; phrase ${values[3]}. KEPT-MARKER` }] } } },
  ]);
  const encoded = JSON.stringify(capsule);
  for (const value of values) assert.equal(encoded.includes(value), false, `${value} is redacted`);
  assert.ok(encoded.includes('KEPT-MARKER'));
});

test('quoted globs given to search tools and shell scripts count as reads; other quoted globs do not', () => {
  const commandCapsule = (command: string) => excludedPathCapsule('claude', [
    { kind: 'tool_call', native: { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_cmd', name: 'Bash', input: { command } }] } } },
    { kind: 'tool_result', native: { type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_cmd', content: 'COMMAND-OUTPUT-MARKER' }] } } },
  ]).redactionReceipt.excludedPaths;
  for (const command of ["find . -name '.env*' -exec cat {} +", "rg KEY -g '.env*'", 'rg KEY --glob=".e*"', "bash -c 'cat .e*'",
    'sh -lc "head -n 5 config/.env*"']) assert.equal(commandCapsule(command), 2, command);
  for (const command of ["grep --include='*.md' -r todo docs", "echo '.e*'", "find . -name '*.ts'"]) {
    assert.equal(commandCapsule(command), 0, command);
  }
});

// Each list is checked whole, so a failure names every command that is missed, not only the first.
const linkedCommandCapsule = (command: string) => excludedPathCapsule('claude', [
  { kind: 'tool_call', native: { type: 'assistant', message: { role: 'assistant', content: [
    { type: 'tool_use', id: 'toolu_cmd', name: 'Bash', input: { command } }] } } },
  { kind: 'tool_result', native: { type: 'user', message: { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'toolu_cmd', content: 'COMMAND-OUTPUT-MARKER' }] } } },
]).redactionReceipt.excludedPaths;
const miscounted = (commands: string[], expected: number) => commands.filter((command) => linkedCommandCapsule(command) !== expected);

test('a script given to a shell other than as a quoted word after -c counts as reading an excluded path', () => {
  assert.deepEqual(miscounted(['powershell -Command "Get-Content .env"', "pwsh -Command 'Get-Content .env'",
    'cmd.exe /C "type .env"', "bash <<< 'cat .env'", "echo 'cat .env' | sh", "printf 'cat .env' | bash",
    "bash -ce 'cat .env'", "bash -c -- 'cat .env'"], 2), []);
  assert.deepEqual(miscounted(['powershell -Command "Get-Date"', 'cmd.exe /C "dir"', "bash <<< 'ls'", "echo 'ls' | sh",
    "bash -ce 'ls'", "echo 'cat .env'"], 0), [], 'scripts that name no excluded file, and text that is not run');
});

test('a command substitution behind an escaped backtick, or a glob held in a variable, counts as reading an excluded path', () => {
  assert.deepEqual(miscounted(['echo `cat \\`printf .env\\``', 'F=.e*; cat $F'], 2), []);
  assert.deepEqual(miscounted(['echo `date \\`printf x\\``', 'F=*.md; cat $F'], 0), []);
});

test('a leading wildcard in a file glob given to find, rg or grep can name a dot file', () => {
  // Unlike a shell, these tools let a leading `*` match a leading dot.
  assert.deepEqual(miscounted(["find . -name '*env*'", "rg --glob '*env' KEY", "rg -g '*.env*' KEY",
    "grep -r --include='*env' KEY .", "find . -name '.e*'"], 2), []);
  // A shell glob keeps the shell's rule, and tool globs that cannot name an excluded file stay out.
  assert.deepEqual(miscounted(["find . -name '*.ts'", "rg -g '*.md' KEY", "grep -r --include='*.md' KEY .",
    'ls *env', 'cat *.env*'], 0), []);
  assert.equal(excludedPathCapsule('claude', [
    { kind: 'tool_call', native: { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_grep', name: 'Grep', input: { pattern: 'KEY', glob: '*env', output_mode: 'content' } }] } } },
  ]).redactionReceipt.excludedPaths, 1, 'the search tool glob follows the same rule');
});

test('a script for PowerShell, cmd or an interpreter, behind a wrapper command, or held in a variable counts as reading an excluded path', () => {
  const encoded = Buffer.from('Get-Content .env', 'utf16le').toString('base64');
  assert.deepEqual(miscounted([
    // PowerShell and cmd wildcards match dot files, and their scripts may follow the flag without a space or in braces.
    'powershell -Command "Get-Content *.env*"', 'cmd /c "type *env"', 'powershell -Command Get-Content *env',
    'C:\\Windows\\System32\\cmd.exe /c "type .env"', 'cmd /c"type .env"', 'powershell -Command "& {Get-Content .env}"',
    `powershell -EncodedCommand ${encoded}`, `pwsh -enc ${encoded}`,
    // A shell reached through env, sudo or timeout, or given options after its script flag.
    "env bash -ce 'cat .env'", "sudo sh -ce 'cat .env'", 'timeout 60 pwsh -Command "Get-Content .env"',
    "echo 'cat .env' | sudo sh", "bash -c -x 'cat .env'",
    // Interpreter one-liners.
    `node -e "require('fs').readFileSync('.env')"`, `ruby -e 'File.read(".env")'`, `perl -e 'open F, ".env"'`, `php -r 'readfile(".env");'`,
    // A glob set by a declaration builtin, and a script held in a variable.
    'export F=.e*; cat $F', "CMD='cat .env'; eval $CMD", `CMD='cat .env'; bash -c "$CMD"`,
    // A script nested past the reading limit counts.
    'echo $(echo $(echo $(echo $(echo $(cat .env)))))',
  ], 2), []);
  assert.deepEqual(miscounted(['powershell -Command "Get-ChildItem *.ts"', 'cmd /c "dir *.md"', "sudo sh -ce 'ls'",
    'node -e "console.log(1)"', 'export F=*.md; cat $F', "CMD='ls'; eval $CMD", 'grep --include=*.ts -r todo src'], 0), []);
});

test('a quoted name in an interpreter script, a remote or Windows command, or a script piped to an interpreter counts as reading an excluded path', () => {
  assert.deepEqual(miscounted([
    `node -e "console.log(require('fs').readFileSync('.env','utf8'))"`, `python3 -c "print(open('.env', 'r').read())"`,
    `node -e "require('dotenv').config({path:'.env'})"`, `node --eval="require('fs').readFileSync('.env')"`,
    'cmd //c "type .env"', 'cmd.exe //C "type .env"', 'powershell "Get-Content .env"', 'powershell -NoProfile "Get-Content .env"',
    "ssh host 'cd /srv/app && cat .env'", "gcloud compute ssh vm --command='cat .env'",
    `echo "require('fs').readFileSync('.env')" | node`, "bash -c -o pipefail 'cat .env'",
  ], 2), []);
  assert.deepEqual(miscounted(["ssh host 'ls'", 'powershell "Get-Date"', 'cmd //c "dir"', "bash -c -o pipefail 'ls'",
    "rg -g '*.ts' KEY", 'node -e "console.log(\'utf8\')"'], 0), []);
});

test('a tool glob of any extension can name an excluded extension, and a dot reached through a wildcard names nothing', () => {
  assert.equal(excludePathMatcher(['**/*.key']).glob('*.*', true), true);
  assert.equal(excludePathMatcher(['**/.env.*']).glob('*.ts', true), false);
});

test('a script expanded from variables stays bounded and counts as reading an excluded path once too long', () => {
  const command = `A=${'x'.repeat(40000)}; eval ${'$A'.repeat(20000)}`;
  const started = Date.now();
  assert.equal(linkedCommandCapsule(command), 2);
  assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
});

test('interpreter flag clusters, PowerShell options with values, ssh commands, stdin scripts and multi-name variables count as reading an excluded path', () => {
  assert.deepEqual(miscounted([
    `node -pe "require('fs').readFileSync('.env','utf8')"`, `perl -le 'open F,".env"; print <F>'`,
    `npx tsx -e "require('fs').readFileSync('.env')"`, `ts-node -e "require('fs').readFileSync('.env')"`,
    'powershell -NoProfile -ExecutionPolicy Bypass "Get-Content .env"', 'powershell -WindowStyle Hidden "Get-Content .env"',
    "ssh host grep -r --include '*env' KEY .", "printf 'cat .env\\n' | bash", `python3 <<< "print(open('.env').read())"`,
    "F='.env .env.local'; cat $F",
  ], 2), []);
  assert.deepEqual(miscounted(['powershell -ExecutionPolicy Bypass "Get-Date"', "ssh host grep -r --include '*.ts' KEY .",
    "printf 'ls\\n' | bash", "F='a.ts b.ts'; cat $F"], 0), []);
});

test('the work for one command stays bounded however its variables and quotes repeat', { timeout: 30000 }, () => {
  for (const [command, expected] of [
    [`A=${'x'.repeat(30000)}; cat${' $A'.repeat(30000)}`, 2],
    [`A=${'x'.repeat(30000)};${' eval $A;'.repeat(5000)}`, 2],
    [`bash -c '"${'\\"'.repeat(100000)}'`, undefined],
  ] as const) {
    const started = Date.now();
    const counted = linkedCommandCapsule(command);
    if (expected !== undefined) assert.equal(counted, expected);
    assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
  }
});

test('an ssh command that names its own host, a clustered -o and the PowerShell tool count as reading an excluded path', () => {
  assert.deepEqual(miscounted(["gh codespace ssh -c cs -- 'cat .env'", "minikube ssh 'cat /app/.env'",
    "bash -ceo pipefail 'cat .env'", "bash -co pipefail 'cat .env'"], 2), []);
  assert.deepEqual(miscounted(["gh codespace ssh -- 'ls'", "bash -ceo pipefail 'ls'"], 0), []);
  const powershellTool = (command: string) => excludedPathCapsule('claude', [
    { kind: 'tool_call', native: { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_ps', name: 'PowerShell', input: { command } }] } } },
  ]).redactionReceipt.excludedPaths;
  // The PowerShell tool's wildcards match a leading dot.
  assert.equal(powershellTool('Get-Content *.env*'), 1);
  assert.equal(powershellTool('Select-String -Path *env* -Pattern KEY'), 1);
  assert.equal(powershellTool('Get-ChildItem *.ts'), 0);
});

test('an ssh remote command keeps its own command line, and a PowerShell tool block next to a glob counts', () => {
  assert.deepEqual(miscounted(["ssh host 'F=.env; cat $F'", "ssh host 'export F=.env; cat $F'",
    `ssh host 'echo "cat .env" | bash'`, `ssh host 'S="cat .env"; $S'`], 2), []);
  assert.equal(referencesExcludedPath({ type: 'tool_use', name: 'PowerShell', input: { command: '1..2 | % {Get-Content .env*}' } },
    ['**/.env']), true);
});

test('a quoted wildcard in a PowerShell tool command counts, since PowerShell expands it', () => {
  const powershellTool = (command: string) => referencesExcludedPath({ type: 'tool_use', name: 'PowerShell', input: { command } },
    ['**/.env', '**/.env.*']);
  assert.deepEqual(['Get-Content ".env*"', "Select-String -Path '*.env*' -Pattern KEY", '$f = ".env*"; Get-Content $f']
    .filter((command) => !powershellTool(command)), []);
  assert.equal(powershellTool('Get-ChildItem "*.ts"'), false);
});

test('in PowerShell a backslash before a quote does not escape it, so a quoted path ending in one hides nothing after it', () => {
  const powershellTool = (command: string) => referencesExcludedPath({ type: 'tool_use', name: 'PowerShell', input: { command } },
    ['**/.env', '**/.env.*']);
  assert.deepEqual(['Set-Location "C:\\dev\\app\\"; Get-Content ".env*"',
    'Get-ChildItem -Path "C:\\dev\\app\\" -Filter ".env*" -Force | Get-Content'].filter((command) => !powershellTool(command)), []);
  assert.deepEqual(miscounted(['powershell -Command "Set-Location \'C:\\dev\\app\\\'; Get-Content \\".env*\\""'], 2), []);
});

test('a PowerShell script piped from echo or printf reads quotes as PowerShell does', () => {
  assert.deepEqual(miscounted([`echo 'Set-Location "C:\\dev\\app\\"; Get-Content ".env*"' | powershell -Command -`,
    `printf 'Set-Location "C:\\dev\\app\\"; Get-Content ".env*"' | pwsh -`], 2), []);
});

test('PowerShell double-dash flags and a script piped into cmd count as reading an excluded path', () => {
  assert.deepEqual(miscounted([`pwsh --command 'Set-Location "C:\\dev\\app\\"; Get-Content ".env*"'`, "pwsh --command 'Get-Content *.env'",
    "pwsh --Command 'Get-Content .env'", "pwsh -NoProfile --c 'Get-Content .env'",
    `echo 'type ".env"' | cmd`, 'echo type .env | cmd.exe'], 2), []);
  assert.deepEqual(miscounted(["pwsh --command 'Get-Date'", "echo 'dir' | cmd"], 0), []);
});

test('pwsh -CommandWithArgs and the double-dash switch, value and encoded forms count as reading an excluded path', () => {
  const encoded = Buffer.from('Get-Content .env', 'utf16le').toString('base64');
  assert.deepEqual(miscounted(["pwsh -CommandWithArgs 'Get-Content .env'", "pwsh -cwa 'Get-Content $args[0]' .env*",
    "pwsh --nop 'Get-Content .env'", "pwsh --ep Bypass 'Get-Content .env'", `pwsh --encodedcommand ${encoded}`], 2), []);
});

test('a value next to brackets or inside a URL is redacted, and metadata of an omitted read is not a value', () => {
  const value = 'Xk9>mP2(vL8q';
  const capsule = excludedPathCapsule('claude', [
    { kind: 'tool_call', native: { type: 'assistant', message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_env', name: 'Read', input: { file_path: '/repo/.env' } }] } } },
    { kind: 'tool_result', native: { type: 'user', message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'toolu_env', content: `DB_PASSWORD=${value}` }] },
      toolUseResult: { label: 'metadata-label-v2-long', file: { content: `DB_PASSWORD=${value}` } } } },
    { kind: 'agent_message', native: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text',
      text: `the password (${value}), postgres://user:${value}@db.invalid/app and https://x.invalid/?p=${value}&x=1 metadata-label-v2-long` }] } } },
    { kind: 'agent_message', native: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text',
      text: `postgres://app:${value}@localhost:5432/app?a=${value}&b=${value} PORT-MARKER` }] } } },
    { kind: 'agent_message', native: { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text',
      text: `dsn app:${value}@db-host:5432/app DSN-MARKER` }] } } },
  ]);
  const encoded = JSON.stringify(capsule);
  assert.equal(encoded.includes(value), false);
  assert.ok(encoded.includes('metadata-label-v2-long'), 'metadata of the omitted read is not redacted elsewhere');
  assert.ok(encoded.includes('PORT-MARKER'), 'the rest of the message is kept');
  assert.ok(encoded.includes('@db-host:5432/app DSN-MARKER'), 'around a value between URL separators, the rest is kept');
});
