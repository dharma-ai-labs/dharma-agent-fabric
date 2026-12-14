import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { claudeAdapter, codexAdapter, readSessionTurns, sessionWorkspaceQualified, type SourceRecord } from './index.js';

const TURN_A = '11111111-1111-4111-8111-111111111111';
const TURN_B = '22222222-2222-4222-8222-222222222222';
const TURN_C = '33333333-3333-4333-8333-333333333333';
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

// Codex writes a turn's start event and prompt before that turn's context.
function realOrderRecords(workspace: string, other: string) {
  const turn = (id: string, cwd: string, name: string, second: number) => [
    { type: 'event_msg', timestamp: at(second), payload: { type: 'task_started', turn_id: id } },
    { type: 'response_item', timestamp: at(second), payload: { type: 'message', role: 'user',
      content: [{ type: 'input_text', text: `${name}-PROMPT-MARKER` }] } },
    { type: 'turn_context', timestamp: at(second + 1), payload: { turn_id: id, cwd } },
    { type: 'response_item', timestamp: at(second + 2), payload: { type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: `${name}-REPLY-MARKER` }] } },
  ];
  return [
    { type: 'session_meta', timestamp: at(0), payload: { id: 'session-real-order', cwd: workspace } },
    ...turn(TURN_A, workspace, 'A', 1), ...turn(TURN_B, other, 'B', 5), ...turn(TURN_C, workspace, 'C', 9),
  ];
}

function assertRealOrder(encoded: string) {
  for (const marker of ['A-PROMPT-MARKER', 'A-REPLY-MARKER', 'C-PROMPT-MARKER', 'C-REPLY-MARKER']) {
    assert.ok(encoded.includes(marker), `${marker} is attributed`);
  }
  for (const marker of ['B-PROMPT-MARKER', 'B-REPLY-MARKER']) assert.equal(encoded.includes(marker), false, `${marker} is not attributed`);
}

test('a Codex turn\'s opening records follow that turn\'s own context, in both paths', async (t) => {
  const { workspace, other, sessions } = await roots(t);
  const path = join(sessions, 'real-order.jsonl');
  await writeFile(path, jsonl(realOrderRecords(workspace, other)));
  const discovered = await codexAdapter.discover({ workspace, roots: [sessions] });
  assertRealOrder(text(discovered.flatMap((session) => session.records)));
  const records: SourceRecord[] = [];
  for await (const turn of readSessionTurns({ provider: 'codex', path, workspace })) records.push(...turn.records);
  assertRealOrder(text(records));
});

test('a segmented Codex read resumed inside a file starts from the context before its offset', async (t) => {
  const { workspace, other, sessions } = await roots(t);
  const path = join(sessions, 'resumed.jsonl');
  const lines = realOrderRecords(workspace, other).map((record) => `${JSON.stringify(record)}\n`);
  await writeFile(path, lines.join(''));
  const offsetOf = (marker: string) => Buffer.byteLength(lines.slice(0, lines.findIndex((line) => line.includes(marker))).join(''));
  const resumedAt = async (marker: string, turnStart: string, turnId: string) => {
    const records: SourceRecord[] = [];
    for await (const turn of readSessionTurns({ provider: 'codex', path, workspace, startOffset: offsetOf(marker),
      resume: { partStartOffset: offsetOf(turnStart), turnId } })) records.push(...turn.records);
    return text(records);
  };
  const insideOther = await resumedAt('B-REPLY-MARKER', 'B-PROMPT-MARKER', TURN_B);
  assert.equal(insideOther.includes('B-REPLY-MARKER'), false, 'the rest of another repository\'s turn is not attributed');
  assert.ok(insideOther.includes('C-REPLY-MARKER'));
  const insideRegistered = await resumedAt('A-REPLY-MARKER', 'A-PROMPT-MARKER', TURN_A);
  assert.ok(insideRegistered.includes('A-REPLY-MARKER'), 'the rest of a registered turn is kept');
});

test('classic discovery does not carry the head window\'s context into the tail window', async (t) => {
  const { workspace, other, sessions } = await roots(t);
  const filler = (turnId: string, count: number, second: number) => Array.from({ length: count }, (_, index) => index % 5 === 0
    ? { type: 'event_msg', timestamp: at(second), payload: { type: 'item_completed', turn_id: turnId } }
    : { type: 'response_item', timestamp: at(second), payload: { type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: 'f'.repeat(1_000) }] } });
  await writeFile(join(sessions, 'windowed.jsonl'), jsonl([
    { type: 'session_meta', timestamp: at(0), payload: { id: 'session-windowed', cwd: workspace } },
    { type: 'event_msg', timestamp: at(1), payload: { type: 'task_started', turn_id: TURN_A } },
    { type: 'turn_context', timestamp: at(1), payload: { turn_id: TURN_A, cwd: workspace } },
    { type: 'response_item', timestamp: at(2), payload: { type: 'message', role: 'user',
      content: [{ type: 'input_text', text: 'HEAD-IN-REPOSITORY-MARKER' }] } },
    ...filler(TURN_A, 40, 3),
    { type: 'event_msg', timestamp: at(10), payload: { type: 'task_started', turn_id: TURN_B } },
    { type: 'turn_context', timestamp: at(10), payload: { turn_id: TURN_B, cwd: other } },
    ...filler(TURN_B, 40, 11),
    { type: 'response_item', timestamp: at(20), payload: { type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: 'TAIL-OTHER-MARKER' }] } },
  ]));
  const discovered = await codexAdapter.discover({ workspace, roots: [sessions], maximumBytesPerSession: 65_536 });
  const encoded = text(discovered.flatMap((session) => session.records));
  assert.ok(encoded.includes('HEAD-IN-REPOSITORY-MARKER'));
  assert.equal(encoded.includes('TAIL-OTHER-MARKER'), false);
});

test('Claude records follow their own cwd, and cwd-less records after another repository are not attributed', async (t) => {
  const { workspace, other, sessions } = await roots(t);
  await writeFile(join(sessions, 'claude-mixed.jsonl'), jsonl([
    { type: 'user', cwd: workspace, timestamp: at(0), message: { role: 'user', content: 'CLAUDE-IN-REPOSITORY-MARKER' } },
    { type: 'assistant', cwd: other, timestamp: at(1), message: { role: 'assistant',
      content: [{ type: 'text', text: 'CLAUDE-OTHER-REPOSITORY-MARKER' }] } },
    { type: 'summary', summary: 'CLAUDE-AFTER-OTHER-MARKER' },
  ]));
  await writeFile(join(sessions, 'claude-other.jsonl'), jsonl([
    { type: 'assistant', cwd: other, timestamp: at(0), message: { role: 'assistant', content: [
      { type: 'tool_use', id: 'toolu_nested', name: 'Bash', input: { command: 'ls', cwd: workspace } }] } },
  ]));
  const discovered = await claudeAdapter.discover({ workspace, roots: [sessions] });
  assert.equal(discovered.length, 1, 'only the session that was in the registered repository is found');
  const encoded = text(discovered[0]!.records);
  assert.ok(encoded.includes('CLAUDE-IN-REPOSITORY-MARKER'));
  for (const marker of ['CLAUDE-OTHER-REPOSITORY-MARKER', 'CLAUDE-AFTER-OTHER-MARKER']) {
    assert.equal(encoded.includes(marker), false, `${marker} is not attributed`);
  }
});
