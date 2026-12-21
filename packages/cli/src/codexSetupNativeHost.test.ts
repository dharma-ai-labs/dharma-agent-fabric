import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {resolve} from 'node:path';
import test from 'node:test';
import type {CodexStdioTransport} from '@dharma-ai-labs/agent-fabric-provider-adapters/experimental/codex-transport';
import type {CodexToolHandler} from '@dharma-ai-labs/agent-fabric-provider-adapters/experimental/codex-session';
import {CODEX_SETUP_TOOL, type CodexSetupIntent, type CodexSetupJournal} from './codexSetupAdmission.js';
import {CODEX_PEER_TOOLS} from './codexPeerTools.js';
import {CODEX_SIGNING_RECOVERY_TOOL} from './codexSigningRecoveryTool.js';
import type {BootstrapHostScope} from './bootstrapHostScope.js';
import {captureBootstrapHostChild, runCodexBootstrapHostScope} from './bootstrapHostScope.js';
import {EventEmitter} from 'node:events';
import type {ChildProcess} from 'node:child_process';
import * as native from './codexSetupNativeHost.js';
import {classifyCodexSetupFailure} from './codexSetupDiagnostic.js';

const id = (n: number) => `${String(n).padStart(8, '0')}-1111-4111-8111-111111111111`;
const workspace = resolve('synthetic-source');
type Input = {
  transport: CodexStdioTransport; workspace: string; name: string; intent: CodexSetupIntent;
  openJournal(scope: BootstrapHostScope): Promise<CodexSetupJournal & {close(): void | Promise<void>}>;
  signal: AbortSignal; maximumProviderCostCents: number;
  initialUserPrompt?: string;
  initialUserPromptBinding?: {recipientEmail: string; repositoryRemoteUrl: string};
  additionalFilesystemRules?: Readonly<Record<string, 'read' | 'deny'>>;
  current(): Promise<boolean>; reserve(operationId: string, cents: number): Promise<boolean>;
  execute: Parameters<typeof native.startCodexSetupNativeHost>[0]['execute'];
  verifyReadiness: Parameters<typeof import('./codexSetupAdmission.js').createCodexSetupAdmission>[0]['verifyReadiness'];
};
type Host = {threadId: string; turnId: string; initialUserPromptSha256?: string; close(): Promise<void>; settled: Promise<unknown>};
const open = (input: Input): Promise<Host> => {
  const method = (native as unknown as {startCodexSetupNativeHost?: (input: Input) => Promise<Host>}).startCodexSetupNativeHost;
  assert.equal(typeof method, 'function', 'native setup host registration is absent');
  return method!(input);
};
function fixture() {
  const now = Date.now(), lifetime = new AbortController(), client = new AbortController();
  const intent: CodexSetupIntent = {schema: 'dharma.codex-setup-intent/v1', operationId: id(1), setupReference: id(2),
    organizationId: 'org_demo', recipientMembershipId: id(3), origin: 'https://hq.example', hostContextId: id(4),
    repositoryFingerprint: `sha256:${'a'.repeat(64)}`, scopeDigest: `sha256:${'b'.repeat(64)}`,
    contractDigest: `sha256:${'c'.repeat(64)}`, policyRevision: 'policy-v1',
    issuedAt: new Date(now - 1000).toISOString(), expiresAt: new Date(now + 60_000).toISOString()};
  const calls: Array<{method: string; params: Record<string, unknown>}> = [];
  const listeners = new Set<(event: unknown) => void>();
  let handler: CodexToolHandler | undefined, allowed = true, reserved = 0, executions = 0, claims = 0, closes = 0;
  let result: unknown, digest = '', claimed = false, permission = true, network = false;
  const thread = {id: 'synthetic_thread', cwd: workspace, name: 'implementer', status: {type: 'idle'}};
  const emit = (event: unknown) => {for (const listener of [...listeners]) listener(event);};
  const transport: CodexStdioTransport = {
    signal: lifetime.signal,
    onNotification(listener) {listeners.add(listener); return () => {listeners.delete(listener);};},
    onToolCall(next) {assert.equal(handler, undefined); handler = next; return () => {handler = undefined;};},
    async close() {closes++; lifetime.abort();},
    async request(method, params) {
      calls.push({method, params});
      if (method === 'permissionProfile/list') return {data: [{id: 'dharma_bridge', allowed: permission}]};
      if (method === 'config/read') return {config: {permissions: {dharma_bridge: {
        filesystem: {':minimal': 'read', ':workspace_roots': {'.': 'read'}}, network: {enabled: network}}}}};
      if (['thread/start', 'thread/read', 'thread/unarchive', 'thread/resume'].includes(method)) return {thread};
      if (['thread/name/set', 'thread/archive', 'turn/interrupt'].includes(method)) return {};
      if (method === 'turn/start') return {turn: {id: 'synthetic_turn', status: 'inProgress'}};
      throw new Error('unexpected synthetic method');
    },
  };
  const journal: CodexSetupJournal = {
    async read(_operation, next) {return !claimed ? null : result
      ? {state: 'terminal', intentDigest: digest, result} : {state: 'running', intentDigest: next};},
    async claim(_operation, next) {claims++; if (claimed) return result
      ? {state: 'terminal', intentDigest: digest, result} : {state: 'running', intentDigest: digest};
      claimed = true; digest = next; return {state: 'acquired', intentDigest: next, leaseId: id(5)};},
    async finish(_lease, next, accepted) {assert.equal(next, digest); result = accepted;},
  };
  const input: Input = {transport, workspace, name: 'implementer', intent,
    initialUserPromptBinding: {recipientEmail: 'synthetic@example.test', repositoryRemoteUrl: 'https://example.test/source.git'},
    openJournal: async () => ({...journal, close() {}}), signal: client.signal,
    maximumProviderCostCents: 25, current: async () => allowed,
    reserve: async (operationId, cents) => {assert.equal(operationId, id(1)); assert.equal(cents, 25); reserved++; return true;},
    execute: async () => {executions++; return {state: 'completed', readinessReceiptId: id(6)};},
    verifyReadiness: async receipt => receipt === id(6)};
  const tool = (patch: Record<string, unknown> = {}) => {
    assert.ok(handler, 'native handler is not registered');
    return handler({threadId: 'synthetic_thread', turnId: 'synthetic_turn', callId: 'call_1', namespace: null,
      tool: 'dharma_setup_reference', arguments: {operationId: id(1), setupReference: id(2)}, ...patch}, {signal: lifetime.signal});
  };
  const complete = (threadId = 'synthetic_thread', turnId = 'synthetic_turn') => emit({method: 'turn/completed',
    params: {threadId, turn: {id: turnId, status: 'completed'}}});
  return {input, calls, transport, tool, complete, client, lifetime,
    allow(next: boolean) {allowed = next;}, profile(next: boolean) {permission = next;}, network(next: boolean) {network = next;},
    get counts() {return {reserved, executions, claims, closes, listeners: listeners.size, handler: Boolean(handler)};}};
}

test('native setup host registers only fixed tools and binds execution to verified original native turn', async () => {
  const f = fixture(), host = await open(f.input);
  try {
    assert.equal(host.threadId, 'synthetic_thread'); assert.equal(host.turnId, 'synthetic_turn');
    const start = f.calls.find(call => call.method === 'thread/start')!;
    assert.deepEqual(start.params.dynamicTools, [...CODEX_PEER_TOOLS,CODEX_SIGNING_RECOVERY_TOOL, CODEX_SETUP_TOOL]);
    assert.equal(start.params.permissions, 'dharma_bridge'); assert.equal(start.params.approvalPolicy, 'never');
    assert.equal(f.counts.reserved, 1);
    assert.equal((await f.tool({turnId: 'foreign'})).success, false);
    assert.equal((await f.tool({tool: 'dharma_peer_ask', callId: 'peer'})).success, false);
    assert.equal(f.counts.claims, 0);
    assert.equal((await f.tool()).success, true); assert.equal(f.counts.executions, 1);
    f.complete('foreign', 'synthetic_turn');
    assert.equal((await f.tool({callId: 'reconcile'})).success, true); assert.equal(f.counts.executions, 1);
    f.complete(); await host.settled;
    assert.equal(f.counts.handler, false); assert.equal(f.counts.listeners, 0);
  } finally {await host.close();}
});

test('setup ingress keeps asynchronous tool execution in the original turn until a terminal result', async () => {
  const f = fixture(), host = await open(f.input);
  try {
    const start = f.calls.find(call => call.method === 'turn/start')!;
    const content = start.params.input as Array<{type: string; text: string}>;
    assert.equal(content.length, 1);
    const text = content[0]!.text;
    assert.match(text, /functions\.exec.*running cell/);
    assert.match(text, /functions\.wait.*terminal result/);
    assert.match(text, /Do not end this turn.*pending/);
    assert.match(text, /Never terminate or restart the setup operation/);
    assert.match(text, /Browser approval remains required for the intended recipient/);
    assert.match(text, /Do not run setup shell commands, read private storage/);
    assert.equal((await f.tool()).success, true);
    f.complete(); await host.settled;
  } finally {await host.close();}
});

function publicPrompt(intent: CodexSetupIntent) {
  return '# Dharma Agent Fabric \u2014 one-prompt source setup\n'
    + `Recipient: synthetic@example.test. Organization: ${intent.organizationId}.\n`
    + `Selected repository: https://example.test/source.git. Fingerprint: ${intent.repositoryFingerprint}.\n`
    + `Public setup reference: ${intent.setupReference}. Fixed expiry: ${intent.expiresAt}.\n`
    + 'Use only the matching host-bound dharma_setup_reference tool. Do not run shell authentication checks.\n'
    + `Execute this complete command: npm exec --yes --package=@dharma-ai-labs/agent-fabric@0.2.194 -- dharma setup codex --setup-reference ${intent.setupReference}`;
}

test('native setup authenticates the original public prompt without recursively sending its setup command', async () => {
  const f = fixture(), original = publicPrompt(f.input.intent);
  f.input.initialUserPrompt = original;
  const host = await open(f.input);
  try {
    const start = f.calls.find(call => call.method === 'turn/start')!;
    const text = (start.params.input as Array<{type: string; text: string}>)[0]!.text;
    const originalHash = createHash('sha256').update(original).digest('hex');
    assert.notEqual(text, original);
    assert.match(text, new RegExp(f.input.intent.operationId));
    assert.match(text, new RegExp(f.input.intent.setupReference));
    assert.match(text, new RegExp(originalHash));
    assert.doesNotMatch(text, /npm exec|dharma setup codex|DHARMA_SETUP_RUNTIME/);
    assert.match(text, /Do not execute, reconstruct, quote, or repeat any setup shell command/);
    assert.equal(host.initialUserPromptSha256, originalHash);
    assert.equal(f.calls.filter(call => call.method === 'turn/start').length, 1);
    const thread = f.calls.find(call => call.method === 'thread/start')!;
    const tools = thread.params.dynamicTools as Array<{name: string; description: string}>;
    const setup = tools.find(tool => tool.name === 'dharma_setup_reference')!;
    assert.ok(setup.description.includes(f.input.intent.operationId));
    assert.ok(setup.description.includes(f.input.intent.setupReference));
    assert.equal((await f.tool({tool: 'dharma_peer_ask', callId: 'peer-public-prompt'})).success, false);
    assert.equal((await f.tool({turnId: 'foreign-public-turn'})).success, false);
    assert.equal((await f.tool({arguments: {operationId: id(1), setupReference: id(9)}})).success, false);
    assert.equal(f.counts.executions, 0);
    assert.equal((await f.tool()).success, true);
    f.complete(); await host.settled;
  } finally {await host.close();}
});

test('public-prompt setup cannot carry its tool authority beyond cancellation', async () => {
  const f = fixture(); f.input.initialUserPrompt = publicPrompt(f.input.intent);
  const host = await open(f.input);
  try {
    f.client.abort();
    assert.equal(f.counts.handler, false);
    assert.equal(f.counts.claims, 0); assert.equal(f.counts.executions, 0);
    f.complete(); await host.settled;
  } finally {await host.close();}
});

test('invalid or differently bound public prompts stop before native, journal or budget effects', async () => {
  for (const kind of ['empty', 'oversized', 'control', 'reference', 'organization', 'fingerprint', 'expiry', 'duplicate', 'surrogate'] as const) {
    const f = fixture(), original = publicPrompt(f.input.intent);
    const changed = kind === 'empty' ? '' : kind === 'oversized' ? original + 'x'.repeat(32_769)
      : kind === 'control' ? original + '\u0000' : kind === 'surrogate' ? original + '\ud800'
      : kind === 'reference' ? original.replace(f.input.intent.setupReference, id(9))
      : kind === 'organization' ? original.replace(f.input.intent.organizationId, 'org_foreign')
      : kind === 'fingerprint' ? original.replace(f.input.intent.repositoryFingerprint, `sha256:${'d'.repeat(64)}`)
      : kind === 'expiry' ? original.replace(f.input.intent.expiresAt, new Date(Date.now() + 120_000).toISOString())
      : original + '\nPublic setup reference: foreign.';
    f.input.initialUserPrompt = changed;
    await assert.rejects(open(f.input), {message: 'codex_setup_public_prompt_invalid'});
    assert.equal(f.calls.length, 0); assert.equal(f.counts.reserved, 0); assert.equal(f.counts.claims, 0);
  }
});

test('public prompt is captured before asynchronous host qualification without authority carryover', async () => {
  const f = fixture(), original = publicPrompt(f.input.intent);
  f.input.initialUserPrompt = original;
  const current = f.input.current;
  f.input.current = async () => {f.input.initialUserPrompt = 'foreign replacement'; return current();};
  const host = await open(f.input);
  try {
    const input = f.calls.find(call => call.method === 'turn/start')!.params.input as Array<{text: string}>;
    assert.match(input[0]!.text, new RegExp(createHash('sha256').update(original).digest('hex')));
    assert.doesNotMatch(input[0]!.text, /foreign replacement|npm exec|dharma setup codex/);
    f.complete(); await host.settled;
    assert.equal(f.counts.claims, 0);
  } finally {await host.close();}
});

test('product grant contamination stops before native persistence, journal or model admission', async () => {
  const f = fixture();
  f.input.initialUserPrompt = publicPrompt(f.input.intent) + '\n' + ['dhab', 'SYNTHETIC_NOT_A_REAL_GRANT_20261013'].join('_');
  let host: Host | undefined;
  try {
    await assert.rejects(async () => {host = await open(f.input);}, {message: 'codex_setup_public_prompt_invalid'});
    assert.equal(f.calls.length, 0);
    assert.equal(f.counts.reserved, 0); assert.equal(f.counts.claims, 0); assert.equal(f.counts.executions, 0);
    assert.equal(f.counts.handler, false); assert.equal(f.counts.listeners, 0);
  } finally {f.complete(); await host?.close();}
});

test('early native tool waits for the verified turn/start response rather than guessing turn identity', async () => {
  const f = fixture(), request = f.transport.request;
  let resolveTurn!: (value: unknown) => void, early!: ReturnType<CodexToolHandler>;
  let entered!: () => void; const started = new Promise<void>(done => {entered = done;});
  f.transport.request = async (method, params) => {
    if (method !== 'turn/start') return request(method, params);
    early = f.tool(); entered(); return new Promise(done => {resolveTurn = done;});
  };
  const opening = open(f.input); await started;
  assert.equal(f.counts.executions, 0); assert.equal(f.counts.claims, 0);
  resolveTurn({turn: {id: 'synthetic_turn', status: 'inProgress'}});
  const host = await opening;
  try {assert.equal((await early).success, true); assert.equal(f.counts.executions, 1);}
  finally {await host.close();}
});

test('unqualified or expanded setup profile prevents thread creation and model reservation', async () => {
  for (const changed of ['permission', 'network'] as const) {
    const f = fixture(); if (changed === 'permission') f.profile(false); else f.network(true);
    await assert.rejects(open(f.input), {message: 'codex_setup_native_profile_unavailable'});
    assert.equal(f.calls.some(call => call.method === 'thread/start'), false);
    assert.equal(f.counts.reserved, 0); assert.equal(f.counts.claims, 0);
  }
});

test('closed scope or denied budget never starts a model turn or claims setup authority', async () => {
  const closed = fixture(); closed.client.abort();
  await assert.rejects(open(closed.input), {message: 'codex_setup_host_scope_unavailable'});
  assert.equal(closed.calls.length, 0);
  const denied = fixture(); denied.input.reserve = async () => false;
  await assert.rejects(open(denied.input), {message: 'codex_setup_native_budget_unavailable'});
  assert.equal(denied.calls.some(call => call.method === 'turn/start'), false);
  assert.equal(denied.counts.claims, 0);
});

test('matching completion during turn/start response prevents later setup even if its handler arrived early', async () => {
  const f = fixture(), request = f.transport.request;
  let early!: ReturnType<CodexToolHandler>;
  f.transport.request = async (method, params) => {
    if (method !== 'turn/start') return request(method, params);
    early = f.tool(); f.complete(); return {turn: {id: 'synthetic_turn', status: 'inProgress'}};
  };
  const host = await open(f.input);
  try {await host.settled; assert.equal((await early).success, false); assert.equal(f.counts.executions, 0);}
  finally {await host.close();}
});

test('disconnect while approval is pending withdraws the original owned setup operation', async () => {
  const f = fixture(); let entered!: () => void, stopped = false, effects = 0;
  const running = new Promise<void>(done => {entered = done;});
  f.input.execute = async (_intent, signal, current) => {
    entered(); await new Promise<void>(done => {if (signal.aborted) done(); else signal.addEventListener('abort', () => done(), {once: true});});
    if (await current()) effects++; stopped = true; return {state: 'unconfirmed', code: 'setup_execution_unconfirmed'};
  };
  const host = await open(f.input);
  try {
    const response = f.tool(); await running;
    assert.equal(stopped, false);
    f.lifetime.abort(); assert.equal((await response).success, false); await host.settled;
    assert.equal(stopped, true); assert.equal(effects, 0); assert.equal(f.counts.handler, false);
  } finally {await host.close();}
});

test('native setup keeps the original tool call pending while recipient approval is outstanding', async () => {
  const f = fixture(); let finished = false;
  f.input.execute = async (_intent, signal, current) => {
    await new Promise<void>(done => setTimeout(done, 450));
    assert.equal(signal.aborted, false); assert.equal(await current(), true);
    finished = true; return {state: 'completed', readinessReceiptId: id(6)};
  };
  const host = await open(f.input);
  try {
    const response = await f.tool();
    assert.equal(response.success, true, 'an early in-progress response lets Codex end and cancel browser approval');
    assert.equal(finished, true); assert.equal(f.counts.claims, 1);
    f.complete(); await host.settled;
  } finally {await host.close();}
});

test('invalid native turn response or private native failure does not disclose diagnostics or execute setup', async () => {
  for (const outcome of [async () => ({turn: {id: 'foreign/id'}}), async () => {throw new Error('native-private-canary');}]) {
    const f = fixture(), request = f.transport.request;
    f.transport.request = async (method, params) => method === 'turn/start' ? outcome() : request(method, params);
    await assert.rejects(open(f.input), {message: 'codex_setup_native_start_failed'});
    assert.equal(f.counts.claims, 0); assert.equal(f.counts.handler, false); assert.equal(f.counts.listeners, 0);
  }
});

test('native setup reservation requires literal true before model dispatch', async () => {
  const nonboolean = fixture();
  nonboolean.input.reserve = (async () => 'true') as unknown as Input['reserve'];
  await assert.rejects(open(nonboolean.input), {message: 'codex_setup_native_budget_unavailable'});
  assert.equal(nonboolean.calls.some(call => call.method === 'turn/start'), false);
});

test('profile changes during reservation are rejected before model dispatch', async () => {
  const changed = fixture();
  changed.input.reserve = async () => {changed.network(true); return true;};
  await assert.rejects(open(changed.input), {message: 'codex_setup_native_profile_unavailable'});
  assert.equal(changed.calls.some(call => call.method === 'turn/start'), false);
});

test('cancellation inside notification registration removes the acquired listener and never installs tools', async () => {
  const f = fixture(), register = f.transport.onNotification;
  f.transport.onNotification = listener => {const remove = register(listener); f.client.abort(); return remove;};
  await assert.rejects(open(f.input), {message: 'codex_setup_host_scope_unavailable'});
  assert.equal(f.counts.listeners, 0); assert.equal(f.counts.handler, false);
  assert.equal(f.counts.reserved, 0); assert.equal(f.counts.claims, 0);
});

test('original early-call arguments are immutable across the native response wait', async () => {
  const f = fixture(), request = f.transport.request;
  let early!: ReturnType<CodexToolHandler>;
  f.transport.request = async (method, params) => {
    if (method !== 'turn/start') return request(method, params);
    const args = {operationId: id(8), setupReference: id(2)};
    early = f.tool({arguments: args}); args.operationId = id(1);
    return {turn: {id: 'synthetic_turn', status: 'inProgress'}};
  };
  const host = await open(f.input);
  try {assert.equal((await early).success, false); assert.equal(f.counts.claims, 0);}
  finally {await host.close();}
});

test('withdrawal after native turn acquisition preserves exact owned-turn control for interruption', async () => {
  const f = fixture(), request = f.transport.request;
  f.transport.request = async (method, params) => {
    const response = await request(method, params);
    if (method === 'turn/start') f.client.abort();
    return response;
  };
  await assert.rejects(open(f.input), {message: 'codex_setup_host_scope_unavailable'});
  assert.deepEqual(f.calls.filter(call => call.method === 'turn/interrupt'), [{method: 'turn/interrupt',
    params: {threadId: 'synthetic_thread', turnId: 'synthetic_turn'}}]);
  assert.equal(f.counts.handler, false); assert.equal(f.counts.listeners, 0); assert.equal(f.counts.claims, 0);
});

test('journal opening receives the native owning scope and closes a post-acquisition denied backend once', async () => {
  const f = fixture(); let closes = 0;
  f.input.openJournal = async scope => {
    assert.equal(await scope.current(), true); f.client.abort();
    return {claim: async () => {throw new Error('unexpected claim');}, read: async () => {throw new Error('unexpected read');},
      finish: async () => {throw new Error('unexpected finish');},
      close() {closes++;}};
  };
  await assert.rejects(open(f.input), {message: 'codex_setup_host_scope_unavailable'});
  assert.equal(closes, 1); assert.equal(f.calls.some(call => call.method === 'turn/start'), false);
});

test('terminal native turn closes its owning journal scope and backend before settlement', async () => {
  const f = fixture(), original = f.input.openJournal;
  let scope!: BootstrapHostScope, closes = 0;
  f.input.openJournal = async owning => {
    scope = owning; const backend = await original(owning);
    return {...backend, close() {closes++; backend.close();}};
  };
  const host = await open(f.input);
  try {
    assert.equal((await f.tool()).success, true); f.complete(); await host.settled;
    assert.equal(await scope.current(), false); assert.equal(closes, 1);
  } finally {await host.close();}
  assert.equal(closes, 1);
});

test('native settlement waits for asynchronous protected-vault closure and does not close it twice', async () => {
  const f = fixture(), original = f.input.openJournal;
  let entered!: () => void, release!: () => void, closes = 0, settled = false;
  const started = new Promise<void>(done => {entered = done;});
  const closure = new Promise<void>(done => {release = done;});
  f.input.openJournal = async scope => ({...await original(scope), close: async () => {
    closes++; entered(); await closure;
  }});
  const owner = await open(f.input);
  try {
    void owner.settled.then(() => {settled = true;});
    f.complete(); await started; await new Promise<void>(done => setImmediate(done));
    assert.equal(settled, false, 'native settlement is not proof of pending vault closure');
    assert.equal(closes, 1); release(); await owner.settled;
    await owner.close(); assert.equal(closes, 1);
  } finally {release(); await owner.close();}
});

test('asynchronous journal cleanup failure remains unconfirmed and does not expose private errors', async () => {
  const f = fixture(), original = f.input.openJournal; let closes = 0;
  f.input.openJournal = async scope => ({...await original(scope), close: async () => {
    closes++; throw new Error('private-vault-close-canary');
  }});
  const owner = await open(f.input); f.complete();
  await assert.rejects(owner.settled, {message: 'codex_setup_native_journal_close_unconfirmed'});
  await assert.rejects(owner.close(), {message: 'codex_setup_native_journal_close_unconfirmed'});
  assert.equal(closes, 1); assert.equal(f.counts.handler, false); assert.equal(f.counts.listeners, 0);
});

test('individual native tool cancellation withdraws the original scope and waits for its accepted executor to settle', async () => {
  const f = fixture(), original = f.input.openJournal, call = new AbortController();
  let owning!: BootstrapHostScope, handler!: CodexToolHandler, entered!: () => void, release!: () => void;
  let closed = 0, effects = 0, settled = false;
  const enteredExecution = new Promise<void>(done => {entered = done;});
  const wait = new Promise<void>(done => {release = done;});
  const register = f.transport.onToolCall;
  f.transport.onToolCall = next => {handler = next; return register(next);};
  f.input.openJournal = async scope => {
    owning = scope; const backend = await original(scope);
    return {...backend, close() {closed++; backend.close();}};
  };
  f.input.execute = async (_intent, _signal, _current, _lease, scope) => {
    assert.equal(scope, owning); entered(); await wait;
    await assert.rejects(scope.step(async () => {effects++;}), {message: 'codex_setup_host_scope_unavailable'});
    return {state: 'completed', readinessReceiptId: id(6)};
  };
  const owner = await open(f.input);
  try {
    const response = handler({threadId: 'synthetic_thread', turnId: 'synthetic_turn', callId: 'private_call',
      tool: 'dharma_setup_reference', namespace: null, arguments: {operationId: id(1), setupReference: id(2)}}, {signal: call.signal});
    await enteredExecution; call.abort();
    void owner.settled.then(() => {settled = true;});
    await new Promise<void>(done => setImmediate(done));
    assert.equal(owning.signal.aborted, true); assert.equal(settled, false); assert.equal(closed, 0);
    release(); assert.equal((await response).success, false); await owner.settled;
    assert.equal(closed, 1); assert.equal(effects, 0);
  } finally {release(); await owner.close();}
});

test('native settlement drains its original captured child before closing protected storage', async () => {
  const f = fixture(), original = f.input.openJournal;
  const child = new EventEmitter() as ChildProcess;
  Object.assign(child, {pid: 12345, exitCode: null, signalCode: null});
  let kills = 0, closes = 0, settled = false;
  child.kill = () => {kills++; child.emit('error', new Error('PRIVATE_CHILD_CANARY')); return true;};
  f.input.openJournal = async scope => {
    const journal = await original(scope);
    await runCodexBootstrapHostScope(scope, async () => captureBootstrapHostChild(scope, child));
    return {...journal, close() {closes++;}};
  };
  const host = await open(f.input);
  try {
    void host.settled.then(() => {settled = true;});
    f.complete(); await new Promise<void>(done => setImmediate(done));
    assert.equal(kills, 1); assert.equal(closes, 0); assert.equal(settled, false);
    child.emit('exit', null, 'SIGTERM'); await host.settled;
    assert.equal(closes, 1); assert.equal(settled, true); await host.close(); assert.equal(kills, 1);
  } finally {child.emit('exit', null, 'SIGTERM'); await host.close();}
});

test('native child cleanup failure stays sanitized while protected storage still closes', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const f = fixture(), original = f.input.openJournal;
  const child = new EventEmitter() as ChildProcess;
  Object.assign(child, {pid: 12345, exitCode: null, signalCode: null});
  let kills = 0, closes = 0;
  child.kill = () => {kills++; child.emit('error', new Error('PRIVATE_CHILD_CANARY')); return false;};
  f.input.openJournal = async scope => {
    const journal = await original(scope);
    await runCodexBootstrapHostScope(scope, async () => captureBootstrapHostChild(scope, child));
    return {...journal, close() {closes++;}};
  };
  const host = await open(f.input); f.complete();
  await new Promise<void>(done => setImmediate(done));
  t.mock.timers.tick(10_000); await new Promise<void>(done => setImmediate(done));
  t.mock.timers.tick(10_000); await new Promise<void>(done => setImmediate(done));
  await assert.rejects(host.settled, {message: 'codex_setup_native_child_stop_unconfirmed'});
  await assert.rejects(host.close(), {message: 'codex_setup_native_child_stop_unconfirmed'});
  assert.equal(kills, 2); assert.equal(closes, 1); assert.equal(f.counts.handler, false);
  child.emit('exit', null, 'SIGTERM');
});

test('a vault failure during native start keeps a bounded cause code, never its private detail', async () => {
  const missingTool = Object.assign(new Error('spawn secret-tool ENOENT'), {code: 'ENOENT', syscall: 'spawn secret-tool'});
  for (const [failure, category] of [[missingTool, 'setup_secure_store_unavailable'],
    [new Error('Linux Secret Service failed: Cannot autolaunch D-Bus without X11 $DISPLAY'), 'setup_secure_store_unavailable'],
    [new Error('Stored vault master key is corrupt.'), 'setup_vault_unavailable']] as const) {
    const f = fixture();
    f.input.openJournal = async () => {throw failure;};
    const error = await open(f.input).then(() => assert.fail('native start succeeded'), (caught: unknown) => caught);
    assert.equal((error as Error).message, 'codex_setup_native_start_failed');
    assert.equal(classifyCodexSetupFailure(error, 'bootstrap').category, category);
    assert.doesNotMatch(JSON.stringify(classifyCodexSetupFailure(error, 'bootstrap')), /secret-tool|D-Bus|corrupt/);
    assert.equal(f.calls.some(call => call.method === 'turn/start'), false);
  }
});
