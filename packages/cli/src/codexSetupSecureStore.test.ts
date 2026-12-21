import assert from 'node:assert/strict';
import test from 'node:test';

type Result = {code: number | null; stdout: string; stderr: string; timedOut?: boolean};
type Runner = (command: string, argv: string[], input?: string) => Promise<Result>;
type Preflight = (options?: {backend?: () => Promise<string>; run?: Runner}) => Promise<boolean>;
// Loaded by name so a missing module fails this test rather than the build.
const load = async () => (await import(String('./codexSetupSecureStore.js'))) as {preflightCodexSetupSecureStore: Preflight};
const linux = async () => 'linux-secret-service';

// A synthetic secret-tool: store, lookup and clear against one in-memory keyring.
function keyring(options: {store?: Result; lookup?: (value: string | undefined) => Result; clear?: Result; warning?: string} = {}) {
  const entries = new Map<string, string>(), calls: Array<{action: string; argv: string[]; input?: string}> = [];
  const key = (argv: string[]) => JSON.stringify(argv.filter(value => !value.startsWith('--label=')));
  const run: Runner = async (command, argv, input) => {
    assert.equal(command, 'secret-tool');
    const [action, ...attributes] = argv; calls.push({action: action!, argv, input});
    const stderr = options.warning ?? '';
    if (action === 'store') {
      if (options.store) return options.store;
      entries.set(key(attributes), input ?? ''); return {code: 0, stdout: '', stderr};
    }
    if (action === 'lookup') {
      const value = entries.get(key(attributes));
      if (options.lookup) return options.lookup(value);
      return value === undefined ? {code: 1, stdout: '', stderr} : {code: 0, stdout: `${value}\n`, stderr};
    }
    if (action === 'clear') {
      entries.delete(key(attributes));
      return options.clear ?? {code: 0, stdout: '', stderr};
    }
    throw new Error('unexpected action');
  };
  return {run, calls, entries};
}

test('a healthy round trip stores, reads back and clears a dedicated probe entry', async () => {
  const {preflightCodexSetupSecureStore} = await load(), k = keyring();
  assert.equal(await preflightCodexSetupSecureStore({backend: linux, run: k.run}), true);
  assert.deepEqual(k.calls.map(call => call.action), ['store', 'lookup', 'clear']);
  assert.equal(k.entries.size, 0);
  const [store, lookup, clear] = k.calls;
  assert.ok(store!.argv.some(value => /^--label=.*preflight/i.test(value)));
  assert.ok(!store!.argv.includes('dharma-agent-fabric'), 'the probe must not touch a stored Dharma entry');
  assert.ok(store!.input && store!.input.length <= 64);
  assert.deepEqual(lookup!.argv.slice(1), store!.argv.filter(value => !value.startsWith('--label=')).slice(1));
  assert.deepEqual(clear!.argv.slice(1), lookup!.argv.slice(1));
  const again = keyring(); await preflightCodexSetupSecureStore({backend: linux, run: again.run});
  assert.notDeepEqual(again.calls[0]!.argv, store!.argv, 'each probe uses a fresh random attribute');
});

test('a missing secret-tool is unavailable', async () => {
  const {preflightCodexSetupSecureStore} = await load();
  const run: Runner = async () => {throw Object.assign(new Error('spawn secret-tool ENOENT'), {code: 'ENOENT', syscall: 'spawn secret-tool'});};
  assert.equal(await preflightCodexSetupSecureStore({backend: linux, run}), false);
});

test('a locked or missing keyring that refuses the store is unavailable', async () => {
  const {preflightCodexSetupSecureStore} = await load();
  for (const stderr of ['secret-tool: Cannot create an item in a locked collection',
    'secret-tool: No such secret collection at path: /org/freedesktop/secrets/aliases/default']) {
    const k = keyring({store: {code: 1, stdout: '', stderr}});
    assert.equal(await preflightCodexSetupSecureStore({backend: linux, run: k.run}), false);
  }
  const timedOut = keyring({store: {code: null, stdout: '', stderr: '', timedOut: true}});
  assert.equal(await preflightCodexSetupSecureStore({backend: linux, run: timedOut.run}), false);
});

test('a lookup that does not return the stored value is unavailable and the probe is still cleared', async () => {
  const {preflightCodexSetupSecureStore} = await load();
  for (const lookup of [() => ({code: 1, stdout: '', stderr: ''}), () => ({code: 0, stdout: 'other\n', stderr: ''}),
    (value: string | undefined) => ({code: 0, stdout: `${value}extra\n`, stderr: ''})]) {
    const k = keyring({lookup});
    assert.equal(await preflightCodexSetupSecureStore({backend: linux, run: k.run}), false);
    assert.deepEqual(k.calls.map(call => call.action), ['store', 'lookup', 'clear']);
    assert.equal(k.entries.size, 0);
  }
  const thrown = keyring({lookup: () => {throw new Error('lookup crashed');}});
  assert.equal(await preflightCodexSetupSecureStore({backend: linux, run: thrown.run}), false);
  assert.deepEqual(thrown.calls.map(call => call.action), ['store', 'lookup', 'clear']);
});

test('a failed clear is unavailable', async () => {
  const {preflightCodexSetupSecureStore} = await load(), k = keyring({clear: {code: 1, stdout: '', stderr: 'denied'}});
  assert.equal(await preflightCodexSetupSecureStore({backend: linux, run: k.run}), false);
});

test('a benign stderr warning does not fail a successful round trip', async () => {
  const {preflightCodexSetupSecureStore} = await load(), k = keyring({warning: 'secret-tool: (warning) GLib-GIO deprecated\n'});
  assert.equal(await preflightCodexSetupSecureStore({backend: linux, run: k.run}), true);
});

test('other secure-store backends are not probed', async () => {
  const {preflightCodexSetupSecureStore} = await load();
  for (const backend of ['macos-keychain', 'windows-credential-manager']) {
    assert.equal(await preflightCodexSetupSecureStore({backend: async () => backend,
      run: async () => {throw new Error('unexpected probe');}}), true);
  }
});

test('a probe for another bus passes that environment to every secret-tool call', async () => {
  const {preflightCodexSetupSecureStore} = await load(), k = keyring(), seen: unknown[] = [];
  const env = {PATH: '/usr/bin', XDG_RUNTIME_DIR: '/run/user/1000', DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus'};
  const run = (async (command: string, argv: string[], input?: string, environment?: unknown) => {
    seen.push(environment); return k.run(command, argv, input);
  }) as Runner;
  const preflight = preflightCodexSetupSecureStore as (options: {backend?: () => Promise<string>; run?: Runner; env?: NodeJS.ProcessEnv}) => Promise<boolean>;
  assert.equal(await preflight({backend: linux, run, env}), true);
  assert.deepEqual(seen, [env, env, env]);
});

test('the other-bus runner bounds its output and survives a command that ignores its input', async () => {
  const module = await load() as unknown as Record<string, unknown>;
  const run = module.runWithEnvironment as (command: string, argv: string[], input?: string, env?: NodeJS.ProcessEnv) => Promise<Result>;
  assert.equal(typeof run, 'function', 'the other-bus runner is not exported');
  const loud = await run(process.execPath, ['-e', 'process.stdout.write("x".repeat(1 << 20)); process.stderr.write("y".repeat(1 << 20))'],
    undefined, process.env);
  assert.equal(loud.code, 0); assert.ok(loud.stdout.length <= 65_536 && loud.stderr.length <= 65_536, 'bounded output');
  const deaf = await run(process.execPath, ['-e', 'process.exit(0)'], 'z'.repeat(8 << 20), process.env);
  assert.equal(deaf.timedOut, undefined);
});
