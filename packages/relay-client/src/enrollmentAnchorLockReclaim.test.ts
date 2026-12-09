import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import * as fs from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import test from 'node:test';
import {acquireEnrollmentAnchorLock} from './enrollmentAnchorLock.js';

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
