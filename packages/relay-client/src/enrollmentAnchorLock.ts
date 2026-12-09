import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {link, lstat, mkdir, open, readFile, readdir, readlink, rename, unlink} from 'node:fs/promises';
import {basename, dirname, join} from 'node:path';
import type {HostOperationFence} from './hostOperationScope.js';

export interface EnrollmentAnchorLockRelease {
  (): Promise<void>;
  assertHeld(): Promise<void>;
}

// Adapted from the CLI PID-lock publication pattern. Fully initialized owner
// files are published by hard link, never by an overwriting rename.
// A recovery mutex serializes dead-primary cleanup. A recovery mutex whose owner
// is provably gone (its PID is not running, or now names a process that started
// after the mutex was written) is reclaimed under a second guard, <lock>.reclaim,
// so two reclaimers never act on one mutex (see reclaimRecoveryMarker). A mutex
// whose contents are not a PID, or whose owner may still be running, is preserved
// for explicit recovery.
// A primary lock whose PID is running counts as dead only when that process runs
// another program and started after the lock was written (see primaryPidReused).
// Owner contents are flushed before publication, so a live owner's file always
// holds its PID. Contents that cannot be a PID have no owner and count as dead,
// so they are quarantined under the mutex like any dead owner (#417), including
// the empty or NUL lock a host crash can leave (#484).
// That candidate flush happens once, before the mutex: a flush under the mutex could commit
// the mutex link without its later unlink, and a hard reset would then leave an
// abandoned mutex. Nothing is flushed while the mutex exists: only link, unlink,
// rename, lstat, readFile and process.kill run under it. For the same reason a
// waiter keeps the mutex untouched while the lock has a live owner: every mutex
// that exists is one a hard reset can leave behind. A failed flush, of the
// candidate or of the lock folder, is connection_anchor_lock_flush_failed, and an
// unflushed candidate is never published.
//
// Folder flush after publication, per OS. None of this is a crash-safety claim:
// it narrows the window in which a published link can be lost, nothing more.
// - Linux: fsync on the folder commits the new directory entry (ext4, xfs, btrfs).
// - macOS: fsync on the folder is accepted, but without F_FULLFSYNC the drive may
//   still hold the entry in its cache.
// - Windows: Node cannot open a folder handle to flush, so nothing is flushed;
//   NTFS records the metadata change in its own journal.
// The folder is flushed only after the recovery mutex is gone, for the reason above.
// The primary locks (device:inode) this process holds now, so a primary that names this process's own PID but is
// not among them is known to be left by an earlier process that had the PID.
const heldPrimaryLocks = new Set<string>();

export async function acquireEnrollmentAnchorLock(
  lockPath: string, scope?: HostOperationFence, timeoutMs = 10_000, options: AnchorLockReclaimOptions = {},
): Promise<EnrollmentAnchorLockRelease> {
  const step = <T>(operation: () => Promise<T>) => scope ? scope.step(operation) : operation();
  type Owned = {dev: bigint; ino: bigint; mtimeNs?: bigint; writtenAt?: number; changedAt?: number};
  const owned = new Map<string, Owned | null>();
  const directory = dirname(lockPath);
  let namespace: Owned | undefined;
  const assertNamespace = async () => {
    if (process.platform === 'win32') return;
    const value = await lstat(directory, {bigint: true});
    if (!value.isDirectory() || value.isSymbolicLink() || typeof process.getuid !== 'function'
      || value.uid !== BigInt(process.getuid()) || (value.mode & 0o077n) !== 0n
      || namespace && (value.dev !== namespace.dev || value.ino !== namespace.ino)) {
      throw Error('connection_anchor_lock_invalid');
    }
    namespace ??= {dev: value.dev, ino: value.ino};
  };
  const metadata = async (path: string): Promise<Owned> => {
    const value = await lstat(path, {bigint: true});
    if (!value.isFile() || value.isSymbolicLink()) throw Error('connection_anchor_lock_invalid');
    return {dev: value.dev, ino: value.ino, mtimeNs: value.mtimeNs, writtenAt: Number(value.mtimeMs),
      changedAt: Number(value.ctimeMs)};
  };
  const cleanup = async (path: string) => {
    if (!owned.has(path)) return;
    try {
      await assertNamespace();
      const expected = owned.get(path);
      if (!expected) throw Error();
      let current: Owned;
      try {current = await metadata(path);}
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        owned.delete(path); return;
      }
      if (current.dev !== expected.dev || current.ino !== expected.ino) throw Error();
      await unlink(path);
      owned.delete(path);
    } catch {throw Error('connection_anchor_lock_cleanup_unconfirmed');}
  };
  const prepare = async () => {
    const candidate = `${lockPath}.${process.pid}.${randomUUID()}.candidate`;
    await step(async () => {
      await assertNamespace();
      const file = await open(candidate, 'wx', 0o600);
      try {
        // Owned before any byte is written, so a failed write or flush removes it.
        owned.set(candidate, null);
        owned.set(candidate, await metadata(candidate));
        await file.writeFile(`${process.pid}\n`);
        try {await file.sync();} catch (cause) {throw Error('connection_anchor_lock_flush_failed', {cause});}
      } finally {await file.close();}
    });
    return candidate;
  };
  const publish = (candidate: string, path: string) => step(async () => {
    await assertNamespace();
    await link(candidate, path);
    owned.set(path, owned.get(candidate)!);
  });
  // On Windows a PID this user cannot open (EPERM) still has a process: alive, like any running PID, which may
  // still have taken the PID after the owner died (see primaryPidReused).
  const owner = async (path: string) => {
    let identity: Owned, text: string;
    try {
      identity = await step(() => metadata(path));
      text = (await step(() => readFile(path, 'utf8'))).trim();
    } catch (error) {
      // Unreadable Windows ownership is unknown, not absent. The caller waits
      // under its existing deadline/fence without reclaiming this owner.
      if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') return null;
      throw error;
    }
    // process.kill refuses anything above this range, so no such owner can be checked.
    if (!/^[1-9][0-9]*$/.test(text) || Number(text) > 0x7fffffff) {
      return {identity, alive: false, pid: undefined};
    }
    let alive = true;
    try {await step(async () => {process.kill(Number(text), 0);});}
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ESRCH') alive = false;
      else if (!(process.platform === 'win32' && code === 'EPERM')) throw error;
    }
    return {identity, alive, pid: Number(text)};
  };
  // undefined means the path is absent. null still means ownership is unknown.
  const inspect = async (path: string) => {
    try {return await owner(path);}
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return undefined;
    }
  };
  const pause = () => step(() => new Promise<void>(accept => setTimeout(accept, 25)));
  // A primary whose PID is running counts as dead only when that process runs another program than this runtime
  // and started after the lock was written: a live relay of ours, elevated or not, is always waited for, and a start
  // time or program that cannot be read keeps the lock. The start time is read before the mutex, once per lock file,
  // and only for a lock old enough that a live owner may hold it for long; under the mutex only this verdict is
  // looked up, so nothing is spawned there.
  const reusedPrimary = new Map<string, boolean>();
  const primaryKey = (identity: Owned) => `${identity.dev}:${identity.ino}:${identity.mtimeNs}`;
  const heldKey = (identity: Owned) => `${identity.dev}:${identity.ino}`;
  const primaryPidReused = async (holder: {identity: Owned; pid?: number}) => {
    if (holder.pid === undefined) return false;
    const key = primaryKey(holder.identity);
    if (!reusedPrimary.has(key)) {
      if (Date.now() - holder.identity.changedAt! < reuseCheckAgeMs) return false;
      // This process's own PID: it wrote the lock only if it holds it now, so no clock or OS answer is needed.
      reusedPrimary.set(key, holder.pid === process.pid ? !heldPrimaryLocks.has(heldKey(holder.identity))
        : await step(() => ownerPidReused(holder.pid!, holder.identity.writtenAt!, options,
          {ownRuntimeUnverifiable: true})));
    }
    return reusedPrimary.get(key)!;
  };
  const flushFolder = () => step(async () => {
    if (process.platform === 'win32') return;
    try {
      const folder = await open(directory, 'r');
      try {await folder.sync();} finally {await folder.close();}
    } catch (cause) {throw Error('connection_anchor_lock_flush_failed', {cause});}
  });
  // A live owner holds the recovery mutex for a few file operations. Only a mutex at least this old is
  // checked for a reused PID, once per mutex, so a waiter does not ask the OS for a start time on every retry.
  const reuseCheckAgeMs = options.reuseCheckAgeMs ?? 30_000, reuseChecked = new Set<string>();
  try {
    await step(() => mkdir(directory, {recursive: true, mode: 0o700}));
    await step(assertNamespace);
    const candidate = await prepare();
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (Date.now() >= deadline) throw Error('connection_anchor_busy');
      // This read-only check can only decide to wait. It changes nothing, so a
      // stale answer costs one more retry, and the owner is inspected again under
      // the mutex before anything is published or quarantined.
      const holder = await inspect(lockPath);
      if (holder === null || holder?.alive && !await primaryPidReused(holder)) {await pause(); continue;}
      // Every primary publication participates in this mutex. An exiting owner
      // may release its primary during inspection, but no replacement can publish
      // until the inspector releases the mutex.
      const recovery = lockPath + '.recovery';
      let recovering = false;
      try {await publish(candidate, recovery); recovering = true;}
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const current = await inspect(recovery);
        if (current?.pid !== undefined) {
          let reason: AnchorLockReclaimReason | undefined = current.alive ? undefined : 'owner_not_running';
          const key = `${current.identity.dev}:${current.identity.ino}`;
          // The age is from the link (ctime): a candidate may be written well before it becomes the mutex.
          if (!reason && Date.now() - current.identity.changedAt! >= reuseCheckAgeMs && !reuseChecked.has(key)) {
            reuseChecked.add(key);
            if (await step(() => ownerPidReused(current.pid!, current.identity.writtenAt!, options))) reason = 'owner_pid_reused';
          }
          // Reclaimed: try again at once. Not reclaimed (another reclaim holds the guard, or the mutex changed): wait.
          if (reason && await reclaimRecoveryMarker({lockPath, guardSource: candidate, step, trigger: 'start', options,
            marker: {dev: current.identity.dev, ino: current.identity.ino, mtimeNs: current.identity.mtimeNs!,
              pid: current.pid, writtenAt: current.identity.writtenAt!}, reason}) !== undefined) continue;
        } else if (current && !current.alive) throw Error('connection_anchor_recovery_required');
      }
      if (recovering) {
        let published = false, reclaimed: AnchorLockReclaim | undefined;
        try {
          try {
            await publish(candidate, lockPath);
            await cleanup(candidate);
            published = true;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          }
          const current = published ? undefined : await inspect(lockPath);
          const reused = current?.alive === true && current.pid !== undefined
            && reusedPrimary.get(primaryKey(current.identity)) === true
            && !(current.pid === process.pid && heldPrimaryLocks.has(heldKey(current.identity)));
          if (current && (!current.alive || reused)) {
            const quarantine = `${lockPath}.dead.${randomUUID()}`;
            try {
              await step(async () => {
                await rename(lockPath, quarantine);
                owned.set(quarantine, current.identity);
              });
              if (reused) reclaimed = reclaimEvent(lockPath, 'primary', 'owner_pid_reused',
                {pid: current.pid!, writtenAt: current.identity.writtenAt!}, 'start');
              await cleanup(quarantine);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            }
          }
        } finally {
          // Recorded once the mutex cleanup has run, and also when a cleanup failed: the lock was already moved away.
          try {await cleanup(recovery);}
          finally {if (reclaimed) await recordReclaim(directory, reclaimed, options);}
        }
        if (published) {
          await flushFolder();
          let released: Promise<void> | undefined;
          const held = heldKey(owned.get(lockPath)!);
          heldPrimaryLocks.add(held);
          const release = () => released ??= cleanup(lockPath).finally(() => {heldPrimaryLocks.delete(held);});
          return Object.assign(release, {assertHeld: async () => {
            if (released) throw Error('connection_anchor_lock_invalid');
            await step(assertNamespace);
            const expected = owned.get(lockPath), actual = await step(() => metadata(lockPath));
            if (!expected || actual.dev !== expected.dev || actual.ino !== expected.ino) throw Error('connection_anchor_lock_invalid');
          }});
        }
      }
      await pause();
    }
  } catch (error) {
    let failed = false;
    for (const path of owned.keys()) try {await cleanup(path);} catch {failed = true;}
    if (failed) throw Error('connection_anchor_lock_cleanup_unconfirmed');
    if (!scope) throw error;
    await scope.assert();
    if (error instanceof Error && ['connection_anchor_busy', 'connection_anchor_recovery_required',
      'connection_anchor_lock_invalid', 'connection_anchor_lock_flush_failed'].includes(error.message)) throw error;
    throw Error('connection_anchor_lock_unavailable');
  }
}

export type AnchorLockReclaimReason = 'owner_not_running' | 'owner_pid_reused';

/** One reclaimed marker (schemas/local-anchor-lock-reclaim.schema.json). No path, no error text. */
export interface AnchorLockReclaim {
  schema: 'dharma.local-anchor-lock-reclaim/v1';
  event: 'anchor_lock_marker_reclaimed';
  at: string;
  /** The lock's file name only. */
  lock: string;
  /** recovery: the mutex <lock>.recovery. guard: <lock>.reclaim, held while a recovery mutex is reclaimed.
   * primary: the lock itself, when its PID now names a process of another program that started after it. */
  marker: 'recovery' | 'guard' | 'primary';
  reason: AnchorLockReclaimReason;
  ownerPid: number;
  markerWrittenAt: string;
  trigger: 'start' | 'stop';
  by: number;
  /** How many of the owner's candidates went with a recovery marker; absent when none. */
  candidates?: number;
}

/** ownRuntimeUnverifiable: a process running this same runtime, or one whose program cannot be read, gets no start
 * time. Only the primary-lock check asks for it: a live owner of ours holds a primary for a whole operation, so only
 * the start time would stand between it and a takeover. A mutex or guard is held for a few file operations, so its
 * age check already rules that out, and a PID our own runtime took after a dead owner must still count as reused. */
export interface ProcessStartCheck {ownRuntimeUnverifiable?: boolean}

export interface AnchorLockReclaimOptions {
  /** When the process that now has this PID started, in ms since the epoch; null when it cannot be read. */
  processStartedAt?: (pid: number, check?: ProcessStartCheck) => Promise<number | null>;
  /** How old (from its link) a mutex or guard whose PID is running must be before its start time is checked; 30 s. */
  reuseCheckAgeMs?: number;
  /** Records each reclaim. By default one JSON line goes to stderr and to reclaims.log in the lock folder. */
  onReclaim?: (event: AnchorLockReclaim) => Promise<void> | void;
}

// A start time must be this much later than the marker before its PID counts as reused. It absorbs the
// one-second precision of the Linux boot time and the macOS start time, and small clock steps.
const START_AFTER_MARKER_MS = 5_000;
// A live owner holds a mutex or guard for a few file operations; only one at least this old is checked for reuse.
const REUSE_CHECK_AGE_MS = 30_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Linux: a process's start from /proc/<pid>/stat and the btime line of /proc/stat. */
export function parseLinuxProcessStart(stat: string, procStat: string): number | null {
  // Field 22, starttime, counted after the parenthesized command name, which may itself hold spaces or parentheses.
  const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? '';
  const boot = /^btime ([0-9]{1,12})$/m.exec(procStat);
  // /proc reports start ticks at USER_HZ, which is 100 on every Linux architecture.
  return boot && /^[0-9]{1,20}$/.test(ticks) ? Number(boot[1]) * 1000 + Number(ticks) * 10 : null;
}

/** macOS: `ps -o lstart=` run with LC_ALL=C and TZ=UTC, such as "Wed Dec  9 07:09:57 2026". */
export function parseMacProcessStart(text: string): number | null {
  const match = /^[A-Z][a-z]{2} ([A-Z][a-z]{2}) +([0-9]{1,2}) ([0-9]{2}):([0-9]{2}):([0-9]{2}) ([0-9]{4})$/.exec(text.trim());
  const month = match ? MONTHS.indexOf(match[1]!) : -1;
  return match && month >= 0
    ? Date.UTC(Number(match[6]), month, Number(match[2]), Number(match[3]), Number(match[4]), Number(match[5])) : null;
}

/** Windows: the CIM datetime of Win32_Process.CreationDate, local time plus its UTC offset in minutes. */
export function parseWindowsProcessStart(text: string): number | null {
  const match = /^([0-9]{4})([0-9]{2})([0-9]{2})([0-9]{2})([0-9]{2})([0-9]{2})\.([0-9]{6})([+-])([0-9]{3})$/.exec(text.trim());
  if (!match) return null;
  const local = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]), Number(match[4]), Number(match[5]),
    Number(match[6]), Math.floor(Number(match[7]) / 1000));
  return local - (match[8] === '-' ? -1 : 1) * Number(match[9]) * 60_000;
}

/** Windows: "<image name>|<CreationDate>". Given a runtime, a process running that image gets no start time. */
export function parseWindowsProcessRecord(text: string, excludeOwnRuntime = false): number | null {
  const [name, created, ...rest] = text.trim().split('|');
  if (!name || created === undefined || rest.length || excludeOwnRuntime && isOwnRuntimeProgram(name)) return null;
  return parseWindowsProcessStart(created);
}

function output(file: string, args: string[], env?: Record<string, string>) {
  return new Promise<string>((accept, reject) => execFile(file, args,
    {timeout: 10_000, windowsHide: true, env: env ? {...process.env, ...env} : process.env},
    (error, stdout) => error ? reject(error) : accept(String(stdout))));
}

// Whether a program path or image name is this process's own runtime (Linux marks a replaced binary " (deleted)").
// Any Node build counts, whatever its name (node, nodejs, node-22, node22.exe), as does this process's own binary.
export function isOwnRuntimeProgram(program: string) {
  const name = basename(program.trim().replace(/ \(deleted\)$/, ''));
  return /^node(js)?([-@._]?[0-9]+(\.[0-9]+)*)?(\.exe)?$/i.test(name)
    || name.toLowerCase() === basename(process.execPath).toLowerCase();
}

/** When the process that now has this PID started, in ms since the epoch, or null when the OS does not say. */
export async function processStartedAt(pid: number, check: ProcessStartCheck = {}): Promise<number | null> {
  if (!Number.isSafeInteger(pid) || pid < 1 || pid > 0x7fffffff) return null;
  try {
    // A program that cannot be read throws, so the process gets no start time.
    if (process.platform === 'linux') {
      if (check.ownRuntimeUnverifiable && isOwnRuntimeProgram(await readlink(`/proc/${pid}/exe`))) return null;
      return parseLinuxProcessStart(await readFile(`/proc/${pid}/stat`, 'utf8'), await readFile('/proc/stat', 'utf8'));
    }
    // Tools by absolute path: the current folder may be a cloned repository.
    if (process.platform === 'darwin') {
      if (check.ownRuntimeUnverifiable) {
        const program = (await output('/bin/ps', ['-o', 'comm=', '-p', String(pid)], {LC_ALL: 'C'})).trim();
        if (!program || isOwnRuntimeProgram(program)) return null;
      }
      return parseMacProcessStart(await output('/bin/ps', ['-o', 'lstart=', '-p', String(pid)], {LC_ALL: 'C', TZ: 'UTC'}));
    }
    if (process.platform === 'win32') {
      // WMI answers for processes this user cannot open, and its datetime carries the offset, so no DST guess.
      const shell = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      return parseWindowsProcessRecord(await output(shell, ['-NoProfile', '-NonInteractive', '-Command',
        `$p = Get-WmiObject Win32_Process -Filter 'ProcessId=${pid}' -Property Name,CreationDate; `
        + `if ($p) {$p.Name + '|' + $p.CreationDate}`]), check.ownRuntimeUnverifiable === true);
    }
  } catch {}
  return null;
}

// A running PID proves nothing about a marker's owner unless that process started after the marker was written.
// A start time that cannot be read leaves the owner unverifiable, so the marker stays.
async function ownerPidReused(pid: number, writtenAt: number, options: AnchorLockReclaimOptions,
  check?: ProcessStartCheck) {
  const started = await (options.processStartedAt ?? processStartedAt)(pid, check);
  return started !== null && started > writtenAt + START_AFTER_MARKER_MS;
}

async function recordReclaim(directory: string, event: AnchorLockReclaim, options: AnchorLockReclaimOptions) {
  if (options.onReclaim) return options.onReclaim(event);
  const line = JSON.stringify(event) + '\n';
  process.stderr.write(line);
  try {
    const file = await open(join(directory, 'reclaims.log'), 'a', 0o600);
    try {await file.writeFile(line);} finally {await file.close();}
  } catch (error) {
    process.stderr.write(JSON.stringify({event: 'anchor_lock_reclaim_log_failed',
      code: (error as NodeJS.ErrnoException).code ?? 'unknown'}) + '\n');
  }
}

type Step = <T>(operation: () => Promise<T>) => Promise<T>;
type Identity = {dev: bigint; ino: bigint};
type Marker = Identity & {mtimeNs: bigint; pid: number; writtenAt: number};
const sameFile = (left: Identity, right: Identity) => left.dev === right.dev && left.ino === right.ino;
async function fileMarker(path: string) {
  const value = await lstat(path, {bigint: true});
  if (!value.isFile() || value.isSymbolicLink()) throw Error('connection_anchor_lock_invalid');
  return {dev: value.dev, ino: value.ino, mtimeNs: value.mtimeNs, writtenAt: Number(value.mtimeMs),
    changedAt: Number(value.ctimeMs), text: (await readFile(path, 'utf8')).trim()};
}
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';
const pidText = (text: string) => /^[1-9][0-9]*$/.test(text) && Number(text) <= 0x7fffffff ? Number(text) : undefined;
// ESRCH only: on Windows EPERM means a process this user cannot open has the PID.
const notRunning = (pid: number) => {
  try {process.kill(pid, 0); return false;}
  catch (error) {return (error as NodeJS.ErrnoException).code === 'ESRCH';}
};
const reclaimEvent = (lockPath: string, marker: AnchorLockReclaim['marker'], reason: AnchorLockReclaimReason,
  owner: {pid: number; writtenAt: number}, trigger: 'start' | 'stop'): AnchorLockReclaim => ({
  schema: 'dharma.local-anchor-lock-reclaim/v1', event: 'anchor_lock_marker_reclaimed', at: new Date().toISOString(),
  lock: basename(lockPath), marker, reason, ownerPid: owner.pid, markerWrittenAt: new Date(owner.writtenAt).toISOString(),
  trigger, by: process.pid});

// Removes <lock>.recovery whose owner the caller has proven gone, and that owner's candidate (the same file).
// Every remover of a recovery mutex other than its own owner holds <lock>.reclaim, a hard link of a flushed file
// that holds the remover's PID. Under the guard the mutex must still be the same file (device, inode, mtime) with
// the same PID, so the file renamed away is the one proven dead. Changes nothing and returns undefined when the
// mutex is gone or replaced, or another live reclaim holds the guard. A guard whose owner is gone (not running,
// or a reused PID once the guard is old) is removed instead, and that is recorded too; a guard whose contents
// cannot be a PID is preserved and reported as connection_anchor_recovery_required.
async function reclaimRecoveryMarker(input: {
  lockPath: string; guardSource: string; marker: Marker;
  reason: AnchorLockReclaimReason; trigger: 'start' | 'stop'; step: Step; options: AnchorLockReclaimOptions;
}): Promise<AnchorLockReclaim | undefined> {
  const {lockPath, marker, step} = input, recovery = lockPath + '.recovery', guard = lockPath + '.reclaim';
  const directory = dirname(lockPath);
  let linked = false, candidates = 0, removed = false;
  let failure: unknown;
  try {
    try {await step(async () => {await link(input.guardSource, guard); linked = true;});}
    catch (error) {
      if (linked || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      const holder = await step(() => fileMarker(guard))
        .catch(readError => {if (missing(readError)) return undefined; throw readError;});
      if (!holder) return undefined;
      const pid = pidText(holder.text);
      // Contents that cannot be a PID were not written by a reclaim: leave them for the owner.
      if (pid === undefined) throw Error('connection_anchor_recovery_required');
      const stale: AnchorLockReclaimReason | undefined = notRunning(pid) ? 'owner_not_running'
        : Date.now() - holder.changedAt >= (input.options.reuseCheckAgeMs ?? REUSE_CHECK_AGE_MS)
          && await step(() => ownerPidReused(pid, holder.writtenAt, input.options)) ? 'owner_pid_reused' : undefined;
      // A live reclaim holds the guard for a few file operations: wait for it. A guard whose owner is gone is
      // removed, and the caller tries again after its pause.
      if (stale && await step(() => reclaimDeadGuard(lockPath, holder))) {
        await recordReclaim(directory, reclaimEvent(lockPath, 'guard', stale, {pid, writtenAt: holder.writtenAt},
          input.trigger), input.options);
      }
      return undefined;
    }
    let current: Awaited<ReturnType<typeof fileMarker>>;
    try {current = await step(() => fileMarker(recovery));}
    catch (error) {if (missing(error)) return undefined; throw error;}
    if (!sameFile(current, marker) || current.mtimeNs !== marker.mtimeNs || pidText(current.text) !== marker.pid) return undefined;
    const quarantine = `${recovery}.dead.${randomUUID()}`;
    await step(() => rename(recovery, quarantine));
    if (!sameFile(await step(() => fileMarker(quarantine)), marker)) {
      // Only a guard holder renames a mutex it does not own, so this file was swapped by hand. Put it back.
      try {await link(quarantine, recovery); await unlink(quarantine);} catch {}
      throw Error('connection_anchor_recovery_required');
    }
    const prefix = `${basename(lockPath)}.${marker.pid}.`;
    for (const name of await step(() => readdir(directory))) {
      if (!name.startsWith(prefix) || !name.endsWith('.candidate')) continue;
      const path = join(directory, name);
      const value = await step(() => lstat(path, {bigint: true})).catch(error => {if (missing(error)) return undefined; throw error;});
      if (value?.isFile() && sameFile(value, marker)) {await step(() => unlink(path)); candidates++;}
    }
    await step(() => unlink(quarantine));
    removed = true;
  } finally {
    // Unfenced, like the lock's own cleanup: a withdrawn host scope still removes this process's guard.
    if (linked) {
      try {
        const [now, own] = [await lstat(guard, {bigint: true}), await lstat(input.guardSource, {bigint: true})];
        if (!sameFile(now, own)) throw Error();
        await unlink(guard);
      } catch {failure = Error('connection_anchor_lock_cleanup_unconfirmed');}
    }
    // Before a reclaim, this overrides an early return or another error; after one, it waits for the record below.
    if (failure && !removed) throw failure;
  }
  // A reclaim is recorded even when its guard could not be confirmed removed.
  const event = removed ? {...reclaimEvent(lockPath, 'recovery', input.reason, marker, input.trigger),
    ...(candidates ? {candidates} : {})} : undefined;
  if (event) await recordReclaim(directory, event, input.options);
  if (failure) throw failure;
  return event;
}

// Removes a <lock>.reclaim guard whose owner is gone. Renamed first, then checked, so a guard taken by a live
// reclaim in between is put back rather than removed.
async function reclaimDeadGuard(lockPath: string, guard: Identity & {mtimeNs: bigint}) {
  const quarantine = `${lockPath}.reclaim.dead.${randomUUID()}`;
  try {await rename(lockPath + '.reclaim', quarantine);}
  catch (error) {if (missing(error)) return false; throw error;}
  const moved = await lstat(quarantine, {bigint: true});
  if (!sameFile(moved, guard) || moved.mtimeNs !== guard.mtimeNs) {
    try {await link(quarantine, lockPath + '.reclaim'); await unlink(quarantine);} catch {}
    return false;
  }
  await unlink(quarantine);
  return true;
}

/**
 * After `dharma relay stop` has confirmed that these processes ended, removes the recovery mutexes and reclaim
 * guards they left in these lock folders. Only files that name one of these PIDs are touched, and each owner is
 * proven gone again first: its PID is not running, or now names a process that started after the file was written.
 * Every marker is tried even when another fails; the first failure is thrown after the rest are done.
 */
export async function reclaimStoppedOwnerMarkers(directories: string[], pids: number[],
  options: AnchorLockReclaimOptions = {}): Promise<AnchorLockReclaim[]> {
  const stopped = new Set(pids.filter(pid => Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff));
  const reclaims: AnchorLockReclaim[] = [];
  const failures: unknown[] = [];
  const step: Step = operation => operation();
  const gone = async (pid: number, writtenAt: number): Promise<AnchorLockReclaimReason | undefined> => notRunning(pid)
    ? 'owner_not_running' : await ownerPidReused(pid, writtenAt, options) ? 'owner_pid_reused' : undefined;
  for (const directory of stopped.size ? directories : []) {
    let names: string[];
    try {
      if (process.platform !== 'win32') {
        const folder = await lstat(directory, {bigint: true});
        if (!folder.isDirectory() || folder.isSymbolicLink() || typeof process.getuid !== 'function'
          || folder.uid !== BigInt(process.getuid()) || (folder.mode & 0o077n) !== 0n) throw Error('connection_anchor_lock_invalid');
      }
      names = await readdir(directory);
    } catch (error) {if (!missing(error)) failures.push(error); continue;}
    // Guards first: a stopped process's guard would make its recovery mutex unreclaimable.
    for (const name of [...names.filter(value => value.endsWith('.lock.reclaim')),
      ...names.filter(value => value.endsWith('.lock.recovery'))]) {
      const kind = name.endsWith('.reclaim') ? 'guard' : 'recovery';
      const lockPath = join(directory, name.slice(0, -(kind === 'guard' ? '.reclaim' : '.recovery').length));
      try {
        let file: Awaited<ReturnType<typeof fileMarker>>;
        try {file = await fileMarker(join(directory, name));}
        catch (error) {if (missing(error)) continue; throw error;}
        const pid = pidText(file.text);
        if (pid === undefined || !stopped.has(pid)) continue;
        const reason = await gone(pid, file.writtenAt);
        if (!reason) continue;
        if (kind === 'guard') {
          if (!await reclaimDeadGuard(lockPath, file)) continue;
          const event = reclaimEvent(lockPath, 'guard', reason, {pid, writtenAt: file.writtenAt}, 'stop');
          await recordReclaim(directory, event, options);
          reclaims.push(event);
          continue;
        }
        // The guard source is a flushed file holding this PID, named like any candidate.
        const source = `${lockPath}.${process.pid}.${randomUUID()}.candidate`;
        try {
          const handle = await open(source, 'wx', 0o600);
          try {await handle.writeFile(`${process.pid}\n`); await handle.sync();} finally {await handle.close();}
          const event = await reclaimRecoveryMarker({lockPath, guardSource: source, marker: {...file, pid}, reason,
            trigger: 'stop', step, options});
          if (event) reclaims.push(event);
        } finally {await unlink(source).catch(error => {if (!missing(error)) throw error;});}
      } catch (error) {failures.push(error);}
    }
  }
  if (failures.length) throw failures[0];
  return reclaims;
}
