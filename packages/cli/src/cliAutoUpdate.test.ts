import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { signCanonicalObject } from '@dharma-ai-labs/agent-fabric-contracts';
import {
  checkForCliUpdate, cliUpdateAttemptDue, installCliUpdate, prepareCliRelease, runCliUpdateChecks, verifyCliReleaseOffer,
  type CliUpdateRecord,
} from './cliAutoUpdate.js';

const execFileAsync = promisify(execFile);
const organizationId = 'org_test', deviceId = '11111111-1111-4111-8111-111111111111';
const keyVersion = 'projects/p/locations/l/keyRings/r/cryptoKeys/k/cryptoKeyVersions/1';
const now = new Date('2026-12-30T06:00:00.000Z');
const integrity = `sha512-${Buffer.alloc(64, 7).toString('base64')}`;
const server = generateKeyPairSync('ed25519');
const resolvePublicKey = (version: string): KeyObject | null => version === keyVersion ? server.publicKey : null;
const scope = { organizationId, deviceId, currentVersion: '0.2.264', resolvePublicKey, now };

function offer(change: Record<string, unknown> = {}, key = server.privateKey) {
  const unsigned = { schema: 'dharma.cli-release-offer/v1', organizationId, deviceId,
    packageName: '@dharma-ai-labs/agent-fabric', version: '0.2.265', integrity,
    issuedAt: '2026-12-30T06:00:00.000Z', expiresAt: '2026-12-30T07:00:00.000Z', keyVersion, ...change };
  return { ...unsigned, signature: signCanonicalObject(unsigned, key) };
}

test('a signed offer of a newer release for this device is accepted', async () => {
  assert.deepEqual(await verifyCliReleaseOffer(offer(), scope), { version: '0.2.265', integrity });
});

test('an offer that is not newer than the running release is not an update', async () => {
  for (const version of ['0.2.264', '0.2.99', '0.1.900']) {
    assert.equal(await verifyCliReleaseOffer(offer({ version }), scope), null, version);
  }
});

test('an offer this device cannot trust is refused', async () => {
  const other = generateKeyPairSync('ed25519').privateKey;
  const refused: Record<string, unknown> = {
    'another signer': offer({}, other),
    'a changed version': { ...offer(), version: '0.2.999' },
    'a changed hash': { ...offer(), integrity: `sha512-${Buffer.alloc(64, 8).toString('base64')}` },
    'an unknown key': offer({ keyVersion: keyVersion.replace(/1$/, '2') }),
    'another organization': offer({ organizationId: 'org_other' }),
    'another device': offer({ deviceId: '22222222-2222-4222-8222-222222222222' }),
    'another package': offer({ packageName: '@dharma-ai-labs/agent-fabric-sdk' }),
    'an expired offer': offer({ expiresAt: '2026-12-30T06:00:00.000Z' }),
    'an offer from the future': offer({ issuedAt: '2026-12-30T06:06:00.000Z' }),
    'a prerelease': offer({ version: '0.2.265-canary.1' }),
    'an unknown field': offer({ command: 'curl' }),
    'no signature': { ...offer(), signature: undefined },
  };
  for (const [name, value] of Object.entries(refused)) {
    await assert.rejects(verifyCliReleaseOffer(value, scope), /^Error: cli_release_offer_invalid$/, name);
  }
});

test('a release is prepared only when npm serves the signed package and it starts', async () => {
  const calls: string[][] = [];
  const npm = (served: string, printed: string) => async (args: string[]) => {
    calls.push(args);
    return args[0] === 'view' ? `${JSON.stringify(served)}\n` : printed;
  };
  // What a release really prints.
  const { stdout } = await execFileAsync(process.execPath, [fileURLToPath(new URL('./bin.js', import.meta.url)), '--version'],
    { windowsHide: true });
  const { version } = JSON.parse(stdout) as { version: string }, target = `@dharma-ai-labs/agent-fabric@${version}`;
  await prepareCliRelease({ version, integrity, npm: npm(integrity, stdout) });
  assert.deepEqual(calls, [
    ['view', target, 'dist.integrity', '--json'],
    ['exec', '--yes', '--umask=077', '--', target, '--version'],
  ]);
  calls.length = 0;
  await assert.rejects(prepareCliRelease({ version: '0.0.0', integrity, npm: npm('sha512-other', stdout) }),
    /^Error: cli_update_integrity_mismatch$/);
  assert.equal(calls.length, 1, 'a package with another hash is never started');
  await assert.rejects(prepareCliRelease({ version: '0.0.0', integrity, npm: npm(integrity, stdout) }),
    /^Error: cli_update_version_mismatch$/);
});

test('a release that failed on this device is tried again after a day, another release at once', () => {
  const failed: CliUpdateRecord = { schema: 'dharma.local-cli-update/v1', state: 'failed', version: '0.2.265',
    code: 'cli_update_upgrade_failed', at: '2026-12-29T06:00:01.000Z' };
  assert.equal(cliUpdateAttemptDue(failed, '0.2.265', now), false);
  assert.equal(cliUpdateAttemptDue({ ...failed, at: '2026-12-29T06:00:00.000Z' }, '0.2.265', now), true);
  assert.equal(cliUpdateAttemptDue(failed, '0.2.266', now), true);
  assert.equal(cliUpdateAttemptDue(null, '0.2.265', now), true);
});

function check(change: Partial<Parameters<typeof checkForCliUpdate>[0]> = {}) {
  const records: CliUpdateRecord[] = [], polls: unknown[] = [], prepared: string[] = [];
  const result = checkForCliUpdate({ ...scope, now: () => now, readRecord: async () => null,
    writeRecord: async record => { records.push(record); },
    poll: async body => { polls.push(body); return { ok: true, organizationId, release: offer() }; },
    prepare: async release => { prepared.push(release.version); }, sessionWorking: async () => false, ...change });
  return { result, records, polls, prepared };
}

test('a prepared release is recorded and reported ready', async () => {
  const run = check();
  assert.equal(await run.result, 'ready');
  assert.deepEqual(run.polls, [{ cliVersion: '0.2.264', lastUpdate: null }]);
  assert.deepEqual(run.prepared, ['0.2.265']);
  assert.deepEqual(run.records, [{ schema: 'dharma.local-cli-update/v1', state: 'ready', version: '0.2.265',
    code: null, at: now.toISOString() }]);
});

test('the server hears of the last failed update, and that release waits', async () => {
  const failed: CliUpdateRecord = { schema: 'dharma.local-cli-update/v1', state: 'failed', version: '0.2.265',
    code: 'cli_update_upgrade_failed', at: '2026-12-30T05:00:00.000Z' };
  const run = check({ readRecord: async () => failed });
  assert.equal(await run.result, 'waiting');
  assert.deepEqual(run.polls, [{ cliVersion: '0.2.264',
    lastUpdate: { version: failed.version, code: failed.code, at: failed.at } }]);
  assert.deepEqual([run.prepared, run.records], [[], []]);
});

test('an update waits while a named session is working', async () => {
  const run = check({ sessionWorking: async () => true, ...{ wait: async () => {} } });
  assert.equal(await run.result, 'waiting');
  assert.deepEqual(run.records, []);
});

test('a session that is busy only for a moment does not hold an update back', async () => {
  // An idle session looks for new messages every few seconds and is busy while it does.
  const looks = [true, true, false], waits: number[] = [];
  const run = check({ sessionWorking: async () => looks.shift()!, ...{ wait: async (delay: number) => { waits.push(delay); } } });
  assert.equal(await run.result, 'ready');
  assert.deepEqual(waits, [3_000, 3_000]);
});

test('no offer, a bad offer or a bad package leaves the running release alone', async () => {
  const none = check({ poll: async () => ({ ok: true, organizationId, release: null }) });
  assert.equal(await none.result, 'current');
  assert.deepEqual(none.records, []);
  const bad = check({ poll: async () => ({ ok: true, organizationId, release: { ...offer(), version: '0.2.999' } }) });
  assert.equal(await bad.result, 'failed');
  assert.deepEqual([bad.prepared, bad.records], [[], []], 'an unsigned version is never recorded or fetched');
  const unprepared = check({ prepare: async () => { throw new Error('cli_update_integrity_mismatch'); } });
  assert.equal(await unprepared.result, 'failed');
  assert.deepEqual(unprepared.records.map(({ state, version, code }) => ({ state, version, code })),
    [{ state: 'failed', version: '0.2.265', code: 'cli_update_integrity_mismatch' }]);
  const offline = check({ poll: async () => { throw new Error('getaddrinfo ENOTFOUND hq.example'); } });
  assert.equal(await offline.result, 'failed');
  assert.deepEqual(offline.records, []);
});

test('a failure record holds a stable code, never error text', async () => {
  const run = check({ prepare: async () => { throw new Error('spawn C:\\Users\\someone\\npm ENOENT'); } });
  assert.equal(await run.result, 'failed');
  assert.equal(run.records[0]!.code, 'cli_update_prepare_failed');
});

test('a relay that stops during the download records no failed update', async () => {
  const controller = new AbortController();
  const run = check({ signal: controller.signal,
    prepare: async () => { controller.abort(); throw new Error('The operation was aborted'); } });
  assert.equal(await run.result, 'waiting');
  assert.deepEqual(run.records, []);
});

test('the prepared release is installed once and its result is recorded', async () => {
  const ready: CliUpdateRecord = { schema: 'dharma.local-cli-update/v1', state: 'ready', version: '0.2.265', code: null, at: now.toISOString() };
  for (const [upgrade, state, code] of [
    [async () => null, 'completed', null],
    [async () => 'relay_upgrade_rolled_back', 'failed', 'relay_upgrade_rolled_back'],
    [async () => { throw new Error('spawn /home/someone/npm ENOENT'); }, 'failed', 'cli_update_upgrade_failed'],
  ] as const) {
    const records: CliUpdateRecord[] = [], versions: string[] = [];
    await installCliUpdate({ now: () => now, readRecord: async () => ready, writeRecord: async record => { records.push(record); },
      upgrade: version => { versions.push(version); return upgrade(); } });
    assert.deepEqual(versions, ['0.2.265']);
    assert.deepEqual(records, [{ ...ready, state, code }]);
  }
  await installCliUpdate({ now: () => now, readRecord: async () => ({ ...ready, state: 'completed' }),
    writeRecord: async () => assert.fail('nothing to record'), upgrade: async () => assert.fail('nothing to install') });
});

test('updates are checked every hour and handed over only between tasks, once no session works', async () => {
  const controller = new AbortController(), waits: number[] = [], events: string[] = [];
  const outcomes = ['current', 'failed', 'ready', 'ready'] as const, working = [...Array<boolean>(10).fill(true), true, false];
  let checks = 0;
  await runCliUpdateChecks({ signal: controller.signal, handOver: () => { events.push('hand over'); },
    wait: async delay => { waits.push(delay); },
    check: async () => { events.push('check'); return outcomes[checks++]!; },
    exclusive: async operation => { events.push('slot'); const value = await operation(); events.push('end'); return value; },
    sessionWorking: async () => working.shift()! });
  assert.deepEqual(waits, [600_000, 3_600_000, 3_600_000, ...Array<number>(9).fill(3_000), 3_600_000, 3_000]);
  assert.deepEqual(events, ['check', 'check', 'check', 'slot', 'end', 'check', 'slot', 'hand over', 'end']);
});

test('update checks end with the relay and survive a check that throws', async () => {
  const controller = new AbortController();
  let checks = 0;
  await runCliUpdateChecks({ signal: controller.signal, wait: async () => {}, handOver: () => assert.fail('nothing is ready'),
    check: async () => { checks += 1; if (checks === 2) controller.abort(); throw new Error('unexpected'); },
    exclusive: operation => operation(), sessionWorking: async () => false });
  assert.equal(checks, 2);
});
