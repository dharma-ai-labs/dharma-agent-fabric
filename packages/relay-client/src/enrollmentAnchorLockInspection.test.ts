import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import * as fs from 'node:fs/promises';
import {basename, dirname, resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {runInNewContext} from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import type {acquireEnrollmentAnchorLock, AnchorLockReclaim} from './enrollmentAnchorLock.js';
import {HostOperationFence} from './hostOperationScope.js';

async function inspectionFixture(input: {
  kind: 'primary' | 'recovery'; platform?: string; code?: string;
  releaseOnWait?: boolean; denyPublication?: boolean; denyLiveness?: boolean; withdrawOnWait?: boolean;
  wallClock?: boolean;
}) {
  const root = await fs.mkdtemp(resolve(import.meta.dirname, 'fixture-lock-inspection-'));
  const path = resolve(root, 'anchor.lock');
  const blocked = input.kind === 'recovery' ? path + '.recovery' : path;
  await fs.writeFile(blocked, '123\n');
  const denial = Object.assign(new Error('synthetic inspection denied'), {code: input.code ?? 'EPERM'});
  // A wall clock lets an owner file's real ctime count as old enough for the reuse check.
  let clock = input.wallClock ? Date.now() : 0, deniedReads = 0, waits = 0, allowed = true;
  const effects: string[] = [];
  let withdrawnAt: number | null = null;
  let timerFailure: unknown;
  const source = await fs.readFile(fileURLToPath(new URL('../src/enrollmentAnchorLock.ts', import.meta.url)), 'utf8');
  const ast = ts.createSourceFile('lock.ts', source, ts.ScriptTarget.Latest, true);
  // acquire and the module helpers its reclaim paths call; every other module name stays undefined in the context.
  const names = ['acquireEnrollmentAnchorLock', 'ownerPidReused', 'recordReclaim', 'reclaimEvent', 'START_AFTER_MARKER_MS',
    'heldPrimaryLocks'];
  const declarations = ast.statements.filter(node => ts.isFunctionDeclaration(node) && names.includes(node.name?.text ?? '')
    || ts.isVariableStatement(node) && node.declarationList.declarations
      .some(item => ts.isIdentifier(item.name) && names.includes(item.name.text)));
  assert.equal(declarations.length, names.length);
  const compiled = ts.transpileModule(declarations.map(node => node.getText(ast).replace(/^export /, '')).join('\n'), {
    compilerOptions: {target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.None}, reportDiagnostics: true,
  });
  assert.equal(compiled.diagnostics?.filter(item => item.category === ts.DiagnosticCategory.Error).length, 0);
  // All files are this fixture's own fresh directory. Process ownership and time are injected.
  const acquire = runInNewContext(compiled.outputText + '\nacquireEnrollmentAnchorLock', {
    ...fs, basename, dirname, randomUUID, Error,
    process: {platform: input.platform ?? 'win32', pid: 456, getuid: () => 0,
      kill: () => {
        if (input.denyLiveness) throw denial;
        assert.fail('an unreadable owner must never reach a process-liveness decision');
      }},
    Date: Object.assign(class extends Date {}, {now: () => clock}),
    mkdir: async (name: string, options: {recursive: true; mode: number}) => {
      effects.push('mkdir'); return fs.mkdir(name, options);
    },
    open: async (name: string, flags: string, mode: number) => {
      effects.push('write'); return fs.open(name, flags, mode);
    },
    unlink: async (name: string) => {effects.push('unlink'); return fs.unlink(name);},
    rename: async (from: string, to: string) => {effects.push('rename'); return fs.rename(from, to);},
    lstat: async (name: string, options: {bigint: true}) => {
      effects.push('metadata');
      const value = await fs.lstat(name, options);
      if (name !== root) return value;
      return {dev: value.dev, ino: value.ino, uid: 0n, mode: 0o40700n,
        isDirectory: () => true, isSymbolicLink: () => false};
    },
    readFile: async (name: string, encoding: BufferEncoding) => {
      effects.push('read');
      if (name === blocked && !input.denyLiveness) {deniedReads++; throw denial;}
      return fs.readFile(name, encoding);
    },
    link: async (candidate: string, destination: string) => {
      effects.push('link');
      if (input.denyPublication && destination === path + '.recovery') throw denial;
      return fs.link(candidate, destination);
    },
    setTimeout: (callback: () => void, delay: number) => {
      assert.equal(delay, 25); clock += delay; waits++;
      if (input.withdrawOnWait) {allowed = false; withdrawnAt = effects.length;}
      if (input.releaseOnWait && waits === 1) {
        void fs.unlink(blocked).then(callback, error => {timerFailure = error; callback();});
      } else callback();
      return 0;
    },
  }, {timeout: 1000, contextCodeGeneration: {strings: false, wasm: false}}) as typeof acquireEnrollmentAnchorLock;
  const scope = new HostOperationFence({signal: new AbortController().signal, current: async () => allowed});
  return {root, path, blocked, denial, acquire, scope,
    deniedReads: () => deniedReads, waits: () => waits,
    links: () => effects.filter(effect => effect === 'link').length,
    effectsAfterWithdrawal: () => effects.slice(withdrawnAt ?? effects.length),
    checkTimer: () => {if (timerFailure) throw timerFailure;},
    cleanup: async () => {
      assert.equal(dirname(root), import.meta.dirname);
      assert.ok(basename(root).startsWith('fixture-lock-inspection-'));
      await fs.rm(root, {recursive: true, force: true});
    }};
}

test('Windows unreadable owner inspection waits for release without inferring stale ownership', async () => {
  for (const kind of ['primary', 'recovery'] as const) {
    const f = await inspectionFixture({kind, releaseOnWait: true});
    try {
      const release = await f.acquire(f.path, undefined, 100);
      try {
        await release.assertHeld();
        assert.equal(f.deniedReads(), 1); assert.equal(f.waits(), 1);
        assert.equal(await fs.readFile(f.path, 'utf8'), '456\n');
      } finally {await release();}
      f.checkTimer(); assert.deepEqual(await fs.readdir(f.root), []);
    } finally {await f.cleanup();}
  }
});

test('persistent Windows inspection denial stays busy and preserves primary and recovery owners', async () => {
  for (const kind of ['primary', 'recovery'] as const) {
    const f = await inspectionFixture({kind});
    try {
      const before = await fs.stat(f.blocked, {bigint: true});
      await assert.rejects(f.acquire(f.path, undefined, 100), /connection_anchor_busy/);
      assert.ok(f.deniedReads() > 0); assert.equal(f.waits(), 4);
      // An unreadable primary may have a live owner, so it never takes the mutex.
      if (kind === 'primary') assert.equal(f.links(), 0);
      assert.equal(await fs.readFile(f.blocked, 'utf8'), '123\n');
      const after = await fs.stat(f.blocked, {bigint: true});
      assert.equal(after.dev, before.dev); assert.equal(after.ino, before.ino);
      assert.deepEqual(await fs.readdir(f.root), [basename(f.blocked)]);
    } finally {await f.cleanup();}
  }
});

test('other permission and publication denials are not reclassified as Windows inspection contention', async () => {
  for (const input of [
    {platform: 'linux', code: 'EPERM'}, {platform: 'win32', code: 'EACCES'},
    {platform: 'win32', code: 'EPERM', denyPublication: true},
  ]) {
    const f = await inspectionFixture({kind: 'recovery', ...input});
    try {
      await assert.rejects(f.acquire(f.path, undefined, 100), error => error === f.denial);
      assert.equal(f.waits(), 0);
      assert.equal(await fs.readFile(f.blocked, 'utf8'), '123\n');
      assert.deepEqual(await fs.readdir(f.root), [basename(f.blocked)]);
    } finally {await f.cleanup();}
  }
});

// On Windows, EPERM from the liveness check means a process this user cannot open has the PID. For a recovery
// mutex that may be a reused PID, so the waiter waits (and checks the start time once the mutex is old) instead of
// failing; the start time is not asked for this fresh mutex.
test('a Windows recovery owner this user cannot open is waited for, never reported or reclaimed', async () => {
  const f = await inspectionFixture({kind: 'recovery', platform: 'win32', code: 'EPERM', denyLiveness: true});
  try {
    await assert.rejects(f.acquire(f.path, undefined, 100), /connection_anchor_busy/);
    assert.equal(f.waits(), 4);
    assert.equal(await fs.readFile(f.blocked, 'utf8'), '123\n');
    assert.deepEqual(await fs.readdir(f.root), [basename(f.blocked)]);
  } finally {await f.cleanup();}
});

// The same EPERM for a primary lock: the PID may have been handed to a process this user cannot open after the
// owner died. Only a start time proven later than the lock file makes it someone else's process.
test('a Windows primary owner this user cannot open is taken over only when its PID started after the lock', async () => {
  const cases = [
    {name: 'started a minute after the lock', startedAt: (written: number) => written + 60_000, takenOver: true},
    {name: 'no verifiable start time', startedAt: () => null, takenOver: false},
    {name: 'started before the lock', startedAt: (written: number) => written - 1000, takenOver: false},
  ];
  for (const item of cases) {
    const f = await inspectionFixture({kind: 'primary', platform: 'win32', code: 'EPERM', denyLiveness: true,
      wallClock: true});
    try {
      const written = Number((await fs.stat(f.blocked, {bigint: true})).mtimeMs);
      const asked: number[] = [];
      const events: AnchorLockReclaim[] = [];
      const options = {reuseCheckAgeMs: 0, onReclaim: (event: AnchorLockReclaim) => {events.push(event);},
        processStartedAt: async (pid: number, check?: {ownRuntimeUnverifiable?: boolean}) => {
          // An owner of ours running elevated is also one this user cannot open, so our runtime is no proof.
          // The flag object comes from the module's own vm context, so only its field is compared.
          assert.equal(check?.ownRuntimeUnverifiable, true);
          asked.push(pid); return item.startedAt(written);
        }};
      if (item.takenOver) {
        const release = await f.acquire(f.path, undefined, 100, options);
        try {
          await release.assertHeld();
          assert.equal(await fs.readFile(f.path, 'utf8'), '456\n', item.name);
        } finally {await release();}
        assert.deepEqual(await fs.readdir(f.root), [], item.name);
        assert.equal(events.length, 1, item.name);
        assert.equal(events[0]!.marker, 'primary');
        assert.equal(events[0]!.reason, 'owner_pid_reused');
        assert.equal(events[0]!.ownerPid, 123);
        assert.equal(events[0]!.by, 456);
        assert.equal(events[0]!.lock, 'anchor.lock');
        assert.equal(events[0]!.markerWrittenAt, new Date(written).toISOString());
      } else {
        await assert.rejects(f.acquire(f.path, undefined, 100, options), /connection_anchor_busy/, item.name);
        // A live or unverifiable owner never takes the mutex, and its lock stays as it was.
        assert.equal(f.links(), 0, item.name);
        assert.equal(await fs.readFile(f.blocked, 'utf8'), '123\n', item.name);
        assert.deepEqual(await fs.readdir(f.root), [basename(f.blocked)], item.name);
        assert.equal(events.length, 0, item.name);
      }
      // One start-time check per lock file and acquire, however often the loop comes back to it.
      assert.deepEqual(asked, [123], item.name);
    } finally {await f.cleanup();}
  }
});

test('a fresh Windows primary owner this user cannot open is waited for without a start-time check', async () => {
  const f = await inspectionFixture({kind: 'primary', platform: 'win32', code: 'EPERM', denyLiveness: true,
    wallClock: true});
  try {
    await assert.rejects(f.acquire(f.path, undefined, 100,
      {processStartedAt: () => assert.fail('a lock younger than the reuse-check age is not checked')}),
    /connection_anchor_busy/);
    assert.equal(f.waits(), 4); assert.equal(f.links(), 0);
    assert.equal(await fs.readFile(f.blocked, 'utf8'), '123\n');
  } finally {await f.cleanup();}
});

test('host withdrawal during an uninspectable-owner wait admits only the removal of its own candidate', async () => {
  const f = await inspectionFixture({kind: 'recovery', withdrawOnWait: true});
  try {
    await assert.rejects(f.acquire(f.path, f.scope, 100), /relay_host_scope_unavailable/);
    assert.equal(f.deniedReads(), 1); assert.equal(f.waits(), 1);
    assert.deepEqual(f.effectsAfterWithdrawal(), ['metadata', 'unlink']);
    assert.equal(await fs.readFile(f.blocked, 'utf8'), '123\n');
    assert.deepEqual(await fs.readdir(f.root), [basename(f.blocked)]);
  } finally {await f.cleanup();}
});
