import type { RepositoryReadinessObservation } from './repositoryReadinessWait.js';
import { requireActiveSkillInstall, SkillActivationError, skillActivationErrorCode,
  type SkillActivationResult } from './skillActivationResult.js';

type Prepared = { bundle: { bundleId: string }; rollout: { id: string }; sourceRoot: string };
// The lock wait's timeout: its own text, or the fixed code it throws inside a setup host scope.
const LOCK_TIMEOUTS = new Set(['Timed out waiting for the workspace skill activation lock.', 'codex_setup_host_lock_timeout']);
const CODE = /^[a-z][a-z0-9_]{0,63}(?::[a-z0-9_]{1,32})?$/;

/** A cached preparation, or null once it is discarded because its bundle is already active (setup or the relay
 * activated it first): installing it again would post a second receipt. Shared by the relay and setup. */
export async function withoutActiveSkillUpdate<P extends Prepared>(entry: P | null, input: {
  activeBundleId: () => Promise<string | null>; discard: (prepared: P) => Promise<void>;
}): Promise<P | null> {
  if (!entry || entry.bundle.bundleId !== await input.activeBundleId()) return entry;
  await input.discard(entry);
  return null;
}

/** The relay's order, for the relay and for setup: its preparation cache first, then a fresh preparation.
 * A cached bundle that is already active is discarded, never installed again with a second receipt. */
export async function takeOrPrepareSkillUpdate<P extends Prepared>(input: {
  takeCached: () => Promise<P | null>;
  prepare: () => Promise<P | null>;
  activeBundleId: () => Promise<string | null>;
  discard: (prepared: P) => Promise<void>;
}): Promise<{ prepared: P | null; cached: boolean }> {
  const cached = await withoutActiveSkillUpdate(await input.takeCached(), input);
  return cached ? { prepared: cached, cached: true } : { prepared: await input.prepare(), cached: false };
}

/** Setup's own activation pass for its repository readiness wait. It runs under the relay's locks, takes the
 * relay's cache the same way, records its outcome where the relay records its own, and throws a fixed code. */
export function setupSkillActivationAdvance<P extends Prepared>(input: {
  withLocks: (deadline: number, operation: () => Promise<void>) => Promise<void>;
  takeCached: () => Promise<P | null>;
  /** A fresh preparation that stops once the wait deadline has passed. */
  prepare: (deadline: number) => Promise<P | null>;
  activeBundleId: () => Promise<string | null>;
  discard: (prepared: P) => Promise<void>;
  activate: (prepared: P) => Promise<{ status: unknown }>;
  record: (result: Omit<SkillActivationResult, 'at'>) => Promise<void>;
}) {
  /** Resolves false when the package is not published yet, so no pass ran. */
  return async (observed: RepositoryReadinessObservation, context: { deadline: number }): Promise<boolean> => {
    if (observed.state !== 'published') return false;
    let activating: P | null = null;
    try {
      await input.withLocks(context.deadline, async () => {
        const { prepared } = await takeOrPrepareSkillUpdate({ ...input, prepare: () => input.prepare(context.deadline) });
        if (!prepared) return;
        activating = prepared;
        requireActiveSkillInstall((await input.activate(prepared)).status);
      });
    } catch (error) {
      const own = (error as { code?: unknown } | null)?.code;
      // The relay most likely holds the lock for its own pass: worth one earlier retry.
      const busy = error instanceof Error && LOCK_TIMEOUTS.has(error.message);
      const code = busy ? 'skill_activation_lock_busy' : typeof own === 'string' && CODE.test(own) ? own
        : skillActivationErrorCode(error, activating ? 'activation' : 'preparation');
      const failed = activating as P | null;
      await input.record({ outcome: 'failed', rolloutId: failed?.rollout.id ?? null,
        bundleId: failed?.bundle.bundleId ?? null, errorCode: code }).catch(() => undefined);
      throw Object.assign(new SkillActivationError(code, 'Setup could not activate the shared repository package.'),
        busy ? { retryAfterMs: 15_000 } : {});
    }
    const done = activating as P | null;
    await input.record(done
      ? { outcome: 'activated', rolloutId: done.rollout.id, bundleId: done.bundle.bundleId, errorCode: null }
      : { outcome: 'no_rollout', rolloutId: null, bundleId: null, errorCode: null }).catch(() => undefined);
    return true;
  };
}
