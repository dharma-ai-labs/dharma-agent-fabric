import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, realpath, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  listProviderSessionFiles,
  providerSessionId,
  readSessionTurns,
  sessionWorkspaceQualified,
  type SessionTurn,
} from './index.js';

async function fixtureWorkspace(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const workspace = join(root, 'repo');
  await mkdir(workspace);
  return { root, workspace: await realpath(workspace) };
}

const at = (minute: number, second = 0) => new Date(Date.UTC(2026, 10, 18, 10, minute, second)).toISOString();

// One Claude turn: a typed prompt, an assistant tool call, its tool result, and a reply.
function claudeTurn(cwd: string, turn: number, outputBytes = 64) {
  return [
    { type: 'user', cwd, timestamp: at(turn, 0), message: { role: 'user', content: `task ${turn}` } },
    { type: 'assistant', cwd, timestamp: at(turn, 1), message: { role: 'assistant', content: [
      { type: 'tool_use', id: `toolu_${turn}`, name: 'Read', input: { file_path: 'README.md' } },
    ] } },
    { type: 'user', cwd, timestamp: at(turn, 2), message: { role: 'user', content: [
      { type: 'tool_result', tool_use_id: `toolu_${turn}`, content: 'x'.repeat(outputBytes) },
    ] } },
    { type: 'user', cwd, timestamp: at(turn, 3), isMeta: true, message: { role: 'user', content: 'caveat' } },
    { type: 'assistant', cwd, timestamp: at(turn, 4), message: { role: 'assistant', content: [{ type: 'text', text: `done ${turn}` }] } },
  ];
}

const jsonl = (records: unknown[]) => records.map((record) => JSON.stringify(record)).join('\n') + '\n';

async function collect(iterator: AsyncIterable<SessionTurn>) {
  const turns: SessionTurn[] = [];
  for await (const turn of iterator) turns.push(turn);
  return turns;
}

test('a Claude session larger than the 8 MiB discovery window is read in full as consecutive turns', async () => {
  const { root, workspace } = await fixtureWorkspace('dharma-turns-long-');
  const path = join(root, 'session.jsonl');
  const records = Array.from({ length: 40 }, (_, turn) => claudeTurn(workspace, turn, 240_000)).flat();
  await writeFile(path, jsonl(records));
  assert.ok((await stat(path)).size > 9 * 1024 * 1024);

  const turns = await collect(readSessionTurns({ provider: 'claude', path, workspace }));
  assert.equal(turns.length, 40);
  assert.deepEqual(turns.map((turn) => turn.records.length), Array(40).fill(5));
  assert.ok(turns.every((turn) => turn.coverage === 'observed'));
  assert.ok(turns.every((turn) => turn.records.every((record) => record.coverage === 'observed')));
  assert.deepEqual(turns[0]!.records.map((record) => record.kind), ['user_message', 'tool_call', 'tool_result', 'user_message', 'agent_message']);
  assert.equal(turns[0]!.startOffset, 0);
  for (let index = 1; index < turns.length; index += 1) {
    assert.equal(turns[index]!.startOffset, turns[index - 1]!.endOffset, 'turns are contiguous byte ranges');
  }
  assert.equal(turns.at(-1)!.endOffset, (await stat(path)).size);
  assert.equal(turns.at(-1)!.atEndOfFile, true);
  assert.ok(turns.slice(0, -1).every((turn) => turn.atEndOfFile === false));
});

test('reading resumes at a byte offset and never consumes a line that is still being written', async () => {
  const { root, workspace } = await fixtureWorkspace('dharma-turns-resume-');
  const path = join(root, 'session.jsonl');
  await writeFile(path, jsonl([...claudeTurn(workspace, 0), ...claudeTurn(workspace, 1)]));
  const complete = await collect(readSessionTurns({ provider: 'claude', path, workspace }));
  assert.equal(complete.length, 2);
  const partialLine = JSON.stringify(claudeTurn(workspace, 2)[0]).slice(0, 40);
  await appendFile(path, partialLine);

  const before = await collect(readSessionTurns({ provider: 'claude', path, workspace }));
  assert.equal(before.length, 2);
  assert.equal(before.at(-1)!.endOffset, complete.at(-1)!.endOffset);

  const resumed = await collect(readSessionTurns({ provider: 'claude', path, workspace, startOffset: complete[0]!.endOffset }));
  assert.equal(resumed.length, 1);
  assert.equal(resumed[0]!.startOffset, complete[0]!.endOffset);
  assert.deepEqual(resumed[0]!.records.map((record) => record.timestamp), complete[1]!.records.map((record) => record.timestamp));
});

test('records outside the workspace, oversized lines and malformed lines make only their own turn partial', async () => {
  const { root, workspace } = await fixtureWorkspace('dharma-turns-partial-');
  const outside = join(root, 'other');
  const path = join(root, 'session.jsonl');
  const second = claudeTurn(workspace, 1);
  second[2] = { ...second[2]!, cwd: outside };
  const third = claudeTurn(workspace, 2, 300_000);
  await writeFile(path, [
    jsonl(claudeTurn(workspace, 0)),
    jsonl(second),
    jsonl(third),
    `${jsonl(claudeTurn(workspace, 3))}{not json\n`,
    jsonl(claudeTurn(workspace, 4)),
  ].join(''));

  const turns = await collect(readSessionTurns({ provider: 'claude', path, workspace, maximumRecordBytes: 262_144 }));
  assert.deepEqual(turns.map((turn) => turn.coverage), ['observed', 'partial', 'partial', 'partial', 'observed']);
  assert.equal(turns[1]!.records.length, 4, 'the out-of-workspace record is excluded');
  assert.equal(turns[2]!.records.length, 4, 'the oversized record is excluded');
  assert.equal(turns[3]!.records.length, 5, 'the malformed line is excluded');
});

test('Codex sessions split at turn identifiers and carry their prefix into the first turn', async () => {
  const { root, workspace } = await fixtureWorkspace('dharma-turns-codex-');
  const path = join(root, 'rollout.jsonl');
  const turnA = '019fcaab-6c8e-7432-bfb7-fc63efa3d728';
  const turnB = '019fcaac-6c8e-7432-bfb7-fc63efa3d729';
  await writeFile(path, jsonl([
    { type: 'session_meta', payload: { cwd: workspace }, timestamp: at(0) },
    { type: 'turn_context', payload: { turn_id: turnA, cwd: workspace }, timestamp: at(0, 1) },
    { type: 'event_msg', payload: { type: 'user_message', message: 'first' }, timestamp: at(0, 2) },
    { type: 'turn_context', payload: { turn_id: turnB, cwd: workspace }, timestamp: at(1) },
    { type: 'event_msg', payload: { type: 'user_message', message: 'second' }, timestamp: at(1, 1) },
    { type: 'event_msg', payload: { type: 'agent_message', message: 'reply' }, timestamp: at(1, 2) },
  ]));
  const turns = await collect(readSessionTurns({ provider: 'codex', path, workspace }));
  assert.deepEqual(turns.map((turn) => turn.records.length), [3, 3]);
  assert.ok(turns.every((turn) => turn.coverage === 'observed'));
});

test('one turn is never held in memory past the turn byte limit, even without turn identifiers', async () => {
  const { root, workspace } = await fixtureWorkspace('dharma-turns-bounded-');
  const path = join(root, 'rollout.jsonl');
  // An older Codex rollout without turn_id is one turn for the whole file.
  const records = Array.from({ length: 40 }, (_, index) => ({ type: 'response_item', timestamp: at(0, index),
    payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: `${index}:${'x'.repeat(10_240)}` }] } }));
  await writeFile(path, jsonl([{ type: 'session_meta', payload: { cwd: workspace }, timestamp: at(0) }, ...records]));
  const maximumTurnBytes = 65_536;
  const options = { provider: 'codex' as const, path, workspace, maximumRecordBytes: 16_384, maximumTurnBytes };
  const turns = await collect(readSessionTurns(options));
  assert.ok(turns.length > 1, 'the oversized turn is yielded in parts');
  for (const turn of turns) assert.ok(turn.endOffset - turn.startOffset <= maximumTurnBytes);
  for (let index = 1; index < turns.length; index += 1) assert.equal(turns[index]!.startOffset, turns[index - 1]!.endOffset);
  assert.equal(turns.reduce((total, turn) => total + turn.records.length, 0), 41, 'no record is lost at a part boundary');
  assert.equal(turns.at(-1)!.endOffset, (await stat(path)).size);
  assert.deepEqual(turns.map((turn) => turn.atEndOfFile), turns.map((_, index) => index === turns.length - 1));
});

test('Codex records after a turn context outside the workspace are left out until the workspace returns', async () => {
  const { root, workspace } = await fixtureWorkspace('dharma-turns-codex-cwd-');
  const path = join(root, 'rollout.jsonl');
  const elsewhere = join(root, 'other-repository');
  const turnA = '019fcaab-6c8e-7432-bfb7-fc63efa3d728';
  const turnB = '019fcaac-6c8e-7432-bfb7-fc63efa3d729';
  const turnC = '019fcaad-6c8e-7432-bfb7-fc63efa3d72a';
  await writeFile(path, jsonl([
    { type: 'session_meta', payload: { cwd: workspace }, timestamp: at(0) },
    { type: 'turn_context', payload: { turn_id: turnA, cwd: workspace }, timestamp: at(0, 1) },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: 'inside first' }, timestamp: at(0, 2) },
    // `codex resume` from another repository: this turn's items carry no cwd of their own.
    { type: 'turn_context', payload: { turn_id: turnB, cwd: elsewhere }, timestamp: at(1) },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: 'OTHER-REPOSITORY-MARKER' }, timestamp: at(1, 1) },
    { type: 'response_item', payload: { type: 'function_call_output', output: 'OTHER-REPOSITORY-MARKER' }, timestamp: at(1, 2) },
    { type: 'turn_context', payload: { turn_id: turnC, cwd: workspace }, timestamp: at(2) },
    { type: 'response_item', payload: { type: 'message', role: 'user', content: 'inside again' }, timestamp: at(2, 1) },
  ]));
  const turns = await collect(readSessionTurns({ provider: 'codex', path, workspace }));
  assert.ok(!JSON.stringify(turns.map((turn) => turn.records.map((record) => record.native))).includes('OTHER-REPOSITORY-MARKER'));
  assert.ok(turns.some((turn) => turn.coverage === 'partial'), 'the left-out turn is marked partial');
  assert.ok(JSON.stringify(turns.at(-1)!.records.map((record) => record.native)).includes('inside again'),
    'records after the workspace returns are kept');
});

test('session files are listed newest first and qualified by their first recorded working directory', async () => {
  const { root, workspace } = await fixtureWorkspace('dharma-turns-list-');
  const projects = join(root, 'projects', 'slug');
  await mkdir(projects, { recursive: true });
  const inside = join(projects, 'inside.jsonl');
  const outside = join(projects, 'outside.jsonl');
  await writeFile(inside, jsonl([{ type: 'summary', summary: 'x' }, ...claudeTurn(workspace, 0)]));
  await writeFile(outside, jsonl(claudeTurn(join(root, 'elsewhere'), 0)));
  const files = await listProviderSessionFiles('claude', [join(root, 'projects')]);
  assert.deepEqual(files.map((file) => file.path).sort(), [inside, outside].sort());
  assert.equal(await sessionWorkspaceQualified('claude', inside, workspace), true);
  assert.equal(await sessionWorkspaceQualified('claude', outside, workspace), false);
  assert.match(providerSessionId('claude', inside), /^claude-[a-f0-9]{24}$/);
  assert.equal(providerSessionId('claude', inside), providerSessionId('claude', inside));
});

// A provider home can hold tens of thousands of transcripts. With an allowlist the relay must
// skip the others before reading their file details, or one capture tick spends its whole budget
// listing files it will never capture.
test('session files can be filtered by path before they are read', async () => {
  const { root, workspace } = await fixtureWorkspace('dharma-turns-include-');
  const projects = join(root, 'projects', 'slug');
  await mkdir(projects, { recursive: true });
  const wanted = join(projects, 'wanted.jsonl');
  const other = join(projects, 'other.jsonl');
  await writeFile(wanted, jsonl(claudeTurn(workspace, 0)));
  await writeFile(other, jsonl(claudeTurn(workspace, 0)));
  const seen: string[] = [];
  const files = await listProviderSessionFiles('claude', [join(root, 'projects')], {
    include: (path) => { seen.push(path); return path === wanted; },
  });
  assert.deepEqual(files.map((file) => file.path), [wanted]);
  assert.deepEqual(seen.sort(), [other, wanted].sort());
});

test('a read resumed inside a turn yields the parts and turns of a read from the start', async () => {
  const { root, workspace } = await fixtureWorkspace('dharma-turns-resume-');
  const path = join(root, 'session.jsonl');
  // A long Claude turn of tool exchanges, split into parts by the turn limit, between short turns.
  const long = [{ type: 'user', cwd: workspace, timestamp: at(1), message: { role: 'user', content: 'long task' } }];
  for (let tool = 0; tool < 60; tool += 1) {
    long.push(
      { type: 'assistant', cwd: workspace, timestamp: at(1, 1), message: { role: 'assistant', content: [
        { type: 'tool_use', id: `toolu_long_${tool}`, name: 'Read', input: { file_path: `src/${tool}.ts` } },
      ] } } as never,
      { type: 'user', cwd: workspace, timestamp: at(1, 2), message: { role: 'user', content: [
        { type: 'tool_result', tool_use_id: `toolu_long_${tool}`, content: 'y'.repeat(1_000 + (tool % 7) * 500) },
      ] } } as never,
    );
  }
  await writeFile(path, jsonl([...claudeTurn(workspace, 0), ...long, ...claudeTurn(workspace, 2), ...claudeTurn(workspace, 3)]));
  const options = { provider: 'claude' as const, path, workspace, maximumRecordBytes: 4_096, maximumTurnBytes: 16_384 };
  const whole = await collect(readSessionTurns(options));
  assert.ok(whole.filter((turn) => turn.continues).length >= 4, 'the long turn is read in several parts');
  const shape = (turns: SessionTurn[]) => turns.map((turn) => ({
    startOffset: turn.startOffset, endOffset: turn.endOffset, continues: turn.continues,
    lines: turn.records.map((record) => record.line),
  }));
  let resumed = 0;
  for (const [index, part] of whole.entries()) {
    // Every record boundary inside a part of the long turn, as a segment can end there.
    const inside = whole[index - 1]?.continues || part.continues;
    if (!inside) continue;
    for (const record of part.records.slice(1)) {
      const turns = await collect(readSessionTurns({
        ...options, startOffset: record.line, resume: { partStartOffset: part.partStartOffset, turnId: part.turnId },
      }));
      const expected = shape(whole.slice(index));
      expected[0] = { ...expected[0]!, startOffset: record.line, lines: expected[0]!.lines.filter((line) => line >= record.line) };
      assert.deepEqual(shape(turns), expected, `resumed at ${record.line}`);
      resumed += 1;
    }
  }
  assert.ok(resumed > 50, `only ${resumed} resume points`);
});
