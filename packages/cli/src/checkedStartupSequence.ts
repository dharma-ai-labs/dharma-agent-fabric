export type StartupEffect = () => Promise<unknown>;
/** A startup written as a generator: it yields each effect and cannot await anything itself. */
export type StartupSequence<T> = () => Generator<StartupEffect, T, unknown>;

/** Runs the yielded effects in order with one check between two of them, where separate steps check twice in a row.
 * Only the sequence's synchronous code can run between a check and the next effect, so the check after one effect is
 * also the fresh check before the next. An effect or check that fails never counts: if the sequence handles the error
 * and yields again, a new check runs first. */
export async function runCheckedStartupSequence<T>(sequence: StartupSequence<T>, check: () => Promise<void>,
  assertCurrent: () => void): Promise<T> {
  const body = sequence();
  let checked = false, resume = () => body.next();
  for (;;) {
    const next = resume();
    try {
      if (!checked) await check();
      if (next.done) return next.value;
      // Local lifetime state is read again here, with no yield before the effect.
      assertCurrent();
      checked = false;
      const value = await next.value();
      await check();
      checked = true;
      resume = () => body.next(value);
    } catch (error) {checked = false; resume = () => body.throw(error);}
  }
}
