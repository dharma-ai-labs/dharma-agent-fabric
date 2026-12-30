import type { KeyObject } from 'node:crypto';

export interface CliUpdateRecord { schema: 'dharma.local-cli-update/v1'; state: 'ready' | 'completed' | 'failed';
  version: string; code: string | null; at: string }
export interface CliRelease { version: string; integrity: string }
export interface CliReleaseScope { organizationId: string; deviceId: string; currentVersion: string;
  resolvePublicKey: (keyVersion: string) => KeyObject | null }

const missing = (): never => { throw new Error('not_implemented'); };

export async function verifyCliReleaseOffer(_value: unknown, _scope: CliReleaseScope & { now: Date }): Promise<CliRelease | null> {
  return missing();
}
export async function prepareCliRelease(_input: CliRelease & { npm: (args: string[]) => Promise<string> }): Promise<void> { missing(); }
export function cliUpdateAttemptDue(_record: CliUpdateRecord | null, _version: string, _now: Date): boolean { return missing(); }
export async function checkForCliUpdate(_input: CliReleaseScope & {
  now: () => Date; readRecord(): Promise<CliUpdateRecord | null>; writeRecord(record: CliUpdateRecord): Promise<void>;
  poll(body: Record<string, unknown>): Promise<Record<string, unknown>>;
  prepare(release: CliRelease): Promise<void>; sessionWorking(): Promise<boolean>;
}): Promise<'current' | 'waiting' | 'failed' | 'ready'> { return missing(); }
