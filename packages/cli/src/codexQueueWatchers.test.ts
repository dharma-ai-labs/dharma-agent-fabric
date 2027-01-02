import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import test from 'node:test';
import {
  codexQueueWatchPlan,
  MAX_CODEX_QUEUE_WATCHERS,
  relayVerifiedCodexPath,
  startCodexQueueWatcherProcess,
  superviseCodexQueueWatchers,
  watcherFailureCode,
  type CodexQueueWatcherExit,
  type CodexQueueWatcherHandle,
  type CodexQueueWatcherRecord,
  type CodexQueueWatchPlan,
  type CodexQueueWatchTarget,
} from './codexQueueWatchers.js';
import type { LocalSessionAttachment } from './sessionNames.js';
import { processAlive, releaseExitedWatcherLock, WAKE_CONSENT } from './sessionWatchState.js';

const ORG = 'org-hq';
const DEVICE = randomUUID();
const device = { organizationId: ORG, deviceId: DEVICE };

function attachment(name: string, overrides: Partial<LocalSessionAttachment> = {}): LocalSessionAttachment {
  return { schema: 'dharma.local-session-attachment/v1', name, provider: 'codex', delivery: 'codex_queue', bindingId: randomUUID(),
    organizationId: ORG, deviceId: DEVICE, membershipId: randomUUID(), revision: 1, pending: false, threadId: randomUUID(),
    updatedAt: '2026-12-11T08:00:00.000Z', ...overrides };
}
const consented = { wake: { consentedAt: '2026-12-11T08:00:00.000Z', consent: WAKE_CONSENT } };

test('the plan watches only completed codex_queue names of this device whose binding is active; wake needs recorded consent', () => {
  const ef = attachment('ef', consented);
  const quiet = attachment('quiet');
  const claude: LocalSessionAttachment = { ...attachment('ops-claude'), provider: 'claude', delivery: 'claude_hook', threadId: undefined,
    claudeSessionId: 'abc' };
  const other = attachment('elsewhere', { deviceId: randomUUID() });
  const pending = attachment('half', { pending: true });
  const detached = attachment('gone');
  const forged = attachment('forged', { wake: { consentedAt: '2026-12-11T08:00:00.000Z', consent: 'I agree to anything' } });
  const directory = new Map([['ef', 'active'], ['quiet', 'active'], ['elsewhere', 'active'], ['half', 'active'],
    ['gone', 'detached'], ['forged', 'active']]);
  const plan = codexQueueWatchPlan({ attachments: [ef, quiet, claude, other, pending, detached, forged], device, directory });
  assert.deepEqual(plan.targets.map(target => [target.name, target.mode]),
    [['ef', 'wake'], ['quiet', 'receive_only'], ['forged', 'receive_only']]);
  assert.deepEqual([...plan.excluded], [['elsewhere', 'attachment_other_device'], ['half', 'attachment_incomplete'],
    ['gone', 'binding_detached']]);
  // Without a readable directory the local attachment decides; a revoked device or no enrollment watches nothing.
  assert.equal(codexQueueWatchPlan({ attachments: [detached], device, directory: null }).targets.length, 1);
  assert.deepEqual([...codexQueueWatchPlan({ attachments: [ef], device, directory, revoked: true }).excluded],
    [['ef', 'device_revoked']]);
  assert.deepEqual([...codexQueueWatchPlan({ attachments: [ef], device: null, directory }).excluded], [['ef', 'device_not_enrolled']]);
  assert.deepEqual([...codexQueueWatchPlan({ attachments: [ef], device, directory: new Map() }).excluded], [['ef', 'binding_missing']]);
  // Granting or withdrawing wake, or another thread, changes the key, so the running watcher is replaced.
  const key = plan.targets[0]!.key;
  const withdrawn = codexQueueWatchPlan({ attachments: [{ ...ef, wake: undefined }], device, directory }).targets[0]!;
  assert.equal(withdrawn.mode, 'receive_only');
  assert.notEqual(withdrawn.key, key);
  assert.notEqual(codexQueueWatchPlan({ attachments: [{ ...ef, threadId: randomUUID() }], device, directory }).targets[0]!.key, key);
  assert.equal(codexQueueWatchPlan({ attachments: [{ ...ef }], device, directory }).targets[0]!.key, key);
  const many = Array.from({ length: MAX_CODEX_QUEUE_WATCHERS + 2 }, (_, index) => attachment(`n${index}`));
  const bounded = codexQueueWatchPlan({ attachments: many, device, directory: null });
  assert.equal(bounded.targets.length, MAX_CODEX_QUEUE_WATCHERS);
  assert.equal([...bounded.excluded.values()].filter(reason => reason === 'watcher_limit').length, 2);
});

/** Fake watcher processes and a manual clock: every start, stop and record is observable. */
function harness() {
  let clock = 0;
  let plan: CodexQueueWatchPlan | null = { targets: [], excluded: new Map() };
  const handles: Array<{ target: CodexQueueWatchTarget; stopped: boolean; exit: (value: CodexQueueWatcherExit) => void;
    handle: CodexQueueWatcherHandle }> = [];
  const records: Array<[string, CodexQueueWatcherRecord]> = [];
  let failStart: string | null = null;
  const controller = new AbortController();
  let release!: () => void;
  let cycles = 0;
  const waits: Array<() => void> = [];
  let supervisor: Promise<{ starts: number; restarts: number }> | undefined;
  // Started by ready(), after the test has set the first plan, so the first pass sees it.
  const launch = () => superviseCodexQueueWatchers({
    signal: controller.signal,
    plan: async () => plan,
    start: async target => {
      if (failStart) throw new Error(failStart);
      let exit!: (value: CodexQueueWatcherExit) => void;
      const exited = new Promise<CodexQueueWatcherExit>(done => { exit = done; });
      const entry = { target, stopped: false, exit, handle: undefined as unknown as CodexQueueWatcherHandle };
      entry.handle = { pid: 1000 + handles.length, exited,
        stop: async () => { entry.stopped = true; exit({ code: null, signal: 'SIGTERM', failure: null }); } };
      handles.push(entry);
      return entry.handle;
    },
    record: async (name, value) => { records.push([name, value]); },
    now: () => clock,
    // Each wait is released by the test, so every pass runs exactly when the test says.
    wait: (_ms, signal) => new Promise<void>(done => {
      cycles += 1;
      const finish = () => done();
      waits.push(finish);
      signal.addEventListener('abort', finish, { once: true });
      if (signal.aborted) finish();
      release?.();
    }),
  });
  const passed = () => new Promise<void>(done => { release = done; });
  return {
    get supervisor() { return supervisor!; },
    handles, records, controller,
    set plan(value: CodexQueueWatchPlan | null) { plan = value; },
    set failStart(value: string | null) { failStart = value; },
    at(ms: number) { clock = ms; },
    get cycles() { return cycles; },
    /** Lets the supervisor run one more pass and waits until it is waiting again. */
    async pass() { const next = passed(); waits.splice(0).forEach(finish => finish()); await next; },
    async ready() { const next = passed(); supervisor ??= launch(); await next; },
  };
}

const target = (name: string, mode: 'wake' | 'receive_only' = 'wake', key = `${name}-1`): CodexQueueWatchTarget => ({ name, mode, key });
const planOf = (targets: CodexQueueWatchTarget[], excluded: Array<[string, string]> = []): CodexQueueWatchPlan =>
  ({ targets, excluded: new Map(excluded) });

test('exactly one watcher per name: started on relay start and on attach, never duplicated across passes', async () => {
  const h = harness();
  h.plan = planOf([target('ef')]);
  await h.ready();
  assert.deepEqual(h.handles.map(item => item.target.name), ['ef'], 'started when the relay starts');
  for (let index = 0; index < 5; index += 1) await h.pass();
  assert.equal(h.handles.length, 1, 'never a second watcher for the same name');
  h.plan = planOf([target('ef'), target('quiet', 'receive_only')]);
  await h.pass();
  assert.deepEqual(h.handles.map(item => [item.target.name, item.target.mode]), [['ef', 'wake'], ['quiet', 'receive_only']],
    'a name attached later is started on the next pass');
  assert.deepEqual(h.records.filter(([, value]) => value.state === 'running').map(([name, value]) => [name, value.mode, value.pid]),
    [['ef', 'wake', 1000], ['quiet', 'receive_only', 1001]]);
  h.controller.abort();
  assert.deepEqual(await h.supervisor, { starts: 2, restarts: 0 });
  assert.ok(h.handles.every(item => item.stopped), 'relay stop stops every watcher');
  assert.deepEqual(h.records.slice(-2).map(([name, value]) => [name, value.state, value.reason]).sort(),
    [['ef', 'stopped', 'relay_stopped'], ['quiet', 'stopped', 'relay_stopped']]);
});

test('detach, a detached binding or a revoked device stops the watcher; a changed attachment replaces it', async () => {
  const h = harness();
  h.plan = planOf([target('ef'), target('ops'), target('third')]);
  await h.ready();
  h.plan = planOf([target('ops'), target('third')]);
  await h.pass();
  assert.equal(h.handles[0]!.stopped, true, 'removed attachment: stopped');
  assert.deepEqual(h.records.at(-1), ['ef', { state: 'stopped', mode: 'wake', pid: null, reason: 'detached', restarts: 0 }]);
  h.plan = planOf([target('third')], [['ops', 'binding_detached']]);
  await h.pass();
  assert.equal(h.handles[1]!.stopped, true);
  assert.deepEqual(h.records.at(-1)!.slice(0, 1), ['ops']);
  assert.equal(h.records.at(-1)![1].reason, 'binding_detached');
  // Wake consent withdrawn by a re-attach: the wake watcher is stopped before the receive-only one starts.
  h.plan = planOf([target('third', 'receive_only', 'third-2')]);
  await h.pass();
  assert.equal(h.handles[2]!.stopped, true);
  assert.deepEqual(h.handles.slice(3).map(item => [item.target.name, item.target.mode]), [['third', 'receive_only']]);
  h.plan = planOf([], [['third', 'device_revoked']]);
  await h.pass();
  assert.equal(h.handles[3]!.stopped, true);
  assert.equal(h.records.at(-1)![1].reason, 'device_revoked');
  // An unreadable plan changes nothing: a running watcher is not stopped on a transient read failure.
  h.plan = planOf([target('back')]);
  await h.pass();
  h.plan = null;
  await h.pass();
  assert.equal(h.handles[4]!.stopped, false);
  h.controller.abort();
  await h.supervisor;
  assert.equal(h.handles.filter(item => !item.stopped).length, 0);
});

test('a watcher that exits by itself is restarted with the relay backoff and its error is recorded', async () => {
  const h = harness();
  h.plan = planOf([target('ef')]);
  h.at(0);
  await h.ready();
  h.handles[0]!.exit({ code: 2, signal: null, failure: 'session_watch_already_running' });
  await h.pass();
  assert.deepEqual(h.records.at(-1), ['ef', { state: 'error', mode: 'wake', pid: null, reason: 'session_watch_already_running', restarts: 1 }]);
  assert.equal(h.handles.length, 1, 'no restart inside the 1 s backoff');
  h.at(1_000);
  await h.pass();
  assert.equal(h.handles.length, 2, 'restarted after 1 s');
  h.at(2_000);
  h.handles[1]!.exit({ code: 1, signal: null, failure: null });
  await h.pass();
  assert.equal(h.records.at(-1)![1].reason, 'watcher_exit_1');
  h.at(3_000);
  await h.pass();
  assert.equal(h.handles.length, 2, 'the second short run doubles the backoff to 2 s');
  h.at(4_000);
  await h.pass();
  assert.equal(h.handles.length, 3);
  // A run of a minute or more resets the backoff.
  h.at(70_000);
  h.handles[2]!.exit({ code: null, signal: 'SIGKILL', failure: null });
  await h.pass();
  assert.equal(h.records.at(-1)![1].reason, 'watcher_signalled');
  h.at(71_000);
  await h.pass();
  assert.equal(h.handles.length, 4);
  h.controller.abort();
  assert.deepEqual(await h.supervisor, { starts: 4, restarts: 3 });
});

test('a watcher that cannot start (no verified codex) is recorded as an error and retried with backoff', async () => {
  const h = harness();
  h.failStart = 'session_watch_codex_unsafe_path';
  h.plan = planOf([target('ef')]);
  h.at(0);
  await h.ready();
  assert.deepEqual(h.records.at(-1), ['ef', { state: 'error', mode: 'wake', pid: null, reason: 'session_watch_codex_unsafe_path', restarts: 0 }]);
  h.failStart = null;
  await h.pass();
  assert.equal(h.handles.length, 0, 'held for the backoff');
  h.at(1_000);
  await h.pass();
  assert.equal(h.handles.length, 1);
  h.controller.abort();
  await h.supervisor;
});

test('a stop that cannot be confirmed is reported, so the relay supervisor keeps its ownership records', async () => {
  const controller = new AbortController();
  const supervisor = superviseCodexQueueWatchers({ signal: controller.signal,
    plan: async () => planOf([target('ef')]),
    start: async () => ({ pid: 5, exited: new Promise<CodexQueueWatcherExit>(() => {}),
      stop: async () => { throw new Error('owned_child_stop_unconfirmed'); } }),
    record: async () => {},
    wait: (_ms, signal) => new Promise<void>(done => { controller.abort(); if (signal.aborted) done(); }) });
  await assert.rejects(supervisor, /owned_child_stop_unconfirmed/);
});

test('the watcher failure code is the last error line the watcher printed, never free text', () => {
  assert.equal(watcherFailureCode('session_watch_already_running\n'), 'session_watch_already_running');
  assert.equal(watcherFailureCode('{"stage":"session_watch_failure","code":"codex_rollout_unavailable"}\n'), 'codex_rollout_unavailable');
  assert.equal(watcherFailureCode('{"stage":"session_watch_failure","code":"x"}\n{"stage":"session_watch_tick","entries":[]}\n'), null);
  assert.equal(watcherFailureCode('session_attachment_device_changed: more text\n'), 'session_attachment_device_changed');
  assert.equal(watcherFailureCode('Error: Something /home/user/secret\n'), null);
  assert.equal(watcherFailureCode(''), null);
});

test('the watcher runs the codex the relay runs: the first codex on the relay provider PATH, not the caller PATH', {
  skip: process.platform === 'win32',
}, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dharma-codex-path-')));
  try {
    const relayBin = join(root, 'relay-bin');
    const shellBin = join(root, 'shell-bin');
    const packageBin = join(root, 'lib', 'node_modules', '@openai', 'codex', 'bin');
    await Promise.all([mkdir(relayBin), mkdir(shellBin), mkdir(packageBin, { recursive: true })]);
    await writeFile(join(packageBin, 'codex.js'), '#!/usr/bin/env node\n');
    await chmod(join(packageBin, 'codex.js'), 0o755);
    await symlink(join(packageBin, 'codex.js'), join(relayBin, 'codex'));
    await writeFile(join(shellBin, 'codex'), '#!/bin/sh\nexec codex --no-daemon "$@"\n');
    await chmod(join(shellBin, 'codex'), 0o755);
    const env = { PATH: `${join(root, 'missing')}:relative:${relayBin}:${shellBin}`, HOME: root };
    assert.equal(await relayVerifiedCodexPath({ env, platform: 'darwin' }), join(packageBin, 'codex.js'),
      'the npm link resolves to codex.js, which the watcher runs under its own Node');
    assert.equal(await relayVerifiedCodexPath({ env, platform: 'linux', unsafePath: async () => false }), join(packageBin, 'codex.js'));
    await assert.rejects(relayVerifiedCodexPath({ env, platform: 'linux', unsafePath: async () => true }),
      /session_watch_codex_unsafe_path/, 'a codex the relay guard refuses is never run');
    await assert.rejects(relayVerifiedCodexPath({ env: { PATH: join(root, 'missing'), HOME: root }, platform: 'darwin' }),
      /session_watch_codex_unavailable/);
    // An app update can leave a link to a codex that is gone. macOS starts the next one on PATH, so the watcher does too.
    const oldBin = join(root, 'old-bin');
    await mkdir(oldBin);
    await symlink(join(root, 'gone', 'codex'), join(oldBin, 'codex'));
    const dangling = { PATH: `${oldBin}:${relayBin}`, HOME: root };
    assert.equal(await relayVerifiedCodexPath({ env: dangling, platform: 'darwin' }), join(packageBin, 'codex.js'));
    await assert.rejects(relayVerifiedCodexPath({ env: dangling, platform: 'linux', unsafePath: async () => false }),
      /session_watch_codex_unavailable/, 'Linux is unchanged');
    await assert.rejects(relayVerifiedCodexPath({ env: { PATH: oldBin, HOME: root }, platform: 'darwin' }),
      /session_watch_codex_unavailable/);
    // A relative entry is searched by execvp but not by the relay guard: a codex there is refused, not skipped.
    await assert.rejects(relayVerifiedCodexPath({ env: { PATH: `${relative(process.cwd(), shellBin)}:${relayBin}`, HOME: root },
      platform: 'linux', unsafePath: async () => false }), /session_watch_codex_unsafe_path/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('on Windows the npm shim is resolved to its own target, as the relay launches it', {
  skip: process.platform !== 'win32',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-codex-path-'));
  try {
    const bin = join(root, 'npm');
    await mkdir(join(bin, 'node_modules', '@openai', 'codex', 'bin'), { recursive: true });
    await writeFile(join(bin, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'), '');
    await writeFile(join(bin, 'codex.cmd'), '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
    assert.equal(await relayVerifiedCodexPath({ env: { PATH: bin, USERPROFILE: root }, platform: 'win32' }),
      join(bin, 'node_modules', '@openai', 'codex', 'bin', 'codex.js'));
    await assert.rejects(relayVerifiedCodexPath({ env: { PATH: join(root, 'none'), USERPROFILE: root }, platform: 'win32' }),
      /session_watch_codex_unavailable/);
  } finally { await rm(root, { recursive: true, force: true }); }
});

/** A stand-in for the CLI entry: records its arguments, starts a long-lived child like an in-flight codex queue, and
 * runs until it is stopped (or exits with a code when told to). */
async function fakeEntry(root: string, behaviour: 'run' | 'fail' | 'crash') {
  const script = join(root, `fake-cli-${behaviour}.mjs`);
  await writeFile(script, [
    "import { spawn } from 'node:child_process';",
    "import { mkdirSync, writeFileSync } from 'node:fs';",
    `const out = ${JSON.stringify(root)};`,
    "writeFileSync(out + '/argv.json', JSON.stringify(process.argv.slice(2)));",
    behaviour === 'fail'
      ? "process.stderr.write('session_watch_already_running\\n'); process.exit(2);"
      : [
        "const grandchild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });",
        "writeFileSync(out + '/grandchild.pid', String(grandchild.pid));",
        behaviour === 'crash'
          // Dies holding the name lock, as a force-killed watcher does.
          ? "mkdirSync(out + '/session-messages/watch', { recursive: true }); "
            + "writeFileSync(out + '/session-messages/watch/ef.lock', JSON.stringify({ pid: process.pid, token: 't' })); "
            + 'setTimeout(() => process.exit(3), 300);'
          : 'setInterval(() => {}, 1000);',
      ].join('\n'),
  ].join('\n'));
  return script;
}

/** Gone, or a zombie waiting for its reaper (Linux): either way no longer running. */
async function gone(pid: number | null) {
  if (!pid || !processAlive(pid)) return true;
  if (process.platform !== 'linux') return false;
  const stat = await readFile(`/proc/${pid}/stat`, 'utf8').catch(() => '');
  return !stat || /\) Z /.test(stat);
}

async function eventually(check: () => boolean | Promise<boolean>, ms = 10_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) { if (await check()) return true; await new Promise(done => setTimeout(done, 50)); }
  return check();
}

test('a real watcher process: exact arguments with no --no-daemon, and stop ends it and the process it started', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dharma-watch-process-')));
  try {
    const entry = await fakeEntry(root, 'run');
    const codex = join(root, 'codex.js');
    const handle = startCodexQueueWatcherProcess({ execPath: process.execPath, entry, target: target('ef'), codexCommand: codex,
      supervisorPid: process.pid, env: { ...process.env }, graceMs: 2_000 });
    assert.ok(await eventually(async () => Boolean(await readFile(join(root, 'grandchild.pid'), 'utf8').catch(() => ''))));
    const argv = JSON.parse(await readFile(join(root, 'argv.json'), 'utf8')) as string[];
    assert.deepEqual(argv, ['sessions', 'watch', '--provider', 'codex', '--name', 'ef', '--allow-wake', '--codex-command', codex,
      '--supervisor-pid', String(process.pid), '--json']);
    assert.ok(!argv.includes('--no-daemon'));
    const grandchild = Number(await readFile(join(root, 'grandchild.pid'), 'utf8'));
    assert.equal(processAlive(handle.pid), true);
    assert.equal(processAlive(grandchild), true);
    await handle.stop();
    assert.ok(await eventually(() => gone(handle.pid)), 'the watcher is gone');
    assert.ok(await eventually(() => gone(grandchild)), 'no process is left behind');
    await handle.stop();
    const receiveOnly = startCodexQueueWatcherProcess({ execPath: process.execPath, entry, target: target('quiet', 'receive_only'),
      codexCommand: codex, supervisorPid: process.pid, env: { ...process.env }, graceMs: 2_000 });
    assert.ok(await eventually(async () => (await readFile(join(root, 'argv.json'), 'utf8')).includes('quiet')));
    const quiet = JSON.parse(await readFile(join(root, 'argv.json'), 'utf8')) as string[];
    assert.ok(quiet.includes('--receive-only') && !quiet.includes('--allow-wake'), 'no wake flag without recorded consent');
    await receiveOnly.stop();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a real watcher process that fails reports its error code through exited', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dharma-watch-process-')));
  try {
    const handle = startCodexQueueWatcherProcess({ execPath: process.execPath, entry: await fakeEntry(root, 'fail'), target: target('ef'),
      codexCommand: join(root, 'codex.js'), supervisorPid: process.pid, env: { ...process.env } });
    assert.deepEqual(await handle.exited, { code: 2, signal: null, failure: 'session_watch_already_running' });
    await handle.stop();
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a watcher that crashes leaves no codex queue behind (POSIX process group)', { skip: process.platform === 'win32' }, async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dharma-watch-process-')));
  try {
    const handle = startCodexQueueWatcherProcess({ execPath: process.execPath, entry: await fakeEntry(root, 'crash'), target: target('ef'),
      codexCommand: join(root, 'codex.js'), supervisorPid: process.pid, env: { ...process.env } });
    const exit = await handle.exited;
    assert.equal(exit.code, 3);
    const grandchild = Number(await readFile(join(root, 'grandchild.pid'), 'utf8'));
    assert.ok(await eventually(() => gone(grandchild)), 'the orphaned child is ended with the group');
  } finally { await rm(root, { recursive: true, force: true }); }
});

test('a watcher that exits without removing its name lock has it released before exited resolves', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dharma-watch-lock-')));
  const lock = join(root, 'session-messages', 'watch', 'ef.lock');
  try {
    const handle = startCodexQueueWatcherProcess({ execPath: process.execPath, entry: await fakeEntry(root, 'crash'), target: target('ef'),
      codexCommand: join(root, 'codex.js'), supervisorPid: process.pid, env: { ...process.env }, home: root });
    assert.equal((await handle.exited).code, 3);
    await assert.rejects(readFile(lock, 'utf8'), /ENOENT/, 'a restart (or a reused pid) never meets the dead watcher lock');
    // Only a lock naming that exited pid is released.
    await writeFile(lock, JSON.stringify({ pid: process.pid, token: 'live' }));
    await releaseExitedWatcherLock(root, 'ef', 2_147_483_646);
    assert.equal(JSON.parse(await readFile(lock, 'utf8')).token, 'live');
  } finally {
    const grandchild = Number(await readFile(join(root, 'grandchild.pid'), 'utf8').catch(() => '0'));
    if (grandchild > 0) { try { process.kill(grandchild); } catch { /* already ended */ } }
    await rm(root, { recursive: true, force: true });
  }
});
