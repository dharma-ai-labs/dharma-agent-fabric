import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import test from 'node:test';
import {acquireEnrollmentAnchorLock, processStartedAt, reclaimStoppedOwnerMarkers, type AnchorLockReclaim}
  from './enrollmentAnchorLock.js';

async function fixture(t: {after(fn: () => Promise<void>): void}) {
  const root = await fs.realpath(await fs.mkdtemp(resolve(tmpdir(), 'fabric-anchor-reclaim-')));
  t.after(() => fs.rm(root, {recursive: true, force: true, maxRetries: 5}));
  return {root, path: resolve(root, 'anchor.lock')};
}

function running(pid: number) {
  try {process.kill(pid, 0); return true;}
  catch (error) {return (error as NodeJS.ErrnoException).code !== 'ESRCH';}
}

// The files a relay leaves when it is stopped inside the recovery-mutex window: its flushed
// candidate and the same file hard-linked as the mutex. The child then exits on its own.
const leaveMarker = `import {link, writeFile} from 'node:fs/promises';
  const [path, id] = process.argv.slice(1);
  const candidate = path + '.' + process.pid + '.' + id + '.candidate';
  await writeFile(candidate, process.pid + '\\n');
  await link(candidate, path + '.recovery');
  process.stdout.write(String(process.pid));`;

async function markerFromStoppedProcess(path: string) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const id = randomUUID();
    const pid = await new Promise<number>((accept, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', leaveMarker, path, id],
        {windowsHide: true, stdio: ['ignore', 'pipe', 'pipe']});
      let out = '', errors = '';
      child.stdout.on('data', value => out += String(value));
      child.stderr.on('data', value => errors += String(value));
      child.on('error', reject);
      child.on('exit', code => code === 0 ? accept(Number(out)) : reject(Error(errors || `child exit ${code}`)));
    });
    if (!running(pid)) return {pid, candidate: `${path}.${pid}.${id}.candidate`};
    // The PID was handed to another process already; start over with a fresh one.
    await fs.rm(`${path}.${pid}.${id}.candidate`, {force: true});
    await fs.rm(`${path}.recovery`, {force: true});
  }
  throw Error('no stopped PID stayed free');
}

async function reclaimLog(root: string) {
  const text = await fs.readFile(resolve(root, 'reclaims.log'), 'utf8');
  return text.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
}

test('a recovery marker left by a relay that has stopped does not block the next start', async t => {
  const f = await fixture(t);
  const stopped = await markerFromStoppedProcess(f.path);
  const release = await acquireEnrollmentAnchorLock(f.path, undefined, 2000);
  try {
    await release.assertHeld();
    assert.equal(await fs.readFile(f.path, 'utf8'), `${process.pid}\n`);
  } finally {await release();}
  // The stopped relay's mutex and candidate are gone; only the reclaim record stays.
  assert.deepEqual(await fs.readdir(f.root), ['reclaims.log']);
  const [entry, ...rest] = await reclaimLog(f.root);
  assert.equal(rest.length, 0);
  assert.equal(entry!.event, 'anchor_lock_marker_reclaimed');
  assert.equal(entry!.marker, 'recovery');
  assert.equal(entry!.reason, 'owner_not_running');
  assert.equal(entry!.ownerPid, stopped.pid);
  assert.equal(entry!.lock, 'anchor.lock');
  assert.equal(entry!.by, process.pid);
});

test('a recovery marker whose PID now names a process started after the marker is reclaimed', async t => {
  const f = await fixture(t);
  // Written by an earlier process that had this test's PID: a day before this process started.
  const candidate = `${f.path}.${process.pid}.${randomUUID()}.candidate`;
  await fs.writeFile(candidate, `${process.pid}\n`);
  await fs.link(candidate, f.path + '.recovery');
  const dayAgo = new Date(Date.now() - 86_400_000);
  await fs.utimes(candidate, dayAgo, dayAgo);
  const release = await acquireEnrollmentAnchorLock(f.path, undefined, 20_000);
  try {await release.assertHeld();}
  finally {await release();}
  assert.deepEqual(await fs.readdir(f.root), ['reclaims.log']);
  const [entry] = await reclaimLog(f.root);
  assert.equal(entry!.reason, 'owner_pid_reused');
  assert.equal(entry!.ownerPid, process.pid);
});

test('a recovery marker of a PID that is not running is reclaimed, then its dead primary is taken over', async t => {
  const f = await fixture(t);
  await fs.writeFile(f.path, '2147483647\n');
  await fs.writeFile(f.path + '.recovery', '2147483647\n');
  const events: AnchorLockReclaim[] = [];
  const release = await acquireEnrollmentAnchorLock(f.path, undefined, 2000, {onReclaim: event => {events.push(event);}});
  try {assert.equal(await fs.readFile(f.path, 'utf8'), `${process.pid}\n`);}
  finally {await release();}
  // A custom sink replaces the default record.
  assert.deepEqual(await fs.readdir(f.root), []);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.reason, 'owner_not_running');
  assert.equal(events[0]!.ownerPid, 2147483647);
  assert.equal(events[0]!.trigger, 'start');
});

async function oldLiveMarker(path: string) {
  const candidate = `${path}.${process.pid}.${randomUUID()}.candidate`;
  await fs.writeFile(candidate, `${process.pid}\n`);
  await fs.link(candidate, path + '.recovery');
  const writtenAt = new Date(Date.now() - 60_000);
  await fs.utimes(candidate, writtenAt, writtenAt);
  return {candidate, writtenAt: (await fs.stat(candidate)).mtimeMs};
}

test('a live PID is never reclaimed unless its process provably started after the marker', async t => {
  for (const startedAt of [
    (_writtenAt: number): number | null => null, // the OS does not say: unverifiable
    (writtenAt: number) => writtenAt - 1_000, // the owner itself
    (writtenAt: number) => writtenAt + 1_000, // inside the clock margin
  ]) {
    const f = await fixture(t), marker = await oldLiveMarker(f.path);
    const before = await fs.stat(f.path + '.recovery', {bigint: true});
    let asked = 0;
    await assert.rejects(acquireEnrollmentAnchorLock(f.path, undefined, 200, {
      processStartedAt: async pid => {assert.equal(pid, process.pid); asked++; return startedAt(marker.writtenAt);},
      onReclaim: () => assert.fail('nothing may be reclaimed'),
    }), /connection_anchor_busy/);
    // One start-time question per marker, however often the waiter retries.
    assert.equal(asked, 1);
    const after = await fs.stat(f.path + '.recovery', {bigint: true});
    assert.equal(after.ino, before.ino); assert.equal(after.dev, before.dev);
    assert.deepEqual((await fs.readdir(f.root)).sort(), ['anchor.lock.recovery', marker.candidate.slice(f.root.length + 1)].sort());
  }
});

test('a fresh marker of a live PID is waited for without asking the OS for a start time', async t => {
  const f = await fixture(t);
  await fs.writeFile(f.path + '.recovery', `${process.pid}\n`);
  await assert.rejects(acquireEnrollmentAnchorLock(f.path, undefined, 200, {
    processStartedAt: () => assert.fail('a fresh marker is never checked for reuse'),
  }), /connection_anchor_busy/);
  assert.deepEqual(await fs.readdir(f.root), ['anchor.lock.recovery']);
});

test('a reclaim waits for another live reclaim and reports a guard left by a stopped one', async t => {
  for (const [guardOwner, expected] of [[String(process.pid), /connection_anchor_busy/],
    ['2147483647', /connection_anchor_recovery_required/]] as const) {
    const f = await fixture(t);
    await fs.writeFile(f.path + '.recovery', '2147483647\n');
    await fs.writeFile(f.path + '.reclaim', guardOwner + '\n');
    const before = await fs.stat(f.path + '.recovery', {bigint: true});
    await assert.rejects(acquireEnrollmentAnchorLock(f.path, undefined, 200, {
      onReclaim: () => assert.fail('nothing may be reclaimed'),
    }), expected);
    const after = await fs.stat(f.path + '.recovery', {bigint: true});
    assert.equal(after.ino, before.ino);
    assert.equal(await fs.readFile(f.path + '.reclaim', 'utf8'), guardOwner + '\n');
    assert.deepEqual((await fs.readdir(f.root)).sort(), ['anchor.lock.reclaim', 'anchor.lock.recovery']);
  }
});

test('relay stop reclaims only the markers and candidates of the processes it stopped', async t => {
  const f = await fixture(t);
  const stopped = await markerFromStoppedProcess(f.path);
  // The same stopped relay also waited on a second lock when it was stopped.
  const waiting = resolve(f.root, 'second.lock') + `.${stopped.pid}.${randomUUID()}.candidate`;
  await fs.writeFile(waiting, `${stopped.pid}\n`);
  // Not stopped by this call: a live owner's fresh mutex, and a dead owner this stop knows nothing about.
  await fs.writeFile(resolve(f.root, 'live.lock.recovery'), `${process.pid}\n`);
  await fs.writeFile(resolve(f.root, 'other.lock.recovery'), '2147483647\n');
  const other = resolve(f.root, 'other.lock') + `.2147483647.${randomUUID()}.candidate`;
  await fs.writeFile(other, '2147483647\n');
  const events: AnchorLockReclaim[] = [];
  const reclaimed = await reclaimStoppedOwnerMarkers([f.root, resolve(f.root, 'absent')], [stopped.pid, process.pid],
    {onReclaim: event => {events.push(event);}});
  assert.deepEqual(reclaimed, events);
  assert.deepEqual(events.map(event => [event.lock, event.marker, event.reason, event.ownerPid, event.trigger]), [
    ['anchor.lock', 'recovery', 'owner_not_running', stopped.pid, 'stop'],
    ['second.lock', 'candidate', 'owner_not_running', stopped.pid, 'stop'],
  ]);
  assert.equal(events[0]!.candidates, 1);
  assert.deepEqual((await fs.readdir(f.root)).sort(),
    ['live.lock.recovery', 'other.lock.recovery', other.slice(f.root.length + 1)].sort());
  // Nothing stopped, nothing touched.
  assert.deepEqual(await reclaimStoppedOwnerMarkers([f.root], []), []);
});

test('the OS start time of this process matches its uptime, and an absent PID has none', async () => {
  const started = await processStartedAt(process.pid);
  assert.notEqual(started, null);
  assert.ok(Math.abs(started! - (Date.now() - process.uptime() * 1000)) < 5_000, `${started} vs uptime`);
  assert.equal(await processStartedAt(2147483647), null);
  assert.equal(await processStartedAt(0), null);
});
