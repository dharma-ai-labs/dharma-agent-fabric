import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import * as adapters from './index.js';

// The desktop app for macOS puts its own codex on PATH only for the commands it runs. A relay that launchd starts has
// neither that PATH nor the shell's, so a Mac whose only codex is the app's reported every agent as unavailable.
const HOME = '/Users/customer';
const CURRENT = 'ChatGPT.app/Contents/Resources/codex-cli/bin';
const RENAMED_LATER = 'Codex.app/Contents/Resources/codex-cli/bin';
const EARLIER = 'Contents/Resources';

function appDirectory(files: string[], input: {platform?: NodeJS.Platform; path?: string; home?: string} = {}) {
  const find = Reflect.get(adapters, 'macCodexAppDirectory');
  assert.equal(typeof find, 'function', 'the relay must find the codex of the macOS app without its PATH');
  return find({HOME: input.home ?? HOME, PATH: input.path ?? '/usr/bin:/bin'}, {
    platform: input.platform ?? 'darwin', exists: (path: string) => files.includes(path)});
}

test('the codex of the macOS app is found in the current and in the earlier app', () => {
  assert.equal(appDirectory([`/Applications/${CURRENT}/codex`]), `/Applications/${CURRENT}`);
  assert.equal(appDirectory([`/Applications/${RENAMED_LATER}/codex`]), `/Applications/${RENAMED_LATER}`,
    'the current layout in an app that still has its earlier name');
  for (const app of ['ChatGPT.app', 'Codex.app']) {
    assert.equal(appDirectory([`/Applications/${app}/${EARLIER}/codex`]), `/Applications/${app}/${EARLIER}`, app);
  }
  assert.equal(appDirectory([`${HOME}/Applications/${CURRENT}/codex`]), `${HOME}/Applications/${CURRENT}`,
    'an app installed for one person');
});

test('the current app wins over an older copy left beside it', () => {
  assert.equal(appDirectory([`/Applications/Codex.app/${EARLIER}/codex`, `/Applications/${CURRENT}/codex`]),
    `/Applications/${CURRENT}`);
  assert.equal(appDirectory([`/Applications/ChatGPT.app/${EARLIER}/codex`, `/Applications/${RENAMED_LATER}/codex`]),
    `/Applications/${RENAMED_LATER}`);
  assert.equal(appDirectory([`/Applications/Codex.app/${EARLIER}/codex`, `${HOME}/Applications/${CURRENT}/codex`]),
    `${HOME}/Applications/${CURRENT}`, 'an older copy for everyone beside the current app of one person');
});

test('no app folder is named without the app, on another system or for a relative home folder', () => {
  assert.equal(appDirectory([]), null);
  for (const platform of ['linux', 'win32'] as const) {
    assert.equal(appDirectory([`/Applications/${CURRENT}/codex`], {platform}), null, platform);
  }
  assert.equal(appDirectory([`relative/Applications/${CURRENT}/codex`], {home: 'relative'}), null);
});

test('a codex the person has on PATH stays the one that runs', () => {
  assert.equal(appDirectory(['/opt/homebrew/bin/codex', `/Applications/${CURRENT}/codex`],
    {path: '/usr/bin:/opt/homebrew/bin'}), null);
});

test('the provider environment adds the app folder after every PATH entry', {skip: process.platform !== 'darwin'}, async t => {
  const home = await mkdtemp(join(tmpdir(), 'dharma-mac-codex-app-'));
  t.after(() => rm(home, {recursive: true, force: true}));
  const app = join(home, 'Applications', CURRENT), bin = join(home, 'bin');
  await mkdir(app, {recursive: true});
  await mkdir(bin);
  await writeFile(join(app, 'codex'), '#!/bin/sh\necho codex-cli 9.9.9\n');
  await chmod(join(app, 'codex'), 0o755);
  const source = {HOME: home, PATH: bin};
  assert.deepEqual(adapters.providerProcessEnvironment(source).PATH?.split(delimiter), [bin, join(home, '.local', 'bin'), app]);
  assert.equal(await adapters.executableVersion('codex', source), 'codex-cli 9.9.9');
  await writeFile(join(home, 'own'), '#!/bin/sh\necho codex-cli 1.0.0\n');
  await chmod(join(home, 'own'), 0o755);
  await symlink(join(home, 'own'), join(bin, 'codex'));
  assert.deepEqual(adapters.providerProcessEnvironment(source).PATH?.split(delimiter), [bin, join(home, '.local', 'bin')]);
});
