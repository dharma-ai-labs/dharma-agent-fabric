import assert from 'node:assert/strict';
import test from 'node:test';

type Runner = (command: string, argv: string[]) => Promise<{code: number | null; stdout: string; stderr: string; timedOut?: boolean}>;
type Preflight = (options?: {backend?: () => Promise<string>; run?: Runner}) => Promise<boolean>;
// Loaded by name so a missing module fails this test rather than the build.
const load = async () => (await import(String('./codexSetupSecureStore.js'))) as {preflightCodexSetupSecureStore: Preflight};
const linux = async () => 'linux-secret-service';

test('a missing secret-tool fails the secure-store preflight', async () => {
  const {preflightCodexSetupSecureStore} = await load();
  const run: Runner = async () => {throw Object.assign(new Error('spawn secret-tool ENOENT'), {code: 'ENOENT', syscall: 'spawn secret-tool'});};
  assert.equal(await preflightCodexSetupSecureStore({backend: linux, run}), false);
});

test('a not-found lookup passes, and only a harmless lookup is made', async () => {
  const {preflightCodexSetupSecureStore} = await load();
  const calls: string[][] = [];
  const run: Runner = async (command, argv) => {calls.push([command, ...argv]); return {code: 1, stdout: '', stderr: ''};};
  assert.equal(await preflightCodexSetupSecureStore({backend: linux, run}), true);
  assert.equal(calls.length, 1);
  const [command, action, ...attributes] = calls[0]!;
  assert.equal(command, 'secret-tool'); assert.equal(action, 'lookup');
  assert.ok(!attributes.includes('dharma-agent-fabric'), 'the probe must not match a stored Dharma entry');
});

test('D-Bus, locked and missing-collection errors fail the secure-store preflight', async () => {
  const {preflightCodexSetupSecureStore} = await load();
  for (const stderr of ['secret-tool: Cannot autolaunch D-Bus without X11 $DISPLAY',
    'secret-tool: Cannot create an item in a locked collection', 'secret-tool: No such secret collection at path: /']) {
    assert.equal(await preflightCodexSetupSecureStore({backend: linux, run: async () => ({code: 1, stdout: '', stderr})}), false);
  }
  assert.equal(await preflightCodexSetupSecureStore({backend: linux,
    run: async () => ({code: null, stdout: '', stderr: '', timedOut: true})}), false);
});

test('other secure-store backends are not probed', async () => {
  const {preflightCodexSetupSecureStore} = await load();
  for (const backend of ['macos-keychain', 'windows-credential-manager']) {
    assert.equal(await preflightCodexSetupSecureStore({backend: async () => backend,
      run: async () => {throw new Error('unexpected probe');}}), true);
  }
});
