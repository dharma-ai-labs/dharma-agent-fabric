import type { ChildProcess } from 'node:child_process';
import { watchOwnedChild } from './ownedChildLifecycle.js';

/** The receiver's exit code when a checked release is ready and its own work has ended. */
export const RELAY_UPDATE_READY_EXIT = 87;
/** A hosted supervisor's exit code when its host must start the registered release again. */
export const RELAY_HOSTED_RESTART_EXIT = 86;

/**
 * Runs the registered startup command in place of this process, and again each time that release has updated itself.
 * The service manager keeps watching this process: asking it to start the new release would end this one, and Windows
 * Task Scheduler does not start a task again because it exited with an error.
 */
export async function hostRelay(input: { signal: AbortSignal; start: () => ChildProcess }): Promise<number> {
  while (!input.signal.aborted) {
    const child = input.start();
    const owned = watchOwnedChild(child);
    let stopping: Promise<void> | undefined;
    const stop = () => { stopping ??= owned.stop(); void stopping.catch(() => {}); };
    input.signal.addEventListener('abort', stop, { once: true });
    try {
      if (input.signal.aborted) stop();
      await owned.exited;
      if (stopping) await stopping;
    } finally { input.signal.removeEventListener('abort', stop); }
    if (input.signal.aborted) break;
    if (child.exitCode !== RELAY_HOSTED_RESTART_EXIT) return child.pid && child.exitCode !== null ? child.exitCode : 1;
  }
  return 0;
}
