import type { ChildProcess } from 'node:child_process';

/** The receiver's exit code when a checked release is ready and its own work has ended. */
export const RELAY_UPDATE_READY_EXIT = 87;
/** A hosted supervisor's exit code when its host must start the registered release again. */
export const RELAY_HOSTED_RESTART_EXIT = 86;

export async function hostRelay(_input: { signal: AbortSignal; start: () => ChildProcess }): Promise<number> {
  throw new Error('not_implemented');
}
