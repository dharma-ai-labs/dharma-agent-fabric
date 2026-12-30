import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import test from 'node:test';
import { compileFunction } from 'node:vm';
import ts from 'typescript';
import { commandExitCode } from './index.js';

// The unchanged caller is compiled; supervision, the upgrade and the hosted release are synthetic.
async function fixture(options: { hosted?: boolean; platform?: string; installFails?: boolean; supervised: Array<{ updateReady?: true }>; startup?: unknown }) {
  const source = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8');
  const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
  const declaration = ast.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'superviseUpdatingRelay');
  assert.ok(declaration, 'superviseUpdatingRelay is missing');
  const compiled = ts.transpileModule(declaration.getText(ast), { compilerOptions: {
    target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.CommonJS } });
  const events: string[] = [];
  const runtime = Object.assign(new EventEmitter(), { platform: options.platform ?? 'linux', stderr: { write: () => true }, env: options.hosted ? { DHARMA_RELAY_HOSTED: '1' } : {} });
  const startup = 'startup' in options ? options.startup : { workspace: '/work/repo' };
  let spawnOptions: { env?: Record<string, string>; stdio?: unknown } | undefined;
  const dependencies: Record<string, unknown> = {
    process: runtime, resolve, AbortController, RELAY_HOSTED_RESTART_EXIT: 86,
    relaySupervise: async () => { events.push('supervise'); return { ok: true, stopped: true, ...options.supervised.shift() }; },
    updatableRelayStartup: async () => { events.push('startup'); return startup; },
    installPreparedCliUpdate: async (workspace: string) => { events.push(`install ${workspace}`);
      if (options.installFails) throw new Error('synthetic record failure'); },
    relayStartupCommand: () => ({ file: '/fixtures/start', args: ['relay', 'supervise'], cwd: '/work/repo' }),
    dharmaHome: () => '/fixtures/home', relayChildEnvironment: () => ({ KEPT: 'yes' }),
    spawn: (_file: string, _args: string[], value: typeof spawnOptions) => { events.push('start registered release'); spawnOptions = value; return {}; },
    hostRelay: async (input: { signal: AbortSignal; start(): unknown }) => {
      input.start(); runtime.emit('SIGTERM'); events.push(`stop reaches it ${input.signal.aborted}`); return 7; },
  };
  const run = compileFunction(`${compiled.outputText}\nreturn superviseUpdatingRelay;`,
    ['exports', ...Object.keys(dependencies)])({}, ...Object.values(dependencies));
  return { run: (policy = true) => run(new Map<string, string | boolean>([policy ? ['policy', '/work/repo/.dharma/approved-policy.json'] : ['demo-only', true]])),
    events, runtime, spawnOptions: () => spawnOptions };
}

test('after a prepared update the supervisor installs it and hosts the registered release', async () => {
  const f = await fixture({ supervised: [{ updateReady: true }] });
  assert.equal((await f.run()).exitCode, 7);
  assert.deepEqual(f.events, ['supervise', 'startup', 'install /work/repo', 'start registered release', 'stop reaches it true']);
  assert.deepEqual(f.spawnOptions()?.env, { KEPT: 'yes', DHARMA_RELAY_HOSTED: '1' });
  assert.equal(f.runtime.listenerCount('SIGTERM'), 0); assert.equal(f.runtime.listenerCount('SIGINT'), 0);
  assert.deepEqual(f.spawnOptions()?.stdio, ['ignore', 'inherit', 'inherit'], 'the service journal keeps the output');
  // A Windows child that inherits output shares this process's console, and cannot start once that console host has ended.
  const windows = await fixture({ platform: 'win32', supervised: [{ updateReady: true }] });
  await windows.run();
  assert.equal(windows.spawnOptions()?.stdio, 'ignore');
});

test('a hosted supervisor leaves the start of the next release to its host', async () => {
  const f = await fixture({ hosted: true, supervised: [{ updateReady: true }] });
  assert.equal((await f.run()).exitCode, 86);
  assert.deepEqual(f.events, ['supervise', 'startup', 'install /work/repo']);
});

test('an update that cannot be recorded still leaves a running release', async () => {
  const f = await fixture({ installFails: true, supervised: [{ updateReady: true }] });
  assert.equal((await f.run()).exitCode, 7);
  const hosted = await fixture({ installFails: true, hosted: true, supervised: [{ updateReady: true }] });
  assert.equal((await hosted.run()).exitCode, 86);
});

test('without a verified startup entry the same release goes on, and an ordinary stop installs nothing', async () => {
  const f = await fixture({ supervised: [{ updateReady: true }, {}], startup: null });
  assert.equal((await f.run()).stopped, true);
  assert.deepEqual(f.events, ['supervise', 'startup', 'supervise']);
  const demo = await fixture({ supervised: [{}] });
  await demo.run(false);
  assert.deepEqual(demo.events, ['supervise']);
});

test('the receiver and the supervisor pass their update state on as exit codes', () => {
  assert.equal(commandExitCode(['relay', 'start'], { ok: true, stopped: true, updateReady: true }), 87);
  assert.equal(commandExitCode(['relay', 'start'], { ok: true, stopped: true }), 0);
  assert.equal(commandExitCode(['relay', 'supervise'], { ok: true, stopped: true, exitCode: 86 }), 86);
  assert.equal(commandExitCode(['relay', 'supervise'], { ok: true, stopped: true }), 0);
});
