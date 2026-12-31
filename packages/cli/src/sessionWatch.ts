import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import type { KeyObject } from 'node:crypto';
import { mkdir, open, readdir, readFile, rm, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  reconcileSessionLocalDelivery,
  SESSION_NAME_PATTERN,
  type SessionMessage,
  type SessionMessageDeliveryOutcome,
} from '@dharma-ai-labs/agent-fabric-contracts';
import {
  newSessionDeliveryReceipt,
  parseCodexQueueStdout,
  readSessionDeliveryReceipt,
  writeSessionDeliveryReceipt,
  type SessionDeliveryReceipt,
} from './sessionDeliveryReceipt.js';
import { flushSessionOutbox, receiveSessionMessages, reportReceivedDelivery } from './sessionMessageCommands.js';
import { sessionMessageFrameKey } from './sessionMessageFrame.js';
import { onlyQueuedFrame, openWindowsThread, recoverReply } from './sessionRecovery.js';
import {
  assertSessionFlags,
  listSessionAttachments,
  readSessionAttachment,
  sessionStatePath,
  type LocalSessionAttachment,
  type SessionMessageTransport,
  type SessionMessagingHost,
} from './sessionNames.js';
import {
  codexQueueWatchMode,
  processAlive,
  receiveOnlyHint,
  WAKE_CONSENT,
  windowsTaskkillPath,
  withSessionWatchLockMutex,
  writeSessionWatchRecord,
  type CodexQueueWatchMode,
  type SessionWatchStatusRecord,
} from './sessionWatchState.js';

/** S1 6.1, 6.4 and 4.5. */
export const CODEX_QUEUE_TIMEOUT_MS = 60_000;
export const EMPTY_READ_GAP_MS = 15_000;
export const NOT_LOADED_IDLE_MS = 60_000;
export const MAX_QUEUE_ATTEMPTS = 2;

export interface CodexQueueResult { exitCode: number | null; stdout: string }
export interface CodexRolloutView {
  /** The turn whose user record carries `key`, and its outcome once the turn ended (null while open). */
  find(key: string): { turnId: string; outcome: SessionMessageDeliveryOutcome | null } | null;
  /** When the thread last became idle; null while a turn is open (busy). */
  idleSince: Date | null;
  /** The thread is idle and its last turn ended with `turn_aborted` (an interrupt). Codex then holds queued input
   * until the next user turn instead of starting one. */
  lastTurnInterrupted?: boolean;
}
/** Recovery may open the attached thread without a prompt. It cannot enqueue or run exec resume. */
export interface CodexDeliveryPort {
  onlyFrame?(threadId: string, queueId: string, message: SessionMessage): Promise<boolean>;
  openThread?(threadId: string): boolean;
  queue(threadId: string, message: string): Promise<CodexQueueResult>;
  pendingRow(threadId: string, key: string): Promise<boolean | 'unknown'>;
  rollout(threadId: string): Promise<CodexRolloutView>;
}

const CONTEXT_PREFIXES = ['<environment_context>', '# AGENTS.md instructions', '<user_instructions>', '<INSTRUCTIONS>'];
/** A delivery is matched only on the frame's own first line. `frameSessionMessage()` neutralises this
 * marker inside bodies, so one message's body can never claim another message's delivery. */
const FRAME_HEADER = /^\[Agent Fabric session message id=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}) from session /i;
export function sessionMessageFrameHeaderPrefix(messageId: string): string {
  return `[Agent Fabric session message ${sessionMessageFrameKey(messageId)} from session `;
}

/** Incremental reader of one thread's rollout JSONL (codex-cli 0.165.0 shape, S1 section 1). */
export class CodexRolloutTracker {
  #partial = '';
  #lines = 0;
  #openTurn: string | null = null;
  #idleSince: Date | null = null;
  #lastEnded: 'complete' | 'aborted' | null = null;
  readonly #turns = new Map<string, { ended: 'complete' | 'aborted' | null; realUsers: number }>();
  readonly #keys = new Map<string, string>();
  constructor(readonly threadId: string) {}

  push(text: string) {
    const lines = (this.#partial + text).split('\n');
    this.#partial = lines.pop() ?? '';
    for (const line of lines) this.#line(line);
  }

  #line(raw: string) {
    const line = raw.trim();
    if (!line) return;
    let record: { timestamp?: unknown; type?: unknown; payload?: Record<string, unknown> };
    try { record = JSON.parse(line) as typeof record; } catch {
      if (this.#lines === 0) throw new Error('codex_rollout_thread_mismatch');
      return;
    }
    const first = this.#lines === 0;
    this.#lines += 1;
    const payload = record.payload && typeof record.payload === 'object' ? record.payload : {};
    const at = typeof record.timestamp === 'string' && Number.isFinite(Date.parse(record.timestamp)) ? new Date(record.timestamp) : null;
    if (first) {
      // Line 0 must be this exact thread's session_meta, so a fork or another thread is never read.
      if (record.type !== 'session_meta' || payload.id !== this.threadId) throw new Error('codex_rollout_thread_mismatch');
      this.#idleSince = at;
      return;
    }
    const kind = payload.type;
    const turnId = typeof payload.turn_id === 'string' ? payload.turn_id : null;
    if (kind === 'task_started' && turnId) {
      // A turn with no task_complete or turn_aborted before the next one starts (Codex was killed mid-turn)
      // is over: close it as aborted, so its message is reported instead of waiting forever.
      const open = this.#openTurn && this.#turns.get(this.#openTurn);
      if (open && open.ended === null && this.#openTurn !== turnId) open.ended = 'aborted';
      this.#openTurn = turnId;
      this.#turns.set(turnId, { ended: null, realUsers: 0 });
      this.#idleSince = null;
      this.#lastEnded = null;
    } else if ((kind === 'task_complete' || kind === 'turn_aborted') && (turnId ?? this.#openTurn)) {
      const id = (turnId ?? this.#openTurn)!;
      const turn = this.#turns.get(id) ?? { ended: null, realUsers: 0 };
      turn.ended = kind === 'task_complete' ? 'complete' : 'aborted';
      this.#turns.set(id, turn);
      if (this.#openTurn === id) { this.#openTurn = null; this.#idleSince = at; this.#lastEnded = turn.ended; }
      // An incomplete history can contain an interrupt without its start. Never infer a safe idle chat.
      else if (!this.#openTurn && kind === 'turn_aborted') this.#lastEnded = 'aborted';
    } else if (record.type === 'response_item' && kind === 'message' && payload.role === 'user') {
      const metadata = payload.internal_chat_message_metadata_passthrough as Record<string, unknown> | undefined;
      const id = typeof metadata?.turn_id === 'string' ? metadata.turn_id : this.#openTurn;
      if (!id) return;
      const text = (Array.isArray(payload.content) ? payload.content : [])
        .map(item => item && typeof item === 'object' && typeof (item as { text?: unknown }).text === 'string'
          ? (item as { text: string }).text : '').join('\n');
      const turn = this.#turns.get(id) ?? { ended: null, realUsers: 0 };
      if (!CONTEXT_PREFIXES.some(prefix => text.trimStart().startsWith(prefix))) turn.realUsers += 1;
      this.#turns.set(id, turn);
      const match = FRAME_HEADER.exec(text.trimStart());
      if (match) {
        const key = sessionMessageFrameKey(match[1]!.toLowerCase());
        if (!this.#keys.has(key)) this.#keys.set(key, id);
      }
    }
  }

  view(): CodexRolloutView {
    if (this.#lines === 0) throw new Error('codex_rollout_thread_mismatch');
    const turns = new Map(this.#turns);
    const keys = new Map(this.#keys);
    return {
      idleSince: this.#idleSince,
      lastTurnInterrupted: this.#openTurn === null && this.#lastEnded === 'aborted',
      find(key) {
        const turnId = keys.get(key.toLowerCase());
        if (!turnId) return null;
        const turn = turns.get(turnId)!;
        const outcome = turn.ended === null ? null : turn.ended === 'aborted' ? 'aborted' : turn.realUsers > 1 ? 'merged' : 'processed';
        return { turnId, outcome };
      },
    };
  }
}

export function parseCodexRollout(text: string, threadId: string): CodexRolloutView {
  const tracker = new CodexRolloutTracker(threadId);
  tracker.push(text.endsWith('\n') ? text : `${text}\n`);
  return tracker.view();
}

async function findRollout(sessions: string, threadId: string): Promise<string> {
  const suffix = `-${threadId}.jsonl`;
  const found: string[] = [];
  const walk = async (directory: string, depth: number) => {
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (entry.isDirectory() && depth < 3) await walk(join(directory, entry.name), depth + 1);
      else if (entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith(suffix)) found.push(join(directory, entry.name));
    }
  };
  await walk(sessions, 0);
  if (found.length !== 1) throw new Error(found.length ? 'codex_rollout_ambiguous' : 'codex_rollout_unavailable');
  return found[0]!;
}

/** Default Codex launch: on Windows the npm shim's own `codex.js` under Node, with no shell (multi-line
 * frames survive); elsewhere `codex` from PATH. */
export function defaultCodexCommand(env: Record<string, string | undefined>): { file: string; args: string[] } {
  if (env.DHARMA_CODEX_COMMAND) return codexCommand(env.DHARMA_CODEX_COMMAND);
  if (process.platform === 'win32' && env.APPDATA) {
    return { file: process.execPath, args: [join(env.APPDATA, 'npm', 'node_modules', '@openai', 'codex', 'bin', 'codex.js')] };
  }
  return { file: 'codex', args: [] };
}
export function codexCommand(path: string) {
  return /\.(c|m)?js$/i.test(path) ? { file: process.execPath, args: [resolve(path)] } : { file: path, args: [] };
}

/** The exact `codex queue` call. codex-cli 0.174.0 refuses `--no-daemon` on `codex queue`, so it is never added. */
export function codexQueueArguments(command: { file: string; args: string[] }, threadId: string, message: string): string[] {
  if (command.file === '--no-daemon' || command.args.includes('--no-daemon')) throw new Error('codex_queue_no_daemon_refused');
  return [...command.args, 'queue', '--thread', threadId, '--message', message];
}

/** `codex queue` calls this process is running. When the process exits (a crash included) it ends them with their trees,
 * so no call outlives the watcher that made it and commits after a restarted watcher has already queued again. */
const liveQueueCalls = new Set<ChildProcess>();
let liveQueueCallsGuarded = false;
function endLiveQueueCallsOnExit() {
  if (liveQueueCallsGuarded) return;
  liveQueueCallsGuarded = true;
  process.once('exit', () => endLiveQueueCalls(liveQueueCalls));
}

type QueueCallProcess = { pid?: number | undefined; exitCode: number | null; signalCode: NodeJS.Signals | null;
  kill(signal?: NodeJS.Signals): boolean };

/** Ends each call still running: its whole tree with System32 taskkill on Windows, SIGKILL on POSIX. A call whose
 * process already ended is skipped: its pid may now belong to an unrelated process (and tree). */
export function endLiveQueueCalls(calls: Iterable<QueueCallProcess>, platform: NodeJS.Platform = process.platform,
  run: (file: string, args: string[]) => void = (file, args) => {
    spawnSync(file, args, { windowsHide: true, stdio: 'ignore', timeout: 5_000 });
  }, env: NodeJS.ProcessEnv = process.env): void {
  for (const call of calls) {
    if (!call.pid || call.exitCode !== null || call.signalCode !== null) continue;
    if (platform === 'win32') {
      try { run(windowsTaskkillPath(env), ['/pid', String(call.pid), '/t', '/f']); } catch { /* best effort */ }
    } else {
      try { call.kill('SIGKILL'); } catch { /* already gone */ }
    }
  }
}

/** The real port: `codex queue --thread` with a 60 s kill, a read-only `queued_items` lookup and an
 * incremental rollout reader. Every read fails closed. */
export function createCodexDeliveryPort(input: { codexHome: string; codexCommand: { file: string; args: string[] };
  timeoutMs?: number }): CodexDeliveryPort {
  const trackers = new Map<string, { path: string; offset: number; tracker: CodexRolloutTracker }>();
  return {
    onlyFrame: (thread, queue, frame) => onlyQueuedFrame(input.codexHome, thread, queue, frame),
    openThread: process.platform === 'win32' ? openWindowsThread : undefined,
    queue: (threadId, message) => new Promise<CodexQueueResult>((done, fail) => {
      const child = spawn(input.codexCommand.file, codexQueueArguments(input.codexCommand, threadId, message),
        { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
      endLiveQueueCallsOnExit();
      liveQueueCalls.add(child);
      let stdout = '';
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk: string) => { if (stdout.length < 65_536) stdout += chunk; });
      // On Windows the npm codex is a node wrapper around the native binary: end the whole tree while the wrapper is
      // alive (taskkill /t cannot reach the binary once the wrapper is gone). On POSIX the binary stays in this
      // watcher's process group, which the relay ends with the watcher.
      // The same synchronous path as the exit handler: a wrapper that already ended is skipped (its pid may be reused),
      // and taskkill runs to completion while this process still holds the wrapper's handle, so its pid stays reserved.
      const timer = setTimeout(() => endLiveQueueCalls([child]), input.timeoutMs ?? CODEX_QUEUE_TIMEOUT_MS);
      child.once('error', error => { clearTimeout(timer); liveQueueCalls.delete(child); fail(error); });
      child.once('close', (code, signal) => {
        clearTimeout(timer);
        liveQueueCalls.delete(child);
        done({ exitCode: code ?? (signal ? 137 : null), stdout });
      });
    }),
    pendingRow: async (threadId, key) => {
      const path = join(input.codexHome, 'queue_1.sqlite');
      try { await stat(path); } catch (error) {
        return (error as NodeJS.ErrnoException).code === 'ENOENT' ? false : 'unknown';
      }
      try {
        const { DatabaseSync } = await import('node:sqlite');
        const db = new DatabaseSync(path, { readOnly: true });
        try {
          return db.prepare('SELECT 1 AS hit FROM queued_items WHERE thread_id = ? AND instr(payload_json, ?) > 0 LIMIT 1')
            .get(threadId, key) !== undefined;
        } finally { db.close(); }
      } catch { return 'unknown'; }
    },
    rollout: async threadId => {
      let state = trackers.get(threadId);
      if (!state) {
        state = { path: await findRollout(join(input.codexHome, 'sessions'), threadId), offset: 0, tracker: new CodexRolloutTracker(threadId) };
        trackers.set(threadId, state);
      }
      const handle = await open(state.path, 'r');
      try {
        const { size } = await handle.stat();
        if (size < state.offset) throw new Error('codex_rollout_truncated');
        if (size > state.offset) {
          const buffer = Buffer.alloc(size - state.offset);
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, state.offset);
          state.offset += bytesRead;
          state.tracker.push(buffer.subarray(0, bytesRead).toString('utf8'));
        }
      } finally { await handle.close(); }
      return state.tracker.view();
    },
  };
}

/** One watcher pass at a time per name on this device (`session-messages/watch/<name>.lock`, created
 * exclusively). Two watchers would both find no trace and both run `codex queue`. A lock whose process no
 * longer exists is taken over. */
export async function withSessionWatchLock<T>(home: string, name: string, run: () => Promise<T>): Promise<T> {
  if (!SESSION_NAME_PATTERN.test(name)) throw new Error('session_name_invalid');
  const path = sessionStatePath(home, 'watch', `${name}.lock`);
  await mkdir(sessionStatePath(home, 'watch'), { recursive: true, mode: 0o700 });
  const token = randomUUID();
  for (let attempt = 0; ; attempt += 1) {
    try {
      const handle = await open(path, 'wx', 0o600);
      try { await handle.writeFile(JSON.stringify({ pid: process.pid, token })); } finally { await handle.close(); }
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt > 0) {
        throw (error as NodeJS.ErrnoException).code === 'EEXIST' ? new Error('session_watch_already_running') : error;
      }
      let seen: string | null = null;
      let holder: { pid?: unknown } | null = null;
      try { seen = await readFile(path, 'utf8'); holder = JSON.parse(seen) as { pid?: unknown }; } catch { holder = null; }
      if (seen === null || holder === null || processAlive(holder.pid)) throw new Error('session_watch_already_running');
      // Removed only under the takeover mutex and only if it is still the dead holder's file: two takers (or a taker and
      // the relay releasing an exited watcher's lock) never remove a lock another watcher has just taken. The new lock
      // is then created exclusively, so at most one of them gets it.
      const removed = await withSessionWatchLockMutex(home, name, async () => {
        let current: string | null = null;
        try { current = await readFile(path, 'utf8'); } catch { current = null; }
        if (current !== null && current !== seen) return false;
        await rm(path, { force: true });
        return true;
      });
      if (!removed) throw new Error('session_watch_already_running');
    }
  }
  try { return await run(); } finally {
    try {
      const holder = JSON.parse(await readFile(path, 'utf8')) as { token?: unknown };
      if (holder.token === token) await rm(path, { force: true });
    } catch { /* already gone */ }
  }
}

export type SessionWatchAction = 'queued' | 'submitted_unconfirmed' | 'waiting' | 'reconciling' | 'queued_not_loaded'
  | 'queued_after_interrupt' | 'observed_turn_open' | 'reported' | 'already_delivered' | 'uncertain' | 'held' | 'error';
export interface SessionWatchEntry { messageId: string; action: SessionWatchAction; outcome?: SessionMessageDeliveryOutcome;
  code?: string; hint?: string }

export const QUEUED_NOT_LOADED_HINT = 'Codex has the message queued, but no running Codex has this thread open. '
  + 'Open the thread in Codex; the queued message then runs.';
export const QUEUED_AFTER_INTERRUPT_HINT = 'Codex has the message queued, but the last turn in this thread was interrupted, so Codex '
  + 'waits for the next user turn. Send any prompt in that thread (open it first if it is not open) and the queued message runs after it.';

/** One watcher pass for one attached Codex name. Per message: reconcile (receipt, pending row, rollout)
 * before any queue call; `codex queue --thread` only when there is no trace; `delivered` with channel
 * `codex_queue` only once the framed id is in the attached thread's rollout and its turn ended. Never acks. */
export async function watchCodexSessionOnce(input: {
  host: SessionMessagingHost; attachment: LocalSessionAttachment; port: CodexDeliveryPort;
  transport: SessionMessageTransport; device: { organizationId: string; deviceId: string; privateKey: KeyObject };
}) {
  if (input.attachment.provider !== 'codex' || !input.attachment.threadId) throw new Error('session_watch_attachment_invalid');
  return withSessionWatchLock(input.host.home, input.attachment.name, () => watchPass(input));
}

type WatchPassInput = Parameters<typeof watchCodexSessionOnce>[0] & {
  /** `receive_only` (no wake consent) never runs `codex queue`: a new message is `held`, stays queued on the platform for
   * `dharma msg inbox` and starts no turn. A message an earlier wake watcher already handed to Codex is still reconciled
   * (reported delivered once it is in the rollout), so withdrawing consent never leaves it to be pulled a second time. */
  mode?: CodexQueueWatchMode;
  /** Asked right before each `codex queue` call; false (the attachment or its consent changed) holds the message. */
  mayQueue?: () => Promise<boolean>;
  recoveryCurrent?: () => Promise<boolean>;
};

async function watchPass(input: WatchPassInput) {
  const { host, attachment, port, transport } = input;
  const mode: CodexQueueWatchMode = input.mode ?? 'wake';
  const threadId = attachment.threadId!;
  const { accepted, refused } = await receiveSessionMessages(host, attachment, transport, input.device);
  const entries: SessionWatchEntry[] = [];
  let rollout: CodexRolloutView | undefined;
  for (const { message, frame } of accepted) {
    const messageId = message.messageId;
    const key = sessionMessageFrameKey(messageId);
    const now = host.now();
    const save = (receipt: SessionDeliveryReceipt) => writeSessionDeliveryReceipt(host.home, { ...receipt, updatedAt: host.now().toISOString() });
    try {
      let receipt = await readSessionDeliveryReceipt(host.home, messageId);
      if (receipt?.state === 'uncertain') { entries.push({ messageId, action: 'uncertain' }); continue; }
      if (mode === 'receive_only' && !receipt) { entries.push({ messageId, action: 'held' }); continue; }
      rollout ??= await port.rollout(threadId);
      const found = rollout.find(key);
      const pending = found ? false : await port.pendingRow(threadId, sessionMessageFrameHeaderPrefix(messageId));
      const decision = reconcileSessionLocalDelivery({ queueId: receipt?.queueId ?? null, pendingRow: pending === true, inRollout: found !== null });
      if (decision === 'report_delivered') {
        const base = receipt ?? newSessionDeliveryReceipt({ messageId, recipientName: attachment.name, threadId, now });
        if (found!.outcome === null) {
          await save({ ...base, state: 'observed', turnId: found!.turnId });
          entries.push({ messageId, action: 'observed_turn_open' });
          continue;
        }
        // Posts a reply or ack the recipient parked during this turn right after `delivered` (never an ack of its own).
        const report = await reportReceivedDelivery(transport, messageId, { channel: 'codex_queue', outcome: found!.outcome }, host.home);
        await save({ ...base, state: 'reported', turnId: found!.turnId, outcome: found!.outcome, report });
        entries.push({ messageId, action: report === 'reported' ? 'reported' : 'already_delivered', outcome: found!.outcome });
        continue;
      }
      if (decision === 'wait' || pending === 'unknown') {
        const since = Math.max(Date.parse(receipt?.queuedAt ?? receipt?.submittedAt ?? now.toISOString()),
          rollout.idleSince?.getTime() ?? Number.POSITIVE_INFINITY);
        if (receipt && pending === true && rollout.idleSince && now.getTime() - since >= NOT_LOADED_IDLE_MS) {
          if (rollout.lastTurnInterrupted) {
            // The thread may well be open: Codex holds queued input after an interrupt (not a load problem).
            entries.push({ messageId, action: 'queued_after_interrupt', hint: QUEUED_AFTER_INTERRUPT_HINT });
          } else {
            if (!receipt.queuedNotLoadedAt) await save({ ...receipt, queuedNotLoadedAt: now.toISOString() });
            const recovery = mode === 'wake' && input.recoveryCurrent && accepted.length === 1 && !refused.length
              ? await recoverReply({ host, attachment, message, receipt, port, current: input.recoveryCurrent,
                idleMs: NOT_LOADED_IDLE_MS }) : 'held';
            const hint = recovery === 'held' ? QUEUED_NOT_LOADED_HINT : recovery === 'requested'
              ? 'Open requested. Wait for the matching completed turn.'
              : 'Check the original delivery and turn before any further action.';
            entries.push({ messageId, action: 'queued_not_loaded', hint });
          }
        } else entries.push({ messageId, action: 'waiting' });
        continue;
      }
      // decision === 'queue': no queue id, no pending row, not in the rollout.
      if (mode === 'receive_only') { entries.push({ messageId, action: 'held' }); continue; }
      if (receipt && receipt.attempts > 0) {
        const reads = [...receipt.emptyReads, now.toISOString()];
        const span = Date.parse(reads.at(-1)!) - Date.parse(reads[0]!);
        if (reads.length < 2 || span < EMPTY_READ_GAP_MS) {
          await save({ ...receipt, emptyReads: reads });
          entries.push({ messageId, action: 'reconciling' });
          continue;
        }
        if (receipt.attempts >= MAX_QUEUE_ATTEMPTS) {
          await save({ ...receipt, state: 'uncertain', emptyReads: reads });
          entries.push({ messageId, action: 'uncertain' });
          continue;
        }
        // A `codex queue` can commit until its 60 s kill (a watcher that exits ends its calls first): no second
        // call before then.
        if (now.getTime() - Date.parse(receipt.submittedAt ?? now.toISOString()) < CODEX_QUEUE_TIMEOUT_MS) {
          await save({ ...receipt, emptyReads: reads });
          entries.push({ messageId, action: 'reconciling' });
          continue;
        }
      }
      // Consent or attachment withdrawn since the pass began: hand nothing more to Codex.
      if (input.mayQueue && !await input.mayQueue()) {
        entries.push({ messageId, action: 'held', code: 'session_watch_attachment_changed' });
        continue;
      }
      receipt = { ...(receipt ?? newSessionDeliveryReceipt({ messageId, recipientName: attachment.name, threadId, now })),
        state: 'submitting', attempts: (receipt?.attempts ?? 0) + 1, submittedAt: now.toISOString(), emptyReads: [] };
      // Durable before the call: a crash after `codex queue` commits its row reconciles instead of queueing again.
      await save(receipt);
      const result = await port.queue(threadId, frame);
      const queueId = parseCodexQueueStdout(result.stdout, threadId);
      if (queueId) {
        await save({ ...receipt, state: 'queued', queueId, queuedAt: host.now().toISOString() });
        entries.push({ messageId, action: 'queued' });
      } else entries.push({ messageId, action: 'submitted_unconfirmed' });
    } catch (error) {
      entries.push({ messageId, action: 'error', code: error instanceof Error ? error.message.slice(0, 120) : 'unknown' });
    }
  }
  // Parked requests whose post was uncertain last time; a message still queued stays parked.
  let outbox: Awaited<ReturnType<typeof flushSessionOutbox>> = [];
  try { outbox = (await flushSessionOutbox(host.home, transport)).filter(item => item.action !== 'parked'); } catch { outbox = []; }
  const waiting = entries.filter(entry => entry.action === 'held').map(entry => entry.messageId);
  return { ok: true, name: attachment.name, mode, entries, waiting, refused, outbox };
}

/** The fields that decide what a watcher may do. Any change (re-attach, a withdrawn wake consent, another thread or
 * device, a removed attachment) ends a running loop, so it never delivers under an attachment that is gone. */
function attachmentFingerprint(attachment: LocalSessionAttachment | null) {
  return attachment ? JSON.stringify([attachment.bindingId, attachment.threadId ?? null, attachment.revision, attachment.pending,
    attachment.organizationId, attachment.deviceId, codexQueueWatchMode(attachment), attachment.wake?.consentedAt ?? null]) : null;
}

/** The relay supervisor that started this watcher is still there: on POSIX it is still the parent (an orphan is
 * re-parented), on Windows the process still exists. */
function supervisorPresent(pid: number) {
  return process.platform === 'win32' ? processAlive(pid) : process.ppid === pid;
}

const DELIVERED_ACTIONS = new Set<SessionWatchAction>(['reported', 'already_delivered']);

/** `dharma sessions watch --provider codex [--name <n>] (--allow-wake | --receive-only) [--once] [--interval-ms <ms>]
 * [--codex-command <path>] [--supervisor-pid <pid>]`. The relay supervisor starts it with `--supervisor-pid`; then the
 * wake mode must match the consent recorded on the attachment. */
export async function sessionWatchCommand(flags: Map<string, string | boolean>, host: SessionMessagingHost,
  makePort: (input: { codexHome: string; codexCommand: { file: string; args: string[] } }) => CodexDeliveryPort = createCodexDeliveryPort,
  signal?: AbortSignal): Promise<Record<string, unknown>> {
  const invalid = 'session_watch_options_invalid';
  assertSessionFlags(flags, ['provider', 'name', 'allow-wake', 'receive-only', 'once', 'interval-ms', 'codex-command',
    'supervisor-pid', 'dry-run', 'json'], ['allow-wake', 'receive-only', 'once', 'dry-run', 'json'], invalid);
  if (flags.get('provider') !== 'codex') throw new Error(invalid);
  const name = flags.get('name') as string | undefined;
  if (name !== undefined && !SESSION_NAME_PATTERN.test(name)) throw new Error(invalid);
  const intervalMs = flags.has('interval-ms') ? Number(flags.get('interval-ms')) : 10_000;
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 1_000 || intervalMs > 300_000) throw new Error(invalid);
  const receiveOnly = flags.get('receive-only') === true;
  if (receiveOnly && flags.has('allow-wake')) throw new Error(invalid);
  const supervisorPid = flags.has('supervisor-pid') ? Number(flags.get('supervisor-pid')) : undefined;
  if (supervisorPid !== undefined && (!Number.isSafeInteger(supervisorPid) || supervisorPid < 1 || name === undefined
    || flags.has('once'))) throw new Error(invalid);
  const dryRun = flags.get('dry-run') === true;
  if (!dryRun && !receiveOnly && flags.get('allow-wake') !== true) throw new Error('session_watch_wake_consent_required');
  const codexNames = name !== undefined ? [] : (await listSessionAttachments(host.home)).filter(item => item.provider === 'codex');
  if (codexNames.length > 1) throw new Error('session_watch_attachment_ambiguous');
  const attachment = name !== undefined ? await readSessionAttachment(host.home, name) : codexNames[0] ?? null;
  if (!attachment || attachment.pending || attachment.provider !== 'codex') throw new Error('session_watch_attachment_invalid');
  const mode: CodexQueueWatchMode = receiveOnly ? 'receive_only' : 'wake';
  // Started by the relay: a wake watcher needs the consent recorded at attach time, not only the flag.
  if (supervisorPid !== undefined && mode === 'wake' && codexQueueWatchMode(attachment) !== 'wake') {
    throw new Error('session_watch_wake_consent_required');
  }
  if (dryRun) {
    return { ok: true, stage: 'plan', effects: false, action: 'watch', name: attachment.name, threadId: attachment.threadId,
      delivery: 'codex_queue', allowWake: flags.get('allow-wake') === true, mode, once: flags.get('once') === true, intervalMs,
      wakeConsentRecorded: codexQueueWatchMode(attachment) === 'wake',
      consent: receiveOnly ? receiveOnlyHint(attachment.name) : WAKE_CONSENT };
  }
  const consent = receiveOnly ? receiveOnlyHint(attachment.name) : WAKE_CONSENT;
  const device = await host.device();
  if (attachment.organizationId !== device.organizationId || attachment.deviceId !== device.deviceId) {
    throw new Error('session_attachment_device_changed');
  }
  const codexHome = host.env.CODEX_HOME ? resolve(host.env.CODEX_HOME) : join(homedir(), '.codex');
  const command = flags.has('codex-command') ? codexCommand(String(flags.get('codex-command'))) : defaultCodexCommand(host.env);
  // Fails before any network call when the command would carry --no-daemon.
  codexQueueArguments(command, attachment.threadId!, '');
  const port = makePort({ codexHome, codexCommand: command });
  const transport = await host.transport();
  const fingerprint = attachmentFingerprint(attachment);
  const unchanged = async () => {
    try { return attachmentFingerprint(await readSessionAttachment(host.home, attachment.name)) === fingerprint; } catch { return false; }
  };
  const recoveryCurrent = supervisorPid === undefined ? undefined :
    async () => !signal?.aborted && supervisorPresent(supervisorPid) && await unchanged();
  const pass = () => watchPass({ host, attachment, port, transport, device, mode, mayQueue: unchanged, recoveryCurrent });
  if (flags.get('once') === true) {
    return { ...await withSessionWatchLock(host.home, attachment.name, pass), consent };
  }
  // A running loop holds the name's lock for its whole life, so a second watcher for the name (a manual one, or a
  // second relay) is refused at start instead of taking turns with it.
  return withSessionWatchLock(host.home, attachment.name, async () => {
    const startedAt = host.now().toISOString();
    let last: Awaited<ReturnType<typeof pass>> | undefined;
    let status: SessionWatchStatusRecord = { schema: 'dharma.session-watch-status/v1', name: attachment.name, pid: process.pid,
      mode, startedAt, lastTickAt: null, lastDelivery: null, waiting: 0, hint: receiveOnly ? consent : null, lastFailure: null };
    const record = async () => { try { await writeSessionWatchRecord(host.home, attachment.name, 'status', status); } catch { /* status only */ } };
    await record();
    let reason: string | null = null;
    while (!signal?.aborted) {
      if (supervisorPid !== undefined && !supervisorPresent(supervisorPid)) { reason = 'supervisor_gone'; break; }
      if (!await unchanged()) { reason = 'attachment_changed'; break; }
      const at = host.now().toISOString();
      try {
        last = await pass();
        const delivered = last.entries.filter(entry => DELIVERED_ACTIONS.has(entry.action)).at(-1);
        status = { ...status, lastTickAt: at,
          lastDelivery: delivered ? { messageId: delivered.messageId, outcome: delivered.outcome ?? null, at } : status.lastDelivery,
          waiting: last.entries.filter(entry => !DELIVERED_ACTIONS.has(entry.action)).length,
          hint: receiveOnly ? consent : last.entries.find(entry => entry.hint)?.hint ?? null };
        process.stderr.write(`${JSON.stringify({ stage: 'session_watch_tick', at, mode, entries: last.entries,
          waiting: last.waiting.length, refused: last.refused.length })}\n`);
      } catch (error) {
        const code = error instanceof Error ? error.message.slice(0, 120) : 'unknown';
        status = { ...status, lastTickAt: at, lastFailure: /^[a-z][a-z0-9_]{0,79}$/.test(code) ? { code, at } : { code: 'session_watch_failure', at } };
        process.stderr.write(`${JSON.stringify({ stage: 'session_watch_failure', code })}\n`);
      }
      await record();
      await new Promise<void>(done => {
        const finish = () => { clearTimeout(timer); signal?.removeEventListener('abort', finish); done(); };
        const timer = setTimeout(finish, intervalMs);
        signal?.addEventListener('abort', finish, { once: true });
      });
    }
    return { ok: true, name: attachment.name, mode, stopped: true, ...(reason ? { reason } : {}), consent, last: last ?? null };
  });
}
