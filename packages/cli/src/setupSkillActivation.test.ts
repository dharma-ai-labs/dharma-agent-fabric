import assert from 'node:assert/strict';
import test from 'node:test';
import { waitForRepositoryReadiness, type RepositoryReadinessObservation } from './repositoryReadinessWait.js';

type Prepared = { bundle: { bundleId: string }; rollout: { id: string }; sourceRoot: string };
type Result = { outcome: string; rolloutId: string | null; bundleId: string | null; errorCode: string | null };
type Module = {
  takeOrPrepareSkillUpdate: (input: { takeCached: () => Promise<Prepared | null>; prepare: () => Promise<Prepared | null>;
    activeBundleId: () => Promise<string | null>; discard: (prepared: Prepared) => Promise<void> }) =>
    Promise<{ prepared: Prepared | null; cached: boolean }>;
  setupSkillActivationAdvance: (input: Record<string, unknown>) =>
    (observed: RepositoryReadinessObservation, context: { deadline: number }) => Promise<void>;
};
// Loaded by name so a missing module fails these tests rather than the build.
const load = async () => (await import(String('./setupSkillActivation.js'))) as Module;

// One device and one offered bundle: HQ offers it until this device posts its receipt.
function world(options: { fail?: string } = {}) {
  const state = { cache: null as Prepared | null, active: null as string | null, receipts: [] as string[],
    installs: 0, discards: 0, records: [] as Result[] };
  const bundle = (): Prepared => ({ bundle: { bundleId: 'bundle-1' }, rollout: { id: 'rollout-1' }, sourceRoot: 'prepared' });
  const steps = {
    takeCached: async () => { const cached = state.cache; state.cache = null; return cached; },
    prepare: async () => state.active === 'bundle-1' && state.receipts.includes('bundle-1') ? null : bundle(),
    activeBundleId: async () => state.active,
    discard: async () => { state.discards += 1; },
    activate: async (prepared: Prepared) => {
      state.installs += 1;
      if (options.fail) throw Object.assign(new Error('private-placeholder'), { code: options.fail });
      state.active = prepared.bundle.bundleId; state.receipts.push(prepared.bundle.bundleId);
      return { status: 'active' };
    },
  };
  return { state, bundle, steps };
}

async function relayPass(module: Module, w: ReturnType<typeof world>) {
  const { prepared } = await module.takeOrPrepareSkillUpdate(w.steps);
  if (prepared) await w.steps.activate(prepared);
}

function setupAdvance(module: Module, w: ReturnType<typeof world>) {
  return module.setupSkillActivationAdvance({ ...w.steps, provider: 'codex',
    withLocks: async (_deadline: number, operation: () => Promise<unknown>) => operation(),
    record: async (result: Result) => { w.state.records.push(result); } });
}

async function readiness(module: Module, w: ReturnType<typeof world>) {
  let clock = 0;
  return waitForRepositoryReadiness(async () => ({ state: 'published', ready: w.state.active === 'bundle-1', candidateId: 'c' }),
    { maximumWaitMs: 300_000, intervalMs: 5_000, now: () => clock, wait: async delayMs => { clock += delayMs; },
      advance: setupAdvance(module, w) as unknown as (observed: RepositoryReadinessObservation) => Promise<void> });
}

test('a cached bundle that is already active is discarded, not installed again', async () => {
  const module = await load(), w = world();
  w.state.active = 'bundle-1'; w.state.receipts.push('bundle-1'); w.state.cache = w.bundle();
  assert.deepEqual(await module.takeOrPrepareSkillUpdate(w.steps), { prepared: null, cached: false });
  assert.equal(w.state.discards, 1);
});

test('relay first, then setup: one install and one receipt', async () => {
  const module = await load(), w = world();
  w.state.cache = w.bundle();
  await relayPass(module, w);
  const result = await readiness(module, w);
  assert.equal(result.outcome, 'ready');
  assert.equal(w.state.installs, 1); assert.deepEqual(w.state.receipts, ['bundle-1']);
});

test('setup first, then the relay with a cache it filled before or after: one install and one receipt', async () => {
  for (const cacheAfter of [false, true]) {
    const module = await load(), w = world();
    if (!cacheAfter) w.state.cache = w.bundle();
    const result = await readiness(module, w);
    assert.equal(result.outcome, 'ready');
    if (cacheAfter) w.state.cache = w.bundle();
    await relayPass(module, w);
    assert.equal(w.state.installs, 1, `cache after: ${cacheAfter}`);
    assert.deepEqual(w.state.receipts, ['bundle-1']);
    assert.equal(w.state.cache, null, 'setup takes the relay cache under the same locks');
    assert.deepEqual(w.state.records.at(-1), { outcome: 'activated', rolloutId: 'rollout-1', bundleId: 'bundle-1', errorCode: null });
  }
});

test('a failing setup pass is recorded with its code and reported when the wait ends', async () => {
  const module = await load(), w = world({ fail: 'install_failed:rolled_back' });
  const result = await readiness(module, w);
  assert.equal(result.outcome, 'pending'); assert.equal(result.code, 'install_failed:rolled_back');
  assert.ok(w.state.installs >= 1 && w.state.installs <= 5, `attempts: ${w.state.installs}`);
  assert.deepEqual(w.state.records.at(-1), { outcome: 'failed', rolloutId: 'rollout-1', bundleId: 'bundle-1',
    errorCode: 'install_failed:rolled_back' });
});

test('setup reports whether its pass ran, maps a busy activation lock and stops preparing at the deadline', async () => {
  const module = await load(), w = world();
  const deadlines: unknown[] = [];
  const advance = module.setupSkillActivationAdvance({ ...w.steps, provider: 'codex',
    prepare: async (deadline: unknown) => { deadlines.push(deadline); return w.bundle(); },
    withLocks: async (_deadline: number, operation: () => Promise<unknown>) => operation(),
    record: async (result: Result) => { w.state.records.push(result); } }) as unknown as
    (observed: RepositoryReadinessObservation, context: { deadline: number }) => Promise<unknown>;
  assert.equal(await advance({ state: 'processing', ready: false, candidateId: 'c' }, { deadline: 300_000 }), false);
  assert.equal(await advance({ state: 'published', ready: false, candidateId: 'c' }, { deadline: 300_000 }), true);
  assert.deepEqual(deadlines, [300_000], 'the fresh preparation is bounded by the wait deadline');
  const busy = module.setupSkillActivationAdvance({ ...w.steps, provider: 'codex',
    withLocks: async () => { throw new Error('Timed out waiting for the workspace skill activation lock.'); },
    record: async () => {} }) as unknown as (observed: RepositoryReadinessObservation, context: { deadline: number }) => Promise<unknown>;
  await assert.rejects(busy({ state: 'published', ready: false, candidateId: 'c' }, { deadline: 300_000 }),
    (error: { code?: string; retryAfterMs?: number }) => error.code === 'skill_activation_lock_busy' && error.retryAfterMs === 15_000);
});
