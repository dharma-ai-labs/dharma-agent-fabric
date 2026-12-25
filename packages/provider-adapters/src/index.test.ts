import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, rmdir, stat, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import test from 'node:test';
import {
  agyCapability,
  agyAdapter,
  claudeAdapter,
  codexAdapter,
  defaultProcessRunner,
  executableVersion,
  executeProviderTask,
  hasClaudeRequiredSkillReads,
  hermesCapability,
  hermesAdapter,
  parseHermesSessionExport,
  providerFailureCategory,
  providerTaskReadiness,
  providerCapabilityWithoutExecutable,
  providerExecutionRecords,
  providerProcessEnvironment,
} from './index.js';

test('provider failure categories are bounded and never return raw diagnostics', () => {
  const failure = (stdout: string, stderr = '', exitCode = 1, timedOut = false) =>
    providerFailureCategory({ provider: 'codex', exitCode, timedOut, stdout, stderr });
  assert.equal(failure('{"type":"error","message":"Usage limit reached for private-account@example.test"}\n'), 'quota');
  assert.equal(failure('{"type":"turn.failed","error":{"message":"Authentication required"}}\n'), 'authentication');
  assert.equal(failure('{"type":"error","message":"Model not found"}\n'), 'model_unavailable');
  assert.equal(failure('', 'Connection refused'), 'transport');
  assert.equal(failure('{"type":"item.completed","item":{"text":"Usage limit reached"}}\n'), 'unknown');
  assert.equal(failure('', '', 1, true), 'timeout');
  assert.equal(failure('', '', 1), 'unknown');
  assert.equal(failure('{"type":"error","message":"Usage limit reached"}\n', '', 0), null);
});

test('failed provider execution returns only a diagnostic category alongside private output', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dharma-provider-failure-'));
  const result = await executeProviderTask({
    provider: 'codex', workspace, instructions: 'Read the repository.', timeoutSeconds: 30,
    allowedCommandArgv: [], allowWrites: false,
    runner: async () => ({ exitCode: 1, signal: null, timedOut: false,
      stdout: Buffer.from('{"type":"error","message":"Usage limit reached for private-account@example.test"}\n'),
      stderr: Buffer.alloc(0) }),
  });
  assert.equal(result.failureCategory, 'quota');
  assert.equal(JSON.stringify(result.failureCategory).includes('private-account'), false);
});

test('provider task readiness distinguishes installation from authenticated execution', async () => {
  const environment = { HOME: '/home/customer', PATH: '/usr/bin:/bin' };
  const authenticatedClaude = await providerTaskReadiness('claude', 'claude', environment, (_command, argv, options) => {
    assert.equal(options.windowsHide, true);
    assert.deepEqual(argv, ['auth', 'status']);
    return { status: 0, stdout: JSON.stringify({ loggedIn: true }), stderr: '' };
  });
  const unauthenticatedClaude = await providerTaskReadiness('claude', 'claude', environment, () => ({
    status: 1,
    stdout: JSON.stringify({ loggedIn: false, authMethod: 'none' }),
    stderr: '',
  }));
  const authenticatedCodex = await providerTaskReadiness('codex', 'codex', environment, (_command, argv) => {
    assert.deepEqual(argv, ['login', 'status']);
    return { status: 0, stdout: 'Logged in using ChatGPT\n', stderr: '' };
  });
  const ambiguousCodex = await providerTaskReadiness('codex', 'codex', environment, () => ({
    status: 0,
    stdout: 'Account status unavailable\n',
    stderr: '',
  }));

  assert.equal(authenticatedClaude, 'available');
  assert.equal(unauthenticatedClaude, 'partial');
  assert.equal(authenticatedCodex, 'available');
  assert.equal(ambiguousCodex, 'partial');
});

test('provider discovery finds supported per-user CLI installations outside the parent PATH', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dharma-provider-local-bin-'));
  const localBin = join(home, '.local', 'bin');
  let observedPath = '';
  const version = await executableVersion(
    'agy',
    { HOME: home, PATH: '/usr/bin:/bin' },
    (executable, argv, options) => {
      assert.equal(executable, 'agy');
      assert.deepEqual(argv, ['--version']);
      assert.equal(options.windowsHide, true);
      observedPath = String(options.env.PATH || '');
      return { status: 0, stdout: '1.1.15\n', stderr: '' };
    },
  );
  assert.equal(version, '1.1.15');
  assert.equal(observedPath, ['/usr/bin:/bin', localBin].join(delimiter));
});

test('Agy 1.1.13 capabilities fail closed for signed effects and host lifecycle claims', () => {
  assert.deepEqual(agyCapability('1.1.13'), {
    provider: 'agy',
    version: '1.1.13',
    evidence: 'partial',
    configuredAssets: 'partial',
    taskExecution: 'partial',
    sessionContinuation: 'partial',
    skillInstall: 'partial',
    activation: 'unavailable',
    skillRollback: 'unavailable',
    usageEvidence: 'unavailable',
  });
  assert.deepEqual(agyCapability(null), {
    provider: 'agy',
    version: null,
    evidence: 'unavailable',
    configuredAssets: 'unavailable',
    taskExecution: 'unavailable',
    sessionContinuation: 'unavailable',
    skillInstall: 'unavailable',
    activation: 'unavailable',
    skillRollback: 'unavailable',
    usageEvidence: 'unavailable',
  });
});

// The platform marks an endpoint offline only when evidence and task execution are both unavailable. A Linux host with no
// claude executable reported evidence 'available', so its claude endpoint was registered active.
test('Codex and Claude with no executable report nothing available, like Agy and Hermes', () => {
  for (const provider of ['codex', 'claude'] as const) {
    assert.deepEqual(providerCapabilityWithoutExecutable(provider), {
      provider,
      version: null,
      evidence: 'unavailable',
      configuredAssets: 'unavailable',
      taskExecution: 'unavailable',
      sessionContinuation: 'unavailable',
      skillInstall: 'unavailable',
      activation: 'unavailable',
      skillRollback: 'unavailable',
      usageEvidence: 'unavailable',
    });
  }
  assert.deepEqual(providerCapabilityWithoutExecutable('agy'), agyCapability(null));
  assert.deepEqual(providerCapabilityWithoutExecutable('hermes'), hermesCapability(null));
});

test('Agy 1.1.15 advertises content-attested activation and transactional rollback support', () => {
  assert.deepEqual(agyCapability('1.1.15'), {
    provider: 'agy',
    version: '1.1.15',
    evidence: 'partial',
    configuredAssets: 'partial',
    taskExecution: 'partial',
    sessionContinuation: 'partial',
    skillInstall: 'partial',
    activation: 'next_session',
    skillRollback: 'available',
    usageEvidence: 'unavailable',
  });
});

test('Hermes capabilities distinguish an installed host from an unavailable host', () => {
  assert.deepEqual(hermesCapability('0.20.4'), {
    provider: 'hermes', version: '0.20.4', evidence: 'available', configuredAssets: 'partial',
    taskExecution: 'partial', sessionContinuation: 'unavailable', skillInstall: 'available',
    activation: 'next_session', skillRollback: 'available', usageEvidence: 'partial',
  });
  assert.equal(hermesCapability(null).taskExecution, 'unavailable');
  assert.equal(hermesCapability(null).skillInstall, 'unavailable');
});

test('provider subprocess environment excludes cloud and model credentials', () => {
  const env = providerProcessEnvironment({
    PATH: '/usr/bin', HOME: '/home/customer', CODEX_HOME: '/home/customer/.codex',
    OPENAI_API_KEY: 'openai-secret', ANTHROPIC_API_KEY: 'anthropic-secret',
    GOOGLE_APPLICATION_CREDENTIALS: '/tmp/gcp-key.json', AWS_SECRET_ACCESS_KEY: 'aws-secret',
  });
  assert.equal(env.PATH, ['/usr/bin', resolve('/home/customer', '.local', 'bin')].join(delimiter));
  assert.equal(env.HOME, '/home/customer');
  assert.equal(env.CODEX_HOME, '/home/customer/.codex');
  assert.equal(env.OPENAI_API_KEY, undefined);
  assert.equal(env.ANTHROPIC_API_KEY, undefined);
  assert.equal(env.GOOGLE_APPLICATION_CREDENTIALS, undefined);
  assert.equal(env.AWS_SECRET_ACCESS_KEY, undefined);
  assert.equal(env.DHARMA_AGENT_FABRIC_TASK, '1');
});

test('provider subprocess environment keeps its existing allowlist and ignores acceptance-command names', () => {
  const source = {
    PATH: '/usr/bin', HOME: '/home/customer', USERPROFILE: 'C:\Users\customer', LOCALAPPDATA: 'local', APPDATA: 'roaming',
    TMP: 'tmp', TEMP: 'temp', TMPDIR: '/tmp/customer', SHELL: '/bin/sh', COMSPEC: 'cmd', SYSTEMROOT: 'root', WINDIR: 'win',
    PATHEXT: '.COM;.EXE', LANG: 'C.UTF-8', LC_ALL: 'C.UTF-8', TERM: 'dumb', XDG_CONFIG_HOME: '/home/customer/.config',
    XDG_CACHE_HOME: '/home/customer/.cache', CODEX_HOME: '/home/customer/.codex', CLAUDE_CONFIG_DIR: '/home/customer/.claude',
    AGY_CONFIG_DIR: '/home/customer/.agy', HERMES_HOME: '/home/customer/.hermes',
    PARENT_PROCESS_SENTINEL: 'synthetic-parent-value', LC_CTYPE: 'C.UTF-8', USER: 'customer', npm_config_userconfig: 'npmrc',
    DHARMA_TASK_WORKTREE: '/forged', DHARMA_EXTERNAL_IDEMPOTENCY_KEY: 'forged-key', DHARMA_ACTION_DIGEST: 'forged-digest',
  };
  const { PARENT_PROCESS_SENTINEL: _sentinel, LC_CTYPE: _ctype, USER: _user, npm_config_userconfig: _npm,
    DHARMA_TASK_WORKTREE: _worktree, DHARMA_EXTERNAL_IDEMPOTENCY_KEY: _key, DHARMA_ACTION_DIGEST: _digest,
    ...allowed } = source;
  assert.deepEqual(providerProcessEnvironment(source), {
    ...allowed,
    PATH: ['/usr/bin', resolve('/home/customer', '.local', 'bin')].join(delimiter),
    NO_COLOR: '1',
    DHARMA_AGENT_FABRIC_TASK: '1',
  });
});

test('provider subprocess environment adds the supported per-user CLI install directory once', () => {
  const localBin = resolve('/home/customer', '.local', 'bin');
  const env = providerProcessEnvironment({
    HOME: '/home/customer',
    PATH: ['/usr/bin', localBin].join(delimiter),
  });
  assert.deepEqual(env.PATH?.split(delimiter), ['/usr/bin', localBin]);
});

// Codex runs a command through a login shell (`bash -lc`). On Debian, /etc/profile then resets PATH, so a codex
// installed under a per-user npm prefix (~/.npm-global/bin) is no longer on PATH for the setup it runs. Codex's npm
// launcher names its package root in CODEX_MANAGED_PACKAGE_ROOT, which the login shell keeps.
test('provider subprocess environment appends the npm bin directory of the Codex that runs it, after PATH', () => {
  const prefix = resolve('/home/customer', '.npm-global');
  const env = providerProcessEnvironment({
    HOME: '/home/customer',
    PATH: '/usr/bin',
    CODEX_MANAGED_PACKAGE_ROOT: join(prefix, 'lib', 'node_modules', '@openai', 'codex'),
  });
  assert.deepEqual(env.PATH?.split(delimiter), ['/usr/bin', resolve('/home/customer', '.local', 'bin'), join(prefix, 'bin')]);
  assert.equal(env.CODEX_MANAGED_PACKAGE_ROOT, undefined);
});

test('provider subprocess environment adds no Codex directory for another package layout or one already on PATH', () => {
  const localBin = resolve('/home/customer', '.local', 'bin');
  const prefix = resolve('/home/customer', '.npm-global');
  for (const root of ['', 'relative/lib/node_modules/@openai/codex', join(prefix, 'node_modules', '@openai', 'codex'),
    join(prefix, 'lib', 'node_modules', '@other', 'codex')]) {
    const env = providerProcessEnvironment({ HOME: '/home/customer', PATH: '/usr/bin', CODEX_MANAGED_PACKAGE_ROOT: root });
    assert.deepEqual(env.PATH?.split(delimiter), ['/usr/bin', localBin], root);
  }
  const env = providerProcessEnvironment({ HOME: '/home/customer', PATH: [join(prefix, 'bin'), '/usr/bin'].join(delimiter),
    CODEX_MANAGED_PACKAGE_ROOT: join(prefix, 'lib', 'node_modules', '@openai', 'codex') });
  assert.deepEqual(env.PATH?.split(delimiter), [join(prefix, 'bin'), '/usr/bin', localBin]);
});

// nvm, fnm and asdf prefixes hold their own node. The Linux launcher accepts a codex only beside the node that runs
// the CLI, so a codex found through such a prefix with another node would pass the probe and the connect, and then
// stop the setup at the launcher install, after the repository binding was made.
test('provider subprocess environment adds the Codex npm bin directory only when its node is the running node', {
  skip: process.platform === 'win32' ? 'symlinked node beside an npm prefix is POSIX only' : false,
}, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'dharma-codex-prefix-node-')));
  try {
    const prefix = join(home, '.nvm', 'versions', 'node', 'v22.0.0');
    const root = join(prefix, 'lib', 'node_modules', '@openai', 'codex');
    await mkdir(root, { recursive: true });
    await mkdir(join(prefix, 'bin'), { recursive: true });
    const pathOf = () => providerProcessEnvironment({ HOME: home, PATH: '/usr/bin', CODEX_MANAGED_PACKAGE_ROOT: root })
      .PATH?.split(delimiter) ?? [];
    await writeFile(join(prefix, 'bin', 'node'), '#!/bin/sh\n', { mode: 0o755 });
    assert.ok(!pathOf().includes(join(prefix, 'bin')), 'another node beside codex keeps the prefix off PATH');
    await rm(join(prefix, 'bin', 'node'));
    await symlink(process.execPath, join(prefix, 'bin', 'node'));
    assert.ok(pathOf().includes(join(prefix, 'bin')), 'the running node beside codex admits the prefix');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('the codex capability finds the Codex that runs the setup when a login shell dropped its npm prefix', {
  skip: process.platform === 'win32' ? 'npm global layout with lib/node_modules is POSIX only' : false,
}, async () => {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'dharma-codex-login-shell-')));
  const prefix = join(home, '.npm-global');
  const root = join(prefix, 'lib', 'node_modules', '@openai', 'codex');
  await mkdir(join(root, 'bin'), { recursive: true });
  await mkdir(join(prefix, 'bin'), { recursive: true });
  const script = 'const a = process.argv.slice(2).join(" ");\n'
    + 'if (a === "--version") console.log("codex-cli 0.174.0");\n'
    + 'else if (a === "login status") console.log("Logged in using ChatGPT");\n'
    + 'else process.exit(2);\n';
  await writeFile(join(root, 'bin', 'codex.js'), `#!${process.execPath}\n${script}`, { mode: 0o755 });
  await symlink(join(root, 'bin', 'codex.js'), join(prefix, 'bin', 'codex'));
  const saved = { PATH: process.env.PATH, HOME: process.env.HOME, CODEX_MANAGED_PACKAGE_ROOT: process.env.CODEX_MANAGED_PACKAGE_ROOT };
  // What `bash -lc` leaves after Debian's /etc/profile: system directories only.
  process.env.PATH = '/usr/bin:/bin';
  process.env.HOME = home;
  process.env.CODEX_MANAGED_PACKAGE_ROOT = root;
  try {
    const capability = await codexAdapter.capability();
    assert.equal(capability.version, 'codex-cli 0.174.0');
    assert.equal(capability.taskExecution, 'available');
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(home, { recursive: true, force: true });
  }
});

test('Claude signed-task output preserves ordered tool evidence without reasoning content', () => {
  const records = providerExecutionRecords({
    provider: 'claude',
    workspace: '/workspace',
    startedAt: '2026-08-18T18:00:00.000Z',
    endedAt: '2026-08-18T18:00:01.000Z',
    stdout: [
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'private chain' }] } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'package.json' } }] } },
      { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'package evidence' }] } },
      { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'The package is Agent Fabric.' }] } },
      { type: 'result', subtype: 'success', result: 'The package is Agent Fabric.' },
    ].map((value) => JSON.stringify(value)).join('\n'),
  });

  assert.deepEqual(records.map((record) => record.kind), ['tool_call', 'tool_result', 'agent_message']);
  assert.equal(records[0]?.native.toolName, 'Read');
  assert.equal(records[1]?.native.toolUseId, 'tool-1');
  assert.equal(records[2]?.native.content, 'The package is Agent Fabric.');
  assert.equal(JSON.stringify(records).includes('private chain'), false);
});

test('provider execution output retains the bounded message fallback for plain output', () => {
  const records = providerExecutionRecords({
    provider: 'agy',
    workspace: '/workspace',
    startedAt: '2026-08-18T18:00:00.000Z',
    endedAt: '2026-08-18T18:00:01.000Z',
    stdout: 'plain provider response',
  });
  assert.deepEqual(records.map((record) => record.kind), ['agent_message']);
  assert.equal(records[0]?.native.content, 'plain provider response');
});

test('Codex discovery admits only sessions bound to the requested workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-provider-'));
  const workspace = join(root, 'repo');
  const sessions = join(root, 'sessions');
  await mkdir(workspace);
  await mkdir(sessions);
  await writeFile(join(sessions, 'good.jsonl'), [
    JSON.stringify({ type: 'session_meta', payload: { cwd: workspace }, timestamp: '2026-08-03T01:00:00Z' }),
    JSON.stringify({ type: 'user_message', payload: { cwd: workspace, text: 'fix the test' }, timestamp: '2026-08-03T01:00:01Z' }),
  ].join('\n'));
  await writeFile(join(sessions, 'foreign.jsonl'), JSON.stringify({ type: 'user_message', cwd: join(root, 'other') }));

  const result = await codexAdapter.discover({ workspace, roots: [sessions] });
  assert.equal(result.length, 1);
  assert.equal(result[0]?.records.length, 2);
});

test('Agy discovery uses supported workspace history and reports partial evidence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-agy-history-'));
  const workspace = join(root, 'repo');
  const history = join(root, 'history.jsonl');
  await mkdir(workspace);
  await writeFile(history, [
    JSON.stringify({ display: 'Inspect checkout', timestamp: 1_786_000_000_000, workspace, conversationId: 'conversation-one' }),
    JSON.stringify({ display: 'Foreign checkout', timestamp: 1_786_000_001_000, workspace: join(root, 'foreign'), conversationId: 'conversation-two' }),
  ].join('\n'));
  const result = await agyAdapter.discover({ workspace, roots: [history] });
  assert.equal(result.length, 1);
  assert.equal(result[0]?.provider, 'agy');
  assert.equal(result[0]?.coverage, 'partial');
  assert.equal(result[0]?.records[0]?.native.display, 'Inspect checkout');
});

test('Agy discovery reads the current native transcript bound by its workspace cache', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-agy-native-'));
  const workspace = join(root, 'repo');
  const config = join(root, 'agy');
  const conversationId = '632da697-07a4-4dfe-9139-78729df9bac4';
  const logs = join(config, 'brain', conversationId, '.system_generated', 'logs');
  await mkdir(workspace);
  await mkdir(join(config, 'cache'), { recursive: true });
  await mkdir(logs, { recursive: true });
  await writeFile(join(config, 'cache', 'last_conversations.json'), JSON.stringify({
    [workspace]: conversationId,
    [join(root, 'foreign')]: '176b23b1-bbef-46be-a993-92c4febc2440',
  }));
  await writeFile(join(logs, 'transcript_full.jsonl'), [
    JSON.stringify({ type: 'USER_INPUT', content: 'Inspect authority.', created_at: '2026-08-14T22:52:34Z' }),
    JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Approval is missing.', created_at: '2026-08-14T22:52:35Z' }),
  ].join('\n'));
  const previous = process.env.AGY_CONFIG_DIR;
  process.env.AGY_CONFIG_DIR = config;
  try {
    const result = await agyAdapter.discover({ workspace });
    assert.equal(result.length, 1);
    assert.equal(result[0]?.provider, 'agy');
    assert.equal(result[0]?.coverage, 'observed');
    assert.equal(result[0]?.records.length, 2);
    assert.equal(result[0]?.records[0]?.workspace, workspace);
    assert.equal(result[0]?.records[1]?.native.content, 'Approval is missing.');
  } finally {
    if (previous === undefined) delete process.env.AGY_CONFIG_DIR;
    else process.env.AGY_CONFIG_DIR = previous;
  }
});

test('Hermes discovery parses only redacted official exports bound to the requested workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-hermes-export-'));
  const workspace = join(root, 'repo');
  const foreign = join(root, 'foreign');
  const exports = join(root, 'exports');
  await mkdir(workspace);
  await mkdir(foreign);
  await mkdir(exports);
  const rows = [
    {
      id: 'session-local', cwd: workspace,
      started_at: '2026-08-19T10:00:00Z', updated_at: '2026-08-19T10:00:02Z',
      messages: [
        { role: 'user', content: 'Inspect the repository.', timestamp: '2026-08-19T10:00:01Z' },
        { role: 'assistant', content: 'The repository is bounded.', timestamp: '2026-08-19T10:00:02Z' },
      ],
    },
    {
      id: 'session-foreign', cwd: foreign,
      messages: [{ role: 'user', content: 'Do not admit.', timestamp: '2026-08-19T10:00:03Z' }],
    },
  ].map((row) => JSON.stringify(row)).join('\n');
  const parsed = parseHermesSessionExport(rows, workspace);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0]?.provider, 'hermes');
  assert.equal(parsed[0]?.coverage, 'observed');
  assert.deepEqual(parsed[0]?.records.map((record) => record.kind), ['user_message', 'agent_message']);
  await writeFile(join(exports, 'sessions.jsonl'), rows);
  const discovered = await hermesAdapter.discover({ workspace, roots: [exports] });
  assert.equal(discovered.length, 1);
  assert.equal(discovered[0]?.sessionId, parsed[0]?.sessionId);
});

test('Codex discovery supports no-copy JSONL source selectors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-adapter-symlink-'));
  const workspace = join(root, 'repo');
  const source = join(root, 'source');
  const selector = join(root, 'selector');
  await mkdir(workspace);
  await mkdir(source);
  await mkdir(selector);
  const session = join(source, 'session.jsonl');
  await writeFile(session, JSON.stringify({ cwd: workspace, timestamp: '2026-08-04T00:00:00Z', type: 'event_msg' }));
  await symlink(session, join(selector, 'selected.jsonl'));

  const result = await codexAdapter.discover({ workspace, roots: [selector] });
  assert.equal(result.length, 1);
  assert.equal(result[0]?.records.length, 1);
  assert.equal(result[0]?.sourcePath, await realpath(session));
});

test('cwd-less sessions are not inferred into a workspace', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-provider-'));
  const workspace = join(root, 'repo');
  const sessions = join(root, 'sessions');
  await mkdir(workspace);
  await mkdir(sessions);
  await writeFile(join(sessions, 'unknown.jsonl'), JSON.stringify({ type: 'user_message', text: 'unbound' }));
  assert.deepEqual(await codexAdapter.discover({ workspace, roots: [sessions] }), []);
});

test('Claude discovery takes the session time range from record timestamps, not file times', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-claude-time-'));
  const workspace = join(root, 'repo');
  const projects = join(root, 'projects', 'repo');
  await mkdir(workspace);
  await mkdir(projects, { recursive: true });
  const path = join(projects, 'session.jsonl');
  // Claude Code 2.1.316 opens every session file with untimestamped mode records, and
  // a session written at once (a /login-only session) has record timestamps earlier
  // than the file birthtime. The file times must not invert the trajectory range.
  await writeFile(path, [
    { type: 'mode', mode: 'default' },
    { type: 'permission-mode', permissionMode: 'default' },
    { type: 'system', subtype: 'local_command', cwd: workspace, timestamp: '2026-08-03T01:00:05.000Z' },
    { type: 'attachment', cwd: workspace, timestamp: '2026-08-03T01:00:04.000Z' },
    { type: 'system', subtype: 'local_command', cwd: workspace, timestamp: '2026-08-03T01:00:06.000Z' },
    { type: 'last-prompt' },
  ].map((value) => JSON.stringify(value)).join('\n'));
  await utimes(path, new Date('2026-08-01T00:00:00.000Z'), new Date('2026-08-01T00:00:00.000Z'));
  const fileStat = await stat(path);
  assert.ok(fileStat.mtime.getTime() < Date.parse('2026-08-03T01:00:04.000Z'));

  const [session] = await claudeAdapter.discover({ workspace, roots: [join(root, 'projects')] });
  assert.equal(session?.records.length, 6);
  assert.equal(session?.startedAt, '2026-08-03T01:00:04.000Z');
  assert.equal(session?.endedAt, '2026-08-03T01:00:06.000Z');
  assert.ok(Date.parse(session!.startedAt) <= Date.parse(session!.endedAt));
});

test('Claude discovery falls back to file times only when no record has a timestamp', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-claude-time-'));
  const workspace = join(root, 'repo');
  const projects = join(root, 'projects', 'repo');
  await mkdir(workspace);
  await mkdir(projects, { recursive: true });
  const path = join(projects, 'session.jsonl');
  await writeFile(path, [
    { type: 'mode', mode: 'default' },
    { type: 'system', subtype: 'local_command', cwd: workspace, timestamp: 'not a time' },
  ].map((value) => JSON.stringify(value)).join('\n'));
  await utimes(path, new Date('2099-01-01T00:00:00.000Z'), new Date('2099-01-01T00:00:00.000Z'));
  const fileStat = await stat(path);

  const [session] = await claudeAdapter.discover({ workspace, roots: [join(root, 'projects')] });
  assert.equal(session?.startedAt, fileStat.birthtime.toISOString());
  assert.equal(session?.endedAt, '2099-01-01T00:00:00.000Z');
});

test('Claude discovery pairs tool_use and tool_result records as tool evidence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-claude-kinds-'));
  const workspace = join(root, 'repo');
  const projects = join(root, 'projects', 'repo');
  await mkdir(workspace);
  await mkdir(projects, { recursive: true });
  await writeFile(join(projects, 'session.jsonl'), [
    { type: 'user', cwd: workspace, message: { role: 'user', content: 'run the tests' } },
    { type: 'assistant', cwd: workspace, message: { role: 'assistant', content: [{ type: 'text', text: 'Running.' }] } },
    { type: 'assistant', cwd: workspace, message: { role: 'assistant', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash' }] } },
    { type: 'user', cwd: workspace, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1' }] } },
    { type: 'tools-used', cwd: workspace, tools: ['Bash'] },
  ].map((value) => JSON.stringify(value)).join('\n'));

  const [session] = await claudeAdapter.discover({ workspace, roots: [join(root, 'projects')] });
  assert.deepEqual(session?.records.map((record) => record.kind), [
    'user_message', 'agent_message', 'tool_call', 'tool_result', 'metadata',
  ]);
});

test('discovery bounds oversized sessions and marks sampled evidence partial', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-provider-'));
  const workspace = join(root, 'repo');
  const sessions = join(root, 'sessions');
  await mkdir(workspace);
  await mkdir(sessions);
  await writeFile(join(sessions, 'large.jsonl'), [
    JSON.stringify({ type: 'session_meta', payload: { cwd: workspace }, timestamp: '2026-08-03T01:00:00Z' }),
    JSON.stringify({ type: 'tool_result', payload: { cwd: workspace, output: 'x'.repeat(300_000) } }),
    JSON.stringify({ type: 'assistant_message', payload: { cwd: workspace, text: 'bounded result' }, timestamp: '2026-08-03T01:00:02Z' }),
  ].join('\n'));
  const result = await codexAdapter.discover({
    workspace,
    roots: [sessions],
    maximumSessions: 1,
    maximumBytesPerSession: 131_072,
    maximumRecordBytes: 65_536,
  });
  assert.equal(result.length, 1);
  assert.equal(result[0]?.coverage, 'partial');
  assert.ok((result[0]?.records.length ?? 0) <= 2);
});

test('oversized discovery admits only complete explicit turns from the bounded tail', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-provider-'));
  const workspace = join(root, 'repo');
  const sessions = join(root, 'sessions');
  await mkdir(workspace);
  await mkdir(sessions);
  const firstTurn = '019fcaab-6c8e-7432-bfb7-fc63efa3d728';
  const secondTurn = '019fcaac-6c8e-7432-bfb7-fc63efa3d729';
  await writeFile(join(sessions, 'large-turns.jsonl'), [
    { type: 'session_meta', payload: { cwd: workspace }, timestamp: '2026-08-03T01:00:00Z' },
    { type: 'turn_context', payload: { turn_id: firstTurn, cwd: workspace }, timestamp: '2026-08-03T01:00:01Z' },
    { type: 'tool_result', payload: { cwd: workspace, output: 'x'.repeat(150_000) } },
    { type: 'turn_context', payload: { turn_id: secondTurn, cwd: workspace }, timestamp: '2026-08-03T02:00:00Z' },
    { type: 'event_msg', payload: { type: 'user_message', message: 'complete tail task' }, timestamp: '2026-08-03T02:00:01Z' },
    { type: 'event_msg', payload: { type: 'agent_message', message: 'complete tail result' }, timestamp: '2026-08-03T02:00:02Z' },
  ].map((value) => JSON.stringify(value)).join('\n'));

  const result = await codexAdapter.discover({
    workspace,
    roots: [sessions],
    maximumBytesPerSession: 131_072,
    maximumRecordBytes: 65_536,
  });

  const second = result.find((session) => session.sessionId.endsWith(secondTurn));
  assert.equal(second?.coverage, 'observed');
  assert.deepEqual(second?.records.map((record) => record.kind), ['metadata', 'user_message', 'agent_message']);
  assert.ok(result.every((session) => session.sessionId.endsWith(secondTurn) || session.coverage === 'partial'));
});

test('Codex Desktop nested payloads retain semantic event kinds', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-provider-'));
  const workspace = join(root, 'repo');
  const sessions = join(root, 'sessions');
  await mkdir(workspace);
  await mkdir(sessions);
  await writeFile(join(sessions, 'desktop.jsonl'), [
    { type: 'session_meta', payload: { cwd: workspace } },
    { type: 'event_msg', payload: { type: 'user_message', message: 'fix it' } },
    { type: 'response_item', payload: { type: 'message', role: 'assistant', content: [] } },
    { type: 'response_item', payload: { type: 'function_call', name: 'shell_command' } },
    { type: 'response_item', payload: { type: 'function_call_output', output: 'ok' } },
    { type: 'event_msg', payload: { type: 'error', message: 'failed' } },
  ].map((value) => JSON.stringify(value)).join('\n'));
  const result = await codexAdapter.discover({ workspace, roots: [sessions] });
  assert.deepEqual(result[0]?.records.map((record) => record.kind), [
    'metadata', 'user_message', 'agent_message', 'tool_call', 'tool_result', 'error',
  ]);
});

test('Codex discovery strips encrypted reasoning while retaining visible provider evidence', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-provider-'));
  const workspace = join(root, 'repo');
  const sessions = join(root, 'sessions');
  await mkdir(workspace);
  await mkdir(sessions);
  await writeFile(join(sessions, 'protected.jsonl'), [
    { type: 'session_meta', payload: { cwd: workspace } },
    {
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'Visible evidence.' }],
        encrypted_content: 'opaque-protected-reasoning',
        encryptedReasoning: 'opaque-protected-reasoning-v2',
      },
    },
  ].map((value) => JSON.stringify(value)).join('\n'));

  const result = await codexAdapter.discover({ workspace, roots: [sessions] });
  const message = result[0]?.records[1]?.native as Record<string, unknown>;
  const payload = message.payload as Record<string, unknown>;
  assert.deepEqual(payload.content, [{ type: 'output_text', text: 'Visible evidence.' }]);
  assert.equal('encrypted_content' in payload, false);
  assert.equal('encryptedReasoning' in payload, false);
});

test('Codex Desktop discovery emits one session per real turn context', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-provider-'));
  const workspace = join(root, 'repo');
  const sessions = join(root, 'sessions');
  await mkdir(workspace);
  await mkdir(sessions);
  const firstTurn = '019fcaab-6c8e-7432-bfb7-fc63efa3d728';
  const secondTurn = '019fcaac-6c8e-7432-bfb7-fc63efa3d729';
  await writeFile(join(sessions, 'desktop-turns.jsonl'), [
    { type: 'session_meta', payload: { cwd: workspace }, timestamp: '2026-08-03T01:00:00Z' },
    { type: 'turn_context', payload: { turn_id: firstTurn, cwd: workspace }, timestamp: '2026-08-03T01:00:01Z' },
    { type: 'event_msg', payload: { type: 'user_message', message: 'first task' }, timestamp: '2026-08-03T01:00:02Z' },
    { type: 'turn_context', payload: { turn_id: firstTurn, cwd: workspace }, timestamp: '2026-08-03T01:00:03Z' },
    { type: 'event_msg', payload: { type: 'agent_message', message: 'first result' }, timestamp: '2026-08-03T01:00:04Z' },
    { type: 'turn_context', payload: { turn_id: secondTurn, cwd: workspace }, timestamp: '2026-08-03T02:00:00Z' },
    { type: 'event_msg', payload: { type: 'user_message', message: 'second task' }, timestamp: '2026-08-03T02:00:01Z' },
  ].map((value) => JSON.stringify(value)).join('\n'));

  const result = await codexAdapter.discover({ workspace, roots: [sessions] });
  assert.equal(result.length, 2);
  assert.match(result[0]?.sessionId || '', new RegExp(`${firstTurn}$`));
  assert.match(result[1]?.sessionId || '', new RegExp(`${secondTurn}$`));
  assert.deepEqual(result.map((session) => session.records.filter((record) => record.kind === 'user_message').length), [1, 1]);
  assert.equal(result[0]?.records[0]?.native.type, 'session_meta');
  assert.equal(result[1]?.records[0]?.native.type, 'turn_context');

  const latest = await codexAdapter.discover({ workspace, roots: [sessions], maximumSessions: 1 });
  assert.equal(latest.length, 1);
  assert.match(latest[0]?.sessionId || '', new RegExp(`${secondTurn}$`));

  const exactOlder = await codexAdapter.discover({
    workspace, roots: [sessions], maximumSessions: 1, sessionIds: [result[0]!.sessionId],
  });
  assert.deepEqual(exactOlder.map((session) => session.sessionId), [result[0]!.sessionId]);
});

test('Codex task execution uses stdin, workspace sandboxing, and disabled network without a shell', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-provider-'));
  let observed: Record<string, unknown> = {};
  const result = await executeProviderTask({
    provider: 'codex', workspace: root, instructions: 'Fix the parser test.', timeoutSeconds: 30, allowedCommandArgv: [['npm', 'test']], allowWrites: true,
    externalIdempotencyKey: 'decision-123', actionDigest: `sha256:${'a'.repeat(64)}`,
    runner: async (input) => {
      observed = input;
      return { exitCode: 0, signal: null, timedOut: false, stdout: Buffer.from('{"type":"result"}\n'), stderr: Buffer.alloc(0) };
    },
  });
  assert.equal(observed.command, 'codex');
  assert.equal(observed.stdin, 'Fix the parser test.');
  assert.deepEqual((observed.argv as string[]).slice(0, 3), ['exec', '--ignore-user-config', '--json']);
  assert.equal(observed.completeOnResultJson, true);
  assert.ok((observed.argv as string[]).includes('sandbox_workspace_write.network_access=false'));
  assert.deepEqual(observed.environment, {
    DHARMA_EXTERNAL_IDEMPOTENCY_KEY: 'decision-123',
    DHARMA_ACTION_DIGEST: `sha256:${'a'.repeat(64)}`,
  });
  assert.equal(result.exitCode, 0);
});

test('artifact context has a separate bounded stdin allowance without enlarging task text', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dharma-artifact-context-'));
  const metadata = { artifactContext: '\n\n<dharma_required_artifacts>["reports/output.json"]</dharma_required_artifacts>' };
  let stdin = '';
  const input = { provider: 'codex' as const, workspace, instructions: 'x'.repeat(20_000), timeoutSeconds: 30,
    allowedCommandArgv: [], allowWrites: false, ...metadata,
    runner: async (call: Parameters<NonNullable<Parameters<typeof executeProviderTask>[0]['runner']>>[0]) => {
      stdin = call.stdin;
      return { exitCode: 0, signal: null, timedOut: false, stdout: Buffer.from('{"type":"result"}\n'), stderr: Buffer.alloc(0) };
    } };
  await executeProviderTask(input);
  assert.equal(stdin, input.instructions + metadata.artifactContext);
  await assert.rejects(executeProviderTask({ ...input, instructions: 'x'.repeat(20_001) }), /instructions are invalid/);
  await assert.rejects(executeProviderTask({ ...input, ...{ artifactContext: 'x'.repeat(256_001) } }), /artifact context is invalid/);
});

test('artifact context rejects oversized argv providers before process invocation', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dharma-artifact-argv-'));
  for (const provider of ['agy', 'hermes'] as const) {
    let calls = 0;
    await assert.rejects(executeProviderTask({ provider, workspace, instructions: 'Read only.',
      artifactContext: '\u00e9'.repeat(80_000), timeoutSeconds: 30, allowedCommandArgv: [], allowWrites: false,
      runner: async () => { calls++; return { exitCode: 0, signal: null, timedOut: false,
        stdout: Buffer.from('bounded result'), stderr: Buffer.alloc(0) }; } }), /Provider argument size exceeds the supported platform limit/);
    assert.equal(calls, 0);
  }
});

test('Windows argv review v9: schema-valid prompts are not double-counted', { skip: process.platform !== 'win32' }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dharma-windows-argv-'));
  for (const provider of ['agy', 'hermes'] as const) {
    for (const [name, instructions] of [
      ['ASCII', 'x'.repeat(20_000)],
      ['spaces', 'x '.repeat(10_000)],
      ['UTF16', '\u{1f642}'.repeat(10_000)],
      ['backslashes', '\\x'.repeat(10_000)],
    ]) {
      await t.test(`${provider} ${name}`, async () => {
        let calls = 0;
        await executeProviderTask({ provider, workspace, instructions: instructions!, timeoutSeconds: 30,
          allowedCommandArgv: [], allowWrites: false,
          runner: async () => { calls++; return { exitCode: 0, signal: null, timedOut: false,
            stdout: Buffer.from('bounded result'), stderr: Buffer.alloc(0) }; } });
        assert.equal(calls, 1);
      });
    }
  }
});

test('Windows argv review v9: quoted limit includes separators and terminator', { skip: process.platform !== 'win32' }, async (t) => {
  const workspace = await mkdtemp(join(tmpdir(), 'dharma-windows-boundary-'));
  const quoted = (argument: string) => argument === '' ? '""' : !/[ \t"]/.test(argument) ? argument
    : '"' + argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1') + '"';
  for (const provider of ['agy', 'hermes'] as const) {
    await t.test(provider, async () => {
      const instructions = 'Read.';
      let seed: { command: string; argv: string[] } | undefined;
      const result = { exitCode: 0, signal: null, timedOut: false, stdout: Buffer.from('bounded result'), stderr: Buffer.alloc(0) };
      await executeProviderTask({ provider, workspace, instructions, timeoutSeconds: 30, allowedCommandArgv: [], allowWrites: false,
        runner: async (call) => { seed = call; return result; } });
      assert.ok(seed);
      const observed = seed;
      const size = (suffix: string) => [observed.command, ...observed.argv.map(argument => argument.endsWith(instructions) ? argument + suffix : argument)]
        .reduce((sum, argument) => sum + quoted(argument).length + 1, 0);
      for (const tail of ['', '"', '\\', '\\\\"', ' \t', '\u{1f642}']) {
        const suffix = 'x'.repeat(32_760 - size(tail)) + tail;
        assert.equal(size(suffix), 32_760);
        let calls = 0;
        const input = { provider, workspace, instructions, artifactContext: suffix, timeoutSeconds: 30,
          allowedCommandArgv: [], allowWrites: false,
          runner: async (call: Parameters<NonNullable<Parameters<typeof executeProviderTask>[0]['runner']>>[0]) => {
            calls++;
            assert.equal([call.command, ...call.argv].reduce((sum, argument) => sum + quoted(argument).length + 1, 0), 32_760);
            return result;
          } };
        await executeProviderTask(input);
        assert.equal(calls, 1);
        calls = 0;
        await assert.rejects(executeProviderTask({ ...input, artifactContext: 'x' + suffix }), /Provider argument size exceeds/);
        assert.equal(calls, 0);
      }
    });
  }
});

test('Windows argv review v9: escaping expansion is rejected before invocation', { skip: process.platform !== 'win32' }, async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dharma-windows-escaping-'));
  for (const provider of ['agy', 'hermes'] as const) {
    for (const instructions of ['"'.repeat(20_000), '\\'.repeat(20_000)]) {
      let calls = 0;
      await assert.rejects(executeProviderTask({ provider, workspace, instructions, timeoutSeconds: 30,
        allowedCommandArgv: [], allowWrites: false,
        runner: async () => { calls++; return { exitCode: 0, signal: null, timedOut: false,
          stdout: Buffer.from('bounded result'), stderr: Buffer.alloc(0) }; } }), /Provider argument size exceeds/);
      assert.equal(calls, 0);
    }
  }
});

test('Codex task execution pins a validated configured model', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-provider-model-'));
  const previous = process.env.DHARMA_CODEX_MODEL;
  let argv: string[] = [];
  process.env.DHARMA_CODEX_MODEL = 'gpt-5.6-luna';
  try {
    await executeProviderTask({
      provider: 'codex', workspace: root, instructions: 'Read package.json.', timeoutSeconds: 30,
      allowedCommandArgv: [], allowWrites: false,
      runner: async (input) => {
        argv = input.argv;
        return { exitCode: 0, signal: null, timedOut: false, stdout: Buffer.from('{"type":"result"}\n'), stderr: Buffer.alloc(0) };
      },
    });
  } finally {
    if (previous === undefined) delete process.env.DHARMA_CODEX_MODEL;
    else process.env.DHARMA_CODEX_MODEL = previous;
  }
  assert.deepEqual(argv.slice(argv.indexOf('--model'), argv.indexOf('--model') + 2), ['--model', 'gpt-5.6-luna']);
});

test('Codex task execution rejects an unsafe model selector before dispatch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-provider-model-'));
  const previous = process.env.DHARMA_CODEX_MODEL;
  let dispatched = false;
  process.env.DHARMA_CODEX_MODEL = 'gpt-5.6-luna --dangerously-bypass-approvals-and-sandbox';
  try {
    await assert.rejects(() => executeProviderTask({
      provider: 'codex', workspace: root, instructions: 'Read package.json.', timeoutSeconds: 30,
      allowedCommandArgv: [], allowWrites: false,
      runner: async () => {
        dispatched = true;
        return { exitCode: 0, signal: null, timedOut: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      },
    }), /DHARMA_CODEX_MODEL is invalid/);
  } finally {
    if (previous === undefined) delete process.env.DHARMA_CODEX_MODEL;
    else process.env.DHARMA_CODEX_MODEL = previous;
  }
  assert.equal(dispatched, false);
});

test('Claude task execution exposes only bounded edit tools and registered commands', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-provider-'));
  let argv: string[] = [];
  let completeOnResultJson = false;
  await executeProviderTask({
    provider: 'claude', workspace: root, instructions: 'Repair the test.', timeoutSeconds: 30, allowedCommandArgv: [['npm', 'test']], allowWrites: true,
    runner: async (input) => {
      argv = input.argv;
      completeOnResultJson = input.completeOnResultJson === true;
      return { exitCode: 0, signal: null, timedOut: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
    },
  });
  assert.ok(argv.includes('--verbose'));
  assert.ok(argv.includes('--safe-mode'));
  assert.ok(!argv.includes('--bare'));
  assert.ok(argv.includes('--no-session-persistence'));
  assert.equal(completeOnResultJson, true);
  assert.ok(argv.includes('Read,Edit,Write,Bash(npm test)'));
  assert.ok(argv.includes('WebFetch,WebSearch'));
  assert.equal(argv.includes('--dangerously-skip-permissions'), false);
});

async function claudeTaskArgv(allowWrites: boolean, allowedCommandArgv: string[][]): Promise<string[]> {
  const root = await mkdtemp(join(tmpdir(), 'dharma-claude-tools-'));
  let argv: string[] = [];
  try {
    await executeProviderTask({
      provider: 'claude', workspace: root, instructions: 'Change note.txt to say changed.', timeoutSeconds: 30,
      allowedCommandArgv, allowWrites,
      runner: async (input) => {
        argv = input.argv;
        return { exitCode: 0, signal: null, timedOut: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      },
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  return argv;
}

function singleFlagValue(argv: string[], flag: string): string {
  assert.equal(argv.filter(argument => argument === flag).length, 1, `${flag} appears exactly once`);
  return String(argv[argv.indexOf(flag) + 1]);
}

const claudeEditingTools = ['Edit', 'Write', 'NotebookEdit', 'MultiEdit'];

test('Claude read-only tasks get only read and search tools and no auto-approved edits', async () => {
  const argv = await claudeTaskArgv(false, []);
  // Glob and Grep only read and need no approval inside the worktree; keeping
  // them avoids a search regression for every task.
  assert.equal(singleFlagValue(argv, '--tools'), 'Read,Glob,Grep');
  assert.equal(singleFlagValue(argv, '--allowedTools'), 'Read');
  assert.equal(singleFlagValue(argv, '--disallowedTools'), 'WebFetch,WebSearch');
  for (const tool of singleFlagValue(argv, '--tools').split(',')) {
    assert.equal(claudeEditingTools.includes(tool), false, `${tool} must not be available to a read-only task`);
  }
  // acceptEdits auto-approves edits and filesystem shell commands; a read-only
  // task must only run what --allowedTools pre-approves.
  assert.equal(singleFlagValue(argv, '--permission-mode'), 'dontAsk');
  assert.equal(argv.includes('acceptEdits'), false);
});

test('Claude write tasks get read and search tools plus Edit and Write and keep acceptEdits', async () => {
  const argv = await claudeTaskArgv(true, []);
  assert.equal(singleFlagValue(argv, '--tools'), 'Read,Glob,Grep,Edit,Write');
  assert.equal(singleFlagValue(argv, '--allowedTools'), 'Read,Edit,Write');
  assert.equal(singleFlagValue(argv, '--disallowedTools'), 'WebFetch,WebSearch');
  assert.equal(singleFlagValue(argv, '--permission-mode'), 'acceptEdits');
});

test('Claude registered commands add Bash to the tool list only when commands exist', async () => {
  const readOnly = await claudeTaskArgv(false, [['npm', 'test']]);
  assert.equal(singleFlagValue(readOnly, '--tools'), 'Read,Glob,Grep,Bash');
  assert.equal(singleFlagValue(readOnly, '--allowedTools'), 'Read,Bash(npm test)');
  assert.equal(singleFlagValue(readOnly, '--permission-mode'), 'dontAsk');
  for (const tool of singleFlagValue(readOnly, '--tools').split(',')) {
    assert.equal(claudeEditingTools.includes(tool), false, `${tool} must not be available to a read-only task`);
  }
  const write = await claudeTaskArgv(true, [['npm', 'test'], ['npm', 'run', 'lint']]);
  assert.equal(singleFlagValue(write, '--tools'), 'Read,Glob,Grep,Edit,Write,Bash');
  assert.equal(singleFlagValue(write, '--allowedTools'), 'Read,Edit,Write,Bash(npm test),Bash(npm run lint)');
  assert.equal(singleFlagValue(write, '--permission-mode'), 'acceptEdits');
  for (const argv of [await claudeTaskArgv(false, []), await claudeTaskArgv(true, [])]) {
    assert.equal(singleFlagValue(argv, '--tools').split(',').includes('Bash'), false);
  }
});

test('Claude read-only task reaches the CLI with the restricted tool list through the default runner', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dharma-fake-claude-'));
  const workspace = await mkdtemp(join(tmpdir(), 'dharma-fake-claude-workspace-'));
  // providerProcessEnvironment appends HOME/.local/bin to PATH, so the fake CLI lives
  // there and PATH holds nothing else (plus System32 for taskkill on Windows):
  // the real claude cannot be reached.
  const bin = join(home, '.local', 'bin');
  const script = 'process.stdout.write(JSON.stringify({ type: "result", subtype: "success", is_error: false, argv: process.argv.slice(2) }) + "\\n");\n';
  await mkdir(bin, { recursive: true });
  if (process.platform === 'win32') {
    await mkdir(join(bin, 'node_modules', 'fake-claude'), { recursive: true });
    await writeFile(join(bin, 'node_modules', 'fake-claude', 'cli.cjs'), script);
    await writeFile(join(bin, 'claude.cmd'), '@ECHO off\r\n"%dp0%\\node_modules\\fake-claude\\cli.cjs" %*\r\n');
  } else {
    await writeFile(join(bin, 'claude'), `#!${process.execPath}\n${script}`, { mode: 0o755 });
  }
  const saved = { PATH: process.env.PATH, HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.PATH = process.platform === 'win32'
    ? [bin, join(process.env.SystemRoot || 'C:\\Windows', 'System32')].join(delimiter) : bin;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  let result;
  try {
    result = await executeProviderTask({
      provider: 'claude', workspace, instructions: 'Change note.txt to say changed.', timeoutSeconds: 30,
      allowedCommandArgv: [], allowWrites: false,
    });
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(home, { recursive: true, force: true });
    await rm(workspace, { recursive: true, force: true });
  }
  assert.equal(result.exitCode, 0, result.stderr);
  const recorded = (JSON.parse(result.stdout.trim().split(/\r?\n/).at(-1)!) as { argv: string[] }).argv;
  assert.equal(singleFlagValue(recorded, '--tools'), 'Read,Glob,Grep');
  assert.equal(singleFlagValue(recorded, '--allowedTools'), 'Read');
  assert.equal(singleFlagValue(recorded, '--permission-mode'), 'dontAsk');
  assert.equal(recorded.some(argument => /\b(?:Edit|Write|NotebookEdit)\b/.test(argument)), false);
});

test('Claude tasks with required skills fail unless each skill file was read', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-provider-skill-read-'));
  const skillPath = join(root, 'skills', 'dharma-agent-fabric', 'SKILL.md');
  const events = (toolResult: Record<string, unknown>) => [
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_1', name: 'Read', input: { file_path: skillPath } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'skill', ...toolResult }] } },
  ].map(event => JSON.stringify(event)).join('\n');
  const read = events({});
  const failedRead = events({ is_error: true });
  const otherFile = read.replaceAll(JSON.stringify(skillPath), JSON.stringify(join(root, 'README.md')));
  assert.equal(hasClaudeRequiredSkillReads(read, [skillPath]), true);
  assert.equal(hasClaudeRequiredSkillReads(failedRead, [skillPath]), false);
  assert.equal(hasClaudeRequiredSkillReads(otherFile, [skillPath]), false);
  assert.equal(hasClaudeRequiredSkillReads('', [skillPath]), false);
  const variantPath = skillPath.toUpperCase().replaceAll('\\', '/');
  const variantRead = read.replaceAll(JSON.stringify(skillPath), JSON.stringify(variantPath));
  assert.equal(hasClaudeRequiredSkillReads(variantRead, [skillPath]), process.platform === 'win32');

  const run = (stdout: string) => executeProviderTask({
    provider: 'claude', workspace: root, instructions: 'Use the skill.', timeoutSeconds: 30, allowedCommandArgv: [], allowWrites: false,
    requiredSkillPaths: [skillPath],
    runner: async () => ({ exitCode: 0, signal: null, timedOut: false, stdout: Buffer.from(stdout), stderr: Buffer.alloc(0) }),
  });
  assert.equal((await run(read)).exitCode, 0);
  const notRead = await run(failedRead);
  assert.equal(notRead.exitCode, 1);
  assert.match(notRead.stderr, /required_skill_not_read/);
});

test('Agy task execution creates an isolated project and uses supported plan-mode arguments', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-agy-task-'));
  let observed: Record<string, unknown> = {};
  const result = await executeProviderTask({
    provider: 'agy', workspace: root, instructions: 'Summarize this repository.', timeoutSeconds: 30,
    allowedCommandArgv: [], allowWrites: false,
    runner: async (input) => {
      observed = input;
      return {
        exitCode: 0, signal: null, timedOut: false,
        stdout: Buffer.from(JSON.stringify({ status: 'SUCCESS', response: 'Summary' })), stderr: Buffer.alloc(0),
      };
    },
  });
  assert.equal(observed.command, 'agy');
  assert.equal(observed.stdin, '');
  const argv = observed.argv as string[];
  assert.equal(argv[0], '--new-project');
  assert.equal(argv[1], '--print');
  assert.match(String(argv[2]), /Operate only inside the current repository/);
  assert.match(String(argv[2]), /Summarize this repository/);
  assert.deepEqual(argv.slice(3, 5), ['--output-format', 'json']);
  assert.ok(argv.includes('--sandbox'));
  assert.deepEqual(argv.slice(argv.indexOf('--mode'), argv.indexOf('--mode') + 2), ['--mode', 'plan']);
  assert.ok(argv.includes('--log-file'));
  assert.ok(argv.includes('30s'));
  assert.equal(argv.includes('--dangerously-skip-permissions'), false);
  assert.equal(result.exitCode, 0);
});

test('Agy accepts structured success despite noisy informational log prefixes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-agy-noisy-success-'));
  const result = await executeProviderTask({
    provider: 'agy', workspace: root, instructions: 'Read package metadata.', timeoutSeconds: 30,
    allowedCommandArgv: [], allowWrites: false,
    runner: async (input) => {
      const logFlag = input.argv.indexOf('--log-file');
      await writeFile(String(input.argv[logFlag + 1]), 'ERROR: logging before google.Init: informational startup line; authentication required for optional subsystem\n');
      return {
        exitCode: 0, signal: null, timedOut: false,
        stdout: Buffer.from(JSON.stringify({ status: 'SUCCESS', response: 'ok' })), stderr: Buffer.alloc(0),
      };
    },
  });
  assert.equal(result.exitCode, 0);
  assert.equal(JSON.parse(result.stdout).status, 'SUCCESS');
});

test('Agy fails closed for writes, registered commands, and zero-exit authentication errors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-agy-guard-'));
  await assert.rejects(() => executeProviderTask({
    provider: 'agy', workspace: root, instructions: 'Edit a file.', timeoutSeconds: 30,
    allowedCommandArgv: [], allowWrites: true,
  }), /write tasks are disabled/);
  await assert.rejects(() => executeProviderTask({
    provider: 'agy', workspace: root, instructions: 'Run tests.', timeoutSeconds: 30,
    allowedCommandArgv: [['npm', 'test']], allowWrites: false,
  }), /cannot receive registered shell commands/);
  const result = await executeProviderTask({
    provider: 'agy', workspace: root, instructions: 'Read the repository.', timeoutSeconds: 30,
    allowedCommandArgv: [], allowWrites: false,
    runner: async () => ({
      exitCode: 0, signal: null, timedOut: false,
      stdout: Buffer.from('You are not logged into Antigravity. Authentication timed out.'), stderr: Buffer.alloc(0),
    }),
  });
  assert.equal(result.exitCode, 1);
  assert.match(result.stderr, /authenticate this device/);

  const denied = await executeProviderTask({
    provider: 'agy', workspace: root, instructions: 'Read the repository.', timeoutSeconds: 30,
    allowedCommandArgv: [], allowWrites: false,
    runner: async () => ({
      exitCode: 0, signal: null, timedOut: false,
      stdout: Buffer.alloc(0), stderr: Buffer.from('No output produced because the request was auto-denied.'),
    }),
  });
  assert.equal(denied.exitCode, 1);
  assert.match(denied.stderr, /authenticate this device/);

  const unstructured = await executeProviderTask({
    provider: 'agy', workspace: root, instructions: 'Read the repository.', timeoutSeconds: 30,
    allowedCommandArgv: [], allowWrites: false,
    runner: async () => ({
      exitCode: 0, signal: null, timedOut: false,
      stdout: Buffer.from('Unrecognized provider response'), stderr: Buffer.alloc(0),
    }),
  });
  assert.equal(unstructured.exitCode, 1);
  assert.match(unstructured.stderr, /execution failed/);
});

test('Hermes tasks use safe-mode one-shot execution and fail closed for effects or missing output', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-hermes-task-'));
  let observed: Record<string, unknown> = {};
  const completed = await executeProviderTask({
    provider: 'hermes', workspace: root, instructions: 'Summarize package metadata.', timeoutSeconds: 30,
    allowedCommandArgv: [], allowWrites: false,
    runner: async (input) => {
      observed = input;
      return { exitCode: 0, signal: null, timedOut: false, stdout: Buffer.from('Bounded summary'), stderr: Buffer.alloc(0) };
    },
  });
  assert.equal(observed.command, 'hermes');
  assert.equal(observed.stdin, '');
  const argv = observed.argv as string[];
  assert.ok(argv.includes('--ignore-user-config'));
  assert.ok(argv.includes('--safe-mode'));
  assert.ok(argv.includes('--usage-file'));
  assert.ok(argv.includes('--oneshot'));
  assert.match(String(argv.at(-1)), /Summarize package metadata/);
  assert.equal(completed.exitCode, 0);

  await assert.rejects(() => executeProviderTask({
    provider: 'hermes', workspace: root, instructions: 'Edit a file.', timeoutSeconds: 30,
    allowedCommandArgv: [], allowWrites: true,
  }), /Hermes write tasks are disabled/);
  await assert.rejects(() => executeProviderTask({
    provider: 'hermes', workspace: root, instructions: 'Run a command.', timeoutSeconds: 30,
    allowedCommandArgv: [['npm', 'test']], allowWrites: false,
  }), /Hermes tasks cannot receive registered shell commands/);

  const missing = await executeProviderTask({
    provider: 'hermes', workspace: root, instructions: 'Read only.', timeoutSeconds: 30,
    allowedCommandArgv: [], allowWrites: false,
    runner: async () => ({ exitCode: 0, signal: null, timedOut: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }),
  });
  assert.equal(missing.exitCode, 1);
  assert.match(missing.stderr, /Configure an inference provider/);

  const providerFailure = await executeProviderTask({
    provider: 'hermes', workspace: root, instructions: 'Read only.', timeoutSeconds: 30,
    allowedCommandArgv: [], allowWrites: false,
    runner: async () => ({
      exitCode: 0, signal: null, timedOut: false,
      stdout: Buffer.from('API call failed after 3 retries: Parameter validation failed'), stderr: Buffer.alloc(0),
    }),
  });
  assert.equal(providerFailure.exitCode, 1);
  assert.match(providerFailure.stderr, /inference failed/);
});

test('Hermes task execution pins validated provider and model routing', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-hermes-model-'));
  const previousProvider = process.env.DHARMA_HERMES_PROVIDER;
  const previousModel = process.env.DHARMA_HERMES_MODEL;
  const previousProject = process.env.DHARMA_HERMES_VERTEX_PROJECT_ID;
  const previousRegion = process.env.DHARMA_HERMES_VERTEX_REGION;
  let argv: string[] = [];
  let environment: Record<string, string> = {};
  process.env.DHARMA_HERMES_PROVIDER = 'vertex';
  process.env.DHARMA_HERMES_MODEL = 'google/gemini-3.7-flash';
  process.env.DHARMA_HERMES_VERTEX_PROJECT_ID = 'dharma-staging-byok-f6f29e';
  process.env.DHARMA_HERMES_VERTEX_REGION = 'global';
  try {
    await executeProviderTask({
      provider: 'hermes', workspace: root, instructions: 'Read package.json.', timeoutSeconds: 30,
      allowedCommandArgv: [], allowWrites: false,
      runner: async (input) => {
        argv = input.argv;
        environment = input.environment || {};
        return { exitCode: 0, signal: null, timedOut: false, stdout: Buffer.from('Bounded summary'), stderr: Buffer.alloc(0) };
      },
    });
  } finally {
    if (previousProvider === undefined) delete process.env.DHARMA_HERMES_PROVIDER;
    else process.env.DHARMA_HERMES_PROVIDER = previousProvider;
    if (previousModel === undefined) delete process.env.DHARMA_HERMES_MODEL;
    else process.env.DHARMA_HERMES_MODEL = previousModel;
    if (previousProject === undefined) delete process.env.DHARMA_HERMES_VERTEX_PROJECT_ID;
    else process.env.DHARMA_HERMES_VERTEX_PROJECT_ID = previousProject;
    if (previousRegion === undefined) delete process.env.DHARMA_HERMES_VERTEX_REGION;
    else process.env.DHARMA_HERMES_VERTEX_REGION = previousRegion;
  }
  assert.deepEqual(argv.slice(argv.indexOf('--provider'), argv.indexOf('--provider') + 2), ['--provider', 'vertex']);
  assert.deepEqual(argv.slice(argv.indexOf('--model'), argv.indexOf('--model') + 2), ['--model', 'google/gemini-3.7-flash']);
  assert.equal(environment.VERTEX_PROJECT_ID, 'dharma-staging-byok-f6f29e');
  assert.equal(environment.VERTEX_REGION, 'global');
});

test('Claude task execution pins a validated configured model', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-provider-model-'));
  const previous = process.env.DHARMA_CLAUDE_MODEL;
  let argv: string[] = [];
  process.env.DHARMA_CLAUDE_MODEL = 'claude-sonnet-5';
  try {
    await executeProviderTask({
      provider: 'claude', workspace: root, instructions: 'Read package.json.', timeoutSeconds: 30,
      allowedCommandArgv: [], allowWrites: false,
      runner: async (input) => {
        argv = input.argv;
        return { exitCode: 0, signal: null, timedOut: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      },
    });
  } finally {
    if (previous === undefined) delete process.env.DHARMA_CLAUDE_MODEL;
    else process.env.DHARMA_CLAUDE_MODEL = previous;
  }
  assert.deepEqual(argv.slice(argv.indexOf('--model'), argv.indexOf('--model') + 2), ['--model', 'claude-sonnet-5']);
});

test('Claude task execution rejects an unsafe model selector', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-provider-model-'));
  const previous = process.env.DHARMA_CLAUDE_MODEL;
  process.env.DHARMA_CLAUDE_MODEL = 'claude-sonnet-5 --dangerously-skip-permissions';
  try {
    await assert.rejects(() => executeProviderTask({
      provider: 'claude', workspace: root, instructions: 'Read package.json.', timeoutSeconds: 30,
      allowedCommandArgv: [], allowWrites: false,
    }), /DHARMA_CLAUDE_MODEL is invalid/);
  } finally {
    if (previous === undefined) delete process.env.DHARMA_CLAUDE_MODEL;
    else process.env.DHARMA_CLAUDE_MODEL = previous;
  }
});

test('knowledge queries remove write-capable provider tools', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-provider-readonly-'));
  const observed: Array<{ provider: string; argv: string[] }> = [];
  for (const provider of ['codex', 'claude'] as const) {
    await executeProviderTask({
      provider,
      workspace: root,
      instructions: 'Summarize the repository architecture without changing files.',
      timeoutSeconds: 30,
      allowedCommandArgv: [],
      allowWrites: false,
      runner: async (input) => {
        observed.push({ provider, argv: input.argv });
        return { exitCode: 0, signal: null, timedOut: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) };
      },
    });
  }
  assert.ok(observed[0]?.argv.includes('read-only'));
  assert.equal(observed[0]?.argv.includes('workspace-write'), false);
  const claudeAllowedTools = observed[1]?.argv[observed[1]?.argv.indexOf('--allowedTools') + 1];
  assert.equal(claudeAllowedTools, 'Read');
});

test('provider runner completes on a terminal JSON result without a trailing newline', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-provider-'));
  const result = await defaultProcessRunner({
    command: process.execPath,
    argv: ['-e', 'process.stdout.write(JSON.stringify({type:"result",subtype:"success",is_error:false}));setInterval(()=>{},1000)'],
    cwd: root,
    stdin: '',
    timeoutMs: 5_000,
    completeOnResultJson: true,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.signal, null);
  assert.equal(result.timedOut, false);
});

test('provider runner completes a Codex task on turn.completed without waiting for the wrapper process', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-provider-codex-terminal-'));
  const result = await defaultProcessRunner({
    command: process.execPath,
    argv: ['-e', 'process.stdout.write(JSON.stringify({type:"turn.completed",usage:{input_tokens:1,output_tokens:1}}));setInterval(()=>{},1000)'],
    cwd: root,
    stdin: '',
    timeoutMs: 5_000,
    completeOnResultJson: true,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.signal, null);
  assert.equal(result.timedOut, false);
});

test('provider runner force-terminates a Codex wrapper that ignores SIGTERM after turn.completed', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-provider-codex-terminal-escalation-'));
  const result = await defaultProcessRunner({
    command: process.execPath,
    argv: ['-e', 'process.on("SIGTERM",()=>{});process.stdout.write(JSON.stringify({type:"turn.completed",usage:{input_tokens:1,output_tokens:1}}));setInterval(()=>{},1000)'],
    cwd: root,
    stdin: '',
    timeoutMs: 5_000,
    completeOnResultJson: true,
  });
  assert.equal(result.exitCode, 0);
  assert.equal(result.signal, null);
  assert.equal(result.timedOut, false);
});

test('provider runner timeout terminates descendant processes', async (t) => {
  for (const startupDelay of [0, 250]) {
    await t.test(`controlled startup delay ${startupDelay}ms`, async (childTest) => {
      const root = await mkdtemp(join(tmpdir(), 'dharma-provider-tree-'));
      const pidPath = join(root, 'descendant.pid');
      childTest.after(async () => { await rm(pidPath, { force: true }); await rmdir(root); });
      const childScript = 'setInterval(()=>{},1000)';
      const parentScript = [
        'const {spawn}=require("node:child_process");',
        `setTimeout(()=>{const child=spawn(process.execPath,["-e",${JSON.stringify(childScript)}],{stdio:"ignore"});`,
        'require("node:fs").writeFileSync(process.argv[1],String(child.pid));',
        'process.stdout.write(String(child.pid));setInterval(()=>{},1000);',
        `},${startupDelay});`,
      ].join('');
      // Keep the actual 150ms timeout pending until the fixture has a live descendant.
      childTest.mock.timers.enable({ apis: ['setTimeout'] });
      const running = defaultProcessRunner({ command: process.execPath, argv: ['-e', parentScript, pidPath],
        cwd: root, stdin: '', timeoutMs: 150 });
      let descendantPid = 0;
      try {
        for (let attempt = 0; attempt < 250; attempt++) {
          try { descendantPid = Number(await readFile(pidPath, 'utf8')); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
          if (Number.isInteger(descendantPid) && descendantPid > 0) break;
          await new Promise<void>((done) => {
            const interval = setInterval(() => { clearInterval(interval); done(); }, 20);
          });
        }
        assert.ok(Number.isInteger(descendantPid) && descendantPid > 0, 'fixture did not start a descendant');
        process.kill(descendantPid, 0);
        childTest.mock.timers.tick(150);
        assert.equal((await running).timedOut, true);
      } finally {
        childTest.mock.timers.tick(150);
        childTest.mock.timers.reset();
        await running;
      }
      let alive = true;
      for (let attempt = 0; attempt < 20 && alive; attempt += 1) {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 100));
        try { process.kill(descendantPid, 0); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') alive = false;
          else throw error;
        }
      }
      assert.equal(alive, false, `descendant process ${descendantPid} survived timeout containment`);
    });
  }
});

test('Codex task execution ignores the operator exec-policy rules in both sandbox modes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-codex-rules-'));
  for (const allowWrites of [true, false]) {
    let argv: string[] = [];
    await executeProviderTask({
      provider: 'codex', workspace: root, instructions: 'Read the repository.', timeoutSeconds: 30,
      allowedCommandArgv: [], allowWrites,
      runner: async (input) => {
        argv = input.argv as string[];
        return { exitCode: 0, signal: null, timedOut: false, stdout: Buffer.from('{"type":"result"}\n'), stderr: Buffer.alloc(0) };
      },
    });
    assert.ok(argv.includes('--ignore-rules'), `missing --ignore-rules when allowWrites is ${allowWrites}`);
  }
});
