import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { promisify } from 'node:util';
import test from 'node:test';
import { Ajv2020 } from 'ajv/dist/2020.js';
import type { FormatsPlugin } from 'ajv-formats';
import { FiniteLearningStudyLedger, planFiniteLearningStudy } from './finiteLearningStudy.js';

const execute = promisify(execFile);
const instant = Date.parse('2026-10-23T20:00:00.000Z');
const hash = (letter = 'a') => 'sha256:' + letter.repeat(64);
const identity = { organizationId: 'org-study', agentId: 'agent-fixture', endpointId: 'endpoint-fixture',
  deviceId: 'device-fixture', workspaceId: 'workspace-fixture', provider: 'codex', localAgentId: 'local-fixture' };
const config = () => ({ schema: 'dharma.finite-learning-study/v1' as const, studyId: 'study-fixture', identity: { ...identity },
  admissionReceiptHash: hash(), predecessorHash: hash('b'), batchSize: 100 as const, maxWindows: 1 as const,
  expiresAt: '2026-10-23T21:00:00.000Z', maximumCents: 50,
  phaseCaps: { analysis: 20, api_candidate: 30 } });
const completed = (n: number) => ({ identity: { ...identity }, trajectoryId: `trajectory-${String(n).padStart(3, '0')}`,
  state: 'completed', admissible: true, receiptHash: hash('c'), endedAt: '2026-10-23T19:00:00.000Z' });
const request = (windowHash: string) => ({ windowHash, phase: 'analysis', executor: 'local',
  idempotencyKey: 'analysis-key', payloadHash: hash('d'), maximumCents: 20 });

async function fixture(run: (ledger: FiniteLearningStudyLedger, path: string) => Promise<void> | void) {
  const root = await mkdtemp(join(tmpdir(), 'dharma-finite-study-'));
  const path = join(root, 'study.sqlite');
  const ledger = new FiniteLearningStudyLedger(path, config(), () => instant);
  try { await run(ledger, path); }
  finally { ledger.close(); await rm(root, { recursive: true, force: true }); }
}
function fill(ledger: FiniteLearningStudyLedger) {
  for (let n = 1; n <= 100; n++) ledger.recordCompleted(completed(n));
  return ledger.status().windowHash!;
}

async function executorResults<T>(operations: Promise<T>[]): Promise<Awaited<T>[]> {
  const outcomes = await Promise.allSettled(operations);
  const values: Awaited<T>[] = [], errors: unknown[] = [];
  for (const outcome of outcomes) {
    if (outcome.status === 'fulfilled') values.push(outcome.value);
    else errors.push(outcome.reason);
  }
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, 'finite_study_executor_failures');
  return values;
}

test('an executor failure cannot start fixture cleanup before its sibling settles', async () => {
  const original = new Error('original executor failure');
  let release!: () => void, siblingSettled = false, cleanupStarted = false;
  const sibling = new Promise<number>(resolve => {
    release = () => { siblingSettled = true; resolve(2); };
  });
  const observed = executorResults([Promise.reject(original), sibling])
    .finally(() => { cleanupStarted = true; })
    .catch((error: unknown) => error);
  try {
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(cleanupStarted, false, 'cleanup must wait for every owned executor');
  } finally { release(); }
  assert.equal(await observed, original);
  assert.equal(siblingSettled, true);
  assert.equal(cleanupStarted, true);
});

test('executor results preserve input order and retain every executor failure', async () => {
  assert.deepEqual(await executorResults([Promise.resolve(1), Promise.resolve(2)]), [1, 2]);
  const first = new Error('first executor failure'), second = new Error('second executor failure');
  await assert.rejects(executorResults([Promise.reject(first), Promise.reject(second)]), (error: unknown) => {
    assert.ok(error instanceof AggregateError);
    assert.deepEqual(error.errors, [first, second]);
    return true;
  });
});

test('finite study schema and no-write plan require exact identity, finite limits and bounded phases', async () => {
  const ajv = new Ajv2020({ strict: true, allErrors: true });
  (createRequire(import.meta.url)('ajv-formats') as FormatsPlugin)(ajv);
  const validate = ajv.compile(JSON.parse(await readFile(new URL('../../../schemas/finite-learning-study.schema.json', import.meta.url), 'utf8')));
  assert.equal(validate(config()), true);
  assert.equal(planFiniteLearningStudy(config()).configurationHash, planFiniteLearningStudy(config()).configurationHash);
  for (const patch of [{ maximumCents: 0 }, { maximumCents: 10001 }, { maxWindows: 2 }, { batchSize: 99 },
    { expiresAt: 'never' }, { expiresAt: '2026-02-30T21:00:00.000Z' }, { token: 'must-not-be-retained' },
    { phaseCaps: { rollout: 1 } }, { phaseCaps: {} },
    { studyId: 'study\n' }, { predecessorHash: hash('b') + '\n' },
    { identity: { ...identity, workspaceId: 'workspace\n' } },
    { identity: { ...identity, workspaceId: '' } }, { admissionReceiptHash: 'unverified-content' }]) {
    assert.equal(validate({ ...config(), ...patch }), false);
    assert.throws(() => planFiniteLearningStudy({ ...config(), ...patch }));
  }
  assert.throws(() => new FiniteLearningStudyLedger(':memory:', config()), /durable_path_required/);
  assert.throws(() => new FiniteLearningStudyLedger('relative.sqlite', config()), /durable_path_required/);
});

test('99 does not seal; the 100th seals one immutable sorted cohort; duplicates and 200 cannot open another', async () => {
  await fixture(ledger => {
    for (let n = 1; n < 100; n++) assert.equal(ledger.recordCompleted(completed(n)).code, 'recorded');
    assert.equal(ledger.status().windowHash, null);
    assert.equal(ledger.reserve(request(hash())).code, 'window_not_ready');
    const sealed = ledger.recordCompleted(completed(100));
    assert.equal(sealed.code, 'window_sealed');
    const before = ledger.status();
    assert.equal(ledger.recordCompleted(completed(1)).code, 'duplicate');
    for (let n = 101; n <= 200; n++) assert.equal(ledger.recordCompleted(completed(n)).code, 'window_full');
    assert.deepEqual(ledger.status().cohort, before.cohort);
    assert.equal(ledger.status().windowHash, before.windowHash);
    assert.equal(ledger.status().backlogCount, 100);
    assert.equal(ledger.recordCompleted(completed(200)).code, 'duplicate');
    assert.deepEqual(ledger.recordCompleted(completed(201)), { ok: false, code: 'backlog_capacity', retained: false });
    assert.equal(before.trajectoryCount, 100);
    assert.equal(before.windowCount, 1);
    assert.equal(before.cohort[0]!.trajectoryId, 'trajectory-001');
  });
});

test('incomplete, excluded, future and foreign identity records cannot qualify a completed cohort', async () => {
  await fixture(ledger => {
    for (const patch of [{ state: 'running' }, { admissible: false }, { endedAt: '2026-10-23T20:00:00.001Z' },
      { identity: { ...identity, organizationId: 'other-customer' } },
      { identity: { ...identity, workspaceId: 'other-workspace' } },
      { identity: { ...identity, localAgentId: 'other-agent' } }]) {
      assert.equal(ledger.recordCompleted({ ...completed(1), ...patch }).ok, false);
    }
    assert.equal(ledger.status().trajectoryCount, 0);
    assert.equal(ledger.status().windowHash, null);
  });
});

test('same trajectory identity with changed provenance blocks rather than silently replacing evidence', async () => {
  await fixture(ledger => {
    ledger.recordCompleted(completed(1));
    assert.equal(ledger.recordCompleted({ ...completed(1), receiptHash: hash('e') }).code, 'trajectory_conflict');
    assert.equal(ledger.status().state, 'blocked');
    assert.equal(ledger.recordCompleted(completed(2)).ok, false);
    assert.equal(ledger.status().trajectoryCount, 1);
  });
});

test('three executor processes share one cohort, one phase claim and one in-flight reservation', async () => {
  await fixture(async (ledger, path) => {
    const source = `import {FiniteLearningStudyLedger} from ${JSON.stringify(new URL('./finiteLearningStudy.js', import.meta.url).href)};
      const ledger=new FiniteLearningStudyLedger(${JSON.stringify(path)},${JSON.stringify(config())},()=>${instant});
      for(let n=1;n<=100;n++)ledger.recordCompleted({...${JSON.stringify(completed(1))},trajectoryId:'trajectory-'+String(n).padStart(3,'0')});
      const result=ledger.reserve({...${JSON.stringify(request(''))},windowHash:ledger.status().windowHash,
        executor:process.argv[1],idempotencyKey:process.argv[1]+'-analysis-key'});
      ledger.close();process.stdout.write(JSON.stringify(result));`;
    const results = await executorResults(['local', 'roomote', 'gemini'].map(async executor =>
      // Longer than the ledger's 30 s busy timeout, so a starved executor reports finite_study_ledger_busy.
      JSON.parse((await execute(process.execPath, ['--input-type=module', '-e', source, executor], { timeout: 60_000, windowsHide: true })).stdout)));
    assert.equal(results.filter(result => result.ok && result.execute).length, 1);
    assert.equal(ledger.status().windowCount, 1);
    assert.equal(ledger.status().trajectoryCount, 100);
    assert.equal(ledger.status().liabilityCents, 20);
    assert.equal(ledger.status().inFlight, 1);
  });
});

// Another process takes the study write lock with "begin immediate" and signals with a synchronous write.
// It commits after `milliseconds`, or, without them, only once `release()` writes its release file, so a
// test can make bounded attempts while the lock is still held however slow the runner is (capped at 60 s
// so a lost release cannot leave the holder behind). `released` resolves with its exit code after the commit.
async function holdWriteLock(path: string, milliseconds?: number):
Promise<{ release: () => Promise<void>; released: Promise<number | null> }> {
  const releaseFile = path + '.release';
  const hold = milliseconds === undefined
    ? `const until=Date.now()+60000;while(!fs.existsSync(${JSON.stringify(releaseFile)})&&Date.now()<until)Atomics.wait(pause,0,0,10);`
    : `Atomics.wait(pause,0,0,${milliseconds});`;
  const holder = spawn(process.execPath, ['--no-warnings', '-e', `const {DatabaseSync}=require('node:sqlite');const fs=require('node:fs');
    const db=new DatabaseSync(${JSON.stringify(path)});db.exec('begin immediate');fs.writeSync(1,'held');
    const pause=new Int32Array(new SharedArrayBuffer(4));${hold}db.exec('commit');db.close();`],
  { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
  const exited = new Promise<number | null>(resolve => holder.once('exit', resolve));
  await new Promise<void>((resolve, reject) => {
    holder.stdout.once('data', () => resolve());
    holder.once('exit', code => reject(new Error(`lock holder exited ${code} before taking the lock`)));
  });
  // wrapped: an async function returning a bare promise would wait for it
  return { release: () => writeFile(releaseFile, ''), released: exited };
}

test('an executor waits for another process that holds the study write lock longer than five seconds', async () => {
  await fixture(async (_ledger, path) => {
    const { released } = await holdWriteLock(path, 6_000);
    try {
      const started = Date.now();
      const waiting = new FiniteLearningStudyLedger(path, config(), () => instant);
      try {
        const waited = Date.now() - started;
        assert.ok(waited >= 5_000, `the ledger must wait for the held lock, waited ${waited} ms`);
        assert.equal(waiting.recordCompleted(completed(1)).code, 'recorded');
      } finally { waiting.close(); }
    } finally { assert.equal(await released, 0); }
  });
});

test('past its bound the study ledger fails with finite_study_ledger_busy, not a raw SQLite error', async () => {
  await fixture(async (ledger, path) => {
    const busy = (error: unknown) => error instanceof Error && error.message === 'finite_study_ledger_busy'
      && ((error.cause as { errcode?: number } | undefined)?.errcode ?? 0) % 256 === 5;
    // SQLite counts its nominal busy sleeps, so a loaded runner can wait well past the 250 ms bound in
    // wall time; anything under 10 s still shows the bound, not the 30 s default, ended the wait.
    const bounded = (waited: number) => waited >= 200 && waited < 10_000;
    const open = new FiniteLearningStudyLedger(path, config(), () => instant, { busyTimeoutMs: 250 });
    try {
      const holder = await holdWriteLock(path);
      try {
        let started = Date.now();
        assert.throws(() => open.recordCompleted(completed(1)), busy);
        let waited = Date.now() - started;
        assert.ok(bounded(waited), `an open ledger must give up at its bound, waited ${waited} ms`);
        // A slow runner can take any time before the next attempt; the lock must still be held then.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2_000);
        started = Date.now();
        assert.throws(() => new FiniteLearningStudyLedger(path, config(), () => instant, { busyTimeoutMs: 250 }), busy);
        waited = Date.now() - started;
        assert.ok(bounded(waited), `opening a ledger must give up at its bound, waited ${waited} ms`);
      } finally { await holder.release(); assert.equal(await holder.released, 0); }
      assert.equal(ledger.status().trajectoryCount, 0);
      assert.equal(open.recordCompleted(completed(1)).code, 'recorded');
    } finally { open.close(); }
  });
});

test('explicit idempotency is durable across restart and changed bodies never replay effects', async () => {
  await fixture((ledger, path) => {
    const windowHash = fill(ledger), input = request(windowHash);
    const first = ledger.reserve(input); assert.equal(first.execute, true);
    const other = new FiniteLearningStudyLedger(path, config(), () => instant);
    try {
      const replay = other.reserve(input);
      assert.equal(replay.ok, true); assert.equal(replay.execute, false); assert.equal(replay.fence, first.fence);
      assert.equal(other.reserve({ ...input, payloadHash: hash('e') }).code, 'idempotency_conflict');
      assert.equal(other.status().liabilityCents, 20);
      assert.equal(other.status().inFlight, 1);
    } finally { other.close(); }
  });
});

test('a different executor or key cannot repeat an already claimed phase or steal an in-flight stage', async () => {
  await fixture(ledger => {
    const windowHash = fill(ledger), input = request(windowHash), first = ledger.reserve(input);
    assert.equal(ledger.reserve({ ...input, executor: 'roomote', idempotencyKey: 'other-analysis' }).code, 'phase_already_claimed');
    assert.equal(ledger.reserve({ ...input, phase: 'api_candidate', idempotencyKey: 'candidate-key', maximumCents: 30 }).code, 'in_flight');
    assert.equal(ledger.settle({ idempotencyKey: input.idempotencyKey, fence: first.fence! + 1,
      state: 'succeeded', actualCents: 10, receiptHash: hash('e') }).code, 'fence_mismatch');
    assert.equal(ledger.status().liabilityCents, 20);
  });
});

test('phase and total caps include pending reservations; settlement frees only evidenced unused cost', async () => {
  await fixture(ledger => {
    const windowHash = fill(ledger), input = request(windowHash);
    assert.equal(ledger.reserve({ ...input, maximumCents: 21 }).code, 'phase_budget');
    assert.equal(ledger.reserve({ ...input, phase: 'rollout' }).code, 'phase_not_admitted');
    assert.equal(ledger.reserve({ ...input, windowHash: hash('f') }).code, 'window_mismatch');
    const first = ledger.reserve(input);
    assert.equal(ledger.settle({ idempotencyKey: input.idempotencyKey, fence: first.fence!, state: 'succeeded',
      actualCents: 10, receiptHash: hash('e') }).ok, true);
    const candidate = ledger.reserve({ ...input, phase: 'api_candidate', idempotencyKey: 'candidate-key', maximumCents: 30 });
    assert.equal(candidate.execute, true);
    assert.equal(ledger.status().liabilityCents, 40);
    assert.equal(ledger.settle({ idempotencyKey: 'candidate-key', fence: candidate.fence!, state: 'succeeded',
      actualCents: 25, receiptHash: hash('f') }).ok, true);
    assert.equal(ledger.status().state, 'complete');
    assert.equal(ledger.status().liabilityCents, 35);
    assert.equal(ledger.reserve({ ...input, idempotencyKey: 'fresh-analysis-key' }).ok, false);
  });
});

test('unknown cost survives restart and prevents all fresh work without manufacturing a zero receipt', async () => {
  await fixture((ledger, path) => {
    const windowHash = fill(ledger), first = ledger.reserve(request(windowHash));
    assert.equal(ledger.settle({ idempotencyKey: 'analysis-key', fence: first.fence!, state: 'unknown',
      actualCents: null, receiptHash: hash('e') }).ok, true);
    const restarted = new FiniteLearningStudyLedger(path, config(), () => instant);
    try {
      assert.equal(restarted.status().state, 'blocked');
      assert.equal(restarted.status().liabilityCents, 20);
      assert.equal(restarted.reserve({ ...request(windowHash), phase: 'api_candidate', idempotencyKey: 'candidate-key' }).ok, false);
      assert.equal(restarted.reserve(request(windowHash)).execute, false);
    } finally { restarted.close(); }
  });
});

test('aggregate study cap blocks an individually affordable phase after earlier settled costs', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-study-total-'));
  const ledger = new FiniteLearningStudyLedger(join(root, 'study.sqlite'),
    { ...config(), phaseCaps: { analysis: 30, api_candidate: 30 } }, () => instant);
  try {
    const windowHash = fill(ledger), first = ledger.reserve({ ...request(windowHash), maximumCents: 30 });
    ledger.settle({ idempotencyKey: 'analysis-key', fence: first.fence!, state: 'succeeded', actualCents: 25, receiptHash: hash('e') });
    assert.equal(ledger.reserve({ ...request(windowHash), phase: 'api_candidate', idempotencyKey: 'candidate-key', maximumCents: 30 }).code, 'total_budget');
    assert.equal(ledger.status().liabilityCents, 25);
  } finally { ledger.close(); await rm(root, { recursive: true, force: true }); }
});

test('process death after committed reservation leaves a non-replayable durable liability', async () => {
  await fixture(async (ledger, path) => {
    const windowHash = fill(ledger);
    const source = `import {FiniteLearningStudyLedger} from ${JSON.stringify(new URL('./finiteLearningStudy.js', import.meta.url).href)};
      const ledger=new FiniteLearningStudyLedger(${JSON.stringify(path)},${JSON.stringify(config())},()=>${instant});
      ledger.reserve(${JSON.stringify(request(windowHash))});process.exit(73);`;
    await assert.rejects(execute(process.execPath, ['--input-type=module', '-e', source], { timeout: 15_000, windowsHide: true }),
      (error: unknown) => (error as { code: number }).code === 73);
    assert.equal(ledger.status().inFlight, 1);
    assert.equal(ledger.status().liabilityCents, 20);
    assert.equal(ledger.reserve(request(windowHash)).execute, false);
    assert.equal(ledger.reserve({ ...request(windowHash), phase: 'api_candidate', idempotencyKey: 'candidate-key' }).code, 'in_flight');
  });
});

test('clock regression durably blocks, and malformed settlement cannot discharge a reservation', async () => {
  await fixture((ledger, path) => {
    const windowHash = fill(ledger), first = ledger.reserve(request(windowHash));
    for (const patch of [{ state: 'unknown', actualCents: 0 }, { actualCents: -1 }, { actualCents: Number.NaN },
      { receiptHash: 'untrusted-text' }, { fence: 0 }]) {
      assert.equal(ledger.settle({ idempotencyKey: 'analysis-key', fence: first.fence!, state: 'succeeded',
        actualCents: 10, receiptHash: hash('e'), ...patch }).ok, false);
      assert.equal(ledger.status().liabilityCents, 20);
    }
    const regressed = new FiniteLearningStudyLedger(path, config(), () => instant - 1);
    try {
      assert.equal(regressed.recordCompleted(completed(101)).code, 'clock_regressed');
      assert.equal(ledger.status().state, 'blocked');
    } finally { regressed.close(); }
  });
});

test('overruns and failed receipts retain actual costs and stop rather than consuming an automatic retry', async () => {
  for (const outcome of [{ state: 'succeeded', actualCents: 51 }, { state: 'failed', actualCents: 7 }]) {
    await fixture(ledger => {
      const windowHash = fill(ledger), first = ledger.reserve(request(windowHash));
      ledger.settle({ idempotencyKey: 'analysis-key', fence: first.fence!, ...outcome, receiptHash: hash('e') });
      assert.equal(ledger.status().liabilityCents, outcome.actualCents);
      assert.equal(ledger.status().state, 'blocked');
      assert.equal(ledger.reserve({ ...request(windowHash), phase: 'api_candidate', idempotencyKey: 'candidate-key' }).ok, false);
    });
  }
});

test('absolute expiry and explicit stop persist, while in-flight costs cannot be erased by stopping', async () => {
  await fixture((ledger, path) => {
    const windowHash = fill(ledger); ledger.reserve(request(windowHash));
    const expired = new FiniteLearningStudyLedger(path, config(), () => Date.parse(config().expiresAt));
    try {
      assert.equal(expired.reserve({ ...request(windowHash), phase: 'api_candidate', idempotencyKey: 'candidate-key' }).code, 'expired');
      assert.equal(expired.status().state, 'stopped');
      assert.equal(expired.status().liabilityCents, 20);
      ledger.stop('operator_stop');
      assert.equal(ledger.status().liabilityCents, 20);
      assert.equal(ledger.recordCompleted(completed(101)).ok, false);
    } finally { expired.close(); }
  });
});

test('study identity, scope, budget and predecessor cannot be changed by reopening the same ledger', async () => {
  await fixture((_ledger, path) => {
    for (const patch of [{ studyId: 'another-study' }, { maximumCents: 500 }, { predecessorHash: hash('f') },
      { identity: { ...identity, agentId: 'other-worker' } }, { expiresAt: '2026-10-23T22:00:00.000Z' }]) {
      assert.throws(() => new FiniteLearningStudyLedger(path, { ...config(), ...patch }, () => instant), /configuration_conflict/);
    }
  });
});

test('terminal settlement repeats only its exact receipt; unknown settlement reconciliation never unblocks study', async () => {
  await fixture(ledger => {
    const windowHash = fill(ledger), input = request(windowHash), first = ledger.reserve(input);
    const settled = { idempotencyKey: input.idempotencyKey, fence: first.fence!, state: 'succeeded',
      actualCents: 10, receiptHash: hash('e') };
    ledger.settle({ ...settled, state: 'unknown', actualCents: null });
    assert.equal(ledger.settle(settled).ok, true);
    assert.equal(ledger.status().state, 'blocked');
    assert.equal(ledger.status().liabilityCents, 10);
    assert.equal(ledger.settle(settled).code, 'duplicate_settlement');
    assert.equal(ledger.settle({ ...settled, actualCents: 0 }).code, 'settlement_conflict');
    assert.equal(ledger.reserve({ ...input, phase: 'api_candidate', idempotencyKey: 'candidate-key' }).ok, false);
  });
});
