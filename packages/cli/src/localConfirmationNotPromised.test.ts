import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { FormatsPlugin } from 'ajv-formats';
import { loadOrganizationPolicy } from '@dharma-ai-labs/agent-fabric-policy';
import { materializeWorkspacePolicy } from './index.js';

// No code reads tasks.requireLocalConfirmationFor in 0.2.x. A default policy that lists
// git.push, merge or deploy there tells the reader those actions ask first, and they do not.
// The default must list nothing; the schemas keep the field required (matching the published
// policy type) and say it is not enforced; policies that still list actions keep loading.

async function validator(name: string) {
  const schema = JSON.parse(await readFile(new URL(`./schemas/${name}.schema.json`, import.meta.url), 'utf8'));
  const ajv = new Ajv2020({ strict: true, strictRequired: false });
  (createRequire(import.meta.url)('ajv-formats').default as FormatsPlugin)(ajv);
  return { schema, validate: ajv.compile(schema) };
}

async function withWorkspace(run: (workspace: string) => Promise<void>) {
  const workspace = await mkdtemp(join(tmpdir(), 'dharma-local-confirmation-'));
  try { await run(workspace); } finally { await rm(workspace, { recursive: true, force: true }); }
}

test('the default workspace policy promises no local confirmation', async () => {
  await withWorkspace(async (workspace) => {
    await writeFile(join(workspace, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
    const { policy } = await materializeWorkspacePolicy({
      workspace, organizationId: 'org_test', revision: 'local', dryRun: true,
    });
    const listed = (policy.tasks as { requireLocalConfirmationFor?: unknown }).requireLocalConfirmationFor;
    assert.deepEqual(listed, [], `default policy lists ${JSON.stringify(listed)}`);
    const { validate } = await validator('organization-policy-v2');
    assert.equal(validate(JSON.parse(JSON.stringify(policy))), true, JSON.stringify(validate.errors));
  });
});

const tasks = {
  requireLocalConfirmationFor: [] as string[],
  defaultNetwork: 'deny', defaultGit: 'task_branch', writePaths: ['src/**'],
  allowedCommands: { test: { argv: ['npm', 'test'], timeoutSeconds: 600 } },
};
const policies = {
  'organization-policy': {
    schema: 'dharma.organization-policy/v1', organizationId: 'org_test', revision: 'rev_1',
    evidence: {
      defaultMode: 'deep', registeredWorkspaceOnly: true, excludePaths: ['.env'],
      maximumCapsuleBytes: 1_000_000, maximumDailyUploadBytes: 5_000_000, maximumExpansionBytes: 65_536,
    },
    tasks,
    skills: { automaticInstall: true, automaticPromotionMaxRisk: 'R2', canaryPercent: 10 },
    retention: {}, budgets: {},
  },
  'organization-policy-v2': {
    schema: 'dharma.organization-policy/v2', organizationId: 'org_test', revision: 'rev_1',
    evidence: {
      defaultMode: 'deep', automaticDisclosure: { mode: 'local_analysis' }, registeredWorkspaceOnly: true,
      excludePaths: ['.env'], maximumCapsuleBytes: 1_000_000, maximumDailyUploadBytes: 5_000_000,
      maximumExpansionBytes: 65_536, pseudonymizeIdentity: true,
    },
    tasks,
    skills: { automaticInstall: true, automaticPromotionMaxRisk: 'R2', canaryPercent: 10 },
    retention: {}, budgets: {},
  },
} as const;

for (const [name, policy] of Object.entries(policies)) {
  test(`${name} requires requireLocalConfirmationFor as an array and says it is not enforced`, async () => {
    const { schema, validate } = await validator(name);
    assert.equal(validate(structuredClone(policy)), true, JSON.stringify(validate.errors));
    for (const listed of [['git.push'], ['network.allowlisted_domains', 'git.push', 'merge', 'deploy']]) {
      const legacy = { ...structuredClone(policy), tasks: { ...tasks, requireLocalConfirmationFor: listed } };
      assert.equal(validate(legacy), true, JSON.stringify(validate.errors));
    }
    const { requireLocalConfirmationFor: _reserved, ...without } = tasks;
    assert.equal(validate({ ...structuredClone(policy), tasks: without }), false);
    assert.equal(validate({ ...structuredClone(policy), tasks: { ...tasks, requireLocalConfirmationFor: 'git.push' } }), false);
    const field = schema.properties.tasks.properties.requireLocalConfirmationFor;
    assert.equal(schema.properties.tasks.required.includes('requireLocalConfirmationFor'), true);
    assert.match(String(field.description), /not enforced/i);
  });
}

test('an existing approved policy that still lists local confirmations keeps loading', async () => {
  await withWorkspace(async (workspace) => {
    await mkdir(join(workspace, '.dharma'));
    const path = join(workspace, '.dharma', 'approved-policy.json');
    const existing = { ...policies['organization-policy-v2'],
      tasks: { ...tasks, requireLocalConfirmationFor: ['git.push', 'merge', 'deploy'] } };
    await writeFile(path, JSON.stringify(existing));
    const loaded = await loadOrganizationPolicy(path);
    assert.deepEqual(loaded.tasks, existing.tasks);
    const { policy } = await materializeWorkspacePolicy({
      workspace, organizationId: 'org_test', revision: 'local', dryRun: true,
    });
    assert.deepEqual(policy, existing);
  });
});
