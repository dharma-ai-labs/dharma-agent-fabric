import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import test from 'node:test';
import { verifyCodexSetupReadOnlyProfile } from '@dharma-ai-labs/agent-fabric-provider-adapters/experimental/codex-session';
import { namedCodexFilesystem } from './namedCodexFilesystem.js';

async function fixture(packageDirectory = 'node_modules') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dharma-native-runtime-')));
  const bin = join(root, 'bin'), code = join(root, packageDirectory, '@openai/codex');
  const native = join(root, packageDirectory, `@openai/codex-linux-${process.arch}`);
  await mkdir(bin, { recursive: true });
  await mkdir(join(code, 'bin'), { recursive: true });
  await mkdir(native, { recursive: true });
  await writeFile(join(code, 'package.json'), JSON.stringify({ name: '@openai/codex', optionalDependencies: { [`@openai/codex-linux-${process.arch}`]: `npm:@openai/codex@1.0.0-linux-${process.arch}` } }));
  await writeFile(join(native, 'package.json'), JSON.stringify({ name: '@openai/codex', version: `1.0.0-linux-${process.arch}` }));
  await writeFile(join(code, 'bin/codex.js'), '#!/usr/bin/env node\n');
  await chmod(join(code, 'bin/codex.js'), 0o755);
  await symlink(join(code, 'bin/codex.js'), join(bin, 'codex'));
  const node = join(root, 'public-node', 'node');
  await mkdir(join(root, 'public-node'), { recursive: true });
  await writeFile(node, '#!/bin/sh\nexit 0\n');
  await chmod(node, 0o755);
  return { root, bin, code, native, node };
}

test('worker PATH selects the exact exposed Node rather than an unexposed prepared sibling', { skip: process.platform !== 'linux' }, async () => {
  const f = await fixture();
  try {
    await writeFile(f.node, '#!/bin/sh\nprintf trusted-node\n');
    await writeFile(join(f.root, 'public-node', 'codex'), '#!/bin/sh\nprintf wrong-provider\n');
    await chmod(join(f.root, 'public-node', 'codex'), 0o755);
    await writeFile(join(f.bin, 'node'), '#!/bin/sh\nprintf wrong-prepared-node\n');
    await chmod(join(f.bin, 'node'), 0o755);
    const environment = { PATH: f.bin, HOME: f.root };
    const result = await namedCodexFilesystem({ environment, workspace: join(f.root, 'checkout'),
      privateRoots: [join(f.root, 'private')], writeRoots: [], nodeExecutable: f.node });
    const mapped = result as typeof result & { environment: NodeJS.ProcessEnv };
    assert.ok(mapped.environment, 'verified runtime environment missing');
    const execution = await promisify(execFile)('node', [], { env: mapped.environment, windowsHide: true });
    assert.equal(execution.stdout, 'trusted-node');
    assert.equal(result.providerExecutable, join(f.code, 'bin/codex.js'));
    assert.equal(result.additionalFilesystemRules[join(f.root, 'public-node', 'codex')], undefined);
    assert.equal(environment.PATH, f.bin, 'caller environment mutated');
    assert.equal(result.additionalFilesystemRules[f.node], 'read');
    assert.equal(result.additionalFilesystemRules[join(f.root, 'public-node')], undefined);
    assert.equal(result.additionalFilesystemRules[join(f.bin, 'node')], undefined);
    assert.equal(result.additionalFilesystemRules[join(f.root, 'private')], 'deny');
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('runtime PATH uses the verified canonical Node location rather than its outer alias', { skip: process.platform !== 'linux' }, async () => {
  const f = await fixture();
  try {
    const alias = join(f.bin, 'node');
    await symlink(f.node, alias);
    const result = await namedCodexFilesystem({ environment: { PATH: f.bin }, workspace: join(f.root, 'checkout'),
      privateRoots: [], writeRoots: [], nodeExecutable: alias });
    const mapped = result as typeof result & { environment: NodeJS.ProcessEnv };
    assert.ok(mapped.environment, 'verified runtime environment missing');
    assert.equal(mapped.environment.PATH?.split(':')[0], join(f.root, 'public-node'));
    assert.equal(result.additionalFilesystemRules[alias], undefined);
    assert.equal(result.additionalFilesystemRules[f.node], 'read');
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('the trusted Node executable is readable without exposing its directory or private siblings', { skip: process.platform !== 'linux' }, async () => {
  const f = await fixture();
  try {
    const request = { environment: { PATH: f.bin }, workspace: join(f.root, 'checkout'),
      privateRoots: [join(f.root, 'private')], writeRoots: ['src'], nodeExecutable: f.node };
    const result = await namedCodexFilesystem(request);
    assert.equal(result.additionalFilesystemRules[f.node], 'read');
    assert.equal(result.additionalFilesystemRules[join(f.root, 'public-node')], undefined);
    assert.equal(result.additionalFilesystemRules[join(f.root, 'private')], 'deny');
    assert.ok(result.peer.includes(`${JSON.stringify(f.node)}="read"`));
    assert.ok(result.work.includes(`${JSON.stringify(f.node)}="read"`));
    assert.ok(!result.peer.includes('="write"'));
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('a trusted-runtime symlink cannot expose a protected store or checkout', { skip: process.platform !== 'linux' }, async () => {
  const f = await fixture();
  try {
    const alias = join(f.bin, 'node');
    await symlink(f.node, alias);
    for (const scope of [{ workspace: join(f.root, 'public-node'), privateRoots: [] },
      { workspace: join(f.root, 'checkout'), privateRoots: [join(f.root, 'public-node')] }]) {
      const request = { environment: { PATH: f.bin }, ...scope, writeRoots: [], nodeExecutable: alias };
      await assert.rejects(namedCodexFilesystem(request), /named_session_provider_runtime_scope_invalid/);
    }
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('relative, missing, directory and non-executable trusted runtimes fail closed', { skip: process.platform !== 'linux' }, async () => {
  const f = await fixture();
  try {
    await chmod(f.node, 0o600);
    for (const nodeExecutable of ['relative', join(f.root, 'missing'), join(f.root, 'public-node'), f.node]) {
      const request = { environment: { PATH: f.bin }, workspace: join(f.root, 'checkout'), privateRoots: [], writeRoots: [], nodeExecutable };
      await assert.rejects(namedCodexFilesystem(request), /named_session_node_runtime_invalid/);
    }
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('production composition exposes the running Node, never an environment-selected replacement', { skip: process.platform !== 'linux' }, async () => {
  const f = await fixture();
  try {
    const result = await namedCodexFilesystem({ environment: { PATH: f.bin, NODE: '/foreign/node' },
      workspace: join(f.root, 'checkout'), privateRoots: [], writeRoots: [] });
    assert.equal(result.additionalFilesystemRules[await realpath(process.execPath)], 'read');
    assert.equal(result.additionalFilesystemRules['/foreign/node'], undefined);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('a runtime already inside the public provider package needs no redundant child mount', { skip: process.platform !== 'linux' }, async () => {
  const f = await fixture();
  try {
    const node = join(f.code, 'node');
    await writeFile(node, '#!/bin/sh\nexit 0\n'); await chmod(node, 0o755);
    const result = await namedCodexFilesystem({ environment: { PATH: f.bin }, workspace: join(f.root, 'checkout'),
      privateRoots: [], writeRoots: [], nodeExecutable: node });
    assert.deepEqual(result.runtimeRoots, [f.code, f.native]);
    assert.equal(result.additionalFilesystemRules[node], undefined);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('named filesystem exposes only public provider packages and denies existing private roots', { skip: process.platform !== 'linux' }, async () => {
  const f = await fixture();
  try {
    const result = await namedCodexFilesystem({ environment: { PATH: f.bin }, workspace: join(f.root, 'checkout'),
      privateRoots: [join(f.root, 'device'), join(f.root, 'codex'), '/run/ef/current'], writeRoots: ['src', 'tests'], nodeExecutable: f.node });
    assert.deepEqual(result.runtimeRoots, [f.code, f.native, f.node]);
    assert.deepEqual(result.additionalFilesystemRules, { [f.code]: 'read', [f.native]: 'read', [f.node]: 'read',
      [join(f.root, 'device')]: 'deny', [join(f.root, 'codex')]: 'deny', '/run/ef/current': 'deny' });
    assert.equal(Object.isFrozen(result.additionalFilesystemRules), true);
    assert.ok(result.peer.includes(`${JSON.stringify(f.code)}="read"`));
    assert.ok(result.peer.includes(`${JSON.stringify(join(f.root, 'device'))}="deny"`));
    assert.ok(result.peer.includes('"/run/ef/current"="deny"'));
    assert.ok(result.peer.includes('":workspace_roots"={"."="read"}'));
    assert.ok(!result.peer.includes('="write"'));
    assert.ok(result.work.includes('":workspace_roots"={"."="read","src"="write","tests"="write"}'));
    assert.ok(!result.peer.includes(`${JSON.stringify(f.root)}="read"`));
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('dot-prefixed descendants are not mistaken for parent traversal', { skip: process.platform !== 'linux' }, async () => {
  const f = await fixture('..runtime');
  try {
    await assert.rejects(namedCodexFilesystem({ environment: { PATH: f.bin }, workspace: f.root,
      privateRoots: [], writeRoots: [] }), /named_session_provider_runtime_scope_invalid/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('parent denials cover nested OS sockets regardless of order without weakening sibling isolation', { skip: process.platform !== 'linux' }, async () => {
  const f = await fixture();
  try {
    for (const privateRoots of [
      ['/run/user/1000', '/run/user/1000/bus', '/run/user/1000', '/run/user/10001'],
      ['/run/ef/current/bus', '/run/ef/current', '/run/ef/current/keyring/control', '/run/ef/current-sibling'],
    ]) {
      const result = await namedCodexFilesystem({ environment: { PATH: f.bin }, workspace: join(f.root, 'checkout'),
        privateRoots, writeRoots: ['src'], nodeExecutable: f.node });
      const parents = privateRoots[0]!.startsWith('/run/user/')
        ? ['/run/user/1000', '/run/user/10001'] : ['/run/ef/current', '/run/ef/current-sibling'];
      assert.deepEqual(result.additionalFilesystemRules, {
        [f.code]: 'read', [f.native]: 'read', [f.node]: 'read', ...Object.fromEntries(parents.map(root => [root, 'deny'])),
      });
      for (const root of parents) {
        assert.ok(result.peer.includes(`${JSON.stringify(root)}="deny"`));
        assert.ok(result.work.includes(`${JSON.stringify(root)}="deny"`));
      }
      assert.ok(!result.peer.includes('/bus"'));
      assert.ok(!result.work.includes('/keyring/control"'));
      assert.ok(!result.peer.includes('="write"'));
    }
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('provider runtime cannot overlap the checkout or a protected credential root', { skip: process.platform !== 'linux' }, async () => {
  const f = await fixture();
  try {
    for (const scope of [{ workspace: f.root, privateRoots: [] }, { workspace: join(f.root, 'checkout'), privateRoots: [f.code] }]) {
      await assert.rejects(namedCodexFilesystem({ environment: { PATH: f.bin }, ...scope, writeRoots: ['src'] }), /named_session_provider_runtime_scope_invalid/);
    }
    await assert.rejects(namedCodexFilesystem({ environment: { PATH: 'relative' }, workspace: join(f.root, 'checkout'), privateRoots: [], writeRoots: [] }), /named_session_provider_runtime_missing/);
    await writeFile(join(f.native, 'package.json'), JSON.stringify({ name: '@openai/codex', version: 'wrong-alias' }));
    await assert.rejects(namedCodexFilesystem({ environment: { PATH: f.bin }, workspace: join(f.root, 'checkout'), privateRoots: [], writeRoots: [] }), /named_session_provider_runtime_invalid/);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

async function codexHomeFixture(root: string) {
  const home = join(root, 'codex-home');
  await mkdir(join(home, 'sessions'), { recursive: true });
  await mkdir(join(home, 'tmp', 'arg0-linux', 'launcher'), { recursive: true });
  await writeFile(join(home, 'state_5.sqlite'), '');
  await mkdir(join(root, 'outside'), { recursive: true });
  await symlink(join(root, 'outside'), join(home, 'linked'));
  return home;
}

// Codex 0.179 execs its sandbox launcher from CODEX_HOME/tmp inside the sandbox.
test('provider home denies each private entry but leaves its launcher tmp reachable', { skip: process.platform !== 'linux' }, async () => {
  const f = await fixture();
  try {
    const home = await codexHomeFixture(f.root);
    await writeFile(join(home, 'auth.json'), '{}');
    const request = { environment: { PATH: f.bin }, workspace: join(f.root, 'checkout'),
      privateRoots: [join(f.root, 'device')], codexHome: home, writeRoots: [], nodeExecutable: f.node };
    const result = await namedCodexFilesystem(request);
    assert.deepEqual(result.additionalFilesystemRules, { [f.code]: 'read', [f.native]: 'read', [f.node]: 'read',
      [join(f.root, 'device')]: 'deny', ...Object.fromEntries(['.credentials.json', 'AGENTS.md', 'archived_sessions',
        'auth.json', 'config.toml', 'history.jsonl', 'linked', 'log', 'sessions', 'state_5.sqlite']
        .map(name => [join(home, name), 'deny'])) });
    assert.ok(!result.peer.includes(`${JSON.stringify(home)}=`));
    assert.ok(!result.peer.includes(`${JSON.stringify(join(home, 'tmp'))}=`));
    assert.ok(!result.peer.includes(JSON.stringify(join(f.root, 'outside'))));
    for (const path of ['auth.json', 'linked', 'sessions', 'state_5.sqlite']) {
      assert.ok(result.peer.includes(`${JSON.stringify(join(home, path))}="deny"`));
      assert.ok(result.work.includes(`${JSON.stringify(join(home, path))}="deny"`));
    }
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('provider credentials stay denied before the first login writes them', { skip: process.platform !== 'linux' }, async () => {
  const f = await fixture();
  try {
    const home = await codexHomeFixture(f.root);
    const request = { environment: { PATH: f.bin }, workspace: join(f.root, 'checkout'),
      privateRoots: [], codexHome: home, writeRoots: [], nodeExecutable: f.node };
    const result = await namedCodexFilesystem(request);
    assert.equal(result.additionalFilesystemRules[join(home, 'auth.json')], 'deny');
    assert.equal(result.additionalFilesystemRules[join(home, '.credentials.json')], 'deny');
    assert.equal(result.additionalFilesystemRules[join(home, 'tmp')], undefined);
    assert.equal(result.additionalFilesystemRules[home], undefined);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

// The written inline table must read back as exactly the rules the readback expects.
function writtenProfile(peer: string) {
  const filesystem = JSON.parse(peer.replace(/"=(?=["{])/g, '":')) as Record<string, unknown>;
  return { permissions: { dharma_bridge: { filesystem, network: { enabled: false } } } };
}

function readbackTransport(config: unknown) {
  return { onNotification: () => () => {}, async request(method: string) {
    if (method === 'permissionProfile/list') return { data: [{ id: 'dharma_bridge', allowed: true }] };
    if (method === 'config/read') return { config };
    throw new Error(`unexpected ${method}`);
  } };
}

test('profile readback accepts exactly the written provider-home profile', { skip: process.platform !== 'linux' }, async () => {
  const f = await fixture();
  try {
    const home = await codexHomeFixture(f.root);
    await writeFile(join(home, 'auth.json'), '{}');
    const request = { environment: { PATH: f.bin }, workspace: join(f.root, 'checkout'),
      privateRoots: [join(f.root, 'device')], codexHome: home, writeRoots: [], nodeExecutable: f.node };
    const result = await namedCodexFilesystem(request);
    assert.equal(result.additionalFilesystemRules[join(home, 'sessions')], 'deny');
    const step = { step: <T>(operation: () => Promise<T>) => operation() };
    const config = writtenProfile(result.peer);
    await verifyCodexSetupReadOnlyProfile(readbackTransport(config) as never, request.workspace, step,
      result.additionalFilesystemRules);
    const written = config.permissions.dharma_bridge.filesystem;
    for (const changed of [{ ...written, [home]: 'deny' }, { ...written, [join(home, 'tmp')]: 'deny' },
      Object.fromEntries(Object.entries(written).filter(([key]) => key !== join(home, 'auth.json'))),
      Object.fromEntries(Object.entries(written).filter(([key]) => key !== join(home, '.credentials.json')))]) {
      const mismatch = { permissions: { dharma_bridge: { filesystem: changed, network: { enabled: false } } } };
      await assert.rejects(verifyCodexSetupReadOnlyProfile(readbackTransport(mismatch) as never, request.workspace, step,
        result.additionalFilesystemRules), /codex_session_profile_unavailable/);
    }
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

// Without a whole-home deny, a workspace root would expose the home itself for reads and writes.
test('a workspace overlapping the provider home is refused, including through a symlink', { skip: process.platform !== 'linux' }, async () => {
  const f = await fixture();
  try {
    const user = join(f.root, 'user'), home = join(user, '.codex');
    await mkdir(join(home, 'sessions'), { recursive: true });
    await symlink(home, join(f.root, 'home-alias'));
    await symlink(user, join(f.root, 'user-alias'));
    for (const [workspace, codexHome] of [[home, home], [user, home], [join(home, 'sessions'), home],
      [join(f.root, 'home-alias'), home], [join(f.root, 'user-alias'), home], [user, join(f.root, 'home-alias')]] as Array<[string, string]>) {
      const request = { environment: { PATH: f.bin }, workspace, privateRoots: [], codexHome, writeRoots: ['src'],
        nodeExecutable: f.node };
      await assert.rejects(namedCodexFilesystem(request), /named_session_provider_home_scope_invalid/);
    }
    const request = { environment: { PATH: f.bin }, workspace: join(f.root, 'checkout'), privateRoots: [],
      codexHome: home, writeRoots: ['src'], nodeExecutable: f.node };
    assert.equal((await namedCodexFilesystem(request)).additionalFilesystemRules[join(home, 'sessions')], 'deny');
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

// Codex creates these after the profile is built, for example archived_sessions on the first thread/archive.
test('provider home state files are denied before Codex creates them', { skip: process.platform !== 'linux' }, async () => {
  const f = await fixture();
  try {
    const home = join(f.root, 'codex-home');
    await mkdir(join(home, 'tmp'), { recursive: true });
    const request = { environment: { PATH: f.bin }, workspace: join(f.root, 'checkout'),
      privateRoots: [], codexHome: home, writeRoots: [], nodeExecutable: f.node };
    const result = await namedCodexFilesystem(request);
    assert.deepEqual(result.additionalFilesystemRules, { [f.code]: 'read', [f.native]: 'read', [f.node]: 'read',
      ...Object.fromEntries(['.credentials.json', 'AGENTS.md', 'archived_sessions', 'auth.json', 'config.toml',
        'history.jsonl', 'log', 'sessions'].map(name => [join(home, name), 'deny'])) });
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('a missing provider home under a symlink into the workspace is refused', { skip: process.platform !== 'linux' }, async () => {
  const f = await fixture();
  try {
    const workspace = join(f.root, 'work', 'repo');
    await mkdir(workspace, { recursive: true });
    await symlink(workspace, join(f.root, 'link'));
    for (const codexHome of [join(f.root, 'link', 'codex'), join(f.root, 'link', 'missing', 'codex')]) {
      const request = { environment: { PATH: f.bin }, workspace, privateRoots: [], codexHome, writeRoots: ['src'],
        nodeExecutable: f.node };
      await assert.rejects(namedCodexFilesystem(request), /named_session_provider_home_scope_invalid/);
    }
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test('no approved write folder leaves both sandboxes identical and without any writable location', { skip: process.platform !== 'linux' }, async () => {
  const f = await fixture();
  try {
    const result = await namedCodexFilesystem({ environment: { PATH: f.bin }, workspace: join(f.root, 'checkout'),
      privateRoots: [join(f.root, 'private')], writeRoots: [], nodeExecutable: f.node });
    assert.equal(result.work, result.peer);
    assert.ok(result.work.includes('":workspace_roots"={"."="read"}'), result.work);
    assert.ok(!result.work.includes('="write"'), result.work);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});
