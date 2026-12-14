import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { codexAdapter, readSessionTurns, sessionWorkspaceQualified, type SourceRecord } from './index.js';

const TURN_A = '11111111-1111-4111-8111-111111111111';
const TURN_B = '22222222-2222-4222-8222-222222222222';
const at = (second: number) => new Date(Date.UTC(2026, 11, 13, 9, 0, second)).toISOString();
const jsonl = (records: unknown[]) => records.map((record) => JSON.stringify(record)).join('\n') + '\n';

async function roots(t: { after: (fn: () => Promise<void>) => void }) {
  const root = await mkdtemp(join(tmpdir(), 'dharma-workspace-attribution-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const workspace = join(root, 'registered');
  const other = join(root, 'other-repository');
  const sessions = join(root, 'sessions');
  await Promise.all([mkdir(workspace), mkdir(other), mkdir(sessions)]);
  return { workspace, other, sessions };
}

// A session that starts in the registered repository and continues in another one. The other
// repository's items carry no cwd of their own; one of its commands runs with a nested cwd that
// names the registered repository.
function mixedSession(workspace: string, other: string) {
  return jsonl([
    { type: 'session_meta', timestamp: at(0), payload: { id: 'session-mixed', cwd: workspace } },
    { type: 'turn_context', timestamp: at(1), payload: { turn_id: TURN_A, cwd: workspace } },
    { type: 'response_item', timestamp: at(2), payload: { type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: 'IN-REPOSITORY-MARKER' }] } },
    { type: 'turn_context', timestamp: at(3), payload: { turn_id: TURN_B, cwd: other } },
    { type: 'response_item', timestamp: at(4), payload: { type: 'function_call_output', call_id: 'call_other',
      output: 'OTHER-REPOSITORY-MARKER' } },
    { type: 'event_msg', timestamp: at(5), payload: { type: 'exec_command_begin', call_id: 'call_nested',
      command: ['ls'], cwd: workspace } },
    { type: 'response_item', timestamp: at(6), payload: { type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: 'OTHER-AFTER-NESTED-CWD-MARKER' }] } },
  ]);
}

// A session wholly in another repository, whose only mention of the registered repository is a
// nested command cwd.
function otherSession(workspace: string, other: string) {
  return jsonl([
    { type: 'session_meta', timestamp: at(0), payload: { id: 'session-other', cwd: other } },
    { type: 'response_item', timestamp: at(1), payload: { type: 'message', role: 'user',
      content: [{ type: 'input_text', text: 'OTHER-PROMPT-MARKER' }] } },
    { type: 'event_msg', timestamp: at(2), payload: { type: 'exec_command_begin', call_id: 'call_nested',
      command: ['ls'], cwd: workspace } },
    { type: 'response_item', timestamp: at(3), payload: { type: 'function_call_output', call_id: 'call_nested',
      output: 'OTHER-OUTPUT-MARKER' } },
  ]);
}

const OTHER_MARKERS = ['OTHER-REPOSITORY-MARKER', 'OTHER-AFTER-NESTED-CWD-MARKER', 'OTHER-PROMPT-MARKER', 'OTHER-OUTPUT-MARKER'];
const text = (records: SourceRecord[]) => JSON.stringify(records.map((record) => record.native));

test('classic Codex discovery keeps another repository\'s cwd-less items out of the registered workspace', async (t) => {
  const { workspace, other, sessions } = await roots(t);
  await writeFile(join(sessions, 'mixed.jsonl'), mixedSession(workspace, other));
  const discovered = await codexAdapter.discover({ workspace, roots: [sessions] });
  const encoded = text(discovered.flatMap((session) => session.records));
  assert.ok(encoded.includes('IN-REPOSITORY-MARKER'));
  for (const marker of OTHER_MARKERS) assert.equal(encoded.includes(marker), false, `${marker} is not attributed`);
});

test('classic Codex discovery does not bind another repository\'s session through a nested command cwd', async (t) => {
  const { workspace, other, sessions } = await roots(t);
  await writeFile(join(sessions, 'other.jsonl'), otherSession(workspace, other));
  assert.deepEqual(await codexAdapter.discover({ workspace, roots: [sessions] }), []);
  assert.equal(await sessionWorkspaceQualified('codex', join(sessions, 'other.jsonl'), workspace), false);
});

test('segmented Codex reads keep another repository\'s cwd-less items out of the registered workspace', async (t) => {
  const { workspace, other, sessions } = await roots(t);
  const path = join(sessions, 'mixed.jsonl');
  await writeFile(path, mixedSession(workspace, other));
  const records: SourceRecord[] = [];
  for await (const turn of readSessionTurns({ provider: 'codex', path, workspace })) records.push(...turn.records);
  const encoded = text(records);
  assert.ok(encoded.includes('IN-REPOSITORY-MARKER'));
  for (const marker of OTHER_MARKERS) assert.equal(encoded.includes(marker), false, `${marker} is not attributed`);
});
