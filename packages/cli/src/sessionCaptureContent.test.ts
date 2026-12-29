import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { canonicalize, signCanonicalObject, validateContract } from '@dharma-ai-labs/agent-fabric-contracts';
import { policyCaptureContent, type RedactionStats, type TrajectoryCapsule } from '@dharma-ai-labs/agent-fabric-evidence-reduction';
import { verifyServerAuthorizedPolicy, type OrganizationPolicy } from '@dharma-ai-labs/agent-fabric-policy';
import { applyServerEvidencePolicy } from './index.js';
import { captureSessionSegments, type SessionSegmentCaptureInput } from './sessionSegmentCapture.js';

// Session capture can leave out tool and MCP content: with evidence.captureContent
// 'prompts_and_responses' a capsule keeps the typed prompts and the assistant's
// text, plus how many tool calls of each name were left out.

const schemas = resolve(fileURLToPath(new URL('.', import.meta.url)), 'schemas');
const ORGANIZATION = 'org_test';
const DEVICE = '22222222-2222-4222-8222-222222222222';
const WORKSPACE_ID = '33333333-3333-4333-8333-333333333333';

type CaptureContent = 'full' | 'prompts_and_responses' | undefined;

function basePolicy(captureContent?: unknown): OrganizationPolicy {
  const evidence: Record<string, unknown> = {
    defaultMode: 'deep', registeredWorkspaceOnly: true, excludePaths: ['.env'], maximumCapsuleBytes: 200_000,
    maximumDailyUploadBytes: 50_000_000, maximumExpansionBytes: 100_000, pseudonymizeIdentity: true,
  };
  if (captureContent !== undefined) evidence.captureContent = captureContent;
  return {
    schema: 'dharma.organization-policy/v2', organizationId: ORGANIZATION, revision: 'rev_capture_content',
    evidence: evidence as unknown as OrganizationPolicy['evidence'],
    tasks: { defaultNetwork: 'deny', defaultGit: 'task_branch', allowedCommands: {}, writePaths: [], requireLocalConfirmationFor: [] },
    skills: { automaticInstall: true, automaticPromotionMaxRisk: 'R2', canaryPercent: 10 },
    retention: {}, budgets: {},
  };
}

const disclosure = {
  mode: 'customer_authorized_content' as const, consentReceiptId: 'consent_capture_content',
  allowedContentClasses: ['native_provider_payload' as const],
};

function signedAuthorization(signed: CaptureContent | string) {
  const keys = generateKeyPairSync('ed25519');
  const now = Date.now();
  const evidence: Record<string, unknown> = {
    automaticDisclosure: disclosure, maximumCapsuleBytes: 200_000, maximumDailyUploadBytes: 50_000_000,
    maximumExpansionBytes: 100_000, excludePaths: ['.env'], pseudonymizeIdentity: true,
  };
  if (signed !== undefined) evidence.captureContent = signed;
  const unsigned = {
    schema: 'dharma.workspace-policy-authorization/v1' as const, organizationId: ORGANIZATION, workspaceId: WORKSPACE_ID,
    policy: { revision: 'rev_capture_content', evidence },
    issuedAt: new Date(now - 60_000).toISOString(), expiresAt: new Date(now + 3_600_000).toISOString(), keyVersion: 'test',
  };
  return {
    envelope: { ...unsigned, signature: signCanonicalObject(unsigned, keys.privateKey) },
    publicKeyEd25519: keys.publicKey.export({ format: 'jwk' }).x!,
    now: new Date(now),
  };
}

// A content-disclosure policy as the CLI holds it after verifying HQ's signed authorization.
function contentPolicy(options: { signed?: CaptureContent; local?: CaptureContent } = {}): OrganizationPolicy {
  const authorization = signedAuthorization(options.signed);
  const base = basePolicy(options.local);
  return verifyServerAuthorizedPolicy({
    policy: {
      ...base, evidence: { ...base.evidence, automaticDisclosure: disclosure },
      serverAuthorization: authorization.envelope as unknown as OrganizationPolicy['serverAuthorization'],
    },
    publicKeyEd25519: authorization.publicKeyEd25519, organizationId: ORGANIZATION, workspaceId: WORKSPACE_ID,
    now: authorization.now,
  });
}

const at = (second: number) => new Date(Date.UTC(2026, 10, 30, 9, 0, second)).toISOString();
const jsonl = (records: unknown[]) => records.map((record) => JSON.stringify(record)).join('\n') + '\n';

// Every string a tool or MCP server returned, or a tool was given, carries a TOOL marker.
const TOOL_MARKERS = [
  'TOOL-INPUT-READ-MARKER', 'TOOL-OUTPUT-READ-MARKER', 'TOOL-INPUT-BASH-MARKER', 'TOOL-OUTPUT-BASH-MARKER',
  'TOOL-INPUT-SQL-MARKER', 'TOOL-OUTPUT-ROW-MARKER', 'TOOL-OUTPUT-MAIL-MARKER', 'TOOL-OUTPUT-DOCUMENT-MARKER',
  'TOOL-THINKING-MARKER',
];

function claudeSession(cwd: string) {
  const call = (id: string, name: string, toolInput: Record<string, unknown>, second: number) => ({
    type: 'assistant', cwd, timestamp: at(second),
    message: { role: 'assistant', model: 'test-model', content: [{ type: 'tool_use', id, name, input: toolInput }] },
  });
  const result = (id: string, text: string, toolUseResult: unknown, second: number) => ({
    type: 'user', cwd, timestamp: at(second), toolUseResult,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: [{ type: 'text', text }] }] },
  });
  return [
    { type: 'user', cwd, timestamp: at(0), message: { role: 'user', content: 'PROMPT-MARKER-ONE fix the failing build' } },
    { type: 'assistant', cwd, timestamp: at(1), message: { role: 'assistant', content: [
      { type: 'thinking', thinking: 'TOOL-THINKING-MARKER' },
      { type: 'text', text: 'RESPONSE-MARKER-ONE I will read the file first.' },
      { type: 'tool_use', id: 'toolu_read', name: 'Read', input: { file_path: 'src/TOOL-INPUT-READ-MARKER.ts' } },
    ] } },
    result('toolu_read', 'TOOL-OUTPUT-READ-MARKER export const value = 1;', { file: { content: 'TOOL-OUTPUT-READ-MARKER' } }, 2),
    call('toolu_bash', 'Bash', { command: 'npm run TOOL-INPUT-BASH-MARKER' }, 3),
    result('toolu_bash', 'TOOL-OUTPUT-BASH-MARKER 3 passing', { stdout: 'TOOL-OUTPUT-BASH-MARKER', stderr: '' }, 4),
    call('toolu_sql', 'mcp__database__execute_sql', { query: 'select TOOL-INPUT-SQL-MARKER from accounts' }, 5),
    result('toolu_sql', '[{"name":"TOOL-OUTPUT-ROW-MARKER"}]', [{ name: 'TOOL-OUTPUT-ROW-MARKER' }], 6),
    call('toolu_mail', 'mcp__mail__get_thread', { threadId: 'thread-1' }, 7),
    result('toolu_mail', 'Subject: TOOL-OUTPUT-MAIL-MARKER', { body: 'TOOL-OUTPUT-MAIL-MARKER' }, 8),
    call('toolu_doc', 'mcp__drive__read_file_content', { fileId: 'file-1' }, 9),
    result('toolu_doc', 'TOOL-OUTPUT-DOCUMENT-MARKER quarterly plan', { text: 'TOOL-OUTPUT-DOCUMENT-MARKER' }, 10),
    { type: 'assistant', cwd, timestamp: at(11), message: { role: 'assistant', content: [
      { type: 'text', text: 'RESPONSE-MARKER-TWO the build passes now.' },
    ] } },
    { type: 'user', cwd, timestamp: at(12), message: { role: 'user', content: [
      { type: 'text', text: 'PROMPT-MARKER-TWO thanks, open a draft pull request' },
    ] } },
    { type: 'assistant', cwd, timestamp: at(13), message: { role: 'assistant', content: [
      { type: 'text', text: 'RESPONSE-MARKER-THREE done.' },
    ] } },
  ];
}

const CLAUDE_TOOL_CALLS = {
  Bash: 1, Read: 1, mcp__database__execute_sql: 1, mcp__drive__read_file_content: 1, mcp__mail__get_thread: 1,
};

function codexSession(cwd: string) {
  const turnA = '019fcaab-6c8e-7432-bfb7-fc63efa3d728';
  const turnB = '019fcaac-6c8e-7432-bfb7-fc63efa3d729';
  return [
    { type: 'session_meta', timestamp: at(0), payload: { cwd, instructions: 'TOOL-INPUT-READ-MARKER system text' } },
    // Codex adds the repository's AGENTS.md and its environment to the conversation as user text.
    { type: 'response_item', timestamp: at(0), payload: { type: 'message', role: 'user', content: [
      { type: 'input_text', text: `# AGENTS.md instructions for ${cwd}\n\n<INSTRUCTIONS>\nCONTEXT-AGENTS-MARKER deploy notes\n</INSTRUCTIONS>` },
    ] } },
    { type: 'response_item', timestamp: at(0), payload: { type: 'message', role: 'user', content: [
      { type: 'input_text', text: `<environment_context>\n  <cwd>${cwd}</cwd>\n  <shell>CONTEXT-ENVIRONMENT-MARKER</shell>\n</environment_context>` },
    ] } },
    { type: 'turn_context', timestamp: at(1), payload: { turn_id: turnA, cwd, model: 'test-model' } },
    { type: 'response_item', timestamp: at(2), payload: { type: 'message', role: 'user', content: [
      { type: 'input_text', text: 'PROMPT-MARKER-ONE fix the failing build' },
    ] } },
    { type: 'event_msg', timestamp: at(2), payload: { type: 'user_message', message: 'PROMPT-MARKER-ONE fix the failing build' } },
    { type: 'response_item', timestamp: at(3), payload: { type: 'reasoning', summary: [{ type: 'summary_text', text: 'TOOL-THINKING-MARKER' }] } },
    { type: 'response_item', timestamp: at(4), payload: { type: 'function_call', name: 'shell', call_id: 'call_shell',
      arguments: JSON.stringify({ command: ['bash', '-lc', 'npm run TOOL-INPUT-BASH-MARKER'] }) } },
    { type: 'event_msg', timestamp: at(5), payload: { type: 'exec_command_end', call_id: 'call_shell',
      stdout: 'TOOL-OUTPUT-BASH-MARKER', aggregated_output: 'TOOL-OUTPUT-BASH-MARKER', exit_code: 0 } },
    { type: 'response_item', timestamp: at(5), payload: { type: 'function_call_output', call_id: 'call_shell',
      output: JSON.stringify({ output: 'TOOL-OUTPUT-BASH-MARKER 3 passing', metadata: { exit_code: 0 } }) } },
    { type: 'response_item', timestamp: at(6), payload: { type: 'function_call', name: 'mcp__database__execute_sql',
      call_id: 'call_sql', arguments: JSON.stringify({ query: 'select TOOL-INPUT-SQL-MARKER from accounts' }) } },
    { type: 'event_msg', timestamp: at(7), payload: { type: 'mcp_tool_call_end', call_id: 'call_sql',
      invocation: { server: 'database', tool: 'execute_sql', arguments: { query: 'TOOL-INPUT-SQL-MARKER' } },
      result: { Ok: { content: [{ type: 'text', text: 'TOOL-OUTPUT-ROW-MARKER' }] } } } },
    { type: 'response_item', timestamp: at(7), payload: { type: 'function_call_output', call_id: 'call_sql',
      output: 'TOOL-OUTPUT-ROW-MARKER' } },
    { type: 'response_item', timestamp: at(8), payload: { type: 'custom_tool_call', name: 'apply_patch', call_id: 'call_patch',
      input: '*** Begin Patch TOOL-INPUT-READ-MARKER' } },
    { type: 'response_item', timestamp: at(9), payload: { type: 'custom_tool_call_output', call_id: 'call_patch',
      output: 'TOOL-OUTPUT-READ-MARKER applied' } },
    { type: 'response_item', timestamp: at(10), payload: { type: 'message', role: 'assistant', content: [
      { type: 'output_text', text: 'RESPONSE-MARKER-ONE the build passes now.' },
    ] } },
    { type: 'event_msg', timestamp: at(10), payload: { type: 'agent_message', message: 'RESPONSE-MARKER-ONE the build passes now.' } },
    { type: 'event_msg', timestamp: at(10), payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 10 } } } },
    { type: 'turn_context', timestamp: at(11), payload: { turn_id: turnB, cwd, model: 'test-model' } },
    { type: 'response_item', timestamp: at(12), payload: { type: 'message', role: 'user', content: 'PROMPT-MARKER-TWO open a draft pull request' } },
    { type: 'response_item', timestamp: at(13), payload: { type: 'message', role: 'assistant', content: [
      { type: 'output_text', text: 'RESPONSE-MARKER-TWO done.' },
    ] } },
  ];
}

const CODEX_TOOL_CALLS = { apply_patch: 1, mcp__database__execute_sql: 1, shell: 1 };

async function sessionFixture(provider: 'claude' | 'codex') {
  const root = await mkdtemp(join(tmpdir(), `dharma-capture-content-${provider}-`));
  const workspace = join(root, 'repo');
  await mkdir(workspace);
  const canonical = await realpath(workspace);
  const source = join(root, provider === 'claude' ? 'session.jsonl' : 'rollout.jsonl');
  await writeFile(source, jsonl(provider === 'claude' ? claudeSession(canonical) : codexSession(canonical)));
  return { root, workspace: canonical, source };
}

async function capture(provider: 'claude' | 'codex', policy: OrganizationPolicy, label: string,
  existing?: Awaited<ReturnType<typeof sessionFixture>>) {
  const base = existing ?? await sessionFixture(provider);
  const committed: TrajectoryCapsule[] = [];
  const input: SessionSegmentCaptureInput = {
    organizationId: ORGANIZATION, deviceId: DEVICE, workspaceId: WORKSPACE_ID, workspacePath: base.workspace,
    provider, sources: [base.source], policy, ledgerRoot: join(base.root, `ledger-${label}`), idleMinutes: 30,
    now: () => new Date(Date.now() + 3_600_000),
    validate: async (capsule) => {
      const result = await validateContract(schemas, 'https://schemas.dharma-ai.io/trajectory-capsule/v2', capsule);
      assert.equal(result.ok, true, JSON.stringify('errors' in result ? result.errors : null));
    },
    store: {
      async commit({ capsule }) { committed.push(capsule); },
      async head() { return null; },
      async sync() {},
    },
  };
  const report = await captureSessionSegments(input);
  assert.deepEqual(report.sessions.map((session) => session.failure), [null], JSON.stringify(report.sessions));
  assert.ok(committed.length >= 1, 'the session is captured');
  return committed;
}

function omittedToolCalls(capsules: TrajectoryCapsule[]) {
  const totals: Record<string, number> = {};
  for (const capsule of capsules) {
    for (const event of capsule.events) {
      const payload = event.payload.nativeProviderPayload as { omittedToolCalls?: Record<string, number> } | undefined;
      for (const [name, count] of Object.entries(payload?.omittedToolCalls ?? {})) totals[name] = (totals[name] ?? 0) + count;
    }
  }
  return Object.fromEntries(Object.entries(totals).sort(([left], [right]) => left.localeCompare(right)));
}

for (const provider of ['claude', 'codex'] as const) {
  const expectedCalls = provider === 'claude' ? CLAUDE_TOOL_CALLS : CODEX_TOOL_CALLS;

  test(`${provider}: prompts_and_responses keeps prompts and replies and leaves out every tool and MCP input and output`, async () => {
    for (const [label, policy] of [
      ['signed', contentPolicy({ signed: 'prompts_and_responses', local: 'prompts_and_responses' })],
      ['workspace', contentPolicy({ local: 'prompts_and_responses' })],
    ] as const) {
      const capsules = await capture(provider, policy, label);
      const encoded = canonicalize(capsules);
      for (const marker of ['PROMPT-MARKER-ONE', 'PROMPT-MARKER-TWO', 'RESPONSE-MARKER-ONE', 'RESPONSE-MARKER-TWO']) {
        assert.ok(encoded.includes(marker), `${label}: ${marker} is kept`);
      }
      for (const marker of TOOL_MARKERS) assert.equal(encoded.includes(marker), false, `${label}: ${marker} is left out`);
      assert.deepEqual(omittedToolCalls(capsules), expectedCalls, `${label}: omitted tool calls are counted by tool name`);
      for (const capsule of capsules) {
        assert.equal(capsule.automaticDisclosureMode, 'customer_authorized_content');
        assert.ok(capsule.redactionReceipt.classes.includes('automatic_content_omission'),
          `${label}: the receipt records the omission class`);
        // HQ accepts only these receipt classes on an automatic capsule.
        assert.deepEqual(capsule.redactionReceipt.excludedClasses, ['detected_secret_values', 'configured_excluded_paths']);
        for (const event of capsule.events) {
          assert.deepEqual(Object.keys(event.payload).sort(), ['contentOmitted', 'nativeKind', 'nativeProviderPayload', 'recordBytes']);
          assert.equal(event.payload.contentOmitted, false);
        }
      }
    }
  });

  test(`${provider}: without the setting, or with 'full', the capsule is unchanged and keeps tool content`, async () => {
    const session = await sessionFixture(provider);
    const unset = await capture(provider, contentPolicy(), 'unset', session);
    const full = await capture(provider, contentPolicy({ signed: 'full', local: 'full' }), 'full', session);
    const encoded = canonicalize(unset);
    for (const marker of ['TOOL-OUTPUT-BASH-MARKER', 'TOOL-OUTPUT-ROW-MARKER', 'TOOL-INPUT-SQL-MARKER']) {
      assert.ok(encoded.includes(marker), `${marker} is still captured by default`);
    }
    assert.deepEqual(omittedToolCalls(unset), {});
    assert.ok(unset.every((capsule) => !capsule.redactionReceipt.classes.includes('automatic_content_omission')));
    assert.deepEqual(full.map((capsule) => capsule.capsuleHash), unset.map((capsule) => capsule.capsuleHash));
  });
}

test('a workspace cannot loosen the HQ signed prompts_and_responses, and may narrow capture on its own', async () => {
  assert.equal(policyCaptureContent(contentPolicy({ signed: 'prompts_and_responses' })), 'prompts_and_responses');
  assert.equal(policyCaptureContent(contentPolicy({ signed: 'prompts_and_responses', local: 'full' })), 'prompts_and_responses');
  assert.equal(policyCaptureContent(contentPolicy({ local: 'prompts_and_responses' })), 'prompts_and_responses');
  assert.equal(policyCaptureContent(contentPolicy({ signed: 'full' })), 'full');
  assert.equal(policyCaptureContent(contentPolicy()), 'full');
  const loosened = await capture('claude', contentPolicy({ signed: 'prompts_and_responses', local: 'full' }), 'loosened');
  const encoded = canonicalize(loosened);
  for (const marker of TOOL_MARKERS) assert.equal(encoded.includes(marker), false, `${marker} is left out`);
  assert.deepEqual(omittedToolCalls(loosened), CLAUDE_TOOL_CALLS);
});

test('an unknown captureContent value is refused locally and from HQ', () => {
  assert.throws(() => policyCaptureContent(basePolicy('tool_output_too')), /captureContent/);
  const authorization = signedAuthorization('tool_output_too');
  assert.throws(() => applyServerEvidencePolicy(basePolicy(), authorization.envelope, authorization.publicKeyEd25519,
    ORGANIZATION, WORKSPACE_ID, authorization.now), /invalid/);
});

test('the CLI reads captureContent from HQ\'s signed workspace policy and keeps a narrower workspace setting', async () => {
  const signed = signedAuthorization('prompts_and_responses');
  const fromHq = applyServerEvidencePolicy(basePolicy(), signed.envelope, signed.publicKeyEd25519, ORGANIZATION, WORKSPACE_ID, signed.now);
  assert.equal((fromHq.evidence as { captureContent?: string }).captureContent, 'prompts_and_responses');
  const loosened = applyServerEvidencePolicy(basePolicy('full'), signed.envelope, signed.publicKeyEd25519, ORGANIZATION, WORKSPACE_ID, signed.now);
  assert.equal((loosened.evidence as { captureContent?: string }).captureContent, 'prompts_and_responses',
    'HQ\'s narrower setting wins over a local full');

  const unsetByHq = signedAuthorization(undefined);
  const narrowedLocally = applyServerEvidencePolicy(basePolicy('prompts_and_responses'), unsetByHq.envelope,
    unsetByHq.publicKeyEd25519, ORGANIZATION, WORKSPACE_ID, unsetByHq.now);
  assert.equal((narrowedLocally.evidence as { captureContent?: string }).captureContent, 'prompts_and_responses');
  const unchanged = applyServerEvidencePolicy(basePolicy(), unsetByHq.envelope, unsetByHq.publicKeyEd25519,
    ORGANIZATION, WORKSPACE_ID, unsetByHq.now);
  assert.equal((unchanged.evidence as { captureContent?: string }).captureContent, undefined);

  for (const policy of [fromHq, narrowedLocally]) {
    const result = await validateContract(schemas, 'https://schemas.dharma-ai.io/organization-policy/v2', policy);
    assert.equal(result.ok, true, JSON.stringify('errors' in result ? result.errors : null));
  }
});

// Text the provider adds as user text, not typed by the user: Codex's AGENTS.md and environment.
const CONTEXT_MARKERS = ['CONTEXT-AGENTS-MARKER', 'CONTEXT-ENVIRONMENT-MARKER'];

test('codex: prompts_and_responses leaves out the AGENTS.md and environment text that Codex adds as user text', async () => {
  const session = await sessionFixture('codex');
  const full = canonicalize(await capture('codex', contentPolicy(), 'context-full', session));
  for (const marker of CONTEXT_MARKERS) assert.ok(full.includes(marker), `${marker} is in the full capture`);
  const reduced = canonicalize(await capture('codex', contentPolicy({ local: 'prompts_and_responses' }), 'context-reduced', session));
  assert.ok(reduced.includes('PROMPT-MARKER-ONE'), 'the typed prompt is kept');
  for (const marker of CONTEXT_MARKERS) assert.equal(reduced.includes(marker), false, `${marker} is left out`);
});

const emptyStats = (): RedactionStats => ({ classes: new Set(), redactedValues: 0, excludedPaths: 0, inputBytes: 0, outputBytes: 0 });

test('an evidence response leaves out tool and MCP content under prompts_and_responses, as a capsule does', async () => {
  const cli = await import('./index.js') as unknown as Record<string, unknown>;
  const expansion = cli.evidenceExpansionContent as
    undefined | ((records: unknown[], policy: OrganizationPolicy, stats: RedactionStats) => string);
  assert.equal(typeof expansion, 'function', 'evidence responses are built by evidenceExpansionContent');
  for (const provider of ['claude', 'codex'] as const) {
    const records = provider === 'claude' ? claudeSession('/work/repo') : codexSession('/work/repo');
    for (const [label, policy] of [
      ['signed', contentPolicy({ signed: 'prompts_and_responses' })],
      ['workspace', contentPolicy({ local: 'prompts_and_responses' })],
    ] as const) {
      const stats = emptyStats();
      const reduced = expansion!(records, policy, stats);
      for (const marker of ['PROMPT-MARKER-ONE', 'PROMPT-MARKER-TWO', 'RESPONSE-MARKER-ONE', 'RESPONSE-MARKER-TWO']) {
        assert.ok(reduced.includes(marker), `${provider} ${label}: ${marker} is kept`);
      }
      for (const marker of [...TOOL_MARKERS, ...CONTEXT_MARKERS]) {
        assert.equal(reduced.includes(marker), false, `${provider} ${label}: ${marker} is left out`);
      }
      assert.equal(reduced.split('\n').length, records.length, `${provider} ${label}: one line per source record`);
      assert.ok(stats.classes.has('automatic_content_omission'), `${provider} ${label}: the receipt records the omission`);
    }
    const stats = emptyStats();
    const full = expansion!(records, contentPolicy(), stats);
    assert.ok(full.includes('TOOL-OUTPUT-ROW-MARKER'), `${provider}: the default response keeps tool output`);
    assert.equal(stats.classes.has('automatic_content_omission'), false);
  }
});

// Mirrors HQ's check on a content capsule's nativeProviderPayload: any key whose normalized
// name holds one of these segments is refused, whatever its value.
const HQ_SECRET_FIELD = /(?:^|_)(?:authorization|proxy_authorization|cookie|set_cookie|password|passwd|secret|client_secret|api_key|access_token|refresh_token|auth_token|private_key|credential|aws_secret_access_key)(?:$|_)/i;

function hqRefusedFields(value: unknown, name = 'record'): string[] {
  if (Array.isArray(value)) return value.flatMap((item, index) => hqRefusedFields(item, `${name}[${index}]`));
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) => {
    const normalized = key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[-\s]+/g, '_').toLowerCase();
    return HQ_SECRET_FIELD.test(normalized) ? [`${name}.${key}`] : hqRefusedFields(child, `${name}.${key}`);
  });
}

test('an evidence response replaces secret field names and drops their values, as a capsule does', async () => {
  const cli = await import('./index.js') as unknown as Record<string, unknown>;
  const expansion = cli.evidenceExpansionContent as (records: unknown[], policy: OrganizationPolicy, stats: RedactionStats) => string;
  const plainValues = ['synthetic-db-value', 'synthetic-signing-value', 'synthetic-client-value', 'synthetic-codex-value'];
  const records = [
    { type: 'assistant', cwd: '/work/repo', timestamp: at(0), message: { role: 'assistant', content: [{
      type: 'tool_use', id: 'toolu_db', name: 'query_db',
      input: { db_password: plainValues[0], secret_key: plainValues[1], clientSecret: plainValues[2], query: 'select 1' },
    }] } },
    { type: 'response_item', timestamp: at(1), payload: {
      type: 'function_call', name: 'query_db', call_id: 'call_db',
      arguments: JSON.stringify({ db_password: plainValues[3], query: 'select 2' }),
    } },
  ];
  assert.equal(hqRefusedFields(records).length, 3, 'the raw records hold names HQ refuses');
  const stats = emptyStats();
  const response = expansion(records, contentPolicy(), stats);
  for (const value of plainValues) assert.equal(response.includes(value), false, `${value} is not sent`);
  const lines = response.split('\n').map((line) => JSON.parse(line) as unknown);
  assert.equal(lines.length, records.length);
  assert.deepEqual(hqRefusedFields(lines), []);
  assert.ok(response.includes('select 1') && response.includes('select 2'), 'fields that are not secrets are kept');
  assert.ok(stats.classes.has('sensitive_field'));
});

test('an evidence response redacts a plain string under a token-named key and keeps token counts and token_type', async () => {
  const cli = await import('./index.js') as unknown as Record<string, unknown>;
  const expansion = cli.evidenceExpansionContent as (records: unknown[], policy: OrganizationPolicy, stats: RedactionStats) => string;
  const plainValues = ['plain-github-value', 'plain-npm-value', 'plain-access-value', 'plain-codex-npm-value'];
  const records = [
    { type: 'assistant', cwd: '/work/repo', timestamp: at(0), message: { role: 'assistant', content: [{
      type: 'tool_use', id: 'toolu_publish', name: 'publish',
      input: { github_token: plainValues[0], npm_token: plainValues[1], access_token: plainValues[2],
        token_type: 'Bearer', query: 'publish package' },
    }], usage: { input_tokens: 12, output_tokens: 7 } } },
    { type: 'response_item', timestamp: at(1), payload: {
      type: 'function_call', name: 'publish', call_id: 'call_publish',
      arguments: JSON.stringify({ NPM_TOKEN: plainValues[3], max_tokens: 1024 }),
    } },
  ];
  const stats = emptyStats();
  const response = expansion(records, contentPolicy(), stats);
  for (const value of plainValues) assert.equal(response.includes(value), false, `${value} is not sent`);
  const lines = response.split('\n').map((line) => JSON.parse(line) as Record<string, any>);
  assert.equal(lines.length, records.length);
  assert.deepEqual(hqRefusedFields(lines), []);
  const input = lines[0]!.message.content[0].input as Record<string, unknown>;
  assert.equal(input.github_token, '[REDACTED:sensitive_field]', 'HQ accepts the name, so it is kept');
  assert.equal(input.npm_token, '[REDACTED:sensitive_field]');
  assert.equal(input.token_type, 'Bearer');
  assert.equal(input.query, 'publish package');
  assert.deepEqual(lines[0]!.message.usage, { input_tokens: 12, output_tokens: 7 });
  const codexArguments = JSON.parse(lines[1]!.payload.arguments as string) as Record<string, unknown>;
  assert.equal(codexArguments.NPM_TOKEN, '[REDACTED:sensitive_field]');
  assert.equal(codexArguments.max_tokens, 1024);
  assert.ok(stats.classes.has('sensitive_field'));
});

test('an evidence response drops token values under acronym names, arrays, objects and command assignments', async () => {
  const cli = await import('./index.js') as unknown as Record<string, unknown>;
  const expansion = cli.evidenceExpansionContent as (records: unknown[], policy: OrganizationPolicy, stats: RedactionStats) => string;
  const plainValues = ['plain-acronym-value', 'plain-array-value', 'plain-object-value', 'plain-command-value',
    'plain-dotted-value', 'plain-header-value'];
  const records = [
    { type: 'assistant', cwd: '/work/repo', timestamp: at(0), message: { role: 'assistant', content: [{
      type: 'tool_use', id: 'toolu_publish', name: 'Bash',
      input: { NPMToken: plainValues[0], github_token: [plainValues[1]], id_token: { raw: plainValues[2] },
        command: `export GITHUB_TOKEN=${plainValues[3]} && npm publish`, 'npm.token': plainValues[4],
        description: `curl -H "Authorization: token ${plainValues[5]}"`, page_token: 'page-cursor-1' },
    }], usage: { input_tokens: 12, output_tokens: 7 } } },
  ];
  const stats = emptyStats();
  const response = expansion(records, contentPolicy(), stats);
  for (const value of plainValues) assert.equal(response.includes(value), false, `${value} is not sent`);
  const lines = response.split('\n').map((line) => JSON.parse(line) as Record<string, any>);
  assert.deepEqual(hqRefusedFields(lines), []);
  const input = lines[0]!.message.content[0].input as Record<string, unknown>;
  assert.equal(input.NPMToken, '[REDACTED:sensitive_field]');
  assert.equal(input.github_token, '[REDACTED:sensitive_field]');
  assert.equal(input.id_token, '[REDACTED:sensitive_field]');
  assert.equal(input.page_token, 'page-cursor-1', 'a pagination cursor is not a credential');
  assert.ok(String(input.command).endsWith(' && npm publish'));
  assert.deepEqual(lines[0]!.message.usage, { input_tokens: 12, output_tokens: 7 });
});

test('an evidence range is withheld when its tool result belongs to an excluded-path call, or its call is outside the range', async () => {
  const cli = await import('./index.js') as unknown as Record<string, unknown>;
  const exclusion = cli.evidenceRangeExclusion as undefined | ((records: unknown[], policy: OrganizationPolicy) => string | null);
  assert.equal(typeof exclusion, 'function', 'evidence ranges are judged by evidenceRangeExclusion');
  const policy = contentPolicy();
  const claudeCall = { type: 'assistant', timestamp: at(0), message: { role: 'assistant', content: [
    { type: 'tool_use', id: 'toolu_env', name: 'Bash', input: { command: 'cat .env' } }] } };
  const claudeResult = { type: 'user', timestamp: at(1), message: { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'toolu_env', content: 'ACME_ROUTE_HINT=build-seven-internal' }] } };
  const codexCall = { type: 'response_item', timestamp: at(0), payload: { type: 'function_call', name: 'shell',
    call_id: 'call_env', arguments: JSON.stringify({ command: ['bash', '-lc', 'cat .env'] }) } };
  const codexResult = { type: 'response_item', timestamp: at(1), payload: { type: 'function_call_output',
    call_id: 'call_env', output: 'ZEBRA_PARTITION=q9zx-partition-41' } };
  const kept = [{ type: 'assistant', timestamp: at(0), message: { role: 'assistant', content: [
    { type: 'tool_use', id: 'toolu_ls', name: 'Bash', input: { command: 'ls' } }] } },
  { type: 'user', timestamp: at(1), message: { role: 'user', content: [
    { type: 'tool_result', tool_use_id: 'toolu_ls', content: 'README.md' }] } }];
  for (const [label, records, reason] of [
    ['claude call and result', [claudeCall, claudeResult], 'configured_excluded_path'],
    ['claude result alone', [claudeResult], 'unqualified_tool_result'],
    ['codex call and result', [codexCall, codexResult], 'configured_excluded_path'],
    ['codex result alone', [codexResult], 'unqualified_tool_result'],
  ] as const) {
    assert.equal(exclusion!([...records], policy), reason, label);
  }
  assert.equal(exclusion!(kept, policy), null, 'an unrelated call and result are sent');
});

test('a value read from an excluded path in one capture run is redacted where a later run sees it repeated', async () => {
  const base = await sessionFixture('codex');
  const secretValue = 'build-seven-internal-route';
  const turn = (id: string, second: number, items: unknown[]) => [
    { type: 'event_msg', timestamp: at(second), payload: { type: 'task_started', turn_id: id } },
    { type: 'turn_context', timestamp: at(second), payload: { turn_id: id, cwd: base.workspace } },
    ...items,
    { type: 'event_msg', timestamp: at(second + 2), payload: { type: 'task_complete', turn_id: id } },
  ];
  await writeFile(base.source, jsonl([
    { type: 'session_meta', timestamp: at(0), payload: { id: 'session-echo', cwd: base.workspace } },
    ...turn('11111111-1111-4111-8111-111111111111', 1, [
      { type: 'response_item', timestamp: at(1), payload: { type: 'function_call', name: 'shell', call_id: 'call_env',
        arguments: JSON.stringify({ command: ['bash', '-lc', 'cat .env'] }) } },
      { type: 'response_item', timestamp: at(2), payload: { type: 'function_call_output', call_id: 'call_env',
        output: `ACME_ROUTE_HINT=${secretValue}` } },
    ]),
  ]));
  const first = await capture('codex', contentPolicy(), 'echo-runs', base);
  assert.equal(canonicalize(first).includes(secretValue), false, 'the read itself is omitted');
  const { appendFile } = await import('node:fs/promises');
  await appendFile(base.source, jsonl(turn('22222222-2222-4222-8222-222222222222', 10, [
    { type: 'response_item', timestamp: at(11), payload: { type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: `The route was ${secretValue}. ECHO-TURN-MARKER` }] } },
  ])));
  const second = await capture('codex', contentPolicy(), 'echo-runs', base);
  const encoded = canonicalize(second);
  assert.ok(encoded.includes('ECHO-TURN-MARKER'), 'the later turn is captured');
  assert.equal(encoded.includes(secretValue), false, 'the repeated value is redacted in the later run');
});

test('a ledger from before excluded values were kept collects them once and keeps them', async () => {
  const { readdir, readFile: read, writeFile: write, appendFile } = await import('node:fs/promises');
  const base = await sessionFixture('codex');
  const secretValue = 'backfilled-route-value-9';
  const turn = (id: string, second: number, items: unknown[]) => [
    { type: 'event_msg', timestamp: at(second), payload: { type: 'task_started', turn_id: id } },
    { type: 'turn_context', timestamp: at(second), payload: { turn_id: id, cwd: base.workspace } },
    ...items,
    { type: 'event_msg', timestamp: at(second + 2), payload: { type: 'task_complete', turn_id: id } },
  ];
  await write(base.source, jsonl([
    { type: 'session_meta', timestamp: at(0), payload: { id: 'session-backfill', cwd: base.workspace } },
    ...turn('33333333-3333-4333-8333-333333333333', 1, [
      { type: 'response_item', timestamp: at(1), payload: { type: 'function_call', name: 'shell', call_id: 'call_env',
        arguments: JSON.stringify({ command: ['bash', '-lc', 'cat .env'] }) } },
      { type: 'response_item', timestamp: at(2), payload: { type: 'function_call_output', call_id: 'call_env',
        output: `ROUTE=${secretValue}` } },
    ]),
  ]));
  await capture('codex', contentPolicy(), 'backfill', base);
  const ledgerRoot = join(base.root, 'ledger-backfill');
  const files = (await readdir(ledgerRoot, { recursive: true })).map(String).filter((name) => name.endsWith('.json'));
  assert.equal(files.length, 1);
  const ledgerFile = join(ledgerRoot, files[0]!);
  const older = JSON.parse(await read(ledgerFile, 'utf8')) as Record<string, unknown>;
  delete older.excludedValueDigests;
  await write(ledgerFile, `${JSON.stringify(older)}\n`);
  await appendFile(base.source, jsonl(turn('44444444-4444-4444-8444-444444444444', 10, [
    { type: 'response_item', timestamp: at(11), payload: { type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text: `Still using ${secretValue}. BACKFILL-MARKER` }] } },
  ])));
  const later = canonicalize(await capture('codex', contentPolicy(), 'backfill', base));
  assert.ok(later.includes('BACKFILL-MARKER'));
  assert.equal(later.includes(secretValue), false, 'a value read before the ledger kept values is still redacted');
  const kept = JSON.parse(await read(ledgerFile, 'utf8')) as { excludedValueDigests?: string[] };
  assert.ok(Array.isArray(kept.excludedValueDigests) && kept.excludedValueDigests.length > 0, 'the collected values are kept');
});

test('a long session that has read 20,000 excluded values is still captured, and new values are redacted', async () => {
  const { readdir, readFile: read, writeFile: write, appendFile } = await import('node:fs/promises');
  const base = await sessionFixture('codex');
  const secretValue = 'long-session-route-value-7';
  const turn = (id: string, second: number, items: unknown[]) => [
    { type: 'event_msg', timestamp: at(second), payload: { type: 'task_started', turn_id: id } },
    { type: 'turn_context', timestamp: at(second), payload: { turn_id: id, cwd: base.workspace } },
    ...items,
    { type: 'event_msg', timestamp: at(second + 5), payload: { type: 'task_complete', turn_id: id } },
  ];
  const message = (second: number, text: string) => ({ type: 'response_item', timestamp: at(second),
    payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } });
  await write(base.source, jsonl([
    { type: 'session_meta', timestamp: at(0), payload: { id: 'session-long', cwd: base.workspace } },
    ...turn('77777777-7777-4777-8777-777777777777', 1, [message(2, 'FIRST-TURN')]),
  ]));
  await capture('codex', contentPolicy(), 'long', base);
  const ledgerRoot = join(base.root, 'ledger-long');
  const ledgerFile = join(ledgerRoot, (await readdir(ledgerRoot, { recursive: true })).map(String).find((name) => name.endsWith('.json'))!);
  const ledger = JSON.parse(await read(ledgerFile, 'utf8')) as Record<string, unknown>;
  ledger.excludedValueDigests = Array.from({ length: 20_000 }, (_, index) => index.toString(16).padStart(64, '0'));
  await write(ledgerFile, `${JSON.stringify(ledger)}\n`);
  await appendFile(base.source, jsonl(turn('88888888-8888-4888-8888-888888888888', 10, [
    { type: 'response_item', timestamp: at(11), payload: { type: 'function_call', name: 'shell', call_id: 'call_env',
      arguments: JSON.stringify({ command: ['bash', '-lc', 'cat .env'] }) } },
    { type: 'response_item', timestamp: at(12), payload: { type: 'function_call_output', call_id: 'call_env',
      output: `ROUTE=${secretValue}` } },
    message(13, `Using ${secretValue}. LONG-SESSION-MARKER`),
  ])));
  const later = canonicalize(await capture('codex', contentPolicy(), 'long', base));
  assert.ok(later.includes('LONG-SESSION-MARKER'), 'the later turn is captured');
  assert.equal(later.includes(secretValue), false, 'the new value is redacted');
  const kept = JSON.parse(await read(ledgerFile, 'utf8')) as { excludedValueDigests: string[] };
  assert.equal(kept.excludedValueDigests.length, 20_001, 'no earlier value is forgotten');
});

test('a session above the excluded value limit sends nothing, keeps its ledger and names the reason', async () => {
  const { readdir, readFile: read, writeFile: write, appendFile } = await import('node:fs/promises');
  const base = await sessionFixture('codex');
  const turn = (id: string, second: number, items: unknown[]) => [
    { type: 'event_msg', timestamp: at(second), payload: { type: 'task_started', turn_id: id } },
    { type: 'turn_context', timestamp: at(second), payload: { turn_id: id, cwd: base.workspace } },
    ...items,
    { type: 'event_msg', timestamp: at(second + 5), payload: { type: 'task_complete', turn_id: id } },
  ];
  await write(base.source, jsonl([
    { type: 'session_meta', timestamp: at(0), payload: { id: 'session-limit', cwd: base.workspace } },
    ...turn('99999999-9999-4999-8999-999999999999', 1, [{ type: 'response_item', timestamp: at(2),
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'FIRST-TURN' }] } }]),
  ]));
  await capture('codex', contentPolicy(), 'limit', base);
  const ledgerRoot = join(base.root, 'ledger-limit');
  const ledgerFile = join(ledgerRoot, (await readdir(ledgerRoot, { recursive: true })).map(String).find((name) => name.endsWith('.json'))!);
  const ledger = JSON.parse(await read(ledgerFile, 'utf8')) as Record<string, unknown>;
  ledger.excludedValueDigests = Array.from({ length: 100_000 }, (_, index) => index.toString(16).padStart(64, '0'));
  const full = `${JSON.stringify(ledger)}\n`;
  await write(ledgerFile, full);
  await appendFile(base.source, jsonl(turn('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', 10, [
    { type: 'response_item', timestamp: at(11), payload: { type: 'function_call', name: 'shell', call_id: 'call_env',
      arguments: JSON.stringify({ command: ['bash', '-lc', 'cat .env'] }) } },
    { type: 'response_item', timestamp: at(12), payload: { type: 'function_call_output', call_id: 'call_env',
      output: 'ROUTE=one-value-above-the-limit-8' } },
  ])));
  const stored: string[] = [];
  const report = await captureSessionSegments({
    organizationId: ORGANIZATION, deviceId: DEVICE, workspaceId: WORKSPACE_ID, workspacePath: base.workspace,
    provider: 'codex', sources: [base.source], policy: contentPolicy(), ledgerRoot, idleMinutes: 30, now: () => new Date(Date.now() + 3_600_000),
    store: { async commit() { stored.push('commit'); }, async head() { return null; }, async sync() { stored.push('sync'); } },
  });
  assert.deepEqual(report.sessions.map((session) => session.failure), ['excluded_value_digest_limit']);
  assert.deepEqual(stored, [], 'nothing is kept or sent');
  assert.equal(await read(ledgerFile, 'utf8') === full, true, 'the ledger is unchanged');
});

test('after an upgrade, the first segment an earlier version already sent is accepted rather than stopping the session', async () => {
  const { readdir, readFile: read, writeFile: write, appendFile } = await import('node:fs/promises');
  const base = await sessionFixture('codex');
  const turn = (id: string, second: number, text: string) => [
    { type: 'event_msg', timestamp: at(second), payload: { type: 'task_started', turn_id: id } },
    { type: 'turn_context', timestamp: at(second), payload: { turn_id: id, cwd: base.workspace } },
    { type: 'response_item', timestamp: at(second + 1), payload: { type: 'message', role: 'assistant',
      content: [{ type: 'output_text', text }] } },
    { type: 'event_msg', timestamp: at(second + 2), payload: { type: 'task_complete', turn_id: id } },
  ];
  await write(base.source, jsonl([
    { type: 'session_meta', timestamp: at(0), payload: { id: 'session-upgrade', cwd: base.workspace } },
    ...turn('55555555-5555-4555-8555-555555555555', 1, 'FIRST-TURN'),
  ]));
  await capture('codex', contentPolicy(), 'upgrade', base);
  const ledgerRoot = join(base.root, 'ledger-upgrade');
  const ledgerFile = join(ledgerRoot, (await readdir(ledgerRoot, { recursive: true })).map(String).find((name) => name.endsWith('.json'))!);
  const older = JSON.parse(await read(ledgerFile, 'utf8')) as Record<string, unknown>;
  delete older.excludedValueDigests;
  await write(ledgerFile, `${JSON.stringify(older)}\n`);
  // A run that collects the older ledger's values and stops before its first segment.
  const stopped = await captureSessionSegments({
    organizationId: ORGANIZATION, deviceId: DEVICE, workspaceId: WORKSPACE_ID, workspacePath: base.workspace,
    provider: 'codex', sources: [base.source], policy: contentPolicy(), ledgerRoot, idleMinutes: 30, now: () => new Date(Date.now() + 3_600_000),
    store: { async commit() {}, async head() { return null; }, async sync() {} },
  });
  assert.equal(stopped.segments.length, 0, 'nothing new to send yet');
  assert.equal((JSON.parse(await read(ledgerFile, 'utf8')) as { acceptEarlierHead?: boolean }).acceptEarlierHead, true);
  await appendFile(base.source, jsonl(turn('66666666-6666-4666-8666-666666666666', 10, 'SECOND-TURN')));
  const sentEarlier = `sha256:${'e'.repeat(64)}`;
  const committed: TrajectoryCapsule[] = [];
  const report = await captureSessionSegments({
    organizationId: ORGANIZATION, deviceId: DEVICE, workspaceId: WORKSPACE_ID, workspacePath: base.workspace,
    provider: 'codex', sources: [base.source], policy: contentPolicy(), ledgerRoot, idleMinutes: 30,
    now: () => new Date(Date.now() + 3_600_000),
    store: {
      async commit({ capsule }) { committed.push(capsule); },
      async head() { return { revision: 1, capsuleHash: sentEarlier }; },
      async sync() {},
    },
  });
  assert.deepEqual(report.sessions.map((session) => [session.failure, session.stoppedReason]), [[null, null]]);
  assert.equal(committed.length, 0, 'the copy already sent is kept, nothing is committed again');
  const ledger = JSON.parse(await read(ledgerFile, 'utf8')) as { segments: Array<{ capsuleHash: string }>; excludedValueDigests?: string[] };
  assert.equal(ledger.segments.at(-1)!.capsuleHash, sentEarlier);
  assert.ok(Array.isArray(ledger.excludedValueDigests));
  assert.equal((ledger as { acceptEarlierHead?: boolean }).acceptEarlierHead, undefined, 'the acceptance is used once');
});
