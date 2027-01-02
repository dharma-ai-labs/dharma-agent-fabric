import { spawn, spawnSync } from 'node:child_process';
import { lstat, realpath, stat } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { providerLaunch, providerProcessEnvironment } from '@dharma-ai-labs/agent-fabric-provider-adapters';
import { relayProviderUnsafePath } from './relayProviderGuard.js';
import { relayRestartDelayMs } from './relaySupervisor.js';
import type { LocalSessionAttachment } from './sessionNames.js';
import { codexQueueWatchMode, releaseExitedWatcherLock, windowsTaskkillPath, type CodexQueueWatchMode } from './sessionWatchState.js';

/** One `sessions watch` per codex_queue name attached on this device, run and restarted by the relay supervisor. */
export interface CodexQueueWatchTarget {
  name: string; mode: CodexQueueWatchMode;
  /** Changes whenever the watcher must be restarted: another binding, thread or revision, or another wake consent. */
  key: string;
}
export interface CodexQueueWatchPlan {
  targets: CodexQueueWatchTarget[];
  /** Attached names the relay does not watch, with why (`binding_detached`, `device_revoked`, ...). */
  excluded: ReadonlyMap<string, string>;
}

export const MAX_CODEX_QUEUE_WATCHERS = 16;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The watchers to run: completed codex_queue attachments of this enrolled device whose platform binding is active.
 * `directory` maps names to their platform state; null when it could not be read (then the local attachment decides).
 * `revoked` means the platform refused this device outright: nothing is watched.
 */
export function codexQueueWatchPlan(input: { attachments: LocalSessionAttachment[];
  device: { organizationId: string; deviceId: string } | null; directory: ReadonlyMap<string, string> | null;
  revoked?: boolean }): CodexQueueWatchPlan {
  const targets: CodexQueueWatchTarget[] = [];
  const excluded = new Map<string, string>();
  for (const attachment of input.attachments) {
    if (attachment.provider !== 'codex' || attachment.delivery !== 'codex_queue') continue;
    const reason = !input.device ? 'device_not_enrolled'
      : input.revoked ? 'device_revoked'
      : attachment.pending || !attachment.threadId || !UUID.test(attachment.threadId) || !attachment.membershipId
        ? 'attachment_incomplete'
      : attachment.organizationId !== input.device.organizationId || attachment.deviceId !== input.device.deviceId
        ? 'attachment_other_device'
      : input.directory && input.directory.get(attachment.name) !== 'active'
        ? `binding_${input.directory.get(attachment.name) ?? 'missing'}`
      : targets.length >= MAX_CODEX_QUEUE_WATCHERS ? 'watcher_limit'
      : null;
    if (reason) { excluded.set(attachment.name, reason); continue; }
    const mode = codexQueueWatchMode(attachment);
    targets.push({ name: attachment.name, mode, key: JSON.stringify([attachment.bindingId, attachment.threadId!.toLowerCase(),
      attachment.revision, mode, attachment.wake?.consentedAt ?? null]) });
  }
  return { targets, excluded };
}

export interface CodexQueueWatcherExit { code: number | null; signal: string | null; failure: string | null }
export interface CodexQueueWatcherHandle {
  readonly pid: number | null;
  readonly exited: Promise<CodexQueueWatcherExit>;
  /** Ends the watcher and every process it started; rejects with `owned_child_stop_unconfirmed` when it cannot. */
  stop(): Promise<void>;
}
export interface CodexQueueWatcherRecord {
  state: 'running' | 'stopped' | 'error'; mode: CodexQueueWatchMode; pid: number | null; reason: string | null; restarts: number;
}

/**
 * Keeps exactly one watcher per target name: starts it when the relay starts and when a name is attached, stops it when
 * the name is detached, its binding leaves `active`, the device is revoked or the relay stops, and restarts it with the
 * relay's backoff (1 s doubling to 30 s; a run of a minute or more resets it) when it exits on its own. A changed target
 * (re-attach, another thread, a granted or withdrawn wake consent) is stopped before its replacement starts.
 */
export async function superviseCodexQueueWatchers(input: {
  signal: AbortSignal;
  plan: () => Promise<CodexQueueWatchPlan | null>;
  start: (target: CodexQueueWatchTarget) => Promise<CodexQueueWatcherHandle>;
  record: (name: string, record: CodexQueueWatcherRecord) => Promise<void>;
  intervalMs?: number;
  now?: () => number;
  wait?: (delayMs: number, signal: AbortSignal) => Promise<void>;
}): Promise<{ starts: number; restarts: number }> {
  const intervalMs = input.intervalMs ?? 10_000;
  const now = input.now ?? Date.now;
  const wait = input.wait ?? ((delayMs: number, signal: AbortSignal) => new Promise<void>(done => {
    const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); done(); };
    const timer = setTimeout(finish, delayMs);
    signal.addEventListener('abort', finish, { once: true });
    if (signal.aborted) finish();
  }));
  type Running = { target: CodexQueueWatchTarget; handle: CodexQueueWatcherHandle; startedAt: number; exit: CodexQueueWatcherExit | null };
  const running = new Map<string, Running>();
  const backoff = new Map<string, { shortRuns: number; until: number; restarts: number }>();
  const recorded = new Map<string, string>();
  let starts = 0;
  let restarts = 0;
  let stopFailed = false;
  let nudge = new AbortController();
  const record = async (name: string, value: CodexQueueWatcherRecord) => {
    // Only a change of state is written: an excluded name is not rewritten on every pass.
    const fingerprint = JSON.stringify([value.state, value.reason, value.pid, value.restarts]);
    if (recorded.get(name) === fingerprint) return;
    try { await input.record(name, value); recorded.set(name, fingerprint); } catch { /* the next change writes again */ }
  };
  const stop = async (name: string, entry: Running, reason: string) => {
    running.delete(name);
    try { await entry.handle.stop(); } catch {
      stopFailed = true;
      await record(name, { state: 'error', mode: entry.target.mode, pid: entry.handle.pid, reason: 'watcher_stop_unconfirmed',
        restarts: backoff.get(name)?.restarts ?? 0 });
      return;
    }
    await record(name, { state: 'stopped', mode: entry.target.mode, pid: null, reason, restarts: backoff.get(name)?.restarts ?? 0 });
  };
  try {
    while (!input.signal.aborted) {
      let plan: CodexQueueWatchPlan | null = null;
      try { plan = await input.plan(); } catch { plan = null; }
      if (input.signal.aborted) break;
      const at = now();
      // A watcher that ended by itself: record why and hold its restart for the backoff.
      for (const [name, entry] of running) {
        if (!entry.exit) continue;
        running.delete(name);
        const previous = backoff.get(name) ?? { shortRuns: 0, until: 0, restarts: 0 };
        const shortRuns = at - entry.startedAt >= 60_000 ? 1 : previous.shortRuns + 1;
        backoff.set(name, { shortRuns, until: at + relayRestartDelayMs(shortRuns), restarts: previous.restarts + 1 });
        restarts += 1;
        await record(name, { state: 'error', mode: entry.target.mode, pid: null,
          reason: entry.exit.failure ?? (entry.exit.signal ? 'watcher_signalled' : `watcher_exit_${entry.exit.code ?? 'unknown'}`),
          restarts: previous.restarts + 1 });
      }
      if (plan) {
        const wanted = new Map(plan.targets.map(target => [target.name, target]));
        for (const [name, entry] of [...running]) {
          const target = wanted.get(name);
          if (target && target.key === entry.target.key) continue;
          await stop(name, entry, target ? 'attachment_changed' : plan.excluded.get(name) ?? 'detached');
          if (target) backoff.delete(name);
        }
        for (const [name, reason] of plan.excluded) {
          if (!running.has(name)) await record(name, { state: 'stopped', mode: 'receive_only', pid: null, reason, restarts: 0 });
        }
        for (const target of plan.targets) {
          if (input.signal.aborted || running.has(target.name) || at < (backoff.get(target.name)?.until ?? 0)) continue;
          let handle: CodexQueueWatcherHandle;
          try { handle = await input.start(target); } catch (error) {
            const previous = backoff.get(target.name) ?? { shortRuns: 0, until: 0, restarts: 0 };
            backoff.set(target.name, { shortRuns: previous.shortRuns + 1, until: at + relayRestartDelayMs(previous.shortRuns + 1),
              restarts: previous.restarts });
            const code = error instanceof Error && /^[a-z][a-z0-9_]{0,79}$/.test(error.message) ? error.message : 'watcher_start_failed';
            await record(target.name, { state: 'error', mode: target.mode, pid: null, reason: code, restarts: previous.restarts });
            continue;
          }
          const entry: Running = { target, handle, startedAt: now(), exit: null };
          running.set(target.name, entry);
          starts += 1;
          void handle.exited.then(exit => { entry.exit = exit; nudge.abort(); });
          if (input.signal.aborted) break;
          await record(target.name, { state: 'running', mode: target.mode, pid: handle.pid, reason: null,
            restarts: backoff.get(target.name)?.restarts ?? 0 });
        }
      }
      // Woken early when a watcher exits, so its error is recorded without waiting for the next pass.
      nudge = new AbortController();
      if ([...running.values()].some(entry => entry.exit)) continue;
      await wait(intervalMs, AbortSignal.any([input.signal, nudge.signal]));
    }
  } finally {
    await Promise.all([...running].map(([name, entry]) => stop(name, entry, 'relay_stopped')));
  }
  if (stopFailed) throw new Error('owned_child_stop_unconfirmed');
  return { starts, restarts };
}

/**
 * The codex the relay itself runs: the first `codex` on the relay's provider PATH (`providerProcessEnvironment`), never
 * the caller's shell PATH. On Linux it must pass the relay's ownership guard, as for tasks; on Windows the npm shim is
 * resolved to its own target, as the relay launches it. Returns an absolute path for `--codex-command`.
 */
export async function relayVerifiedCodexPath(input: { env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform;
  unsafePath?: () => Promise<boolean> } = {}): Promise<string> {
  const platform = input.platform ?? process.platform;
  const source = input.env ?? process.env;
  const environment = providerProcessEnvironment(source);
  if (platform === 'linux' && await (input.unsafePath ?? (() => relayProviderUnsafePath('codex', { env: source })))()) {
    throw new Error('session_watch_codex_unsafe_path');
  }
  const searchPath = environment.PATH ?? environment.Path ?? '';
  if (platform === 'win32') {
    const launch = providerLaunch('codex', [], environment, platform);
    if (launch.command !== 'codex') return launch.command === process.execPath ? launch.argv[0]! : launch.command;
    for (const root of searchPath.split(';').filter(entry => isAbsolute(entry))) {
      for (const name of ['codex.exe', 'codex.com']) {
        try { if ((await stat(join(root, name))).isFile()) return join(root, name); } catch { /* next */ }
      }
    }
    throw new Error('session_watch_codex_unavailable');
  }
  // The first entry that has a codex, as execvp and the relay's guard find it; that exact entry was checked above.
  for (const root of searchPath.split(':')) {
    if (!root.startsWith('/')) {
      // A relative entry (an empty one means the current folder) is searched by execvp but not by this check: when it
      // holds a codex, refuse rather than run a later codex nobody checked.
      try { await lstat(`${root || '.'}/codex`); } catch { continue; }
      throw new Error('session_watch_codex_unsafe_path');
    }
    const candidate = `${root}/codex`;
    try { await lstat(candidate); } catch { continue; }
    try {
      const real = await realpath(candidate);
      if ((await stat(real)).isFile()) return real;
    } catch (error) {
      // A dangling link, such as one into an app that an update moved: macOS starts the next codex on PATH instead.
      if (platform === 'darwin' && (error as NodeJS.ErrnoException).code === 'ENOENT') continue;
    }
    throw new Error('session_watch_codex_unavailable');
  }
  throw new Error('session_watch_codex_unavailable');
}

/** The last error code the watcher printed (`code` or `code: text`), for the supervisor's record. */
export function watcherFailureCode(stderr: string): string | null {
  const lines = stderr.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  for (const line of lines.reverse()) {
    if (line.startsWith('{')) {
      try {
        const value = JSON.parse(line) as { stage?: unknown; code?: unknown };
        if (value.stage === 'session_watch_tick') return null;
        if (value.stage === 'session_watch_failure' && typeof value.code === 'string' && /^[a-z][a-z0-9_]{0,79}$/.test(value.code)) {
          return value.code;
        }
      } catch { /* not a record */ }
      continue;
    }
    const match = /^([a-z][a-z0-9_]{2,79})(?::|$)/.exec(line);
    if (match) return match[1]!;
  }
  return null;
}

/**
 * Starts one watcher process: this CLI's own entry under its own Node, `sessions watch` for one name with the verified
 * codex path, `--supervisor-pid` so an orphan ends itself, and no shell. On POSIX it leads its own process group, so a
 * stop reaches the `codex queue` it may be running; on Windows the stop ends the whole tree with taskkill.
 */
export function startCodexQueueWatcherProcess(input: { execPath: string; entry: string; target: CodexQueueWatchTarget;
  codexCommand: string; supervisorPid: number; env: NodeJS.ProcessEnv; platform?: NodeJS.Platform; graceMs?: number;
  /** Agent Fabric home: once the watcher has exited, a lock it left (killed with no cleanup) is released. */
  home?: string }): CodexQueueWatcherHandle {
  const platform = input.platform ?? process.platform;
  const graceMs = input.graceMs ?? 10_000;
  const args = [input.entry, 'sessions', 'watch', '--provider', 'codex', '--name', input.target.name,
    input.target.mode === 'wake' ? '--allow-wake' : '--receive-only', '--codex-command', input.codexCommand,
    '--supervisor-pid', String(input.supervisorPid), '--json'];
  const child = spawn(input.execPath, args, { shell: false, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'],
    env: input.env, detached: platform !== 'win32' });
  let tail = '';
  child.stderr!.setEncoding('utf8');
  child.stderr!.on('data', (chunk: string) => { tail = (tail + chunk).slice(-8192); });
  let exitedNow = false;
  const exited = new Promise<CodexQueueWatcherExit>(done => {
    child.once('error', () => { if (!child.pid) { exitedNow = true; done({ code: null, signal: null, failure: 'watcher_spawn_failed' }); } });
    child.once('exit', (code, signal) => {
      exitedNow = true;
      // A watcher that died by itself may leave the `codex queue` it was running; its group still holds it, so the
      // group id cannot have been reused. Ending it keeps a late queue write from racing the restarted watcher.
      if (platform !== 'win32' && child.pid) { try { process.kill(-child.pid, 'SIGKILL'); } catch { /* group already empty */ } }
      // Read the last stderr bytes once the stream ends, but never wait on it for long. The lock is released before
      // `exited` resolves, so a restart never meets the dead watcher's lock.
      let settled = false;
      const settle = () => {
        if (settled) return;
        settled = true;
        const release = input.home && child.pid ? releaseExitedWatcherLock(input.home, input.target.name, child.pid) : Promise.resolve();
        void release.finally(() => done({ code, signal, failure: watcherFailureCode(tail) }));
      };
      const timer = setTimeout(settle, 1_000);
      child.stderr!.once('close', () => { clearTimeout(timer); settle(); });
      if (child.stderr!.closed) { clearTimeout(timer); settle(); }
    });
  });
  const pause = (ms: number) => new Promise<void>(done => { const timer = setTimeout(done, ms); void exited.then(() => { clearTimeout(timer); done(); }); });
  const signalTree = async (signal: 'SIGTERM' | 'SIGKILL') => {
    if (exitedNow || !child.pid) return;
    if (platform === 'win32') {
      // taskkill /t walks the live tree from the watcher, so it must run before the watcher itself is gone.
      // Synchronous: while taskkill runs this process holds the watcher's handle, so its pid cannot be reused meanwhile.
      try { spawnSync(windowsTaskkillPath(), ['/pid', String(child.pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore', timeout: 10_000 }); }
      catch { /* confirmed below */ }
      if (!exitedNow) { try { child.kill(signal); } catch { /* confirmed below */ } }
      return;
    }
    try { process.kill(-child.pid, signal); } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') { try { child.kill(signal); } catch { /* confirmed below */ } }
    }
  };
  let stopping: Promise<void> | undefined;
  return Object.freeze({
    pid: child.pid ?? null,
    exited,
    stop() {
      stopping ??= (async () => {
        for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
          if (exitedNow) break;
          await signalTree(signal);
          await pause(graceMs);
        }
        if (!exitedNow) throw new Error('owned_child_stop_unconfirmed');
        await exited;
      })();
      return stopping;
    },
  });
}
