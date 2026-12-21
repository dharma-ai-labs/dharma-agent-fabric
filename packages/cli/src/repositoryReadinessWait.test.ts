import assert from 'node:assert/strict';
import test from 'node:test';
import { waitForRepositoryReadiness, type RepositoryReadinessObservation } from './repositoryReadinessWait.js';

const observation = (state: RepositoryReadinessObservation['state'], ready = false): RepositoryReadinessObservation => ({
  state, ready, candidateId: 'candidate-1',
});

test('waits for the installed release rather than a published candidate alone', async () => {
  const states = [observation('accepted'), observation('published'), observation('published', true)];
  let clock = 0;
  const result = await waitForRepositoryReadiness(async () => states.shift()!, {
    maximumWaitMs: 15_000, intervalMs: 5_000, now: () => clock,
    wait: async delayMs => { clock += delayMs; },
  });
  assert.deepEqual(result, { ...observation('published', true), outcome: 'ready', attempts: 3 });
  assert.equal(clock, 10_000);
});

test('stops on a blocked publication without waiting to the deadline', async () => {
  const result = await waitForRepositoryReadiness(async () => observation('blocked'), {
    wait: async () => { throw new Error('must not wait'); },
  });
  assert.equal(result.outcome, 'blocked');
  assert.equal(result.attempts, 1);
});

test('returns the last pending state at the fixed deadline', async () => {
  let clock = 0;
  const result = await waitForRepositoryReadiness(async () => observation('processing'), {
    maximumWaitMs: 11_000, intervalMs: 5_000, now: () => clock,
    wait: async delayMs => { clock += delayMs; },
  });
  assert.equal(result.outcome, 'pending');
  assert.equal(result.attempts, 4);
  assert.equal(clock, 11_000);
});

test('observes once when waiting is disabled and rejects invalid bounds', async () => {
  const result = await waitForRepositoryReadiness(async () => observation('absent'), { maximumWaitMs: 0 });
  assert.equal(result.attempts, 1);
  assert.equal(result.outcome, 'pending');
  await assert.rejects(waitForRepositoryReadiness(async () => observation('absent'), { intervalMs: 0 }), /Invalid/);
});

// G11 (2026-11-02, correlation 0e7f1918): the member saw nothing for 300 s while the
// wait polled 59 times. Each pending observation is now reported so setup can show it.
test('reports each pending observation with elapsed time before waiting again', async () => {
  let clock = 0;
  const progress: unknown[] = [];
  const result = await waitForRepositoryReadiness(async () => observation('published'), {
    maximumWaitMs: 10_000, intervalMs: 5_000, now: () => clock,
    wait: async delayMs => { clock += delayMs; },
    onProgress: update => { progress.push(update); },
  });
  assert.equal(result.outcome, 'pending');
  assert.deepEqual(progress, [
    { ...observation('published'), attempts: 1, elapsedMs: 0, maximumWaitMs: 10_000 },
    { ...observation('published'), attempts: 2, elapsedMs: 5_000, maximumWaitMs: 10_000 },
  ]);
});

// G11 F14 (2026-11-06): 58 attempts ended with a bare pending and no error code. The wait now
// asks for the relay's recorded reason once, at the deadline, and returns it with the result.
test('returns the recorded reason with a pending result at the deadline', async () => {
  let clock = 0;
  let explained = 0;
  const result = await waitForRepositoryReadiness(async () => observation('published'), {
    maximumWaitMs: 10_000, intervalMs: 5_000, now: () => clock,
    wait: async delayMs => { clock += delayMs; },
    explainPending: async () => { explained += 1; return 'repository_package_access_denied'; },
  });
  assert.deepEqual(result, { ...observation('published'), outcome: 'pending', attempts: 3,
    code: 'repository_package_access_denied' });
  assert.equal(explained, 1);
});

test('does not ask for a reason when the package becomes ready or blocked', async () => {
  for (const observed of [observation('published', true), observation('blocked')]) {
    const result = await waitForRepositoryReadiness(async () => observed, {
      explainPending: async () => { throw new Error('must not explain'); },
    });
    assert.equal(Object.hasOwn(result, 'code'), false);
  }
});

test('a failed reason lookup leaves the pending result unchanged', async () => {
  const result = await waitForRepositoryReadiness(async () => observation('absent'), {
    maximumWaitMs: 0, explainPending: async () => { throw new Error('unreadable'); },
  });
  assert.deepEqual(result, { ...observation('absent'), outcome: 'pending', attempts: 1 });
});

// Setup must not wait passively on a relay it cannot see: it runs the activation pass itself while the package is published.
test('a published package that is not installed yet is advanced by the waiter itself', async () => {
  let clock = 0, installed = false;
  const advanced: string[] = [];
  const options = { maximumWaitMs: 60_000, intervalMs: 5_000, advanceIntervalMs: 5_000, now: () => clock,
    wait: async (delayMs: number) => { clock += delayMs; },
    advance: async (observed: RepositoryReadinessObservation) => { advanced.push(observed.state); if (observed.state === 'published') installed = true; } };
  const states = [observation('processing'), observation('published')];
  const result = await waitForRepositoryReadiness(async () => installed ? observation('published', true) : states.shift() ?? observation('published'),
    options);
  assert.equal(result.outcome, 'ready');
  assert.deepEqual(advanced, ['processing', 'published']);
  assert.equal(clock, 10_000, 'the installed package is seen on the next observation');
});

test('an advance never runs once ready or blocked, and its failure does not change the wait', async () => {
  let clock = 0, calls = 0;
  const failing = { maximumWaitMs: 10_000, intervalMs: 5_000, advanceIntervalMs: 5_000, now: () => clock,
    wait: async (delayMs: number) => { clock += delayMs; },
    advance: async () => { calls += 1; throw new Error('private-placeholder'); } };
  const pending = await waitForRepositoryReadiness(async () => observation('published'), failing);
  assert.equal(pending.outcome, 'pending'); assert.equal(calls, 2);
  calls = 0;
  for (const value of [observation('published', true), observation('blocked')]) {
    await waitForRepositoryReadiness(async () => value, failing);
  }
  assert.equal(calls, 0);
});

test('a failing advance runs at most once a minute and its code is the timeout diagnostic', async () => {
  let clock = 0;
  const deadlines: number[] = [];
  const options = { maximumWaitMs: 300_000, intervalMs: 5_000, now: () => clock,
    wait: async (delayMs: number) => { clock += delayMs; },
    explainPending: async () => 'skill_activation_not_observed',
    advance: async (_observed: RepositoryReadinessObservation, context: { deadline: number }) => {
      deadlines.push(context.deadline);
      throw Object.assign(new Error('private-placeholder'), { code: 'install_failed:rolled_back' });
    } };
  // Loose so the test builds against a waiter whose advance does not take a context yet.
  const result = await waitForRepositoryReadiness(async () => observation('published'),
    options as unknown as Parameters<typeof waitForRepositoryReadiness>[1]);
  assert.equal(result.outcome, 'pending');
  assert.ok(deadlines.length >= 1 && deadlines.length <= 5, `attempts in 300 s: ${deadlines.length}`);
  assert.ok(deadlines.every(deadline => deadline === 300_000), 'each attempt is bounded by the wait deadline');
  assert.equal(result.code, 'install_failed:rolled_back');
});

// The production advance interval: an observation that runs no pass must not use up the minute.
type Loose = Parameters<typeof waitForRepositoryReadiness>[1];
async function productionWait(state: (at: number) => RepositoryReadinessObservation['state'],
  advance: (observed: RepositoryReadinessObservation, at: number) => Promise<boolean>) {
  let clock = 0;
  const result = await waitForRepositoryReadiness(async () => observation(state(clock)), {
    maximumWaitMs: 300_000, intervalMs: 5_000, now: () => clock, wait: async (delayMs: number) => { clock += delayMs; },
    advance: async (observed: RepositoryReadinessObservation) => advance(observed, clock) } as unknown as Loose);
  return result;
}

test('a package published shortly before the deadline still gets its activation pass', async () => {
  const passes: number[] = [];
  await productionWait(at => at < 250_000 ? 'processing' : 'published', async (observed, at) => {
    if (observed.state !== 'published') return false;
    passes.push(at); return true;
  });
  assert.equal(passes[0], 250_000, `passes: ${passes.join(', ')}`);
});

test('a pass that found the activation lock busy retries once after about 15 s, then once a minute', async () => {
  const passes: number[] = [];
  const result = await productionWait(() => 'published', async (_observed, at) => {
    passes.push(at);
    throw Object.assign(new Error('private-placeholder'), { code: 'skill_activation_lock_busy', retryAfterMs: 15_000 });
  });
  assert.deepEqual(passes.slice(0, 3), [0, 15_000, 75_000]);
  assert.ok(passes.length <= 6, `attempts in 300 s: ${passes.length}`);
  assert.ok(passes.slice(2).every((at, index) => at - passes[index + 1]! >= 60_000), 'one early retry only');
  assert.equal(result.code, 'skill_activation_lock_busy');
});
