import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { executeProviderTask } from './index.js';

const SERVER = resolve(import.meta.dirname, 'repository-files-server.js');

async function repository(t: TestContext) {
  const parent = await mkdtemp(join(tmpdir(), 'dharma-task-files-'));
  t.after(() => rm(parent, { recursive: true, force: true }));
  const root = join(parent, 'repository');
  await mkdir(join(root, 'docs', 'deep'), { recursive: true });
  await mkdir(join(root, '.git'));
  await mkdir(join(parent, 'private'));
  await writeFile(join(parent, 'private', 'secret.txt'), 'CANARY_OUTSIDE needle');
  await writeFile(join(root, '.git', 'config'), 'CANARY_GIT needle');
  await writeFile(join(root, 'package.json'), '{"scripts":{"dev":"vite --port 4173"}}\n');
  await writeFile(join(root, 'docs', 'deep', 'guide.md'), 'first line\nThe Needle is here\n');
  await writeFile(join(root, 'long.txt'), 'x'.repeat(9_000) + 'END');
  await writeFile(join(root, 'image.bin'), Buffer.from([1, 0, 2, 3]));
  // A junction needs no administrator on Windows; elsewhere the type is ignored.
  await symlink(join(parent, 'private'), join(root, 'linked'), 'junction');
  return { parent, root };
}

async function connected(t: TestContext, root: string) {
  const client = new Client({ name: 'dharma-task-files-test', version: '1.0.0' });
  t.after(() => client.close());
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [SERVER, root] }));
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const text = String(result.content[0]?.type === 'text' ? result.content[0].text : '');
    return { refused: result.isError === true, text, value: result.isError ? null : JSON.parse(text) };
  };
  return { client, call };
}

test('task file tools only read, and only read, list and search exist', async t => {
  const { root } = await repository(t);
  const { client, call } = await connected(t, root);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map(tool => tool.name).sort(), ['list_files', 'read_file', 'search_text']);
  assert.ok(tools.every(tool => tool.annotations?.readOnlyHint === true && tool.annotations.openWorldHint === false));
  assert.equal((await call('read_file', { path: 'package.json' })).value.text, '{"scripts":{"dev":"vite --port 4173"}}\n');
  // A model often names the file by its full path.
  assert.equal((await call('read_file', { path: join(root, 'docs', 'deep', 'guide.md') })).value.path, 'docs/deep/guide.md');
});

test('a long file is read in pages to its end', async t => {
  const { root } = await repository(t);
  const { call } = await connected(t, root);
  const first = (await call('read_file', { path: 'long.txt' })).value;
  assert.equal(first.totalCharacters, 9_003);
  assert.equal(typeof first.nextOffset, 'number');
  const last = (await call('read_file', { path: 'long.txt', offset: first.nextOffset })).value;
  assert.equal(first.text + last.text, 'x'.repeat(9_000) + 'END');
  assert.equal(last.nextOffset, null);
});

test('task file tools refuse everything outside the repository copy, links out of it, and Git data', async t => {
  const { parent, root } = await repository(t);
  const { call } = await connected(t, root);
  for (const path of ['../private/secret.txt', join(parent, 'private', 'secret.txt'), 'linked/secret.txt',
    '.git/config', 'docs/../.git/config', 'docs/../../private/secret.txt']) {
    const result = await call('read_file', { path });
    assert.equal(result.refused, true, path);
    assert.match(result.text, /^repository_path_refused$/, path);
  }
  for (const directory of ['..', 'linked', '.git']) {
    assert.equal((await call('list_files', { directory })).text, 'repository_path_refused', directory);
    assert.equal((await call('search_text', { query: 'needle', directory })).text, 'repository_path_refused', directory);
  }
  assert.equal((await call('read_file', { path: 'missing.txt' })).text, 'repository_path_not_found');
  assert.equal((await call('read_file', { path: 'image.bin' })).text, 'repository_file_not_text');
  assert.equal((await call('read_file', { path: 'docs' })).text, 'repository_file_not_text');
});

test('Git data stays closed in any spelling and at any depth', async t => {
  const { root } = await repository(t);
  await mkdir(join(root, 'module'));
  await writeFile(join(root, 'module', '.git'), 'gitdir: CANARY_MODULE needle');
  const { call } = await connected(t, root);
  for (const path of ['.GIT/config', '.Git', 'module/.git', 'MODULE/.GIT']) {
    assert.equal((await call('read_file', { path })).text, 'repository_path_refused', path);
  }
  assert.ok(!(await call('list_files', {})).text.includes('.git'));
  assert.ok(!(await call('search_text', { query: 'needle' })).text.includes('CANARY'));
});

test('Windows spellings do not lead out of the repository copy or into Git data', { skip: process.platform !== 'win32' }, async t => {
  const { parent, root } = await repository(t);
  const { call } = await connected(t, root);
  const outside = join(parent, 'private', 'secret.txt');
  for (const path of ['.git::$INDEX_ALLOCATION/config', '.git/config::$DATA', 'package.json:stream', '.git./config', '.git /config',
    'GIT~1/config', 'Z:\\secret.txt', `\\\\?\\${outside}`, `\\\\localhost\\${outside.replace(':', '$')}`, 'C:secret.txt', 'NUL', 'docs\\..\\.git\\config',
    '..\\private\\secret.txt']) {
    const result = await call('read_file', { path });
    assert.equal(result.refused, true, path);
    assert.doesNotMatch(result.text, /CANARY/, path);
    assert.match(result.text, /^repository_[a-z_]+$/, path);
  }
  assert.equal((await call('read_file', { path: 'DOCS\\Deep\\GUIDE.md' })).value.path, 'docs/deep/guide.md');
});

test('a file that is too large is refused, and a search goes on without it and says so', async t => {
  const { root } = await repository(t);
  await writeFile(join(root, 'a-large.txt'), Buffer.alloc(5_000_001, 'needle '));
  const { call } = await connected(t, root);
  assert.equal((await call('read_file', { path: 'a-large.txt' })).text, 'repository_file_too_large');
  const { value } = await call('search_text', { query: 'needle' });
  assert.deepEqual([value.matches.map((match: { path: string }) => match.path), value.nextOffset, value.complete],
    [['docs/deep/guide.md'], null, false]);
});

test('listing and searching stay inside the repository copy', async t => {
  const { root } = await repository(t);
  const { call } = await connected(t, root);
  assert.deepEqual((await call('list_files', {})).value,
    { files: ['docs/deep/guide.md', 'image.bin', 'long.txt', 'package.json'], nextOffset: null, complete: true });
  assert.deepEqual((await call('list_files', { directory: 'docs' })).value.files, ['docs/deep/guide.md']);
  assert.deepEqual((await call('search_text', { query: 'needle' })).value,
    { matches: [{ path: 'docs/deep/guide.md', line: 2, text: 'The Needle is here' }], nextOffset: null, complete: true });
});

test('listing and searching a large repository return pages', async t => {
  const { root } = await repository(t);
  const folder = join(root, 'many');
  await mkdir(folder);
  const names = Array.from({ length: 450 }, (_, index) => `file-${String(index).padStart(3, '0')}.txt`);
  await Promise.all(names.map(name => writeFile(join(folder, name), 'common\n')));
  const { call } = await connected(t, root);
  for (const [tool, args, key] of [['list_files', {}, 'files'], ['search_text', { query: 'common' }, 'matches']] as const) {
    const seen: string[] = [];
    let offset: number | null = 0;
    for (let page = 0; offset !== null; page++) {
      assert.ok(page < 40, `${tool} does not end`);
      const { value } = await call(tool, { ...args, directory: 'many', offset });
      seen.push(...value[key].map((item: string | { path: string }) => typeof item === 'string' ? item : item.path));
      offset = value.nextOffset;
    }
    assert.deepEqual(seen, names.map(name => `many/${name}`), tool);
  }
});

function onPlatform(t: TestContext, platform: NodeJS.Platform) {
  const original = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...original, value: platform });
  t.after(() => Object.defineProperty(process, 'platform', original));
}

async function codexArguments(workspace: string, allowWrites: boolean) {
  let argv: string[] = [];
  await executeProviderTask({ provider: 'codex', workspace, instructions: 'Read package.json.', timeoutSeconds: 10,
    allowedCommandArgv: [], allowWrites,
    runner: async input => {
      argv = input.argv;
      return { exitCode: 0, signal: null, timedOut: false, stdout: Buffer.from('ok'), stderr: Buffer.alloc(0) };
    } });
  return argv;
}

for (const [kind, allowWrites] of [['read-only', false], ['write', true]] as const) {
  test(`on Windows a ${kind} Codex task gets the file tools and no shell`, async t => {
    const { root } = await repository(t);
    onPlatform(t, 'win32');
    const argv = await codexArguments(root, allowWrites);
    assert.equal(argv[argv.indexOf('--sandbox') + 1], allowWrites ? 'workspace-write' : 'read-only');
    assert.ok(argv.includes('features.shell_tool=false'));
    assert.ok(argv.includes(`mcp_servers.dharma_repository_files.command=${JSON.stringify(process.execPath)}`));
    assert.ok(argv.includes(`mcp_servers.dharma_repository_files.args=${JSON.stringify([SERVER, root])}`));
    assert.ok(argv.includes('mcp_servers.dharma_repository_files.required=true'));
    assert.ok(argv.includes('mcp_servers.dharma_repository_files.enabled_tools=["read_file","list_files","search_text"]'));
    // Codex refuses its own edits too while its Windows sandbox is off. This mode leaves the internet open to a command,
    // so it is only safe because the task has no shell.
    assert.equal(argv.includes('windows.sandbox="unelevated"'), allowWrites);
  });
}

test('elsewhere a Codex task keeps its sandboxed shell', async t => {
  const { root } = await repository(t);
  onPlatform(t, 'linux');
  for (const allowWrites of [false, true]) {
    assert.ok(!(await codexArguments(root, allowWrites)).some(argument => argument.includes('dharma_repository_files')
      || argument.includes('shell_tool') || argument.includes('windows.sandbox')));
  }
});
