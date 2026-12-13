import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import test from 'node:test';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { FormatsPlugin } from 'ajv-formats';
import { AgentFabricRequestError } from '@dharma-ai-labs/agent-fabric-relay-client';
import {
  activeBundleOperationFor, nextSkillActivationResult, parseRelaySkillActivationState, readActiveBundleOperation,
  readRelaySkillActivationState,
  relaySkillActivationPath,
  repositoryReadinessPendingCode, requireActiveSkillInstall, SkillActivationError, skillActivationErrorCode,
  type RelaySkillActivationState,
  type SkillActivationResult,
} from './skillActivationResult.js';

// G11 F14 (2026-11-06, endpoint 424a48bb): the relay caught every automatic preparation and
// activation error and only counted it, so setup ended with a bare shared_repository_pending.

const WORKSPACE = '5f0e7d0a-6a43-4c38-9d61-0c2b4cf0a9e1';
const ROLLOUT = '2b5bf2ac-0000-4000-8000-000000000001';
const BUNDLE = 'fbe79f65-0000-4000-8000-000000000002';

function state(providers: RelaySkillActivationState['providers']): RelaySkillActivationState {
  return {
    schema: 'dharma.relay-skill-activation/v1', workspaceId: WORKSPACE, updatedAt: '2026-11-06T06:30:00.000Z',
    counters: { preparationsCompleted: 0, preparationFailures: 2, activationsCompleted: 0, activationFailures: 5 },
    providers,
  };
}
const failed = (errorCode: string, at = '2026-11-06T06:30:00.000Z'): SkillActivationResult => ({
  at, outcome: 'failed', rolloutId: null, bundleId: null, errorCode,
});

test('an HQ rejection keeps its stable error code and never its message text', () => {
  const error = new AgentFabricRequestError(
    { error: { code: 'repository_package_access_denied', message: 'denied for token sk-live-secret' } }, 403, true);
  const code = skillActivationErrorCode(error, 'preparation');
  assert.equal(code, 'repository_package_access_denied');
  assert.doesNotMatch(code, /secret/);
});

test('an HQ rejection without a code reports its HTTP status', () => {
  assert.equal(skillActivationErrorCode(new AgentFabricRequestError(null, 503, false), 'preparation'), 'http_503');
  assert.equal(skillActivationErrorCode(new AgentFabricRequestError({ error: { message: 'down' } }, 502, false), 'preparation'),
    'http_502');
});

test('a coded local refusal reports its own code', () => {
  assert.equal(skillActivationErrorCode(new SkillActivationError('approval_required', 'R3 needs approval.'), 'activation'),
    'approval_required');
  assert.equal(skillActivationErrorCode(new SkillActivationError('repository_package_expired', 'expired'), 'preparation'),
    'repository_package_expired');
  assert.equal(skillActivationErrorCode(new Error('Skill bundle has expired.'), 'preparation'), 'skill_bundle_expired');
});

test('other failures report the stage and an errno code only', () => {
  assert.equal(skillActivationErrorCode(Object.assign(new Error('/home/user/secret path'), { code: 'EACCES' }), 'activation'),
    'install_failed:eacces');
  assert.equal(skillActivationErrorCode(new TypeError('fetch failed', { cause: Object.assign(new Error('x'), { code: 'ECONNREFUSED' }) }),
    'preparation'), 'preparation_failed:econnrefused');
  assert.equal(skillActivationErrorCode(new Error('Prepared skill tree does not match the signed content hash.'), 'activation'),
    'install_failed');
  assert.equal(skillActivationErrorCode('not an error', 'preparation'), 'preparation_failed');
});

test('an install receipt that is not active is a failed activation the readiness wait reports', () => {
  assert.doesNotThrow(() => requireActiveSkillInstall('active'));
  const since = Date.parse('2026-11-06T06:20:00.000Z');
  for (const status of ['failed', 'rolled_back']) {
    let caught: unknown;
    try { requireActiveSkillInstall(status); } catch (error) { caught = error; }
    assert.ok(caught instanceof SkillActivationError, status);
    const errorCode = skillActivationErrorCode(caught, 'activation');
    assert.equal(errorCode, `install_failed:${status}`);
    const recorded = state({ codex: { at: '2026-11-06T06:30:00.000Z', outcome: 'failed', rolloutId: ROLLOUT,
      bundleId: BUNDLE, errorCode } });
    assert.deepEqual(parseRelaySkillActivationState(structuredClone(recorded), WORKSPACE), recorded);
    assert.equal(repositoryReadinessPendingCode(recorded, 'codex', since), `install_failed:${status}`);
  }
});

test('an empty poll after an activation stays recorded as the installed release', () => {
  const activated: SkillActivationResult = { at: '2026-11-06T06:30:00.000Z', outcome: 'activated',
    rolloutId: ROLLOUT, bundleId: BUNDLE, errorCode: null };
  const empty: SkillActivationResult = { at: '2026-11-06T06:31:00.000Z', outcome: 'no_rollout',
    rolloutId: null, bundleId: null, errorCode: null };
  assert.deepEqual(nextSkillActivationResult(activated, empty),
    { at: '2026-11-06T06:31:00.000Z', outcome: 'up_to_date', rolloutId: ROLLOUT, bundleId: BUNDLE, errorCode: null });
  assert.deepEqual(nextSkillActivationResult(undefined, empty), empty);
  const failure = failed('repository_package_access_denied', '2026-11-06T06:32:00.000Z');
  assert.deepEqual(nextSkillActivationResult(activated, failure), failure);
});

// PR #424 review (6): an empty poll after a failure overwrote the failure, so setup lost the reason it was pending.
test('an empty poll after a failure keeps the last concrete reason until a newer result carries one', () => {
  const empty: SkillActivationResult = { at: '2026-11-06T06:31:00.000Z', outcome: 'no_rollout',
    rolloutId: null, bundleId: null, errorCode: null };
  assert.deepEqual(nextSkillActivationResult(failed('approval_required'), empty), failed('approval_required'));
  const newer = failed('skill_bundle_expired', '2026-11-06T06:32:00.000Z');
  assert.deepEqual(nextSkillActivationResult(failed('approval_required'), newer), newer);
  const activated: SkillActivationResult = { at: '2026-11-06T06:33:00.000Z', outcome: 'activated',
    rolloutId: ROLLOUT, bundleId: BUNDLE, errorCode: null };
  assert.deepEqual(nextSkillActivationResult(failed('approval_required'), activated), activated);
  assert.equal(repositoryReadinessPendingCode(state({ claude: nextSkillActivationResult(failed('approval_required'), empty) }),
    'claude', Date.parse('2026-11-06T06:30:00.000Z')), 'approval_required');
});

// PR #425 review (3): a carried-forward failure took the empty poll's time, so a wait that began after the
// failure (or a relay seeded from an older run) reported a stale reason as current.
test('a carried-forward failure keeps the time it was observed, so a later wait does not report it', () => {
  const empty: SkillActivationResult = { at: '2026-11-06T06:31:00.000Z', outcome: 'no_rollout',
    rolloutId: null, bundleId: null, errorCode: null };
  const carried = nextSkillActivationResult(failed('approval_required'), empty);
  assert.equal(carried.at, '2026-11-06T06:30:00.000Z');
  assert.equal(repositoryReadinessPendingCode(state({ claude: carried }), 'claude', Date.parse('2026-11-06T06:30:30.000Z')),
    'skill_activation_not_observed');
});

// PR #425 review round 3 (3): a failure never cleared on later empty polls, even after the bundle was installed
// another way, and a wait that began later blamed a stopped relay.
test('an empty poll clears a failure once a current bundle is active', () => {
  const empty: SkillActivationResult = { at: '2026-11-06T06:31:00.000Z', outcome: 'no_rollout',
    rolloutId: null, bundleId: null, errorCode: null };
  const current = (bundleId: string): SkillActivationResult => ({ at: empty.at, outcome: 'up_to_date',
    rolloutId: null, bundleId, errorCode: null });
  const OTHER = 'fbe79f65-0000-4000-8000-000000000003';
  const failedBundle: SkillActivationResult = { at: '2026-11-06T06:30:00.000Z', outcome: 'failed',
    rolloutId: ROLLOUT, bundleId: BUNDLE, errorCode: 'install_failed:rolled_back' };
  assert.deepEqual(nextSkillActivationResult(failedBundle, empty, { bundleId: BUNDLE, at: '2026-11-06T06:30:30.000Z' }),
    current(BUNDLE), 'the failed bundle is now active');
  assert.deepEqual(nextSkillActivationResult(failed('approval_required'), empty,
    { bundleId: OTHER, at: '2026-11-06T06:30:30.000Z' }), current(OTHER), 'a bundle activated after the failure is current');
  assert.deepEqual(nextSkillActivationResult(failed('approval_required'), empty,
    { bundleId: OTHER, at: '2026-11-06T06:20:00.000Z' }), failed('approval_required'), 'an older active bundle keeps the reason');
  assert.deepEqual(nextSkillActivationResult(failedBundle, empty, null), failedBundle);
  assert.deepEqual(nextSkillActivationResult(failed('approval_required'), empty, { bundleId: '../x', at: empty.at }),
    failed('approval_required'), 'an unreadable pointer is not reported');
});

// PR #425 fix round 1 (1): every failure was carried across empty polls, so a transient poll or network error stayed
// the provider's reported failure indefinitely; on main the next successful empty poll cleared it.
test('a transient poll error clears on the next successful empty poll; only server decisions are carried', () => {
  const empty: SkillActivationResult = { at: '2026-11-06T06:31:00.000Z', outcome: 'no_rollout',
    rolloutId: null, bundleId: null, errorCode: null };
  for (const errorCode of ['preparation_failed', 'preparation_failed:econnreset', 'install_failed', 'install_failed:eacces',
    'http_503', 'skill_bundle_expired']) {
    assert.deepEqual(nextSkillActivationResult(failed(errorCode), empty, null), empty, errorCode);
  }
  for (const errorCode of ['approval_required', 'repository_package_expired', 'repository_package_superseded',
    'install_failed:failed', 'install_failed:rolled_back', 'install_failed:unknown']) {
    const carried = nextSkillActivationResult(failed(errorCode), empty, null);
    assert.deepEqual(carried, failed(errorCode), errorCode);
    assert.equal(carried.at, '2026-11-06T06:30:00.000Z', `${errorCode} keeps the time it was observed`);
  }
});

test('a wait that began after a carried failure, while the relay kept polling, reports no rollout offered', () => {
  const carried = state({ claude: failed('approval_required') });
  carried.updatedAt = '2026-11-06T06:31:00.000Z';
  assert.equal(repositoryReadinessPendingCode(carried, 'claude', Date.parse('2026-11-06T06:30:30.000Z')), 'rollout_not_offered');
  assert.equal(repositoryReadinessPendingCode(carried, 'claude', Date.parse('2026-11-06T06:32:00.000Z')),
    'skill_activation_not_observed');
});

test('the readiness wait reports the recorded reason for the waiting provider', () => {
  const since = Date.parse('2026-11-06T06:20:00.000Z');
  assert.equal(repositoryReadinessPendingCode(state({ codex: failed('repository_package_access_denied') }), 'codex', since),
    'repository_package_access_denied');
  assert.equal(repositoryReadinessPendingCode(state({ codex: failed('approval_required') }), 'codex', since), 'approval_required');
  assert.equal(repositoryReadinessPendingCode(state({ codex: { at: '2026-11-06T06:30:00.000Z', outcome: 'no_rollout',
    rolloutId: null, bundleId: null, errorCode: null } }), 'codex', since), 'rollout_not_offered');
  for (const outcome of ['activated', 'up_to_date'] as const) {
    assert.equal(repositoryReadinessPendingCode(state({ codex: { at: '2026-11-06T06:30:00.000Z', outcome,
      rolloutId: ROLLOUT, bundleId: BUNDLE, errorCode: null } }), 'codex', since),
    'installed_bundle_lacks_repository_knowledge');
  }
});

// N2 G1 (2026-12-11, device 23f0c513): every newer release of the repository had been rolled back, so HQ
// served its clear baseline (0 skills). The relay recorded 'activated', and setup said only that the installed
// bundle lacks repository knowledge, with no reason and no remedy.
test('the readiness wait names an installed clear baseline instead of a bundle without knowledge', () => {
  const since = Date.parse('2026-11-06T06:20:00.000Z');
  const clear = { bundleId: BUNDLE, operation: 'clear' as const };
  for (const outcome of ['activated', 'up_to_date'] as const) {
    const recorded = state({ codex: { at: '2026-11-06T06:30:00.000Z', outcome, rolloutId: ROLLOUT, bundleId: BUNDLE,
      errorCode: null } });
    assert.equal(repositoryReadinessPendingCode(recorded, 'codex', since, clear), 'repository_release_cleared', outcome);
    assert.equal(repositoryReadinessPendingCode(recorded, 'codex', since, { bundleId: BUNDLE, operation: 'install' }),
      'installed_bundle_lacks_repository_knowledge', outcome);
    assert.equal(repositoryReadinessPendingCode(recorded, 'codex', since, null), 'installed_bundle_lacks_repository_knowledge');
    // A clear bundle that is not the one the relay recorded does not explain this wait.
    assert.equal(repositoryReadinessPendingCode(recorded, 'codex', since, { ...clear, bundleId: ROLLOUT }),
      'installed_bundle_lacks_repository_knowledge', outcome);
  }
  // A recorded failure or an empty poll keeps its own reason whatever is installed.
  assert.equal(repositoryReadinessPendingCode(state({ codex: failed('approval_required') }), 'codex', since, clear),
    'approval_required');
  assert.equal(repositoryReadinessPendingCode(state({ codex: { at: '2026-11-06T06:30:00.000Z', outcome: 'no_rollout',
    rolloutId: null, bundleId: null, errorCode: null } }), 'codex', since, clear), 'rollout_not_offered');
  assert.equal(repositoryReadinessPendingCode(null, 'codex', since, clear), 'skill_activation_not_observed');
});

test('the active bundle operation is read from the workspace managed release, and only when it is consistent', async () => {
  const root = await mkdtemp(resolve(tmpdir(), 'dharma-active-operation-'));
  try {
    const managed = resolve(root, '.dharma-managed', 'workspaces', WORKSPACE);
    assert.equal(await readActiveBundleOperation(root, WORKSPACE), null, 'nothing installed');
    await mkdir(resolve(managed, 'active'), { recursive: true });
    await writeFile(resolve(managed, 'ACTIVE_BUNDLE'), `${BUNDLE}\n`);
    await writeFile(resolve(managed, 'active', 'AUTHORIZATION.json'),
      `${JSON.stringify({ bundleId: BUNDLE, operation: 'clear', skills: [] })}\n`);
    assert.deepEqual(await readActiveBundleOperation(root, WORKSPACE), { bundleId: BUNDLE, operation: 'clear' });
    await writeFile(resolve(managed, 'active', 'AUTHORIZATION.json'),
      `${JSON.stringify({ bundleId: BUNDLE, operation: 'install', skills: [{}] })}\n`);
    assert.deepEqual(await readActiveBundleOperation(root, WORKSPACE), { bundleId: BUNDLE, operation: 'install' });
    // The pointer and the authorization must name the same bundle.
    await writeFile(resolve(managed, 'ACTIVE_BUNDLE'), `${ROLLOUT}\n`);
    assert.equal(await readActiveBundleOperation(root, WORKSPACE), null);
    await writeFile(resolve(managed, 'ACTIVE_BUNDLE'), `${BUNDLE}\n`);
    await writeFile(resolve(managed, 'active', 'AUTHORIZATION.json'), `${JSON.stringify({ bundleId: BUNDLE, operation: 'erase' })}\n`);
    assert.equal(await readActiveBundleOperation(root, WORKSPACE), null, 'unknown operation');
    await writeFile(resolve(managed, 'active', 'AUTHORIZATION.json'), '{not json');
    assert.equal(await readActiveBundleOperation(root, WORKSPACE), null, 'unreadable authorization');
    assert.equal(await readActiveBundleOperation(root, '../escape'), null, 'workspace id is not a path');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('the readiness wait never reports a result older than the wait or for another provider', () => {
  const since = Date.parse('2026-11-06T06:40:00.000Z');
  assert.equal(repositoryReadinessPendingCode(state({ codex: failed('approval_required') }), 'codex', since),
    'skill_activation_not_observed');
  assert.equal(repositoryReadinessPendingCode(state({ claude: failed('approval_required', '2026-11-06T06:41:00.000Z') }),
    'codex', since), 'skill_activation_not_observed');
  assert.equal(repositoryReadinessPendingCode(null, 'codex', since), 'skill_activation_not_observed');
});

test('relay activation state parses only its own bounded workspace record', () => {
  const valid = state({ codex: failed('install_failed:eacces') });
  assert.deepEqual(parseRelaySkillActivationState(structuredClone(valid), WORKSPACE), valid);
  assert.equal(parseRelaySkillActivationState(valid, '00000000-0000-4000-8000-000000000000'), null);
  assert.equal(parseRelaySkillActivationState({ ...valid, schema: 'dharma.relay-skill-activation/v2' }, WORKSPACE), null);
  assert.equal(parseRelaySkillActivationState({ ...valid, providers: { codex: failed('has spaces: message') } }, WORKSPACE), null);
  assert.equal(parseRelaySkillActivationState({ ...valid, providers: { shell: failed('approval_required') } }, WORKSPACE), null);
  assert.equal(parseRelaySkillActivationState({ ...valid, counters: { ...valid.counters, activationFailures: -1 } }, WORKSPACE), null);
  assert.equal(parseRelaySkillActivationState([], WORKSPACE), null);
});

test('relay activation state is read from the per-workspace relay directory', async () => {
  const home = await mkdtemp(resolve(tmpdir(), 'fabric-skill-activation-'));
  try {
    assert.equal(await readRelaySkillActivationState(home, WORKSPACE), null);
    const path = relaySkillActivationPath(home, WORKSPACE);
    assert.equal(path, resolve(home, 'relay', 'repositories', WORKSPACE, 'skill-activation.json'));
    await mkdir(dirname(path), { recursive: true });
    const value = state({ codex: failed('approval_required') });
    await writeFile(path, JSON.stringify(value));
    assert.deepEqual(await readRelaySkillActivationState(home, WORKSPACE), value);
    await writeFile(path, '{not json');
    assert.equal(await readRelaySkillActivationState(home, WORKSPACE), null);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('the relay activation record matches its local schema and the parser agrees', async () => {
  const ajv = new Ajv2020({ strict: true, strictRequired: false });
  (createRequire(import.meta.url)('ajv-formats') as FormatsPlugin)(ajv);
  const validate = ajv.compile(JSON.parse(await readFile(
    new URL('./schemas/local-relay-skill-activation.schema.json', import.meta.url), 'utf8')));
  const valid = state({
    codex: failed(skillActivationErrorCode(Object.assign(new Error('x'), { code: 'EACCES' }), 'activation')),
    claude: { at: '2026-11-06T06:30:00.000Z', outcome: 'up_to_date', rolloutId: ROLLOUT, bundleId: BUNDLE, errorCode: null },
  });
  assert.equal(validate(valid), true, JSON.stringify(validate.errors));
  for (const invalid of [
    { ...valid, detail: 'free text' },
    { ...valid, updatedAt: '2026-11-06T06:30:00Z' },
    { ...valid, providers: { codex: { ...failed('approval_required'), errorCode: null } } },
    { ...valid, providers: { codex: { at: '2026-11-06T06:30:00.000Z', outcome: 'activated', rolloutId: ROLLOUT,
      bundleId: BUNDLE, errorCode: 'approval_required' } } },
    { ...valid, providers: { codex: failed('C:/Users/someone/.secret') } },
    { ...valid, providers: { shell: failed('approval_required') } },
  ]) {
    assert.equal(validate(invalid), false, JSON.stringify(invalid));
    assert.equal(parseRelaySkillActivationState(invalid, WORKSPACE), null, JSON.stringify(invalid));
  }
});

test('a skill folder that cannot be located leaves the relay code in place', async () => {
  const since = Date.parse('2026-11-06T06:00:00.000Z');
  const failing = () => Promise.reject(new Error('skill folder is a link'));
  const active = await activeBundleOperationFor(failing, WORKSPACE);
  assert.equal(active, null);
  assert.equal(repositoryReadinessPendingCode(state({ codex: { at: '2026-11-06T06:30:00.000Z', outcome: 'failed',
    rolloutId: ROLLOUT, bundleId: BUNDLE, errorCode: 'approval_required' } }), 'codex', since, active), 'approval_required');
  const root = await mkdtemp(resolve(tmpdir(), 'dharma-active-operation-'));
  try {
    assert.equal(await activeBundleOperationFor(async () => root, WORKSPACE), null, 'located, nothing installed');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
