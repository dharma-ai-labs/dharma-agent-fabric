import type { ChildProcess } from 'node:child_process';
import { watchOwnedChild } from './ownedChildLifecycle.js';
import type { RelayChildExit } from './relayChildFailure.js';
import { RELAY_UPDATE_READY_EXIT } from './relayHost.js';

export function relayRestartDelayMs(consecutiveShortRuns: number): number {
  return Math.min(30_000, 1_000 * 2 ** Math.min(Math.max(0, consecutiveShortRuns - 1), 5));
}

async function waitForRestart(delayMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return;
  await new Promise<void>((resolveWait) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolveWait();
    };
    const timer = setTimeout(finish, delayMs);
    signal.addEventListener('abort', finish, { once: true });
  });
}

export async function superviseRelay(input: {
  start: () => ChildProcess;
  signal: AbortSignal;
  now?: () => number;
  wait?: (delayMs: number, signal: AbortSignal) => Promise<void>;
  onExit?: (exit: RelayChildExit) => void | Promise<void>;
}): Promise<{ restarts: number; updateReady?: true }> {
  const now = input.now || Date.now;
  const wait = input.wait || waitForRestart;
  let consecutiveShortRuns = 0;
  let restarts = 0;

  while (!input.signal.aborted) {
    const startedAt = now();
    let child: ChildProcess;
    try {
      child = input.start();
    } catch {
      consecutiveShortRuns += 1;
      restarts += 1;
      await wait(relayRestartDelayMs(consecutiveShortRuns), input.signal);
      continue;
    }

    const owned = watchOwnedChild(child);
    let stopFailed!: (error: unknown) => void;
    const failedStop = new Promise<never>((_resolve, reject) => { stopFailed = reject; });
    let stopping: Promise<void> | undefined;
    const stop = () => { stopping ??= owned.stop(); void stopping.catch(stopFailed); };
    child.on('error', stop);
    input.signal.addEventListener('abort', stop, { once: true });
    try {
      if (input.signal.aborted || owned.failed) stop();
      await Promise.race([owned.exited, failedStop]);
      if (stopping) await stopping;
    } finally {
      input.signal.removeEventListener('abort', stop);
      child.removeListener('error', stop);
    }
    if (input.signal.aborted) break;
    if (child.exitCode === RELAY_UPDATE_READY_EXIT) return { restarts, updateReady: true };

    // A diagnostic write must never stop the restart loop.
    try {
      await input.onExit?.({ pid: child.pid ?? null, exitCode: child.exitCode, signal: child.signalCode });
    } catch { /* The next exit tries again. */ }
    consecutiveShortRuns = now() - startedAt >= 60_000 ? 1 : consecutiveShortRuns + 1;
    restarts += 1;
    await wait(relayRestartDelayMs(consecutiveShortRuns), input.signal);
  }

  return { restarts };
}
