export type RepositoryReadinessObservation = {
  state: 'absent' | 'accepted' | 'processing' | 'published' | 'blocked';
  ready: boolean;
  candidateId: string | null;
};

export type RepositoryReadinessResult = RepositoryReadinessObservation & {
  outcome: 'ready' | 'blocked' | 'pending';
  attempts: number;
  code?: string;
};

export type RepositoryReadinessProgress = RepositoryReadinessObservation & {
  attempts: number;
  elapsedMs: number;
  maximumWaitMs: number;
};

export async function waitForRepositoryReadiness(
  observe: () => Promise<RepositoryReadinessObservation>,
  options: {
    maximumWaitMs?: number;
    intervalMs?: number;
    now?: () => number;
    wait?: (delayMs: number) => Promise<void>;
    onProgress?: (progress: RepositoryReadinessProgress) => void;
    explainPending?: () => Promise<string | null>;
    /** One step toward readiness after each pending observation, such as setup's own activation pass.
     * Its failure never changes the result: the next observation decides. */
    /** Resolves false when it did no work, which uses no interval; a failure may ask for one earlier retry
     * with a `retryAfterMs` shorter than the interval. */
    advance?: (observed: RepositoryReadinessObservation, context: { deadline: number }) => Promise<boolean | void>;
    /** At most one advance pass per interval, so a failing pass is not repeated every observation. */
    advanceIntervalMs?: number;
  } = {},
): Promise<RepositoryReadinessResult> {
  const maximumWaitMs = options.maximumWaitMs ?? 300_000;
  const intervalMs = options.intervalMs ?? 5_000;
  if (!Number.isSafeInteger(maximumWaitMs) || maximumWaitMs < 0
    || !Number.isSafeInteger(intervalMs) || intervalMs < 1) {
    throw new Error('Invalid repository readiness wait bounds.');
  }
  const now = options.now ?? Date.now;
  const wait = options.wait ?? ((delayMs: number) => new Promise<void>(resolve => setTimeout(resolve, delayMs)));
  const deadline = now() + maximumWaitMs;
  const advanceIntervalMs = options.advanceIntervalMs ?? 60_000;
  let nextAdvanceAt = -Infinity;
  let earlyRetryUsed = false;
  let advanceCode: string | null = null;
  for (let attempts = 1; ; attempts += 1) {
    const observed = await observe();
    if (observed.ready) return { ...observed, outcome: 'ready', attempts };
    if (observed.state === 'blocked') return { ...observed, outcome: 'blocked', attempts };
    const remaining = deadline - now();
    if (remaining <= 0) {
      // A diagnostic lookup must never change the readiness result itself.
      // The waiter's own failed step is the most direct reason; otherwise the relay's record explains it.
      const code = advanceCode ?? await options.explainPending?.().catch(() => null);
      return { ...observed, outcome: 'pending', attempts, ...(code ? { code } : {}) };
    }
    if (options.advance && now() >= nextAdvanceAt) {
      // The interval starts when a pass begins, and only for a pass that ran.
      const startedAt = now();
      try {
        if (await options.advance(observed, { deadline }) !== false) nextAdvanceAt = startedAt + advanceIntervalMs;
        advanceCode = null;
      } catch (error) {
        const { code, retryAfterMs } = (error ?? {}) as { code?: unknown; retryAfterMs?: unknown };
        advanceCode = typeof code === 'string' && /^[a-z][a-z0-9_]{0,63}(?::[a-z0-9_]{1,32})?$/.test(code)
          ? code : 'setup_skill_activation_failed';
        // One earlier retry, such as after a lock another process held for a moment.
        const early = !earlyRetryUsed && typeof retryAfterMs === 'number' && retryAfterMs > 0 && retryAfterMs < advanceIntervalMs;
        if (early) earlyRetryUsed = true;
        nextAdvanceAt = startedAt + (early ? retryAfterMs as number : advanceIntervalMs);
      }
    }
    options.onProgress?.({ ...observed, attempts, elapsedMs: maximumWaitMs - remaining, maximumWaitMs });
    // A long step may have used part of the window.
    await wait(Math.min(intervalMs, Math.max(0, deadline - now())));
  }
}
