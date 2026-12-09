import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import * as fs from 'node:fs/promises';
import {createRequire} from 'node:module';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import test from 'node:test';
import {Ajv2020} from 'ajv/dist/2020.js';
import type {FormatsPlugin} from 'ajv-formats';
import {acquireEnrollmentAnchorLock, isOwnRuntimeProgram, parseLinuxProcessStart, parseMacProcessStart,
  parseWindowsProcessRecord,
  parseWindowsProcessStart,
  processStartedAt, reclaimStoppedOwnerMarkers, type AnchorLockReclaim} from './enrollmentAnchorLock.js';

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
  // The mutex was linked just now, so the reuse check is asked for at once rather than after 30 s.
  const release = await acquireEnrollmentAnchorLock(f.path, undefined, 20_000, {reuseCheckAgeMs: 0});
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
    await assert.rejects(acquireEnrollmentAnchorLock(f.path, undefined, 200, {reuseCheckAgeMs: 0,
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

// A process this user can open, alive in another program, that took a dead primary owner's PID.
function liveProcess(t: {after(fn: () => Promise<void>): void}, ownRuntime = false) {
  const [file, args]: [string, string[]] = ownRuntime ? [process.execPath, ['-e', 'setTimeout(() => {}, 120000)']]
    : process.platform === 'win32' ? ['ping', ['-n', '120', '127.0.0.1']] : ['sleep', ['120']];
  const child = spawn(file, args, {windowsHide: true, stdio: 'ignore'});
  t.after(async () => {child.kill();});
  assert.ok(child.pid);
  return child.pid;
}

async function deadPrimaryOf(path: string, pid: number) {
  await fs.writeFile(path, `${pid}\n`);
  const dayAgo = new Date(Date.now() - 86_400_000);
  await fs.utimes(path, dayAgo, dayAgo);
}

test('a primary lock whose PID now names a later process of another program is taken over and recorded', async t => {
  const f = await fixture(t);
  const pid = liveProcess(t);
  await deadPrimaryOf(f.path, pid);
  const events: AnchorLockReclaim[] = [];
  // The OS is asked for real; the lock's link is new, so the reuse check is not held back 30 s.
  const release = await acquireEnrollmentAnchorLock(f.path, undefined, 20_000,
    {reuseCheckAgeMs: 0, onReclaim: event => {events.push(event);}});
  try {assert.equal(await fs.readFile(f.path, 'utf8'), `${process.pid}\n`);}
  finally {await release();}
  assert.deepEqual(await fs.readdir(f.root), []);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.marker, 'primary');
  assert.equal(events[0]!.reason, 'owner_pid_reused');
  assert.equal(events[0]!.ownerPid, pid);
  assert.equal(events[0]!.trigger, 'start');
});

test('a primary lock whose PID names a process of this runtime is waited for, as a live relay of ours', async t => {
  const f = await fixture(t);
  const pid = liveProcess(t, true);
  await deadPrimaryOf(f.path, pid);
  await assert.rejects(acquireEnrollmentAnchorLock(f.path, undefined, 5000, {reuseCheckAgeMs: 0}),
    /connection_anchor_busy/);
  assert.equal(await fs.readFile(f.path, 'utf8'), `${pid}\n`);
  assert.deepEqual(await fs.readdir(f.root), ['anchor.lock']);
});

test('a primary lock of a live PID stays when its start time is unknown or not later than the lock', async t => {
  const f = await fixture(t);
  const pid = liveProcess(t);
  await deadPrimaryOf(f.path, pid);
  const written = (await fs.stat(f.path)).mtimeMs;
  for (const answer of [null, written, written + 1000]) {
    let asked = 0;
    await assert.rejects(acquireEnrollmentAnchorLock(f.path, undefined, 300, {reuseCheckAgeMs: 0,
      processStartedAt: async asking => {assert.equal(asking, pid); asked++; return answer;}}),
    /connection_anchor_busy/, String(answer));
    assert.equal(asked, 1, String(answer));
    assert.equal(await fs.readFile(f.path, 'utf8'), `${pid}\n`);
    assert.deepEqual(await fs.readdir(f.root), ['anchor.lock']);
  }
});

test('a reclaim waits for a live guard, removes a guard whose owner is gone, and keeps one it cannot read', async t => {
  for (const [guardOwner, expected] of [[String(process.pid), /connection_anchor_busy/],
    ['not-a-pid', /connection_anchor_recovery_required/]] as const) {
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
  // A guard left by a process that crashed mid-reclaim: removed, then the mutex is reclaimed and the lock taken.
  const f = await fixture(t);
  await fs.writeFile(f.path + '.recovery', '2147483647\n');
  await fs.writeFile(f.path + '.reclaim', '2147483646\n');
  const events: AnchorLockReclaim[] = [];
  const release = await acquireEnrollmentAnchorLock(f.path, undefined, 2000, {onReclaim: event => {events.push(event);}});
  await release();
  assert.deepEqual(events.map(event => [event.marker, event.reason, event.ownerPid, event.trigger]), [
    ['guard', 'owner_not_running', 2147483646, 'start'], ['recovery', 'owner_not_running', 2147483647, 'start']]);
  assert.deepEqual(await fs.readdir(f.root), []);
});

test('relay stop reclaims only the recovery mutexes and reclaim guards of the processes it stopped', async t => {
  const f = await fixture(t);
  const stopped = await markerFromStoppedProcess(f.path);
  // The same stopped relay was also killed while it held the reclaim guard of a second lock.
  const second = resolve(f.root, 'second.lock');
  await fs.writeFile(second + '.reclaim', `${stopped.pid}\n`);
  await fs.writeFile(second + '.recovery', '2147483647\n');
  // Not stopped by this call: a live owner's fresh mutex, and a dead owner this stop knows nothing about.
  await fs.writeFile(resolve(f.root, 'live.lock.recovery'), `${process.pid}\n`);
  await fs.writeFile(resolve(f.root, 'other.lock.reclaim'), '2147483647\n');
  const events: AnchorLockReclaim[] = [];
  const reclaimed = await reclaimStoppedOwnerMarkers([f.root, resolve(f.root, 'absent')], [stopped.pid, process.pid],
    {onReclaim: event => {events.push(event);}});
  assert.deepEqual(reclaimed, events);
  assert.deepEqual(events.map(event => [event.lock, event.marker, event.reason, event.ownerPid, event.trigger]), [
    ['second.lock', 'guard', 'owner_not_running', stopped.pid, 'stop'],
    ['anchor.lock', 'recovery', 'owner_not_running', stopped.pid, 'stop'],
  ]);
  assert.equal(events[1]!.candidates, 1);
  // The second lock's mutex names no stopped PID: the next start reclaims it, now that its guard is gone.
  assert.deepEqual((await fs.readdir(f.root)).sort(),
    ['live.lock.recovery', 'other.lock.reclaim', 'second.lock.recovery']);
  const release = await acquireEnrollmentAnchorLock(second, undefined, 2000, {onReclaim: () => undefined});
  await release();
  // Nothing stopped, nothing touched.
  assert.deepEqual(await reclaimStoppedOwnerMarkers([f.root], []), []);
});

test('relay stop goes on past a marker it cannot handle and reports the first failure after the rest', async t => {
  const f = await fixture(t), blocked = await fixture(t);
  const stopped = await markerFromStoppedProcess(f.path);
  // A recovery mutex that is a folder fails; the other folder is still swept.
  await fs.mkdir(resolve(blocked.root, 'bad.lock.recovery'));
  await fs.writeFile(resolve(blocked.root, 'bad.lock.recovery', 'owner'), `${stopped.pid}\n`);
  const events: AnchorLockReclaim[] = [];
  await assert.rejects(reclaimStoppedOwnerMarkers([blocked.root, f.root], [stopped.pid],
    {onReclaim: event => {events.push(event);}}), /connection_anchor_lock_invalid/);
  assert.deepEqual(events.map(event => event.lock), ['anchor.lock']);
  assert.deepEqual(await fs.readdir(f.root), []);
});

test('the OS start time of this process matches its uptime, and an absent PID has none', async () => {
  const started = await processStartedAt(process.pid);
  assert.notEqual(started, null);
  assert.ok(Math.abs(started! - (Date.now() - process.uptime() * 1000)) < 5_000, `${started} vs uptime`);
  assert.equal(await processStartedAt(2147483647), null);
  assert.equal(await processStartedAt(0), null);
});

test('each OS start-time answer is parsed exactly, and anything else is no answer', () => {
  // Linux: the command name may hold spaces and parentheses; starttime is field 22, in ticks of 10 ms.
  const fields = ['S', '1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', '13', '14', '15', '16', '17', '18',
    '12345', '19', '20'];
  const procStat = 'cpu  1 2 3\nbtime 1765263000\nprocesses 9\n';
  assert.equal(parseLinuxProcessStart(`4242 (node (a) b) ${fields.join(' ')}`, procStat), 1765263000 * 1000 + 123450);
  assert.equal(parseLinuxProcessStart('4242 (node) S 1', procStat), null);
  assert.equal(parseLinuxProcessStart(`4242 (node) ${fields.join(' ')}`, 'cpu 1 2 3\n'), null);
  // macOS: ps -o lstart= under TZ=UTC pads a one-digit day with a space.
  assert.equal(parseMacProcessStart('Wed Dec  9 07:09:57 2026\n'), Date.UTC(2026, 11, 9, 7, 9, 57));
  assert.equal(parseMacProcessStart('Sun Nov 29 23:59:01 2026'), Date.UTC(2026, 10, 29, 23, 59, 1));
  for (const text of ['', 'Wed Foo  9 07:09:57 2026', '9 Dec 2026 07:09:57', 'Wed Dec  9 07:09:57 2026 extra']) {
    assert.equal(parseMacProcessStart(text), null, text);
  }
  // Windows: the CIM datetime is local time plus its offset in minutes, so the repeated autumn hour is not ambiguous.
  assert.equal(parseWindowsProcessStart('20261025023000.500000+120\r\n'), Date.UTC(2026, 9, 25, 0, 30, 0, 500));
  assert.equal(parseWindowsProcessStart('20261025023000.500000+060'), Date.UTC(2026, 9, 25, 1, 30, 0, 500));
  assert.equal(parseWindowsProcessStart('20261209071057.123456-300'), Date.UTC(2026, 11, 9, 12, 10, 57, 123));
  for (const text of ['', '20261209071057+000', '2026-12-09T07:10:57Z', '20261209071057.123456+0000']) {
    assert.equal(parseWindowsProcessStart(text), null, text);
  }
  // Asked to (the primary-lock check), a process running this runtime gets no start time; otherwise it does.
  assert.equal(parseWindowsProcessRecord('svchost.exe|20261209071057.123456-300\r\n', true),
    Date.UTC(2026, 11, 9, 12, 10, 57, 123));
  assert.equal(parseWindowsProcessRecord('node.exe|20261209071057.123456-300'), Date.UTC(2026, 11, 9, 12, 10, 57, 123));
  for (const text of ['node.exe|20261209071057.123456-300', 'NODE.EXE|20261209071057.123456-300', '',
    '20261209071057.123456-300', '|20261209071057.123456-300', 'a.exe|b|20261209071057.123456-300']) {
    assert.equal(parseWindowsProcessRecord(text, true), null, text);
  }
});

test('every Node build counts as our own runtime, whatever its name', () => {
  for (const program of ['node', 'node.exe', 'NODE.EXE', 'nodejs', 'node-22', 'node22', 'node@20.11.1', 'node22.exe',
    '/usr/bin/node-22', '/usr/local/bin/node (deleted)', process.execPath]) {
    assert.equal(isOwnRuntimeProgram(program), true, program);
  }
  for (const program of ['sleep', '/bin/sleep', 'PING.EXE', 'svchost.exe', 'nodemon', 'node-red', 'mynode', '']) {
    assert.equal(isOwnRuntimeProgram(program), false, program);
  }
});

test('a primary lock naming this process that this process does not hold is taken over without asking the OS', async t => {
  const f = await fixture(t);
  // Left by an earlier process that had this PID, as after a restart that hands out the same PID.
  await deadPrimaryOf(f.path, process.pid);
  const events: AnchorLockReclaim[] = [];
  const release = await acquireEnrollmentAnchorLock(f.path, undefined, 2000, {reuseCheckAgeMs: 0,
    processStartedAt: () => assert.fail('this process knows which locks it holds'),
    onReclaim: event => {events.push(event);}});
  try {await release.assertHeld();}
  finally {await release();}
  assert.deepEqual(await fs.readdir(f.root), []);
  assert.equal(events.length, 1);
  assert.equal(events[0]!.marker, 'primary');
  assert.equal(events[0]!.ownerPid, process.pid);
});

test('a primary lock this process holds is waited for by another acquire in this process, however old', async t => {
  const f = await fixture(t);
  const held = await acquireEnrollmentAnchorLock(f.path, undefined, 2000);
  try {
    const dayAgo = new Date(Date.now() - 86_400_000);
    await fs.utimes(f.path, dayAgo, dayAgo);
    await assert.rejects(acquireEnrollmentAnchorLock(f.path, undefined, 300, {reuseCheckAgeMs: 0,
      processStartedAt: () => assert.fail('this process knows which locks it holds')}), /connection_anchor_busy/);
    await held.assertHeld();
  } finally {await held();}
  // Released, the same file is no longer this process's: a later acquire takes it over.
  assert.deepEqual(await fs.readdir(f.root), []);
});

test('the reclaim record matches its schema and holds no path', async t => {
  const f = await fixture(t);
  await markerFromStoppedProcess(f.path);
  const release = await acquireEnrollmentAnchorLock(f.path, undefined, 2000);
  await release();
  const line = (await fs.readFile(resolve(f.root, 'reclaims.log'), 'utf8')).trim();
  const record = JSON.parse(line) as Record<string, unknown>;
  const ajv = new Ajv2020({strict: true, strictRequired: false});
  (createRequire(import.meta.url)('ajv-formats') as FormatsPlugin)(ajv);
  const validate = ajv.compile(JSON.parse(await fs.readFile(
    new URL('../../../schemas/local-anchor-lock-reclaim.schema.json', import.meta.url), 'utf8')));
  assert.ok(validate(record), JSON.stringify(validate.errors));
  assert.deepEqual(Object.keys(record).sort(), ['at', 'by', 'candidates', 'event', 'lock', 'marker', 'markerWrittenAt',
    'ownerPid', 'reason', 'schema', 'trigger']);
  // Only the fixed schema id holds a slash; no other field may hold a path or part of one.
  const {schema: _schema, ...fields} = record;
  for (const leak of [f.root, tmpdir(), '/', '\\']) assert.ok(!JSON.stringify(fields).includes(leak), leak);
  // A path, error text or extra field is refused.
  for (const override of [{lock: f.path}, {lock: '../anchor.lock'}, {error: 'EACCES: permission denied'},
    {marker: 'guard'}, {marker: 'primary'}, {ownerPid: 0}]) {
    assert.equal(validate({...record, ...override}), false, JSON.stringify(override));
  }
  // A primary lock taken over from a reused PID carries no candidates.
  const {candidates: _candidates, ...withoutCandidates} = record;
  assert.ok(validate({...withoutCandidates, marker: 'primary', reason: 'owner_pid_reused'}), JSON.stringify(validate.errors));
});
