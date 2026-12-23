import assert from 'node:assert/strict';
import {delimiter, join} from 'node:path';
import test from 'node:test';

type Result = {code: number | null; stdout: string; stderr: string; timedOut?: boolean};
type Runner = (command: string, argv: string[], input?: string, env?: NodeJS.ProcessEnv) => Promise<Result>;
type Module = {codexSetupSandboxFix(options?: {run?: Runner; env?: NodeJS.ProcessEnv;
  readSetting?: (path: string) => Promise<string>}): Promise<string | null>};
const load = async () => await import('./codexSetupSandbox.js' as string) as Module;

const env = {PATH: '/usr/bin', HOME: '/home/synthetic', CODEX_HOME: '/home/synthetic/provider'};
const answers = (result: Partial<Result>) => {
  const calls: unknown[][] = [];
  const run: Runner = async (...call) => {calls.push(call); return {code: 0, stdout: '', stderr: '', ...result};};
  return {calls, run};
};
const restricted = async () => '1\n';

// Recorded from Codex 0.179 on Ubuntu 24.04: its default AppArmor restriction, then user namespaces turned off.
const refusals = ['bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted\n',
  'bwrap: Creating new namespace failed: nesting depth or /proc/sys/user/max_*_namespaces exceeded (ENOSPC)\n',
  // The other refusals of bubblewrap for the same cause.
  'bwrap: setting up uid map: Permission denied\n',
  'bwrap: No permissions to create new namespace, likely because the kernel does not allow non-privileged user namespaces.\n'];

test('a Codex sandbox that starts needs no fix and is started once with the given environment', async () => {
  const {codexSetupSandboxFix} = await load(), codex = answers({});
  assert.equal(await codexSetupSandboxFix({run: codex.run, env, readSetting: restricted}), null);
  assert.deepEqual(codex.calls, [['codex', ['sandbox', '--', '/bin/true'], undefined, env]]);
});

test('the sandbox is started with the environment setup starts Codex with, so the same codex is found', async () => {
  // Codex runs setup in a login shell. Debian resets PATH there, so a codex under ~/.npm-global is found only through its package root.
  const prefix = join('/home/synthetic', '.npm-global'), before = {...process.env};
  const codex = answers({});
  try {
    process.env.CODEX_MANAGED_PACKAGE_ROOT = join(prefix, 'lib', 'node_modules', '@openai', 'codex');
    process.env.SYNTHETIC_CALLER_VALUE = 'not-for-the-provider';
    const {codexSetupSandboxFix} = await load();
    assert.equal(await codexSetupSandboxFix({run: codex.run, readSetting: restricted}), null);
  } finally {
    for (const name of ['CODEX_MANAGED_PACKAGE_ROOT', 'SYNTHETIC_CALLER_VALUE']) {
      if (before[name] === undefined) delete process.env[name]; else process.env[name] = before[name];
    }
  }
  const used = codex.calls[0]?.[3] as NodeJS.ProcessEnv;
  assert.ok((used.PATH ?? used.Path ?? '').split(delimiter).includes(join(prefix, 'bin')), 'the npm bin directory of Codex is on PATH');
  assert.equal(used.SYNTHETIC_CALLER_VALUE, undefined);
});

test('a host that blocks the Codex sandbox gets the AppArmor fix when AppArmor restricts user namespaces', async () => {
  const {codexSetupSandboxFix} = await load();
  for (const stderr of refusals) {
    const fix = await codexSetupSandboxFix({run: answers({code: 1, stderr}).run, env, readSetting: restricted});
    assert.match(fix ?? '', /Codex cannot start its sandbox/); assert.match(fix ?? '', /apt-get install bubblewrap/);
    // Some releases bring their own profile for bubblewrap, so the package alone can be enough.
    assert.ok(fix?.includes('bubblewrap), then run `codex sandbox -- /bin/true`. If it still prints an error: AppArmor restricts'), fix ?? '');
    assert.match(fix ?? '', /\/etc\/apparmor\.d\/bwrap-dharma/);
    assert.doesNotMatch(fix ?? '', /RTM_NEWADDR|ENOSPC|uid map/, 'the tool output is not repeated');
  }
});

test('a host without the AppArmor restriction gets the general user-namespace fix', async () => {
  const {codexSetupSandboxFix} = await load();
  for (const readSetting of [async () => '0\n', async () => {throw Object.assign(new Error('absent'), {code: 'ENOENT'});}]) {
    const fix = await codexSetupSandboxFix({run: answers({code: 1, stderr: refusals[0]}).run, env, readSetting});
    assert.match(fix ?? '', /Codex cannot start its sandbox/); assert.match(fix ?? '', /Allow unprivileged user namespaces/);
    assert.doesNotMatch(fix ?? '', /AppArmor/);
  }
});

test('any other result of the sandbox command leaves the decision to the later setup steps', async () => {
  const {codexSetupSandboxFix} = await load();
  for (const result of [{code: 2, stderr: "error: unrecognized subcommand 'sandbox'\n"}, {code: 1, stderr: ''},
    {code: null, timedOut: true}, {code: 1, stderr: 'bwrap: execvp /bin/true: No such file or directory\n'},
    {code: 0, stderr: refusals[0]}]) {
    assert.equal(await codexSetupSandboxFix({run: answers(result).run, env, readSetting: restricted}), null, JSON.stringify(result));
  }
  const missing: Runner = async () => {throw Object.assign(new Error('spawn codex ENOENT'), {code: 'ENOENT'});};
  assert.equal(await codexSetupSandboxFix({run: missing, env, readSetting: restricted}), null);
});
