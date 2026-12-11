import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createCodexDeliveryPort, endLiveQueueCalls } from './sessionWatch.js';
import { processAlive, windowsTaskkillPath } from './sessionWatchState.js';

test('taskkill is always System32\\taskkill.exe under SystemRoot, never a name looked up in the working folder or PATH', () => {
  assert.equal(windowsTaskkillPath({ SystemRoot: 'D:\\Win' }), 'D:\\Win\\System32\\taskkill.exe');
  assert.equal(windowsTaskkillPath({}), 'C:\\Windows\\System32\\taskkill.exe');
  assert.equal(windowsTaskkillPath({ SYSTEMROOT: 'E:\\Win' }), 'E:\\Win\\System32\\taskkill.exe');
  assert.equal(windowsTaskkillPath({ SystemRoot: 'Windows' }), 'C:\\Windows\\System32\\taskkill.exe', 'a relative SystemRoot is not used');
});

test('on exit only calls still running are ended; a call whose process already ended is never signalled (its pid may be reused)', () => {
  const killed: number[] = [];
  const fake = (pid: number | undefined, exitCode: number | null, signalCode: NodeJS.Signals | null) =>
    ({ pid, exitCode, signalCode, kill: () => { killed.push(pid ?? 0); return true; } });
  const calls = [fake(41, 0, null), fake(42, null, 'SIGKILL'), fake(undefined, null, null), fake(43, null, null)];
  const ran: Array<[string, string[]]> = [];
  endLiveQueueCalls(calls, 'win32', (file, args) => { ran.push([file, args]); }, { SystemRoot: 'C:\\Windows' });
  assert.deepEqual(ran, [['C:\\Windows\\System32\\taskkill.exe', ['/pid', '43', '/t', '/f']]]);
  assert.deepEqual(killed, []);
  endLiveQueueCalls(calls, 'linux', () => { assert.fail('no taskkill on POSIX'); }, {});
  assert.deepEqual(killed, [43]);
});

/** A node wrapper (as the npm codex is) that starts a long-lived child holding its stdout, as the native codex does. */
async function wrapperScript(root: string) {
  const script = join(root, 'codex-wrapper.mjs');
  await writeFile(script, [
    "import { spawn } from 'node:child_process';",
    "import { writeFileSync } from 'node:fs';",
    `const out = ${JSON.stringify(root)};`,
    "writeFileSync(out + '/wrapper.pid', String(process.pid));",
    "const native = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: ['ignore', 'inherit', 'ignore'], windowsHide: true });",
    "writeFileSync(out + '/native.pid', String(native.pid));",
    'setInterval(() => {}, 1000);',
  ].join('\n'));
  return script;
}

async function eventually(check: () => boolean | Promise<boolean>, ms = 15_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (await check()) return true; await new Promise(done => setTimeout(done, 50)); }
  return check();
}

const pidIn = async (path: string) => Number(await readFile(path, 'utf8').catch(() => '0'));

/** Gone, or a zombie waiting for its reaper (Linux): either way no longer running. */
async function gone(pid: number) {
  if (!processAlive(pid)) return true;
  if (process.platform !== 'linux') return false;
  const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '');
  return !stat || / Z /.test(stat.slice(stat.lastIndexOf(')')));
}

test('Windows: a timed-out codex queue is ended as a whole tree, the native child holding stdout included', {
  skip: process.platform !== 'win32',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dharma-queue-timeout-')));
  try {
    const port = createCodexDeliveryPort({ codexHome: root, codexCommand: { file: process.execPath, args: [await wrapperScript(root)] },
      timeoutMs: 4_000 });
    const result = await port.queue(randomUUID(), 'frame');
    assert.notEqual(result.exitCode, 0);
    const [wrapper, native] = [await pidIn(join(root, 'wrapper.pid')), await pidIn(join(root, 'native.pid'))];
    assert.ok(wrapper > 0 && native > 0);
    assert.ok(await eventually(async () => await gone(wrapper) && await gone(native)), 'wrapper and native child both ended');
  } finally {
    for (const file of ['wrapper.pid', 'native.pid']) {
      const pid = await pidIn(join(root, file));
      if (pid > 0 && !await gone(pid)) { try { process.kill(pid); } catch { /* already ended */ } }
    }
    await rm(root, { recursive: true, force: true });
  }
});

test('a watcher process that exits ends the codex queue call it is running (the whole tree on Windows)', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dharma-queue-exit-')));
  try {
    const wrapper = await wrapperScript(root);
    const module = pathToFileURL(fileURLToPath(new URL('./sessionWatch.js', import.meta.url))).href;
    const watcher = [
      `import { createCodexDeliveryPort } from ${JSON.stringify(module)};`,
      "import { existsSync } from 'node:fs';",
      `const port = createCodexDeliveryPort({ codexHome: ${JSON.stringify(root)}, codexCommand: { file: process.execPath, args: [${JSON.stringify(wrapper)}] }, timeoutMs: 600000 });`,
      `void port.queue(${JSON.stringify(randomUUID())}, 'frame');`,
      `while (!existsSync(${JSON.stringify(join(root, 'native.pid'))})) await new Promise(done => setTimeout(done, 50));`,
      'process.exit(3);',
    ].join('\n');
    const code = await new Promise<number | null>(done => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', watcher], { stdio: 'ignore', windowsHide: true });
      child.once('exit', exitCode => done(exitCode));
    });
    assert.equal(code, 3);
    const [wrapperPid, native] = [await pidIn(join(root, 'wrapper.pid')), await pidIn(join(root, 'native.pid'))];
    assert.ok(await eventually(() => gone(wrapperPid)), 'the call itself ended with the watcher');
    // On POSIX the native child stays in the watcher's process group, which the relay ends with the watcher.
    if (process.platform === 'win32') assert.ok(await eventually(() => gone(native)), 'and its tree on Windows');
  } finally {
    for (const file of ['wrapper.pid', 'native.pid']) {
      const pid = await pidIn(join(root, file));
      if (pid > 0 && !await gone(pid)) { try { process.kill(pid, 'SIGKILL'); } catch { /* already ended */ } }
    }
    await rm(root, { recursive: true, force: true });
  }
});
