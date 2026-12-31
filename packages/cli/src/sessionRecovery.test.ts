import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { openWindowsThread } from './sessionRecovery.js';

type Run = (command: string, args: string[], options: object) => { status: number | null; error?: Error };
// The recovery tests replace the launcher, so only this file checks what it really starts.
const open: (id: string, run: Run, platform: NodeJS.Platform) => boolean = openWindowsThread;

function recorder(result: ReturnType<Run> = { status: 0 }) {
  const calls: Parameters<Run>[] = [];
  return { calls, run: (...call: Parameters<Run>) => { calls.push(call); return result; } };
}

test('the launcher opens exactly the given Codex thread, without a shell or a visible window', () => {
  const id = randomUUID();
  const { calls, run } = recorder();
  assert.equal(open(id, run, 'win32'), true);
  assert.deepEqual(calls, [['C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe',
    ['-NoProfile', '-NonInteractive', '-Command', `Start-Process -ErrorAction Stop -FilePath 'codex://threads/${id}'`],
    { windowsHide: true, shell: false, timeout: 10_000, stdio: 'ignore' }]]);
});

test('the launcher starts nothing for a value that is not a thread ID or on another system', () => {
  const id = randomUUID();
  const { calls, run } = recorder();
  for (const value of ['', `${id}'; calc; '`, `${id}\n`, `${id}/..`, ` ${id}`, id.toUpperCase().replace(/^./, 'A')]) {
    assert.equal(open(value, run, 'win32'), false, JSON.stringify(value));
  }
  for (const platform of ['linux', 'darwin'] as const) assert.equal(open(id, run, platform), false);
  assert.deepEqual(calls, []);
});

test('the launcher reports a failed start', () => {
  for (const result of [{ status: 1 }, { status: null }, { status: 0, error: new Error('synthetic timeout') }]) {
    assert.equal(open(randomUUID(), recorder(result).run, 'win32'), false);
  }
});
