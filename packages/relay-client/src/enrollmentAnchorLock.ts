import {execFile} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {link, lstat, mkdir, open, readFile, readdir, rename, unlink} from 'node:fs/promises';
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
export async function acquireEnrollmentAnchorLock(
  lockPath: string, scope?: HostOperationFence, timeoutMs = 10_000, options: AnchorLockReclaimOptions = {},
): Promise<EnrollmentAnchorLockRelease> {
  const step = <T>(operation: () => Promise<T>) => scope ? scope.step(operation) : operation();
  type Owned = {dev: bigint; ino: bigint; writtenAt?: number};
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
    return {dev: value.dev, ino: value.ino, writtenAt: Number(value.mtimeMs)};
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
    if (!/^[1-9][0-9]*$/.test(text) || Number(text) > 0x7fffffff) return {identity, alive: false, pid: undefined};
    let alive = true;
    try {await step(async () => {process.kill(Number(text), 0);});}
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      alive = false;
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
  const flushFolder = () => step(async () => {
    if (process.platform === 'win32') return;
    try {
      const folder = await open(directory, 'r');
      try {await folder.sync();} finally {await folder.close();}
    } catch (cause) {throw Error('connection_anchor_lock_flush_failed', {cause});}
  });
  // A live owner holds the recovery mutex for a few file operations. Only a mutex at least this old is
  // checked for a reused PID, once per mutex, so a waiter does not ask the OS for a start time on every retry.
  const reuseCheckAgeMs = 30_000, reuseChecked = new Set<string>();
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
      if (holder === null || holder?.alive) {await pause(); continue;}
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
          if (!reason && Date.now() - current.identity.writtenAt! >= reuseCheckAgeMs && !reuseChecked.has(key)) {
            reuseChecked.add(key);
            if (await step(() => ownerPidReused(current.pid!, current.identity.writtenAt!, options))) reason = 'owner_pid_reused';
          }
          // Reclaimed: try again at once. Not reclaimed (another reclaim holds the guard, or the mutex changed): wait.
          if (reason && await reclaimRecoveryMarker({lockPath, guardSource: candidate, step, trigger: 'start', options,
            marker: {dev: current.identity.dev, ino: current.identity.ino, pid: current.pid,
              writtenAt: current.identity.writtenAt!}, reason}) !== undefined) continue;
        } else if (current && !current.alive) throw Error('connection_anchor_recovery_required');
      }
      if (recovering) {
        let published = false;
        try {
          try {
            await publish(candidate, lockPath);
            await cleanup(candidate);
            published = true;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          }
          const current = published ? undefined : await inspect(lockPath);
          if (current && !current.alive) {
            const quarantine = `${lockPath}.dead.${randomUUID()}`;
            try {
              await step(async () => {
                await rename(lockPath, quarantine);
                owned.set(quarantine, current.identity);
              });
              await cleanup(quarantine);
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
            }
          }
        } finally {await cleanup(recovery);}
        if (published) {
          await flushFolder();
          let released: Promise<void> | undefined;
          return Object.assign(() => released ??= cleanup(lockPath), {assertHeld: async () => {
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

/** One reclaimed marker. It holds no path and no error text: only the lock's file name. */
export interface AnchorLockReclaim {
  event: 'anchor_lock_marker_reclaimed';
  at: string;
  lock: string;
  marker: 'recovery' | 'candidate';
  reason: AnchorLockReclaimReason;
  ownerPid: number;
  markerWrittenAt: string;
  trigger: 'start' | 'stop';
  by: number;
  /** How many of the owner's candidates went with a recovery marker; absent when none. */
  candidates?: number;
}

export interface AnchorLockReclaimOptions {
  /** When the process that now has this PID started, in ms since the epoch; null when it cannot be read. */
  processStartedAt?: (pid: number) => Promise<number | null>;
  /** Records each reclaim. By default one JSON line goes to stderr and to reclaims.log in the lock folder. */
  onReclaim?: (event: AnchorLockReclaim) => Promise<void> | void;
}

// A start time must be this much later than the marker before its PID counts as reused. It absorbs the
// one-second precision of the Linux boot time and the macOS start time, and small clock steps.
const START_AFTER_MARKER_MS = 5_000;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

function output(file: string, args: string[], env?: Record<string, string>) {
  return new Promise<string>((accept, reject) => execFile(file, args,
    {timeout: 10_000, windowsHide: true, env: env ? {...process.env, ...env} : process.env},
    (error, stdout) => error ? reject(error) : accept(String(stdout))));
}

/** When the process that now has this PID started, in ms since the epoch, or null when the OS does not say. */
export async function processStartedAt(pid: number): Promise<number | null> {
  if (!Number.isSafeInteger(pid) || pid < 1) return null;
  try {
    if (process.platform === 'linux') {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
      // Field 22, starttime, counted after the parenthesized command name, which may itself hold spaces.
      const ticks = Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
      const boot = /^btime (\d+)$/m.exec(await readFile('/proc/stat', 'utf8'));
      // /proc reports start ticks at USER_HZ, which is 100 on every Linux architecture.
      return boot && Number.isSafeInteger(ticks) && ticks >= 0 ? Number(boot[1]) * 1000 + ticks * 10 : null;
    }
    if (process.platform === 'darwin') {
      const text = (await output('ps', ['-o', 'lstart=', '-p', String(pid)], {LC_ALL: 'C', TZ: 'UTC'})).trim();
      const match = /^[A-Z][a-z]{2} ([A-Z][a-z]{2}) +(\d{1,2}) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/.exec(text);
      const month = match ? MONTHS.indexOf(match[1]!) : -1;
      return match && month >= 0
        ? Date.UTC(Number(match[6]), month, Number(match[2]), Number(match[3]), Number(match[4]), Number(match[5])) : null;
    }
    if (process.platform === 'win32') {
      const text = (await output('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
        `[DateTimeOffset]::new((Get-Process -Id ${pid} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()`])).trim();
      return /^[1-9][0-9]{0,15}$/.test(text) ? Number(text) : null;
    }
  } catch {}
  return null;
}

// A running PID proves nothing about a marker's owner unless that process started after the marker was written.
// A start time that cannot be read leaves the owner unverifiable, so the marker stays.
async function ownerPidReused(pid: number, writtenAt: number, options: AnchorLockReclaimOptions) {
  const started = await (options.processStartedAt ?? processStartedAt)(pid);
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
const sameFile = (left: Identity, right: Identity) => left.dev === right.dev && left.ino === right.ino;
async function fileIdentity(path: string): Promise<Identity> {
  const value = await lstat(path, {bigint: true});
  if (!value.isFile() || value.isSymbolicLink()) throw Error('connection_anchor_lock_invalid');
  return {dev: value.dev, ino: value.ino};
}
const missing = (error: unknown) => (error as NodeJS.ErrnoException).code === 'ENOENT';

// Removes <lock>.recovery whose owner the caller has proven gone, and that owner's candidate (the same file).
// Every remover of a recovery mutex other than its own owner holds <lock>.reclaim, a hard link of a flushed file
// that holds the remover's PID, so the mutex checked under the guard is still the one renamed away. Changes
// nothing and returns undefined when the mutex is gone or replaced, or another live reclaim holds the guard. A
// guard whose owner is not running is preserved and reported as connection_anchor_recovery_required.
async function reclaimRecoveryMarker(input: {
  lockPath: string; guardSource: string; marker: Identity & {pid: number; writtenAt: number};
  reason: AnchorLockReclaimReason; trigger: 'start' | 'stop'; step: Step; options: AnchorLockReclaimOptions;
}): Promise<AnchorLockReclaim | undefined> {
  const {lockPath, marker, step} = input, recovery = lockPath + '.recovery', guard = lockPath + '.reclaim';
  const directory = dirname(lockPath);
  let linked = false, candidates = 0;
  try {
    try {await step(async () => {await link(input.guardSource, guard); linked = true;});}
    catch (error) {
      if (linked || (error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      let text: string;
      try {text = (await step(() => readFile(guard, 'utf8'))).trim();}
      catch (readError) {if (missing(readError)) return undefined; throw readError;}
      if (/^[1-9][0-9]*$/.test(text) && Number(text) <= 0x7fffffff) {
        try {process.kill(Number(text), 0); return undefined;}
        catch (killError) {if ((killError as NodeJS.ErrnoException).code !== 'ESRCH') return undefined;}
      }
      throw Error('connection_anchor_recovery_required');
    }
    let current: Identity;
    try {current = await step(() => fileIdentity(recovery));}
    catch (error) {if (missing(error)) return undefined; throw error;}
    if (!sameFile(current, marker)) return undefined;
    const quarantine = `${recovery}.dead.${randomUUID()}`;
    await step(() => rename(recovery, quarantine));
    if (!sameFile(await step(() => fileIdentity(quarantine)), marker)) {
      // Only a guard holder renames a mutex it does not own, so this file was swapped by hand. Put it back.
      try {await link(quarantine, recovery); await unlink(quarantine);} catch {}
      throw Error('connection_anchor_recovery_required');
    }
    const prefix = `${basename(lockPath)}.${marker.pid}.`;
    for (const name of await step(() => readdir(directory))) {
      if (!name.startsWith(prefix) || !name.endsWith('.candidate')) continue;
      const path = join(directory, name);
      const value = await step(() => fileIdentity(path)).catch(error => {if (missing(error)) return undefined; throw error;});
      if (value && sameFile(value, marker)) {await step(() => unlink(path)); candidates++;}
    }
    await step(() => unlink(quarantine));
  } finally {
    // Unfenced, like the lock's own cleanup: a withdrawn host scope still removes this process's guard.
    if (linked) {
      try {
        if (!sameFile(await fileIdentity(guard), await fileIdentity(input.guardSource))) throw Error();
        await unlink(guard);
      } catch {throw Error('connection_anchor_lock_cleanup_unconfirmed');}
    }
  }
  const event: AnchorLockReclaim = {event: 'anchor_lock_marker_reclaimed', at: new Date().toISOString(),
    lock: basename(lockPath), marker: 'recovery', reason: input.reason, ownerPid: marker.pid,
    markerWrittenAt: new Date(marker.writtenAt).toISOString(), trigger: input.trigger, by: process.pid,
    ...(candidates ? {candidates} : {})};
  await recordReclaim(directory, event, input.options);
  return event;
}

const notRunning = (pid: number) => {
  try {process.kill(pid, 0); return false;}
  catch (error) {return (error as NodeJS.ErrnoException).code === 'ESRCH';}
};
const CANDIDATE = /^(.+\.lock)\.([1-9][0-9]{0,9})\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.candidate$/;

/**
 * After `dharma relay stop` has confirmed that these processes ended, removes the recovery markers and candidates
 * they left in these lock folders. Only markers that name one of these PIDs are touched, and each owner is proven
 * gone again first: its PID is not running, or now names a process that started after the marker was written.
 * Returns the reclaims, each also recorded like a reclaim at start.
 */
export async function reclaimStoppedOwnerMarkers(directories: string[], pids: number[],
  options: AnchorLockReclaimOptions = {}): Promise<AnchorLockReclaim[]> {
  const stopped = new Set(pids.filter(pid => Number.isSafeInteger(pid) && pid > 0 && pid <= 0x7fffffff));
  const reclaims: AnchorLockReclaim[] = [];
  const step: Step = operation => operation();
  for (const directory of stopped.size ? directories : []) {
    let names: string[];
    try {
      if (process.platform !== 'win32') {
        const folder = await lstat(directory, {bigint: true});
        if (!folder.isDirectory() || folder.isSymbolicLink() || typeof process.getuid !== 'function'
          || folder.uid !== BigInt(process.getuid()) || (folder.mode & 0o077n) !== 0n) throw Error('connection_anchor_lock_invalid');
      }
      names = await readdir(directory);
    } catch (error) {if (missing(error)) continue; throw error;}
    for (const name of names.filter(value => value.endsWith('.lock.recovery'))) {
      const lockPath = join(directory, name.slice(0, -'.recovery'.length));
      let marker: Identity & {pid: number; writtenAt: number}, text: string;
      try {
        const value = await lstat(lockPath + '.recovery', {bigint: true});
        if (!value.isFile() || value.isSymbolicLink()) continue;
        text = (await readFile(lockPath + '.recovery', 'utf8')).trim();
        marker = {dev: value.dev, ino: value.ino, pid: Number(text), writtenAt: Number(value.mtimeMs)};
      } catch (error) {if (missing(error)) continue; throw error;}
      if (!/^[1-9][0-9]*$/.test(text) || !stopped.has(marker.pid)) continue;
      const reason: AnchorLockReclaimReason | undefined = notRunning(marker.pid) ? 'owner_not_running'
        : await ownerPidReused(marker.pid, marker.writtenAt, options) ? 'owner_pid_reused' : undefined;
      if (!reason) continue;
      // The guard source is a flushed file holding this PID, named like any candidate so a crash leaves a known name.
      const source = `${lockPath}.${process.pid}.${randomUUID()}.candidate`;
      try {
        const file = await open(source, 'wx', 0o600);
        try {await file.writeFile(`${process.pid}\n`); await file.sync();} finally {await file.close();}
        const event = await reclaimRecoveryMarker({lockPath, guardSource: source, marker, reason, trigger: 'stop', step, options});
        if (event) reclaims.push(event);
      } finally {await unlink(source).catch(error => {if (!missing(error)) throw error;});}
    }
    // A candidate is only ever used by its own process, so a stopped PID's candidate is litter once that PID is not running.
    for (const name of await readdir(directory)) {
      const match = CANDIDATE.exec(name);
      if (!match || !stopped.has(Number(match[2])) || !notRunning(Number(match[2]))) continue;
      const path = join(directory, name);
      let writtenAt: number;
      try {
        const value = await lstat(path, {bigint: true});
        if (!value.isFile() || value.isSymbolicLink()) continue;
        writtenAt = Number(value.mtimeMs);
        await unlink(path);
      } catch (error) {if (missing(error)) continue; throw error;}
      const event: AnchorLockReclaim = {event: 'anchor_lock_marker_reclaimed', at: new Date().toISOString(),
        lock: match[1]!, marker: 'candidate', reason: 'owner_not_running', ownerPid: Number(match[2]),
        markerWrittenAt: new Date(writtenAt).toISOString(), trigger: 'stop', by: process.pid};
      await recordReclaim(directory, event, options);
      reclaims.push(event);
    }
  }
  return reclaims;
}
