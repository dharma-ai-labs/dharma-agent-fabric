import assert from 'node:assert/strict';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { test } from 'node:test';
import ts from 'typescript';
import { secureStoreInternals } from './index.js';

test('container markers use only bounded regular-file metadata, not their contents', async () => {
  const paths: string[] = [];
  assert.equal(await secureStoreInternals.hasContainerMarker(async path => {
    paths.push(path);
    return { isFile: () => true, isSymbolicLink: () => path === '/.dockerenv' };
  }), true);
  assert.deepEqual(paths, ['/.dockerenv', '/run/.containerenv']);
  assert.equal(await secureStoreInternals.hasContainerMarker(async () => {
    throw Object.assign(new Error('absent'), { code: 'ENOENT' });
  }), false);
});

test('denied container-marker metadata fails closed without leaking the underlying error', async () => {
  await assert.rejects(() => secureStoreInternals.hasContainerMarker(async () => {
    throw Object.assign(new Error('synthetic-sensitive-detail'), { code: 'EACCES' });
  }), { message: 'Secure-store container boundary could not be determined.' });
});

test('WSL-kernel containers select Linux storage without invoking the host Windows bridge', async () => {
  assert.equal(await secureStoreInternals.isWsl({ platform: 'linux',
    readKernel: async () => 'Linux 6.18.33.2-microsoft-standard-WSL2',
    containerMarker: async () => true }), false);
});

test('genuine WSL retains Windows protection even when interop may be unavailable', async () => {
  assert.equal(await secureStoreInternals.isWsl({ platform: 'linux',
    readKernel: async () => 'Linux 6.18.33.2-microsoft-standard-WSL2',
    containerMarker: async () => false }), true);
});

test('ordinary Linux and Windows do not need a container boundary probe', async () => {
  const unexpectedProbe = async () => { throw new Error('unexpected container probe'); };
  assert.equal(await secureStoreInternals.isWsl({ platform: 'linux',
    readKernel: async () => 'Linux 6.8.0-generic', containerMarker: unexpectedProbe }), false);
  assert.equal(await secureStoreInternals.isWsl({ platform: 'win32',
    readKernel: async () => { throw new Error('unexpected kernel read'); },
    containerMarker: unexpectedProbe }), false);
});

test('uncertain WSL container boundary fails closed without selecting another store', async () => {
  await assert.rejects(() => secureStoreInternals.isWsl({ platform: 'linux',
    readKernel: async () => 'microsoft-standard-WSL2',
    containerMarker: async () => { throw new Error('boundary unavailable'); } }), /boundary unavailable/);
});

test('secure-store rejects unsafe account interpolation', async () => {
  const store = secureStoreInternals.windowsStore('does-not-run');
  await assert.rejects(() => store.get('bad; account'), /Invalid secure-store account/);
});

test('platform backends identify their security boundary', () => {
  assert.equal(secureStoreInternals.windowsStore().backend, 'windows-credential-manager');
  assert.equal(secureStoreInternals.linuxStore().backend, 'linux-secret-service');
  assert.equal(secureStoreInternals.macosStore().backend, 'macos-keychain');
});

test('Windows fresh reads reuse the helper but never cache a credential', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-fresh-read-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const counter = join(root, 'starts');
  const valuePath = join(root, 'value');
  await writeFile(valuePath, 'original');
  const bridge = `
    const fs = require('node:fs');
    fs.appendFileSync(${JSON.stringify(counter)}, 'x');
    const valuePath = ${JSON.stringify(valuePath)};
    const value = () => fs.existsSync(valuePath) ? fs.readFileSync(valuePath, 'utf8') : null;
    let received = false;
    const lines = require('node:readline').createInterface({input: process.stdin});
    lines.on('line', raw => {
      received = true;
      const request = JSON.parse(raw);
      const current = value();
      process.stdout.write(JSON.stringify({id: request.id, status: current === null ? 3 : 0, value: current}) + '\\n');
    });
    lines.on('close', () => {
      if (!received) { const current = value(); if (current === null) process.exitCode = 3;
        else process.stdout.write(current); }
    });
  `;
  const spec = { command: process.execPath, prefixArgs: ['-e', bridge, '--'],
    timeoutMs: 2_500, retryAttempts: 1, freshReadBroker: true };
  const store = secureStoreInternals.processCachedStore(secureStoreInternals.windowsStore(undefined, spec));
  assert.equal(await store.getFresh!('fresh-fixture'), 'original');
  await writeFile(valuePath, 'rotated\n"quoted"');
  assert.equal(await store.getFresh!('fresh-fixture'), 'rotated\n"quoted"');
  await rm(valuePath);
  assert.equal(await store.getFresh!('fresh-fixture'), null);
  assert.equal(await store.get('fresh-fixture'), null);
  assert.equal(await readFile(counter, 'utf8'), 'x');
});

test('WSL launches Windows Credential Manager through the interop bridge', () => {
  assert.deepEqual(secureStoreInternals.windowsCommandSpec('linux'), {
    command: '/init',
    prefixArgs: ['/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'],
    cwd: '/mnt/c/Windows/System32',
    timeoutMs: 15_000,
    retryAttempts: 2,
  });
  assert.deepEqual(secureStoreInternals.windowsCommandSpec('win32'), {
    command: 'powershell.exe',
    prefixArgs: [],
    timeoutMs: 5_000,
    retryAttempts: 3,
  });
});

test('Windows store uses its fixed bridge cwd for reads, writes, deletes and anchor updates', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dharma-bridge-cwd-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const calls = join(root, 'calls.jsonl');
  const bridge = `const fs = require('node:fs');
    const input = fs.readFileSync(0, 'utf8');
    fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify(process.cwd()) + '\\n');
    process.stdout.write(input.startsWith('{') ? 'written' : process.cwd());`;
  const spec = { command: process.execPath, prefixArgs: ['-e', bridge, '--'],
    cwd: root, timeoutMs: 2_500, retryAttempts: 1 };
  const store = secureStoreInternals.windowsStore(undefined, spec);
  assert.equal(resolve((await store.get('synthetic-cwd-read'))!), resolve(root));
  await store.put('synthetic-cwd-write', 'synthetic-not-a-real-credential');
  await store.delete('synthetic-cwd-delete');
  assert.equal(await store.compareAndPutEnrollmentAnchor!({
    account: `device-enrollment-${'a'.repeat(32)}`,
    legacyAccount: `device-enrollment-${'b'.repeat(32)}`,
    expectedCurrent: null, expectedLegacy: null, secret: 'synthetic-anchor-only',
  }), true);
  assert.deepEqual((await readFile(calls, 'utf8')).trim().split('\n').map(line => resolve(JSON.parse(line))),
    Array(4).fill(resolve(root)));
});

test('secure-store bounds a stalled subprocess', async () => {
  const result = await secureStoreInternals.run(
    process.execPath,
    ['-e', 'setTimeout(() => {}, 2_000)'],
    undefined,
    25,
  );
  assert.equal(result.code, null);
  assert.equal(result.timedOut, true);
  assert.match(result.stderr, /timed out after 25 ms/);
});

test('secure-store retries transient WSL interop failures', async () => {
  let calls = 0;
  const result = await secureStoreInternals.withTransientWindowsRetry(async () => {
    calls += 1;
    if (calls < 3) return { code: 1, stdout: '', stderr: 'UtilAcceptVsock: accept4 failed 110' };
    return { code: 0, stdout: 'ok', stderr: '' };
  }, { attempts: 3, delayMs: 0 });
  assert.equal(calls, 3);
  assert.deepEqual(result, { code: 0, stdout: 'ok', stderr: '' });
});

test('Windows store applies the selected timeout and retry profile at the invocation boundary', async () => {
  const text = await readFile(fileURLToPath(new URL('../src/index.ts', import.meta.url)), 'utf8');
  const ast = ts.createSourceFile('index.ts', text, ts.ScriptTarget.Latest, true);
  const definitions = ['windowsStore', 'assertAccount', 'withTransientWindowsRetry', 'isTransientWindowsInteropFailure']
    .map(name => {
      const matches = ast.statements.filter(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
      assert.equal(matches.length, 1, name); return matches[0]!.getText(ast);
    });
  const compiled = ts.transpileModule(definitions.join('\n'), {
    compilerOptions: {target: ts.ScriptTarget.ES2023, module: ts.ModuleKind.None}, reportDiagnostics: true,
  });
  assert.equal(compiled.diagnostics?.filter(item => item.category === ts.DiagnosticCategory.Error).length, 0);
  const calls: Array<{command: string; argv: string[]; input: unknown; timeoutMs: number; cwd: string}> = [];
  const delays: number[] = [];
  // A child can time out before reaching its own receipt write. Count actual
  // invocations here; the separate stalled-subprocess test covers real run().
  const windowsStore = runInNewContext(compiled.outputText + '\nwindowsStore', {
    Error, process: {platform: 'win32'}, windowsRead: 'synthetic_read',
    createWindowsFreshReader: () => assert.fail('unexpected fresh-reader branch'),
    run: async (command: string, argv: string[], input: unknown, timeoutMs: number, cwd: string) => {
      calls.push({command, argv: [...argv], input, timeoutMs, cwd});
      return {code: null, stdout: '', stderr: `Secure-store command timed out after ${timeoutMs} ms.`, timedOut: true};
    },
    setTimeout: (callback: () => void, delay: number) => {delays.push(delay); callback(); return 0;},
  }, {timeout: 1000, contextCodeGeneration: {strings: false, wasm: false}}) as typeof secureStoreInternals.windowsStore;
  const store = windowsStore(undefined, {
    command: 'synthetic-bridge',
    prefixArgs: ['synthetic-prefix'],
    cwd: '/synthetic-bridge-cwd',
    timeoutMs: 250,
    retryAttempts: 2,
  });

  await assert.rejects(() => store.get('bounded-profile'), /timed out after 250 ms/);
  assert.deepEqual(calls, Array.from({length: 2}, () => ({command: 'synthetic-bridge',
    argv: ['synthetic-prefix', '-NoProfile', '-NonInteractive', '-Command', '& { synthetic_read }', 'bounded-profile'],
    input: undefined, timeoutMs: 250, cwd: '/synthetic-bridge-cwd'})));
  assert.deepEqual(delays, [200]);
});

test('secure-store does not retry permanent failures', async () => {
  let calls = 0;
  const result = await secureStoreInternals.withTransientWindowsRetry(async () => {
    calls += 1;
    return { code: 1, stdout: '', stderr: 'Access denied' };
  }, { attempts: 3, delayMs: 0 });
  assert.equal(calls, 1);
  assert.equal(result.code, 1);
});

test('process cache avoids repeated operating-system reads during a relay lifetime', async () => {
  let reads = 0;
  const values = new Map([['device-key', 'secret']]);
  const store = secureStoreInternals.processCachedStore({
    backend: 'windows-credential-manager',
    async get(account) {
      reads += 1;
      await new Promise((accept) => setTimeout(accept, 5));
      return values.get(account) ?? null;
    },
    async put(account, secret) { values.set(account, secret); },
    async delete(account) { values.delete(account); },
  });

  assert.deepEqual(await Promise.all([store.get('device-key'), store.get('device-key')]), ['secret', 'secret']);
  assert.equal(await store.get('device-key'), 'secret');
  assert.equal(reads, 1);

  await store.put('device-key', 'rotated');
  assert.equal(await store.get('device-key'), 'rotated');
  assert.equal(reads, 1);

  await store.delete('device-key');
  assert.equal(await store.get('device-key'), null);
  assert.equal(reads, 2);
});

test('fresh reads reconcile an authorization changed by another process', async () => {
  let current = 'bundle-a';
  let reads = 0;
  const store = secureStoreInternals.processCachedStore({
    backend: 'windows-credential-manager',
    async get() { reads += 1; return current; },
    async put(_account, secret) { current = secret; },
    async delete() { current = ''; },
  });

  assert.equal(await store.get('active-skill'), 'bundle-a');
  current = 'bundle-b';
  assert.equal(await store.get('active-skill'), 'bundle-a');
  assert.equal(await store.getFresh?.('active-skill'), 'bundle-b');
  assert.equal(await store.get('active-skill'), 'bundle-b');
  assert.equal(reads, 2);
});

test('macOS Keychain writes never place the secret in argv, stderr or errors', async () => {
  const secret = 'canary-value "quoted" $HOME `tick` \\ end ✓\nsecond line';
  const forms = [secret, Buffer.from(secret, 'utf8').toString('hex'), Buffer.from(secret, 'utf8').toString('base64')];
  const calls: Array<{ command: string; argv: string[]; input?: string }> = [];
  let stored: string | null = null;
  const store = secureStoreInternals.macosStore(async (command, argv, input) => {
    calls.push({ command, argv: [...argv], input });
    if (argv[0] === 'find-generic-password') return { code: stored === null ? 44 : 0, stdout: `${stored ?? ''}\n`, stderr: '' };
    stored = /-w (\S+)\n$/.exec(input ?? '')?.[1] ?? null;
    return { code: 0, stdout: '', stderr: '' };
  });
  await store.put('device-key-test', secret);
  assert.equal(await store.get('device-key-test'), secret, 'the exact value, including non-ASCII and newlines, round-trips');
  for (const call of calls) {
    for (const value of [call.command, ...call.argv]) {
      assert.ok(!forms.some(form => value.includes(form)), 'the secret reached child-process argv');
    }
  }
  assert.ok(calls.some(call => call.command === 'security' && call.argv.join(' ') === '-i'
    && call.input?.includes(forms[2]!)), 'the secret travels on stdin');

  const failing = secureStoreInternals.macosStore(async (_command, _argv, input) => (
    { code: 1, stdout: input ?? '', stderr: `security: rejected ${input ?? ''} ${secret}` }));
  await assert.rejects(() => failing.put('device-key-test', secret), (error: Error) => {
    assert.match(error.message, /^macOS Keychain failed: /, 'callers still classify the failure');
    assert.ok(!forms.some(form => error.message.includes(form) || String(error.stack).includes(form)));
    return true;
  });
});

test('macOS Keychain reads values earlier versions stored as plain text', async () => {
  const store = secureStoreInternals.macosStore(async () => ({ code: 0, stdout: 'legacy-plain-value\n', stderr: '' }));
  assert.equal(await store.get('device-key-test'), 'legacy-plain-value');
});

test('macOS Keychain write is confirmed by a read-back before it is reported stored', async () => {
  const store = secureStoreInternals.macosStore(async (_command, argv) => (
    argv[0] === 'find-generic-password' ? { code: 0, stdout: 'other\n', stderr: '' } : { code: 0, stdout: '', stderr: '' }));
  await assert.rejects(() => store.put('device-key-test', 'expected-value'),
    { message: 'macOS Keychain failed: the write was not confirmed.' });
});

test('macOS Keychain refuses a value too large for one interactive command, before running anything', async () => {
  let ran = false;
  const store = secureStoreInternals.macosStore(async () => { ran = true; return { code: 0, stdout: '', stderr: '' }; });
  await store.put('device-key-test', 'x'.repeat(2_900)).catch(() => undefined);
  ran = false;
  await assert.rejects(() => store.put('device-key-test', 'x'.repeat(3_000)), { message: 'macOS Keychain failed: the value is too large.' });
  assert.equal(ran, false);
});

const onMacCi = process.platform === 'darwin' && process.env.CI === 'true';

test('macOS Keychain round trip on a real login keychain', { skip: !onMacCi }, async () => {
  const store = secureStoreInternals.macosStore();
  const account = `ci-roundtrip-${process.pid}-${Date.now()}`;
  const first = `first "value" with spaces, $dollar, 'quote', backslash \\ and unicode ✓ ${'x'.repeat(2_800)}`;
  const second = JSON.stringify({ schema: 'test/v1', value: 'second' });
  try {
    await store.put(account, first);
    assert.equal(await store.get(account), first);
    await store.put(account, second);
    assert.equal(await store.get(account), second);
    await store.put(account, '');
    assert.equal(await store.get(account), '');
  } finally {
    await store.delete(account);
  }
  assert.equal(await store.get(account), null);
});

// Prints what the macOS tool does with one interactive write of a dummy, non-secret value, so a
// failure of the round trip above can be read from the CI log.
test('macOS Keychain interactive write diagnostic (dummy value)', { skip: !onMacCi }, async (t) => {
  const account = `ci-diagnostic-${process.pid}-${Date.now()}`;
  const write = await secureStoreInternals.run('security', ['-i'],
    `add-generic-password -U -s "Dharma Agent Fabric" -a ${account} -w dharma-b64:ZHVtbXk=\n`);
  t.diagnostic(`write code=${write.code} stdout=${JSON.stringify(write.stdout)} stderr=${JSON.stringify(write.stderr)}`);
  const read = await secureStoreInternals.run('security', ['find-generic-password', '-s', 'Dharma Agent Fabric', '-a', account, '-w']);
  t.diagnostic(`read code=${read.code} stdout=${JSON.stringify(read.stdout)} stderr=${JSON.stringify(read.stderr)}`);
  await secureStoreInternals.run('security', ['delete-generic-password', '-s', 'Dharma Agent Fabric', '-a', account]);
  assert.equal(read.stdout.trimEnd(), 'dharma-b64:ZHVtbXk=');
});
