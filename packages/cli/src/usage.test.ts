import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { run } from './index.js';
import { CLI_USAGE } from './usage.js';

test('help preserves named-session, signing and transport recovery command surfaces together', async () => {
  const help = await run(['--help']);
  assert.equal(help, CLI_USAGE);
  for (const command of ['tasks intent-setup', 'sessions start', 'sessions status', 'sessions work', 'sessions stop', 'sessions audit',
    'demo signing-client-proof', 'demo signing-owner-proof', 'demo transport-connect', 'repositories source-resolve',
    'relay sandbox status']) {
    assert.ok(CLI_USAGE.includes(command), `Missing command: ${command}`);
  }
});

test('help lists handoffs dispatch and says repository questions need another device', () => {
  assert.ok(CLI_USAGE.includes('|handoffs dispatch|'));
  const note = CLI_USAGE.split('\n\n').find(section => section.startsWith('Asking another agent:'));
  assert.ok(note);
  assert.match(note, /repositories ask reaches only an endpoint on another device/);
  assert.match(note, /role-discover --workspace-id <workspace> without --category/);
  assert.match(note, /same device, use handoffs dispatch --confirm --body-file <handoff\.json>/);
  assert.match(note, /Without such a task, use tasks dispatch --confirm --body-file <task\.json>/);
});

test('shipped CLI instructions describe the bounded exact-work audit', async () => {
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8');
  assert.match(readme, /sessions audit --name NAME --workspace-id WORKSPACE_UUID --work-id WORK_UUID/);
  assert.match(readme, /does not export raw/);
});

test('source resolution dispatch rejects duplicate flags, extra positionals and valued switches before device access', async () => {
  for (const args of [
    ['repositories', 'source-resolve', 'extra'],
    ['repositories', 'source-resolve', '--prepare', '--prepare'],
    ['repositories', 'source-resolve', '--workspace-id', 'fixture', '--prepare=true'],
    ['repositories', 'source-resolve', '--workspace-id', 'fixture', '--unknown'],
  ]) await assert.rejects(run(args), /repository_source_resolution_option_invalid/);
});

test('runtime release identity matches the installed CLI package', async () => {
  const metadata = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(await run(['--version']), { version: metadata.version });
});
