import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { run } from './index.js';

const NAME = 'NoDefaultCurrentDirectoryInExePath';

test('the CLI starts a program by name only from PATH', async t => {
  const previous = process.env[NAME];
  t.after(() => { if (previous === undefined) delete process.env[NAME]; else process.env[NAME] = previous; });
  delete process.env[NAME];
  await run(['hook', 'claude', 'session-start', '--dry-run']);
  if (process.platform !== 'win32') {
    assert.equal(process.env[NAME], undefined, 'other platforms are unchanged');
    return;
  }
  const folder = await mkdtemp(join(tmpdir(), 'dharma-program-search-'));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
  await copyFile(join(system, 'whoami.exe'), join(folder, 'dharma-synthetic-program.exe'));
  const start = (command: string) => spawnSync(command, [], { cwd: folder, windowsHide: true,
    env: { PATH: system, SystemRoot: process.env.SystemRoot } });
  assert.equal(start('whoami').status, 0, 'a program on PATH still starts');
  assert.equal((start('dharma-synthetic-program').error as NodeJS.ErrnoException | undefined)?.code, 'ENOENT',
    'a program that is only in the working directory does not start');
});
