import assert from 'node:assert/strict';
import test from 'node:test';
import type { OrganizationPolicy } from '@dharma-ai-labs/agent-fabric-policy';
import * as reduction from './index.js';

// The automatic redaction classes HQ's trajectory validator accepts. A capsule that reports any
// other class is rejected with a definitive invalid_trajectory_capsule, so the reducer must never
// report one. Change this list only together with the HQ validator.
const HQ_AUTOMATIC_REDACTION_CLASSES: ReadonlySet<string> = new Set([
  'automatic_content_omission', 'local_path', 'invalid_unicode_nul', 'private_key', 'github_token', 'openai_key',
  'aws_access_key', 'jwt', 'connection_string', 'authorization', 'sensitive_field', 'customer_authorized_content',
  'configured_excluded_path', 'maximum_redaction_depth',
]);

// One synthetic hit for each secret pattern, assembled at run time so no literal looks like a real credential.
const SECRET_SAMPLES = [
  `-----BEGIN ${'PRIVATE'} KEY-----\nsynthetic\n-----END ${'PRIVATE'} KEY-----`,
  `${'gh'}p_${'S'.repeat(24)}`,
  `${'sk'}-${'S'.repeat(24)}`,
  `${'AK'}IASYNTHETIC0000000`,
  `${'ey'}JsyntheticA.syntheticB.syntheticC`,
  `${'postgres'}://synthetic@db.invalid/app`,
  `access_token: ${'synthetic-value-1'}`,
  `${'AI'}za${'S'.repeat(35)}`,
  `${'xo'}xb-${'0'.repeat(12)}`,
  `X_API_KEY=${'SyntheticValue123'}`,
];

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

const notAccepted = (classes: Iterable<string>) => [...classes].filter(name => !HQ_AUTOMATIC_REDACTION_CLASSES.has(name)).sort();

test('every secret pattern reports a redaction class HQ accepts', () => {
  const exported = (reduction as unknown as Record<string, unknown>).SECRET_REDACTION_RECEIPT_CLASSES;
  assert.ok(Array.isArray(exported) && exported.length > 0, 'SECRET_REDACTION_RECEIPT_CLASSES is exported');
  assert.deepEqual(notAccepted(exported as string[]), []);

  const stats = { classes: new Set<string>(), redactedValues: 0, excludedPaths: 0, inputBytes: 0, outputBytes: 0 };
  const reduced = reduction.redactValue({ text: SECRET_SAMPLES.join('\n') }, stats) as { text: string };
  for (const sample of SECRET_SAMPLES) assert.equal(reduced.text.includes(sample), false, 'a sample was not redacted');
  assert.ok(stats.redactedValues >= SECRET_SAMPLES.length);
  assert.deepEqual(notAccepted(stats.classes), []);
});

test('an automatic capsule built from secret-bearing records reports only classes HQ accepts', () => {
  const capsule = reduction.buildTrajectoryCapsule({
    organizationId: 'org_test', deviceId: 'device_test', workspaceId: 'workspace_test',
    session: {
      provider: 'codex', sessionId: 'session_secret_classes', sourcePath: '/private/session.jsonl',
      workspace: '/repo', coverage: 'observed',
      startedAt: '2026-11-30T00:00:00.000Z', endedAt: '2026-11-30T00:00:01.000Z',
      records: SECRET_SAMPLES.map((sample, index) => ({
        native: { type: 'event_msg', note: sample }, sourcePath: '/private/session.jsonl', line: index + 1,
        workspace: '/repo', timestamp: '2026-11-30T00:00:00.000Z', kind: 'metadata' as const,
      })),
    },
    policy, rawContentId: `sha256:${'9'.repeat(64)}`, rawBytes: 4_096,
  });
  assert.deepEqual(notAccepted(capsule.redactionReceipt.classes), []);
});
