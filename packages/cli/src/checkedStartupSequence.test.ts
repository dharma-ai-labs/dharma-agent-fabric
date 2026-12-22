import assert from 'node:assert/strict';
import test from 'node:test';
import {runCheckedStartupSequence, type StartupEffect} from './checkedStartupSequence.js';

function recorder() {
  const trace: string[] = [];
  const effect = (name: string, value: unknown = name): StartupEffect => async () => {trace.push(name); return value;};
  const check = async () => {trace.push('check');}, assertCurrent = () => {trace.push('local');};
  return {trace, effect, check, assertCurrent};
}

test('one check stands between two effects, and one stands before the first and after the last', async () => {
  const f = recorder();
  assert.deepEqual(await runCheckedStartupSequence(function* (): Generator<StartupEffect, unknown[], unknown> {
    return [yield f.effect('a'), yield f.effect('b')];
  }, f.check, f.assertCurrent), ['a', 'b']);
  assert.deepEqual(f.trace, ['check', 'local', 'a', 'check', 'local', 'b', 'check']);
});

test('a refused check stops before the next effect', async () => {
  const f = recorder(); let checks = 0;
  await assert.rejects(runCheckedStartupSequence(function* (): Generator<StartupEffect, void, unknown> {
    yield f.effect('a'); yield f.effect('b');
  }, async () => {if (++checks === 2) throw new Error('synthetic-refusal');}, f.assertCurrent), /synthetic-refusal/);
  assert.deepEqual(f.trace, ['local', 'a']);
});

test('a lifetime that ends after the check stops the effect without another yield', async () => {
  const f = recorder(); let ended = false;
  await assert.rejects(runCheckedStartupSequence(function* (): Generator<StartupEffect, void, unknown> {
    yield f.effect('a'); ended = true; yield f.effect('b');
  }, f.check, () => {if (ended) throw new Error('synthetic-expiry');}), /synthetic-expiry/);
  assert.deepEqual(f.trace, ['check', 'a', 'check']);
});

test('a sequence that handles a failed effect or a refused check gets a new check before it goes on', async () => {
  const f = recorder(); let refuse = false;
  const check = async () => {f.trace.push('check'); if (refuse) {refuse = false; throw new Error('synthetic-refusal');}};
  await runCheckedStartupSequence(function* (): Generator<StartupEffect, void, unknown> {
    try {yield async () => {f.trace.push('fails'); throw new Error('synthetic-failure');};} catch { /* Handled. */ }
    try {yield async () => {f.trace.push('withdrawn'); refuse = true;};} catch { /* Handled. */ }
    yield f.effect('last');
  }, check, () => {});
  assert.deepEqual(f.trace, ['check', 'fails', 'check', 'withdrawn', 'check', 'check', 'last', 'check']);
});
