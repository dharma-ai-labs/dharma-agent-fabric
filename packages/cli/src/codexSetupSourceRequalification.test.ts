import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {resolve} from 'node:path';
import {compileFunction} from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import {sourceRepositoryFingerprint} from './index.js';
import {currentBootstrapHostScope, prepareCodexBootstrapHost, runCodexBootstrapHostScope} from './bootstrapHostScope.js';

const uuid = (n: number) => `${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`;

async function fixture() {
  const source = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8');
  const ast = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);
  const functions = ast.statements.filter(ts.isFunctionDeclaration);
  const calls: string[][] = [];
  const workspace = resolve('synthetic-requalification-source');
  const remote = 'https://github.com/example/requalification.git';
  const fingerprint = sourceRepositoryFingerprint(remote).fingerprint;
  const controller = new AbortController();
  const process_ = {getuid: () => 1000, cwd: () => workspace,
    env: {DHARMA_HOME: resolve('synthetic-device'), CODEX_HOME: resolve('synthetic-provider')}};
  const metadata = {dev: 1n, ino: 2n, size: 3n, mtimeNs: 4n, ctimeNs: 5n,
    isFile: () => true, isSymbolicLink: () => false};
  let foreignSource = false, closeAfterRoot = false, unreadable = false, clock = 10_000;
  const dependencies: Record<string, unknown> = {
    currentBootstrapHostScope, sourceRepositoryFingerprint, process: process_,
    providerProcessEnvironment: () => ({}), performance: {now: () => clock},
    execFileAsync: async (command: string, argv: string[], options: {signal?: AbortSignal}) => {
      assert.equal(command, 'git');
      assert.equal(options.signal?.aborted, false);
      calls.push(argv);
      if (unreadable) throw new Error('synthetic git failure');
      if (argv.join('\0') === ['-C', workspace, 'rev-parse', '--show-toplevel'].join('\0')) {
        if (closeAfterRoot) prepared.scope.close();
        return {stdout: workspace};
      }
      assert.deepEqual(argv, ['-C', workspace, 'config', '--get', 'remote.origin.url']);
      return {stdout: foreignSource ? 'https://github.com/foreign/repository.git' : remote};
    },
  };
  const compile = (text: string, name: string) => {
    const output = ts.transpileModule(text, {compilerOptions: {target: ts.ScriptTarget.ES2023,
      module: ts.ModuleKind.CommonJS}}).outputText;
    return compileFunction(`${output}\nreturn ${name};`, ['exports', ...Object.keys(dependencies)])
      ({}, ...Object.values(dependencies));
  };
  for (const name of ['gitValue', 'preflightBootstrapWorkspaceIdentity', 'readBootstrapSourceIdentityForRequalification',
    'recentBootstrapSourceIdentity', 'assertSetupUploadSource']) {
    const declaration = functions.find(node => node.name?.text === name);
    if (declaration) dependencies[name] = compile(declaration.getText(ast).replace(/^export /, ''), name);
  }
  const ingress = functions.find(node => node.name?.text === 'codexPortalSetup')!;
  let callback: ts.Expression | undefined;
  const visit = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'current') callback = node.initializer;
    ts.forEachChild(node, visit);
  };
  visit(ingress);
  assert.ok(callback, 'exercise the actual public-ingress current callback');
  const now = Date.now();
  const intent = {schema: 'dharma.codex-setup-intent/v1' as const, operationId: uuid(1), setupReference: uuid(2),
    organizationId: 'org_fixture', recipientMembershipId: uuid(3), origin: 'https://hq.example',
    repositoryFingerprint: fingerprint, policyRevision: 'policy-v1', scopeDigest: fingerprint, contractDigest: fingerprint,
    hostContextId: uuid(4), issuedAt: new Date(now - 1000).toISOString(), expiresAt: new Date(now + 60_000).toISOString()};
  Object.assign(dependencies, {controller, prepared: {intent}, currentDirectory: workspace,
    environment: {home: process_.env.DHARMA_HOME, provider: process_.env.CODEX_HOME},
    file: 'synthetic-runtime.js', runtime: metadata, uid: 1000, home: process_.env.DHARMA_HOME,
    providerHome: process_.env.CODEX_HOME, workspace, lstat: async () => metadata, privateDirectory: async () => true});
  const recent = dependencies.recentBootstrapSourceIdentity as ((workspace: string) => unknown) | undefined;
  dependencies.sourceIdentity = recent?.(workspace);
  const current = compile(`const current = ${callback.getText(ast)};`, 'current') as () => Promise<boolean>;
  let requalifications = 0;
  const prepared = prepareCodexBootstrapHost({intent, workspace, signal: controller.signal,
    current: async () => ++requalifications <= 32 && await current()});
  const assertUploadSource = dependencies.assertSetupUploadSource as (workspace: string, fingerprint: string) => Promise<void>;
  return {prepared, calls, controller, current, workspace, fingerprint, assertUploadSource, requalifications: () => requalifications,
    closeAfterRoot: () => {closeAfterRoot = true;},
    foreignSource: () => {foreignSource = true;}, unreadable: (value: boolean) => {unreadable = value;},
    pass: (ms: number) => {clock += ms;}};
}

test('actual ingress source requalification inside its original scope does not re-enter the scope', async () => {
  const f = await fixture();
  try {
    const result = await runCodexBootstrapHostScope(f.prepared.scope, () => f.current());
    assert.equal(result, true);
    assert.equal(f.requalifications(), 2, 'only the before/after scope fences qualify the source');
    assert.equal(f.calls.length, 2, 'checks within one second share one source observation of two fixed metadata commands');
  } finally {f.prepared.scope.close();}
});

test('a source observation is shared for less than one second, so a later repository change is refused', async () => {
  const f = await fixture();
  try {
    assert.equal(await f.current(), true);
    f.pass(999);
    for (let i = 0; i < 20; i++) assert.equal(await f.current(), true);
    assert.equal(f.calls.length, 2);
    f.pass(1);
    assert.equal(await f.current(), true);
    assert.equal(f.calls.length, 4, 'the source is read again after one second');
    f.foreignSource(); f.pass(1000);
    assert.equal(await f.current(), false);
  } finally {f.prepared.scope.close();}
});

test('a failed source observation and a cancelled setup are never served from an earlier observation', async () => {
  const f = await fixture();
  try {
    f.unreadable(true);
    assert.equal(await f.current(), false);
    f.unreadable(false);
    assert.equal(await f.current(), true, 'a failure is not kept');
    f.unreadable(true); f.pass(1000);
    assert.equal(await f.current(), false, 'an expired observation does not hide a new failure');
    f.unreadable(false);
    assert.equal(await f.current(), true);
    const reads = f.calls.length;
    f.controller.abort();
    assert.equal(await f.current(), false);
    assert.equal(f.calls.length, reads);
  } finally {f.prepared.scope.close();}
});

test('scope closure during requalification stops before the second metadata command without aborting the outer controller', async () => {
  const f = await fixture(); f.closeAfterRoot();
  await assert.rejects(runCodexBootstrapHostScope(f.prepared.scope, () => f.current()), /codex_setup_host_scope_unavailable/);
  assert.equal(f.controller.signal.aborted, false);
  assert.equal(f.calls.length, 1);
  assert.equal(f.prepared.scope.signal.aborted, true);
});

test('actual ingress source requalification still rejects a changed repository and cancellation', async () => {
  for (const reason of ['repository', 'cancel'] as const) {
    const f = await fixture();
    if (reason === 'repository') f.foreignSource(); else f.controller.abort();
    await assert.rejects(runCodexBootstrapHostScope(f.prepared.scope, () => f.current()), /codex_setup_host_scope_unavailable/);
    assert.ok(f.requalifications() <= 1);
    if (reason === 'cancel') assert.equal(f.calls.length, 0);
  }
});

test('the setup package upload reads the source again and refuses a repository changed within the shared second', async () => {
  const f = await fixture();
  try {
    assert.equal(await f.current(), true);
    await runCodexBootstrapHostScope(f.prepared.scope, () => f.assertUploadSource(f.workspace, f.fingerprint));
    f.foreignSource();
    assert.equal(await f.current(), true, 'the shared observation does not see the change yet');
    await assert.rejects(runCodexBootstrapHostScope(f.prepared.scope, () => f.assertUploadSource(f.workspace, f.fingerprint)),
      /codex_setup_host_source_mismatch/);
  } finally {f.prepared.scope.close();}
  const source = await readFile(new URL('../src/index.ts', import.meta.url), 'utf8');
  const onboard = source.slice(source.indexOf('async function onboard('), source.indexOf('async function evidenceSync('));
  assert.match(onboard, /if \(submitPackage\) await staged\('package_publication', async \(\) => assertSetupUploadSource\(workspace, repositoryIdentity\.fingerprint, repositoryKey\)\);\s+const candidate:/);
});
