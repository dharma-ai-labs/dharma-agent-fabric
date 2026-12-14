import { createHash } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Digests of values read from excluded paths, per session, for sessions captured one turn at a
 * time. A turn redacts the values read in the turns that started before it, so its capsule is the
 * same however late it is rebuilt. Local only: the digests never leave the device.
 */
export interface ExcludedValueStore {
  before(sessionKey: string, startedAt: string): Promise<string[]>;
  record(sessionKey: string, turn: { turnId: string; startedAt: string; digests: string[] }): Promise<void>;
}

interface StoredTurns {
  schema: 'dharma.excluded-value-digests/v1';
  turns: Array<{ turnId: string; startedAt: string; digests: string[] }>;
}

const MAXIMUM_DIGESTS = 20_000;

// One read-modify-write at a time per session file in this process.
const pending = new Map<string, Promise<void>>();

export function fileExcludedValueStore(root: string): ExcludedValueStore {
  const pathFor = (sessionKey: string) => join(root, `${createHash('sha256').update(sessionKey).digest('hex')}.json`);
  const read = async (path: string): Promise<StoredTurns> => {
    try {
      const value = JSON.parse(await readFile(path, 'utf8')) as StoredTurns;
      if (value?.schema !== 'dharma.excluded-value-digests/v1' || !Array.isArray(value.turns)) throw new Error('excluded_value_store_invalid');
      return value;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { schema: 'dharma.excluded-value-digests/v1', turns: [] };
      throw error instanceof SyntaxError ? new Error('excluded_value_store_invalid') : error;
    }
  };
  return {
    async before(sessionKey, startedAt) {
      const stored = await read(pathFor(sessionKey));
      return [...new Set(stored.turns.filter((turn) => turn.startedAt < startedAt).flatMap((turn) => turn.digests))];
    },
    async record(sessionKey, turn) {
      const path = pathFor(sessionKey);
      const run = (pending.get(path) ?? Promise.resolve()).catch(() => undefined).then(async () => {
        const stored = await read(path);
        if (turn.digests.length === 0 || stored.turns.some((item) => item.turnId === turn.turnId)) return;
        // A session that has read more than the store holds fails closed rather than forget values.
        if (stored.turns.reduce((total, item) => total + item.digests.length, 0) + turn.digests.length > MAXIMUM_DIGESTS) {
          throw new Error('excluded_value_digest_limit');
        }
        stored.turns.push(turn);
        await mkdir(root, { recursive: true, mode: 0o700 });
        const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
        await writeFile(temporary, `${JSON.stringify(stored)}\n`, { mode: 0o600 });
        await rename(temporary, path);
      });
      pending.set(path, run);
      try { await run; } finally { if (pending.get(path) === run) pending.delete(path); }
    },
  };
}
