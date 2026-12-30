import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { hostRelay, RELAY_HOSTED_RESTART_EXIT, RELAY_UPDATE_READY_EXIT } from './relayHost.js';
import { superviseRelay } from './relaySupervisor.js';

const node = (code: string, env: NodeJS.ProcessEnv = {}) => spawn(process.execPath, ['-e', code],
  { stdio: 'ignore', windowsHide: true, env: { ...process.env, ...env } });

test('a receiver that has an update ready ends supervision instead of being started again', async () => {
  let starts = 0;
  const result = await superviseRelay({ signal: new AbortController().signal,
    start: () => { starts += 1; return node(`process.exit(${RELAY_UPDATE_READY_EXIT})`); } });
  assert.equal(starts, 1);
  assert.deepEqual(result, { restarts: 0, updateReady: true });
});

test('the host starts the registered release again after each later update and passes on its exit code', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-relay-host-'));
  try {
    const log = join(root, 'starts');
    await writeFile(log, '');
    const code = `const fs=require('fs');fs.appendFileSync(process.env.LOG,'x');`
      + `process.exit(fs.readFileSync(process.env.LOG,'utf8').length<3?${RELAY_HOSTED_RESTART_EXIT}:7)`;
    assert.equal(await hostRelay({ signal: new AbortController().signal, start: () => node(code, { LOG: log }) }), 7);
    assert.equal(await readFile(log, 'utf8'), 'xxx');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('stopping the host stops the release it runs and starts no other', async () => {
  const controller = new AbortController();
  let starts = 0;
  let pid = 0;
  const hosted = hostRelay({ signal: controller.signal, start: () => {
    starts += 1;
    const child = node('setInterval(()=>{},1000)');
    pid = child.pid!;
    child.once('spawn', () => setTimeout(() => controller.abort(), 200));
    return child;
  } });
  assert.equal(await hosted, 0);
  assert.equal(starts, 1);
  assert.throws(() => process.kill(pid, 0));
});

test('a release that cannot be started fails the host, so that the service manager acts', async () => {
  assert.notEqual(await hostRelay({ signal: new AbortController().signal,
    start: () => spawn('dharma-no-such-program', [], { stdio: 'ignore', windowsHide: true }) }), 0);
});
