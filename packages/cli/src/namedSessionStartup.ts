import type {StartupEffect, StartupSequence} from './checkedStartupSequence.js';
import {isNamedSessionStartupFailure, type NamedSessionStartupFailure} from './namedSessionStartupChild.js';

export async function waitForNamedSessionStartup<T>(input: {
  step<R>(operation: () => Promise<R>): Promise<R>;
  /** A setup scope's checked sequence. With it, one check stands between a wait and a status read instead of two. */
  sequence?<R>(effects: StartupSequence<R>): Promise<R>;
  assertActive(): Promise<void>;
  observe(): Promise<T>;
  maximumWaitMs?: number;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  readFailure?: () => NamedSessionStartupFailure | undefined;
}): Promise<T> {
  const maximumWaitMs = input.maximumWaitMs ?? 120_000;
  if (!Number.isSafeInteger(maximumWaitMs) || maximumWaitMs < 1 || maximumWaitMs > 120_000) {
    throw new Error('named_session_startup_failed');
  }
  const now = input.now ?? (() => performance.now());
  const sleep = input.sleep ?? (milliseconds => new Promise<void>(done => setTimeout(done, milliseconds)));
  const deadline = now() + maximumWaitMs;
  const pause = () => sleep(Math.min(250, deadline - now()));
  type Observation = {available: true; value: T} | {available: false};
  // Only transport observation failures are retryable; never swallow a scope refusal.
  const observe = async (): Promise<Observation> => {
    if (now() >= deadline) return {available: false};
    const refuseFailedChild = () => {
      const failure = input.readFailure?.();
      if (failure !== undefined) throw new Error(isNamedSessionStartupFailure(failure) ? failure : 'named_session_startup_failed');
    };
    refuseFailedChild();
    let observation: Observation;
    try {observation = {available: true, value: await input.observe()};}
    catch {observation = {available: false};}
    refuseFailedChild();
    return observation;
  };
  if (input.sequence) {
    const ready = await input.sequence(function* (): Generator<StartupEffect, {value: T} | null, unknown> {
      while (now() < deadline) {
        yield pause;
        if (now() >= deadline) break;
        const result = (yield observe) as Observation;
        if (now() >= deadline) break;
        if (result.available) return {value: result.value};
      }
      return null;
    });
    if (ready) return ready.value;
    throw new Error('named_session_startup_failed');
  }
  while (now() < deadline) {
    await input.step(pause);
    if (now() >= deadline) break;
    await input.assertActive();
    if (now() >= deadline) break;
    const result = await input.step(observe);
    if (now() >= deadline) break;
    if (result.available) return result.value;
  }
  throw new Error('named_session_startup_failed');
}
