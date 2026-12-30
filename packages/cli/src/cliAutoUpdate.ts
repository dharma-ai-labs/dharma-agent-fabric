import type { KeyObject } from 'node:crypto';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { validateContract, verifyCanonicalObject } from '@dharma-ai-labs/agent-fabric-contracts';

// Automatic update of this program. HQ signs which release an enrolled device should run; the receiver checks and
// downloads it while the running release keeps working. The upgrade itself is `relay upgrade` of the new release.
const PACKAGE = '@dharma-ai-labs/agent-fabric';
const CODE = /^cli_update_[a-z0-9_]{1,68}$/;
const RETRY_MS = 24 * 60 * 60_000;
const CLOCK_SKEW_MS = 5 * 60_000;
const FIRST_CHECK_MS = 10 * 60_000;
const CHECK_MS = 60 * 60_000;
const SESSION_LOOKS = 10;
const SESSION_LOOK_MS = 3_000;

export interface CliUpdateRecord { schema: 'dharma.local-cli-update/v1'; state: 'ready' | 'completed' | 'failed';
  version: string; code: string | null; at: string }
export interface CliRelease { version: string; integrity: string }
export interface CliReleaseScope { organizationId: string; deviceId: string; currentVersion: string;
  resolvePublicKey: (keyVersion: string) => KeyObject | null }

const schemas = () => resolve(dirname(fileURLToPath(import.meta.url)), 'schemas');

function isNewer(candidate: string, current: string): boolean {
  const [next, running] = [candidate, current].map(version => version.split('-')[0]!.split('.').map(Number)) as [number[], number[]];
  const index = next.findIndex((part, position) => part !== running[position]);
  return index >= 0 && next[index]! > running[index]!;
}

/** The offered release, or null when this device already runs it or a newer one. Anything untrusted throws. */
export async function verifyCliReleaseOffer(value: unknown, scope: CliReleaseScope & { now: Date }): Promise<CliRelease | null> {
  const invalid = () => new Error('cli_release_offer_invalid');
  if (!(await validateContract(schemas(), 'https://schemas.dharma-ai.io/cli-release-offer/v1', value)).ok) throw invalid();
  const { signature, ...offer } = value as Record<string, string>;
  const key = scope.resolvePublicKey(offer.keyVersion!);
  if (!key || !verifyCanonicalObject(offer, signature!, key) || offer.organizationId !== scope.organizationId
    || offer.deviceId !== scope.deviceId || Date.parse(offer.expiresAt!) <= scope.now.getTime()
    || Date.parse(offer.issuedAt!) > scope.now.getTime() + CLOCK_SKEW_MS) throw invalid();
  return isNewer(offer.version!, scope.currentVersion) ? { version: offer.version!, integrity: offer.integrity! } : null;
}

/** npm must serve the signed package, and it must start here, before the running release makes way. npm checks the
 * download against the same hash. */
export async function prepareCliRelease(input: CliRelease & { npm: (args: string[]) => Promise<string> }): Promise<void> {
  const target = `${PACKAGE}@${input.version}`;
  const served: unknown = JSON.parse(await input.npm(['view', target, 'dist.integrity', '--json']));
  if (served !== input.integrity) throw new Error('cli_update_integrity_mismatch');
  const printed = JSON.parse(await input.npm(['exec', '--yes', '--umask=077', '--', target, '--version'])) as { version?: unknown } | null;
  if (printed?.version !== input.version) throw new Error('cli_update_version_mismatch');
}

export function cliUpdateAttemptDue(record: CliUpdateRecord | null, version: string, now: Date): boolean {
  return record?.state !== 'failed' || record.version !== version || now.getTime() - Date.parse(record.at) >= RETRY_MS;
}

const waitUnlessAborted = (signal?: AbortSignal) => (delayMs: number): Promise<void> =>
  delay(delayMs, undefined, { signal }).catch(() => undefined);

/** An idle session looks for new messages every few seconds and counts as working while it does. One that is busy at
 * every look is really working. */
async function staysBusy(sessionWorking: () => Promise<boolean>, wait: (delayMs: number) => Promise<void>): Promise<boolean> {
  for (let look = 1; await sessionWorking(); look++) {
    if (look === SESSION_LOOKS) return true;
    await wait(SESSION_LOOK_MS);
  }
  return false;
}

export async function checkForCliUpdate(input: CliReleaseScope & {
  now: () => Date; readRecord(): Promise<CliUpdateRecord | null>; writeRecord(record: CliUpdateRecord): Promise<void>;
  poll(body: Record<string, unknown>): Promise<Record<string, unknown>>;
  prepare(release: CliRelease): Promise<void>; sessionWorking(): Promise<boolean>; signal?: AbortSignal;
  wait?: (delayMs: number) => Promise<void>;
}): Promise<'current' | 'waiting' | 'failed' | 'ready'> {
  const last = await input.readRecord();
  let release: CliRelease | null;
  try {
    const answer = await input.poll({ cliVersion: input.currentVersion,
      lastUpdate: last?.state === 'failed' ? { version: last.version, code: last.code, at: last.at } : null });
    release = answer.release === null ? null : await verifyCliReleaseOffer(answer.release, { ...input, now: input.now() });
  } catch { return 'failed'; }
  if (!release) return 'current';
  if (!cliUpdateAttemptDue(last, release.version, input.now())) return 'waiting';
  const record = (state: CliUpdateRecord['state'], code: string | null) => input.writeRecord({
    schema: 'dharma.local-cli-update/v1', state, version: release.version, code, at: input.now().toISOString() });
  try { await input.prepare(release); } catch (error) {
    if (input.signal?.aborted) return 'waiting';
    // Error text can hold local paths, so only a stable code is kept.
    const message = error instanceof Error ? error.message : '';
    await record('failed', CODE.test(message) ? message : 'cli_update_prepare_failed');
    return 'failed';
  }
  if (await staysBusy(input.sessionWorking, input.wait ?? waitUnlessAborted(input.signal)) || input.signal?.aborted) return 'waiting';
  await record('ready', null);
  return 'ready';
}

/** Installs the release that was prepared here and records how it ended. `upgrade` returns null, or why it failed. The caller goes on with the registered release
 * either way: a failed upgrade has restored the earlier one. */
export async function installCliUpdate(input: { now: () => Date; readRecord(): Promise<CliUpdateRecord | null>;
  writeRecord(record: CliUpdateRecord): Promise<void>; upgrade(version: string): Promise<string | null> }): Promise<void> {
  const ready = await input.readRecord();
  if (ready?.state !== 'ready') return;
  const code = await input.upgrade(ready.version).catch(() => 'cli_update_upgrade_failed');
  await input.writeRecord({ ...ready, state: code === null ? 'completed' : 'failed', code, at: input.now().toISOString() });
}

/** One check ten minutes after the start, so that it never meets the proof of an upgrade, and then one an hour.
 * `handOver` runs when a prepared release may take over: no task runs, because this holds the task slot, and no session works. */
export async function runCliUpdateChecks(input: { signal: AbortSignal; wait?: (delayMs: number) => Promise<void>;
  check(): Promise<'current' | 'waiting' | 'failed' | 'ready'>; exclusive<T>(operation: () => Promise<T>): Promise<T>;
  sessionWorking(): Promise<boolean>; handOver(): void }): Promise<void> {
  const wait = input.wait ?? waitUnlessAborted(input.signal);
  await wait(FIRST_CHECK_MS);
  while (!input.signal.aborted) {
    try {
      if (await input.check() === 'ready' && await input.exclusive(async () => {
        if (await staysBusy(input.sessionWorking, wait) || input.signal.aborted) return false;
        input.handOver();
        return true;
      })) return;
    } catch { /* the next check tries again */ }
    if (!input.signal.aborted) await wait(CHECK_MS);
  }
}
