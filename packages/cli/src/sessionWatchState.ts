import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, resolve, win32 } from 'node:path';
import { SESSION_NAME_PATTERN } from '@dharma-ai-labs/agent-fabric-contracts';
import type { LocalSessionAttachment } from './sessionNames.js';

/** What `--allow-wake` (on `sessions attach` or `sessions watch`) consents to. */
export const WAKE_CONSENT = 'Delivering with codex queue into an idle thread starts a turn with nobody at the keyboard (auto-wake). '
  + 'Messages are framed as untrusted text; the session still acts only with its own permissions.';

/** `wake`: the watcher hands messages to Codex with `codex queue`, which starts a turn in an idle thread.
 * `receive_only`: the watcher polls and verifies messages and leaves them queued for `dharma msg inbox`; it never runs
 * `codex queue`, so it never starts a turn. */
export type CodexQueueWatchMode = 'wake' | 'receive_only';

/** The wake consent recorded by `sessions attach --allow-wake`. An attachment without it gets receive-only. */
export interface SessionWakeConsent { consentedAt: string; consent: string }

export function codexQueueWatchMode(attachment: Pick<LocalSessionAttachment, 'wake'>): CodexQueueWatchMode {
  const wake = attachment.wake;
  return wake && typeof wake.consentedAt === 'string' && Number.isFinite(Date.parse(wake.consentedAt))
    && wake.consent === WAKE_CONSENT ? 'wake' : 'receive_only';
}

/** Written only by the relay supervisor (one per device, held by its lease). */
export interface SessionWatchSupervisorRecord {
  schema: 'dharma.session-watch-supervisor/v1'; name: string; state: 'running' | 'stopped' | 'error';
  mode: CodexQueueWatchMode; pid: number | null; supervisorPid: number; since: string; reason: string | null;
  restarts: number; updatedAt: string;
}

/** Written only by the watcher process that holds the name's lock (`watch/<name>.lock`). */
export interface SessionWatchStatusRecord {
  schema: 'dharma.session-watch-status/v1'; name: string; pid: number; mode: CodexQueueWatchMode; startedAt: string;
  lastTickAt: string | null; lastDelivery: { messageId: string; outcome: string | null; at: string } | null;
  waiting: number; hint: string | null; lastFailure: { code: string; at: string } | null;
}

type RecordKind = 'supervisor' | 'status';

function watchPath(home: string, name: string, suffix: string) {
  if (!SESSION_NAME_PATTERN.test(name)) throw new Error('session_name_invalid');
  return resolve(home, 'session-messages', 'watch', `${name}.${suffix}`);
}

export function sessionWatchLockPath(home: string, name: string) { return watchPath(home, name, 'lock'); }

/** `taskkill.exe` from System32, never a name resolved through the working folder (the relay's autostart runs in the
 * workspace) or PATH. */
export function windowsTaskkillPath(env: NodeJS.ProcessEnv = process.env): string {
  const root = env.SystemRoot || env.SYSTEMROOT || '';
  // A relative value would resolve against the working folder again.
  return win32.join(win32.isAbsolute(root) ? root : 'C:\\Windows', 'System32', 'taskkill.exe');
}

/**
 * Runs `remove` while holding the name's takeover mutex (`<name>.lock.takeover`, created exclusively). A lock file is
 * only ever created with an exclusive open, and only ever removed by someone other than its holder under this mutex,
 * after reading it again: so a stale takeover and the release of an exited watcher's lock can never remove a lock that
 * a live watcher has just taken, and the lock path is never emptied while a live watcher holds it. Returns false when
 * the mutex is busy. A mutex left by a process that died inside it (a few milliseconds of work) is stale after 30 s.
 */
export async function withSessionWatchLockMutex(home: string, name: string, remove: () => Promise<boolean>): Promise<boolean> {
  const path = `${sessionWatchLockPath(home, name)}.takeover`;
  for (let attempt = 0; ; attempt += 1) {
    try { await (await open(path, 'wx', 0o600)).close(); break; } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt > 0) return false;
      try { if (Date.now() - (await stat(path)).mtimeMs < 30_000) return false; } catch { /* gone: try again */ }
      await rm(path, { force: true });
    }
  }
  try { return await remove(); } finally { await rm(path, { force: true }); }
}

/** Removes the name's lock when it still names `pid`, a watcher process the caller saw exit. A force-killed watcher
 * cannot remove its own lock, and a later process given the same pid would otherwise hold the name forever. */
export async function releaseExitedWatcherLock(home: string, name: string, pid: number): Promise<void> {
  const path = sessionWatchLockPath(home, name);
  await withSessionWatchLockMutex(home, name, async () => {
    try {
      const holder = JSON.parse(await readFile(path, 'utf8')) as { pid?: unknown };
      if (holder.pid !== pid) return false;
    } catch { return false; }
    await rm(path, { force: true });
    return true;
  });
}

/** Private atomic write: a temp file in the same directory, then rename. */
export async function writeSessionWatchRecord(home: string, name: string, kind: 'supervisor', value: SessionWatchSupervisorRecord): Promise<void>;
export async function writeSessionWatchRecord(home: string, name: string, kind: 'status', value: SessionWatchStatusRecord): Promise<void>;
export async function writeSessionWatchRecord(home: string, name: string, kind: RecordKind, value: unknown): Promise<void> {
  const path = watchPath(home, name, `${kind}.json`);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

async function readJson(path: string): Promise<Record<string, unknown> | null> {
  try {
    const value = JSON.parse(await readFile(path, 'utf8')) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch { return null; }
}

const CODE = /^[a-z][a-z0-9_]{0,79}$/;
const time = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : null;
const pid = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0 ? value as number : null;
const code = (value: unknown) => typeof value === 'string' && CODE.test(value) ? value : null;

export async function readSessionWatchSupervisorRecord(home: string, name: string): Promise<SessionWatchSupervisorRecord | null> {
  const value = await readJson(watchPath(home, name, 'supervisor.json'));
  if (!value || value.schema !== 'dharma.session-watch-supervisor/v1' || value.name !== name
    || !['running', 'stopped', 'error'].includes(String(value.state)) || !['wake', 'receive_only'].includes(String(value.mode))
    || !time(value.since)) return null;
  return { schema: 'dharma.session-watch-supervisor/v1', name, state: value.state as SessionWatchSupervisorRecord['state'],
    mode: value.mode as CodexQueueWatchMode, pid: pid(value.pid), supervisorPid: pid(value.supervisorPid) ?? 0,
    since: value.since as string, reason: code(value.reason), restarts: Number.isSafeInteger(value.restarts) ? value.restarts as number : 0,
    updatedAt: time(value.updatedAt) ?? value.since as string };
}

export async function readSessionWatchStatusRecord(home: string, name: string): Promise<SessionWatchStatusRecord | null> {
  const value = await readJson(watchPath(home, name, 'status.json'));
  if (!value || value.schema !== 'dharma.session-watch-status/v1' || value.name !== name || !pid(value.pid)
    || !['wake', 'receive_only'].includes(String(value.mode)) || !time(value.startedAt)) return null;
  const delivery = value.lastDelivery as Record<string, unknown> | null | undefined;
  const failure = value.lastFailure as Record<string, unknown> | null | undefined;
  return { schema: 'dharma.session-watch-status/v1', name, pid: value.pid as number, mode: value.mode as CodexQueueWatchMode,
    startedAt: value.startedAt as string, lastTickAt: time(value.lastTickAt),
    lastDelivery: delivery && typeof delivery.messageId === 'string' && /^[0-9a-f-]{36}$/i.test(delivery.messageId) && time(delivery.at)
      ? { messageId: delivery.messageId, outcome: code(delivery.outcome), at: delivery.at as string } : null,
    waiting: Number.isSafeInteger(value.waiting) && (value.waiting as number) >= 0 ? value.waiting as number : 0,
    hint: typeof value.hint === 'string' ? value.hint.slice(0, 400) : null,
    lastFailure: failure && code(failure.code) && time(failure.at) ? { code: failure.code as string, at: failure.at as string } : null };
}

export function processAlive(value: unknown): boolean {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) return false;
  try { process.kill(value as number, 0); return true; } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function receiveOnlyHint(name: string): string {
  return `No wake consent for ${name}: new messages are not handed to Codex; they stay queued for dharma msg inbox --name ${name}. `
    + 'To let a message start a turn, attach again with --allow-wake.';
}

/** The watcher of one codex_queue attachment as `dharma status` and `sessions list` show it. */
export interface CodexQueueWatcherView {
  name: string; state: 'running' | 'stopped' | 'error'; mode: CodexQueueWatchMode; wake: 'allowed' | 'not_allowed';
  supervised: boolean; reason: string | null; since: string | null; lastTickAt: string | null;
  lastDelivery: SessionWatchStatusRecord['lastDelivery']; waiting: number; hint: string | null;
}

export async function codexQueueWatcherView(home: string, attachment: LocalSessionAttachment): Promise<CodexQueueWatcherView> {
  const name = attachment.name;
  const mode = codexQueueWatchMode(attachment);
  const [supervisor, status, lock] = await Promise.all([readSessionWatchSupervisorRecord(home, name),
    readSessionWatchStatusRecord(home, name), readJson(sessionWatchLockPath(home, name))]);
  const lockHolder = pid(lock?.pid);
  let state: CodexQueueWatcherView['state'] = 'stopped';
  let supervised = false;
  let reason: string | null = null;
  const relayAlive = supervisor !== null && processAlive(supervisor.supervisorPid);
  if (supervisor?.state === 'running' && relayAlive && processAlive(supervisor.pid)) {
    state = 'running'; supervised = true;
  } else if (lockHolder !== null && processAlive(lockHolder)) {
    state = 'running';
  } else if (supervisor?.state === 'error' && relayAlive) {
    state = 'error'; supervised = true; reason = supervisor.reason ?? 'watcher_failed';
  } else {
    reason = supervisor?.state === 'stopped' ? supervisor.reason ?? 'stopped'
      : supervisor ? 'relay_not_running' : 'not_started';
    if (supervisor && !relayAlive && reason !== 'relay_stopped') reason = 'relay_not_running';
  }
  const fresh = status && (state !== 'running' || status.pid === lockHolder) ? status : null;
  const hint = mode === 'receive_only' ? receiveOnlyHint(name) : fresh?.hint ?? null;
  return { name, state, mode, wake: mode === 'wake' ? 'allowed' : 'not_allowed', supervised, reason,
    since: supervisor?.since ?? fresh?.startedAt ?? null, lastTickAt: fresh?.lastTickAt ?? null,
    lastDelivery: status?.lastDelivery ?? null, waiting: fresh?.waiting ?? 0, hint };
}
