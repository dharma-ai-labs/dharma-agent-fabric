import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import * as adapters from './index.js';

// The Codex app for Windows puts its own folder on PATH only for the commands it runs. A relay that the logon task
// starts, after a restart, `relay upgrade` or an automatic update, has the user's PATH without that folder. Windows
// keeps the app's execution aliases pointing into the installed version's folder.
const LOCAL = 'C:\\Users\\customer\\AppData\\Local';
const ALIASES = `${LOCAL}\\Microsoft\\WindowsApps\\OpenAI.Codex_2p2nqsd0c76g0`;
const PACKAGE = 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1218.14179.0_x64__2p2nqsd0c76g0';

function appDirectory(input: {links?: Record<string, string>; files?: string[]; platform?: NodeJS.Platform; path?: string; local?: string}) {
  const find = Reflect.get(adapters, 'windowsCodexAppDirectory');
  assert.equal(typeof find, 'function', 'the relay must find the Codex app without its PATH');
  const missing = () => Object.assign(new Error('ENOENT'), {code: 'ENOENT'});
  return find({LOCALAPPDATA: input.local ?? LOCAL, PATH: input.path ?? 'C:\\Windows\\System32'}, {
    platform: input.platform ?? 'win32',
    list: (path: string) => {if (path !== ALIASES || !input.links) throw missing(); return Object.keys(input.links);},
    readLink: (path: string) => input.links![path.slice(ALIASES.length + 1)]!,
    exists: (path: string) => (input.files ?? [`${PACKAGE}\\app\\resources\\codex.exe`]).includes(path),
  });
}

const links = {'chatgpt-desktop.exe': `${PACKAGE}\\app\\ChatGPT.exe`,
  'codex-core-command-runner.exe': `${PACKAGE}\\app\\resources\\codex-command-runner.exe`};

test('the Codex app folder is found through the execution aliases Windows keeps current', () => {
  assert.equal(appDirectory({links}), `${PACKAGE}\\app\\resources`);
});

test('no Codex app folder is named without the installed app and its codex.exe', () => {
  assert.equal(appDirectory({}), null, 'the app is not installed');
  assert.equal(appDirectory({links, files: []}), null, 'the version folder holds no codex.exe');
  assert.equal(appDirectory({links, platform: 'linux'}), null, 'other platforms are unchanged');
  assert.equal(appDirectory({links, local: 'relative'}), null, 'a relative profile folder is never searched');
  const elsewhere = 'C:\\Users\\customer\\Downloads\\app\\resources';
  assert.equal(appDirectory({links: {'codex.exe': `${elsewhere}\\codex.exe`}, files: [`${elsewhere}\\codex.exe`]}), null,
    'a link that does not lead into the installed package is not followed');
});

test('a codex the user has on PATH stays the one that runs', () => {
  for (const name of ['codex.exe', 'codex.com', 'codex.cmd']) {
    assert.equal(appDirectory({links, path: 'C:\\Windows\\System32;C:\\npm',
      files: [`${PACKAGE}\\app\\resources\\codex.exe`, `C:\\npm\\${name}`]}), null, name);
  }
});

test('the provider environment adds the Codex app folder after every PATH entry', {skip: process.platform !== 'win32'}, async t => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-codex-app-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const resources = join(root, 'WindowsApps', 'OpenAI.Codex_1.2.3.0_x64__2p2nqsd0c76g0', 'app', 'resources');
  const aliases = join(root, 'Local', 'Microsoft', 'WindowsApps', 'OpenAI.Codex_2p2nqsd0c76g0');
  await mkdir(resources, {recursive: true});
  await mkdir(aliases, {recursive: true});
  await writeFile(join(resources, 'codex.exe'), '');
  await writeFile(join(resources, 'codex-command-runner.exe'), '');
  await symlink(join(resources, 'codex-command-runner.exe'), join(aliases, 'codex-core-command-runner.exe'));
  const bin = join(root, 'bin');
  await mkdir(bin);
  const source = {USERPROFILE: root, LOCALAPPDATA: join(root, 'Local'), PATH: bin};
  assert.deepEqual(adapters.providerProcessEnvironment(source).PATH?.split(delimiter),
    [bin, join(root, '.local', 'bin'), resources]);
  await writeFile(join(bin, 'codex.cmd'), '');
  assert.deepEqual(adapters.providerProcessEnvironment(source).PATH?.split(delimiter), [bin, join(root, '.local', 'bin')]);
});
