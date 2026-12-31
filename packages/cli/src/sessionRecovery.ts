import { spawnSync, type SpawnSyncOptions } from 'node:child_process';
import { lstat } from 'node:fs/promises';
import { join } from 'node:path';
import type { SessionMessage } from '@dharma-ai-labs/agent-fabric-contracts';
import { readSessionDeliveryReceipt, type SessionDeliveryReceipt } from './sessionDeliveryReceipt.js';
import { matchesQueuedFrame, sessionMessageFrameKey } from './sessionMessageFrame.js';
import { readSessionAttachment, readSessionStateFile, sessionStatePath, writeSessionStateFile,
  type LocalSessionAttachment, type SessionMessagingHost } from './sessionNames.js';
import { codexQueueWatchMode } from './sessionWatchState.js';
import type { CodexDeliveryPort } from './sessionWatch.js';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const maxWindow = 240_000;
type Grant = {
  schema: 'dharma.local-return-wake/v1'; request: string; organizationId: string; deviceId: string;
  threadId: string; bindingId: string; revision: number; name: string; sender: SessionMessage['sender'];
  consentedAt: string; foreground: true; issuedAt: string; expiresAt: string;
};

type Launch = (command: string, args: string[], options: SpawnSyncOptions) => { status: number | null; error?: Error };
const hidden: Launch = (command, args, options) => spawnSync(command, args, { ...options, windowsHide: true });

export function openWindowsThread(id: string, run: Launch = hidden, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== 'win32' || !uuid.test(id)) return false;
  const launch = run('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', "Start-Process -ErrorAction Stop -FilePath 'codex://threads/" + id + "'"],
    { windowsHide: true, shell: false, timeout: 10_000, stdio: 'ignore' });
  return launch.status === 0 && !launch.error;
}

/** A prefix hit alone is insufficient. Check the whole frame and exclude unrelated queued work. */
export async function onlyQueuedFrame(home: string, thread: string, queue: string, message: SessionMessage) {
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(join(home, 'queue_1.sqlite'), { readOnly: true });
  try {
    const rows = db.prepare('SELECT id, payload_json FROM queued_items WHERE thread_id = ? LIMIT 2').all(thread);
    if (rows.length !== 1 || rows[0]?.id !== queue) return false;
    const content = JSON.parse(String(rows[0].payload_json))?.UserInput?.content;
    return Array.isArray(content) && content.length === 1 && content[0]?.type === 'text'
      && matchesQueuedFrame(message, content[0].text);
  } finally { db.close(); }
}

type Recovery = {
  host: SessionMessagingHost; attachment: LocalSessionAttachment; message: SessionMessage;
  port: CodexDeliveryPort; receipt: SessionDeliveryReceipt; current: () => Promise<boolean>; idleMs: number;
};

// Only the supervised watcher calls this, after the signed poll and under the existing attachment lock.
export async function recoverReply(input: Recovery): Promise<'requested' | 'reconcile' | 'held'> {
  const { host, attachment: a, message: m, port, receipt } = input;
  const thread = a.threadId, request = m.replyTo, queue = receipt.queueId;
  if (!request || !uuid.test(request) || !thread || !uuid.test(thread) || !queue || !uuid.test(queue)
    || !port.onlyFrame || !port.openThread || a.provider !== 'codex' || a.delivery !== 'codex_queue'
    || a.pending !== false || codexQueueWatchMode(a) !== 'wake' || m.organizationId !== a.organizationId
    || m.recipient.name !== a.name || !a.wake) return 'held';
  const path = sessionStatePath(host.home, 'return-wake', request + '.json');
  const claim = sessionStatePath(host.home, 'return-claims', request + '.json');
  const revoked = sessionStatePath(host.home, 'return-revoked', request + '.json');
  const valid = async () => {
    const g = await readSessionStateFile<Grant>(path);
    if (!g || g.schema !== 'dharma.local-return-wake/v1' || g.request !== request || g.foreground !== true
      || Object.keys(g).length !== 13 || !g.sender || Object.keys(g.sender).length !== 3
      || !Number.isSafeInteger(g.revision) || g.revision < 1 || !uuid.test(g.bindingId) || !uuid.test(g.deviceId)
      || g.organizationId !== a.organizationId || g.deviceId !== a.deviceId || g.bindingId !== a.bindingId
      || g.name !== a.name || g.threadId !== thread || g.revision !== a.revision || g.consentedAt !== a.wake?.consentedAt
      || g.sender.name !== m.sender.name || g.sender.deviceId !== m.sender.deviceId
      || g.sender.membershipId !== m.sender.membershipId) return false;
    const fresh = await readSessionAttachment(host.home, a.name);
    if (!fresh || fresh.pending !== false || fresh.revision !== a.revision || fresh.bindingId !== a.bindingId
      || fresh.threadId !== thread || fresh.deviceId !== a.deviceId || fresh.organizationId !== a.organizationId
      || fresh.provider !== a.provider || fresh.delivery !== a.delivery || fresh.wake?.consentedAt !== g.consentedAt
      || codexQueueWatchMode(fresh) !== 'wake') return false;
    const r = await readSessionDeliveryReceipt(host.home, m.messageId);
    if (!r || r.state !== 'queued' || r.attempts !== 1 || r.queueId !== queue || r.threadId !== thread
      || r.recipientName !== a.name || r.turnId !== null || r.outcome !== null || r.report !== null
      || !r.queuedAt || !r.queuedNotLoadedAt || r.queuedAt !== receipt.queuedAt) return false;
    const view = await port.rollout(thread);
    if (!view.idleSince || view.lastTurnInterrupted !== false || view.find(sessionMessageFrameKey(m.messageId)) !== null
      || !await port.onlyFrame!(thread, queue, m) || !await input.current()) return false;
    const stopped = await lstat(revoked).then(() => true, (e: NodeJS.ErrnoException) => e.code !== 'ENOENT');
    if (stopped
      || JSON.stringify(await readSessionStateFile(path)) !== JSON.stringify(g)) return false;
    const now = host.now().getTime(), start = Date.parse(g.issuedAt), end = Date.parse(g.expiresAt);
    return typeof g.issuedAt === 'string' && typeof g.expiresAt === 'string'
      && Date.parse(g.consentedAt) <= start && start <= now && now < end && end - start <= maxWindow
      && Date.parse(m.createdAt) <= now && now < Date.parse(m.expiresAt)
      && Date.parse(r.queuedNotLoadedAt) <= now && now - Math.max(Date.parse(r.queuedAt), view.idleSince.getTime()) >= input.idleMs;
  };
  try {
    if (!await valid()) return 'held';
    // Reserve by original assignment, so even two distinct signed replies cannot spend it twice.
    await writeSessionStateFile(claim, { schema: 'dharma.local-return-claim/v1', request,
      messageId: m.messageId, threadId: thread, queueId: queue, at: host.now().toISOString() }, { exclusive: true });
    if (!await valid()) return 'reconcile';
    return port.openThread(thread) ? 'requested' : 'reconcile';
  } catch {
    // Do not echo paths, message bodies or transport errors. Never repeat an uncertain launch.
    return 'reconcile';
  }
}
