import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {createRequire} from 'node:module';
import test from 'node:test';
import {Ajv2020} from 'ajv/dist/2020.js';
import type {FormatsPlugin} from 'ajv-formats';
import {currentRepositoryRelayFailure, REPOSITORY_RELAY_FAILURE_CODES, REPOSITORY_RELAY_FAILURE_HISTORY_LIMIT, REPOSITORY_RELAY_STAGES, repositoryRelayFailureReceipt,
  runRegisteredRepositoryRelays, withRepositoryRelayStage, type RepositoryRelayStage} from './repositoryRelaySupervisor.js';

// Every stage line carries the supervisor clock; these tests pin it at 0.
const AT0 = new Date(0).toISOString();

for (const stage of ['session_open', 'vault_open']) {
  test(`current-process diagnostics retain ${stage} without private error text`, () => {
    const at = '2026-10-16T23:00:00.000Z', mtime = Date.parse(at) - 1000;
    const receipt = {schema:'dharma.local-repository-relay-failure/v1', organizationId:'org_a',
      deviceId:'device_a', workspaceId:'workspace_a', pid:50, relayPidMtimeMs:mtime,
      relayPidCtimeMs:mtime, at, stage, category:'unexpected', privateDetail:'must-not-leak'};
    assert.deepEqual(currentRepositoryRelayFailure({receipt, organizationId:'org_a',deviceId:'device_a',
      workspaceId:'workspace_a',pid:50,relayPidMtimeMs:mtime,relayPidCtimeMs:mtime,
      lastSuccessfulPollAt:null,now:Date.parse(at)+1000}), {at,stage,category:'unexpected'});
  });

  test(`${stage} remains a bounded failed worker, not a raw error or successful poll`, async () => {
    const controller = new AbortController(), events: unknown[] = [];
    let ticks = 0;
    await runRegisteredRepositoryRelays({signal:controller.signal,
      list:async()=>[{workspaceId:'workspace_a',policyPath:'/a/.dharma/approved-policy.json'}],
      run:()=>withRepositoryRelayStage(stage as RepositoryRelayStage,async()=>{throw Error('private-key-and-response-body');}),
      observe:event=>{events.push(event);},now:()=>0,
      wait:async()=>{await Promise.resolve();await Promise.resolve();if(++ticks===4)controller.abort();}});
    assert.deepEqual(events,[{workspaceId:'workspace_a',at:AT0,code:'repository_relay_failed',stage,category:'unexpected'}]);
    assert(!JSON.stringify(events).includes('private-key-and-response-body'));
  });
}

const lockCodes = ['connection_anchor_lock_invalid', 'connection_anchor_busy', 'connection_anchor_recovery_required',
  'connection_anchor_lock_unavailable', 'connection_anchor_lock_cleanup_unconfirmed', 'device_signing_control_unavailable',
  'connection_anchor_lock_flush_failed'];

async function observedFailure(error: Error, stage: RepositoryRelayStage = 'session_open') {
  const controller = new AbortController(), events: unknown[] = [];
  let ticks = 0;
  await runRegisteredRepositoryRelays({signal:controller.signal,
    list:async()=>[{workspaceId:'workspace_a',policyPath:'/a/.dharma/approved-policy.json'}],
    run:()=>withRepositoryRelayStage(stage,async()=>{throw error;}),
    observe:event=>{events.push(event);},now:()=>0,
    wait:async()=>{await Promise.resolve();await Promise.resolve();if(++ticks===4)controller.abort();}});
  return events;
}

for (const failureCode of lockCodes) {
  test(`the stage line names ${failureCode} instead of only unexpected`, async () => {
    assert.deepEqual(await observedFailure(Error(failureCode)), [{workspaceId:'workspace_a',at:AT0,
      code:'repository_relay_failed',stage:'session_open',category:'unexpected',failureCode}]);
  });
}

test('only an exact known code reaches the stage line, never a message that holds one', async () => {
  for (const message of ['connection_anchor_lock_invalid C:/Users/someone/.secret', 'connection_anchor_lock_invalid\n',
    'Connection_Anchor_Lock_Invalid', 'plain_lowercase_words', 'sk_live_token_value']) {
    const events = await observedFailure(Error(message));
    assert.deepEqual(events, [{workspaceId:'workspace_a',at:AT0,code:'repository_relay_failed',stage:'session_open',category:'unexpected'}]);
  }
});

test('the failure receipt reader returns a known code and drops any other value', () => {
  const at = '2026-10-16T23:00:00.000Z', mtime = Date.parse(at) - 1000;
  const receipt = {schema:'dharma.local-repository-relay-failure/v1', organizationId:'org_a',
    deviceId:'device_a', workspaceId:'workspace_a', pid:50, relayPidMtimeMs:mtime,
    relayPidCtimeMs:mtime, at, stage:'session_open', category:'unexpected'};
  const read = (value: unknown) => currentRepositoryRelayFailure({receipt:value,organizationId:'org_a',deviceId:'device_a',
    workspaceId:'workspace_a',pid:50,relayPidMtimeMs:mtime,relayPidCtimeMs:mtime,lastSuccessfulPollAt:null,now:Date.parse(at)+1000});
  const base = {at,stage:'session_open',category:'unexpected'};
  assert.deepEqual(read({...receipt,failureCode:'connection_anchor_lock_invalid'}),
    {...base,failureCode:'connection_anchor_lock_invalid'});
  for (const failureCode of ['C:/Users/someone/.secret', 'free text', 7, null]) {
    assert.deepEqual(read({...receipt,failureCode}), base);
  }
  assert.equal(read({...receipt,at:'Fri, 16 Oct 2026 22:00:00 GMT (C:/Users/someone/.secret)'}), null);
});

async function schema(name: string) {
  return JSON.parse(await readFile(new URL(`./schemas/${name}.schema.json`, import.meta.url), 'utf8'));
}
async function validator(name: string) {
  const ajv = new Ajv2020({strict: true, strictRequired: false});
  (createRequire(import.meta.url)('ajv-formats') as FormatsPlugin)(ajv);
  return ajv.compile(await schema(name));
}

test('the failure receipt schema lists exactly the stages and codes the relay writes', async () => {
  const {properties} = await schema('local-repository-relay-failure');
  assert.deepEqual(properties.stage.enum, [...REPOSITORY_RELAY_STAGES]);
  assert.deepEqual(properties.failureCode.enum, [...REPOSITORY_RELAY_FAILURE_CODES]);
});

test('the failure history schema lists exactly the stages, codes and entry limit the relay writes', async () => {
  const {$defs, properties} = await schema('local-repository-relay-failure-history');
  assert.deepEqual($defs.entry.properties.stage.enum, [...REPOSITORY_RELAY_STAGES]);
  assert.deepEqual($defs.entry.properties.failureCode.enum, [...REPOSITORY_RELAY_FAILURE_CODES]);
  assert.equal(properties.entries.maxItems, REPOSITORY_RELAY_FAILURE_HISTORY_LIMIT);
});

test('receipts built from real relay events match the failure receipt schema', async () => {
  const validate = await validator('local-repository-relay-failure'), at = new Date().toISOString();
  const receipt = (event: unknown) => repositoryRelayFailureReceipt(event as Parameters<typeof repositoryRelayFailureReceipt>[0], {organizationId: 'org_a',
    deviceId: 'device_a', pid: 50, relayPidMtimeMs: 1.5, relayPidCtimeMs: 2.5}, at);
  for (const message of [...lockCodes, 'private-key-and-response-body']) {
    const [event] = await observedFailure(Error(message));
    const value = receipt(event);
    assert.equal(validate(value), true, JSON.stringify(validate.errors));
    assert.equal((value as {failureCode?: string}).failureCode, lockCodes.includes(message) ? message : undefined);
    assert.equal(value.workspaceId, 'workspace_a');
  }
  const [event] = await observedFailure(Error('connection_anchor_busy'));
  assert.equal(validate({...receipt(event), failureCode: 'C:/Users/someone/.secret'}), false);
  assert.equal(validate({...receipt(event), detail: 'free text'}), false);
});

test('the session open record matches its schema', async () => {
  const validate = await validator('local-repository-session-open');
  assert.equal(validate({at: new Date().toISOString()}), true, JSON.stringify(validate.errors));
  for (const value of [{}, {at: '2026-11-04T00:00:00Z'}, {at: '2026-11-04T00:00:00.000Z\n'},
    {at: new Date().toISOString(), detail: 'free text'}]) assert.equal(validate(value), false);
});

const errno = (code: string, fields: Record<string, string>) =>
  Object.assign(Error(`${code}: operation not permitted, ${fields.path ?? fields.syscall}`), {code, errno: -1, ...fields});
const separator = process.platform === 'win32' ? '\\' : '/';
const lockDirectory = process.platform === 'win32' ? ['C:', 'Users', 'someone', 'AppData', 'Local', 'Temp'].join(separator) : '/tmp';
// AgentFabricClient.open errors at session_open, by the code the relay must record.
const openFailures: Array<[string, () => Error]> = [
  ['connection_identity_requires_recovery', () => Error('relay_host_device_identity_unavailable')],
  ['connection_identity_requires_recovery', () => Error('Enrolled device identity does not match the secure store.')],
  ['connection_trust_requires_recovery', () => Error('Legacy device enrollment must be reauthenticated with dharma login before relay access.')],
  ['connection_trust_requires_recovery', () => Error('Device configuration does not match the secure enrollment anchor. Run dharma login again.')],
  ['connection_trust_requires_recovery', () => Error('Protected enrollment anchor is corrupt.')],
  ['connection_trust_requires_recovery', () => Error('Device enrollment is not anchored in secure storage. Run dharma login again.')],
  ['connection_trust_requires_recovery', () => Error('Interrupted server signing keyset installation could not be verified. Run dharma login again.')],
  ['connection_identity_store_unavailable', () => Object.assign(Error('Windows Credential Manager fresh read failed: read_response_invalid.'),
    {code: 'read_response_invalid'})],
  ['connection_identity_store_busy', () => Object.assign(Error('Windows Credential Manager fresh read failed: read_timeout.'),
    {code: 'read_timeout'})],
  ['connection_identity_store_busy', () => Object.assign(Error('Windows Credential Manager fresh read failed: read_helper_closed.'),
    {code: 'read_helper_closed'})],
  ['connection_identity_store_busy', () => Object.assign(Error('Windows Credential Manager fresh read failed: read_helper_unavailable.'),
    {code: 'read_helper_unavailable'})],
  ['connection_identity_store_unavailable', () => Object.assign(Error('Windows Credential Manager fresh read failed: read_response_too_large.'),
    {code: 'read_response_too_large'})],
  // WSL has no fresh reader: an undecryptable vault entry comes back as this fixed helper message.
  ['connection_identity_store_unavailable', () => Error('Windows Credential Manager failed: Credential read unavailable.')],
  // The code decides, not the text around it.
  ['connection_identity_store_unavailable', () => Object.assign(Error('C:/Users/someone/.secret sk_live_token_value'),
    {code: 'read_response_invalid'})],
  ['connection_identity_store_busy', () => Object.assign(Error('C:/Users/someone/.secret sk_live_token_value'),
    {code: 'read_helper_exited'})],
  ['connection_identity_store_busy', () => Error('Windows Credential Manager failed: C:/Users/someone/.secret')],
  ['connection_identity_store_busy', () => Error('Linux Secret Service failed: sk_live_token_value')],
  ['connection_identity_store_busy', () => Error('macOS Keychain failed: private detail')],
  ['connection_anchor_lock_unavailable', () => errno('EPERM', {syscall: 'kill'})],
  ['connection_anchor_lock_unavailable', () => errno('EPERM', {syscall: 'open',
    path: [lockDirectory, `dharma-enrollment-locks-${'a'.repeat(32)}`, 'x.lock'].join(separator)})],
  ['connection_anchor_lock_unavailable', () => errno('EACCES', {syscall: 'link',
    path: [lockDirectory, `dharma-signing-controls-${'b'.repeat(32)}`, 'y.lock.candidate'].join(separator)})],
];

for (const [failureCode, error] of openFailures) {
  test(`a session open that fails with "${error().message.slice(0, 48)}" records ${failureCode}`, async () => {
    const events = await observedFailure(error());
    assert.deepEqual(events, [{workspaceId:'workspace_a',at:AT0,code:'repository_relay_failed',stage:'session_open',category:'unexpected',failureCode}]);
    assert.doesNotMatch(JSON.stringify(events), /secret|sk_live|private|Users|tmp|Temp|lock\b/i);
  });
}

test('session open errors outside the known forms keep no failure code, only a safe error class', async () => {
  for (const [error, errorCode] of [[Error('relay_host_device_identity_unavailable C:/Users/someone/.secret'), undefined],
    [Error('request_failed: relay_host_device_identity_unavailable'), undefined],
    [Error('Protected enrollment anchor is corrupt'), undefined],
    [Object.assign(Error('read_response_invalid'), {code: 'read_response_invalid_extra'}), 'read_response_invalid_extra'],
    [Object.assign(Error('read_timeout'), {code: 7}), undefined],
    [errno('EPERM', {syscall: 'rename', path: '/home/someone/.dharma/device.json'}), 'EPERM'],
    [errno('ENOENT', {syscall: 'kill'}), 'ENOENT'],
    [errno('EPERM', {syscall: 'open', path: '/home/someone/dharma-enrollment-locks-short/x.lock'}), 'EPERM']] as const) {
    const events = await observedFailure(error);
    assert.deepEqual(events, [{workspaceId:'workspace_a',at:AT0,code:'repository_relay_failed',stage:'session_open',
      category:'unexpected',...(errorCode ? {errorCode} : {})}]);
    assert.doesNotMatch(JSON.stringify(events), /secret|someone|device\.json|x\.lock|corrupt/);
  }
});

test('open error forms are classified only at session_open', async () => {
  for (const stage of ['policy_verification', 'vault_open', 'task_poll'] as const) {
    const controller = new AbortController(), events: unknown[] = [];
    let ticks = 0;
    await runRegisteredRepositoryRelays({signal:controller.signal,
      list:async()=>[{workspaceId:'workspace_a',policyPath:'/a/.dharma/approved-policy.json'}],
      run:()=>withRepositoryRelayStage(stage,async()=>{throw Error('relay_host_device_identity_unavailable');}),
      observe:event=>{events.push(event);},now:()=>0,
      wait:async()=>{await Promise.resolve();await Promise.resolve();if(++ticks===4)controller.abort();}});
    assert.deepEqual(events, [{workspaceId:'workspace_a',at:AT0,code:'repository_relay_failed',stage,category:'unexpected'}]);
  }
});

// The workspace policy check reads the secure enrollment anchor before session open. Its anchor refusals keep the
// recovery code session open gives them, and a policy file whose server authorization was removed has its own code.
const policyVerificationFailures: Array<[string, string]> = [
  ['connection_trust_requires_recovery', 'Device configuration does not match the secure enrollment anchor. Run dharma login again.'],
  ['connection_trust_requires_recovery', 'Device enrollment is not anchored in secure storage. Run dharma login again.'],
  ['connection_trust_requires_recovery', 'Protected enrollment anchor is corrupt.'],
  ['connection_trust_requires_recovery', 'Interrupted server signing keyset installation could not be verified. Run dharma login again.'],
  ['workspace_policy_authorization_missing', 'Workspace policy lost its server authorization. Run dharma workspace sync again.'],
];

for (const [failureCode, message] of policyVerificationFailures) {
  test(`a policy verification that fails with "${message.slice(0, 48)}" records ${failureCode}`, async () => {
    const validate = await validator('local-repository-relay-failure'), at = new Date().toISOString();
    const mtime = Date.parse(at) - 1000;
    const events = await observedFailure(Error(message), 'policy_verification');
    assert.deepEqual(events, [{workspaceId:'workspace_a',at:AT0,code:'repository_relay_failed',stage:'policy_verification',
      category:'unexpected',failureCode}]);
    const value = repositoryRelayFailureReceipt(events[0] as Parameters<typeof repositoryRelayFailureReceipt>[0],
      {organizationId: 'org_a', deviceId: 'device_a', pid: 50, relayPidMtimeMs: mtime, relayPidCtimeMs: mtime}, at);
    assert.equal(validate(value), true, JSON.stringify(validate.errors));
    assert.deepEqual(currentRepositoryRelayFailure({receipt: value, organizationId: 'org_a', deviceId: 'device_a',
      workspaceId: 'workspace_a', pid: 50, relayPidMtimeMs: mtime, relayPidCtimeMs: mtime, lastSuccessfulPollAt: null,
      now: Date.parse(at) + 1000}), {at, stage: 'policy_verification', category: 'unexpected', failureCode});
  });
}

// The policy check is now the first read of the credential store and the enrollment lock. A store or lock
// failure there keeps the code session open gives it, so status shows its remedy and the long retry applies.
const STORE_AND_LOCK_CODES = new Set(['connection_identity_store_unavailable', 'connection_identity_store_busy',
  'connection_anchor_lock_unavailable']);
for (const [failureCode, error] of openFailures.filter(([code]) => STORE_AND_LOCK_CODES.has(code))) {
  test(`a policy verification store or lock failure "${error().message.slice(0, 40)}" records ${failureCode}`, async () => {
    const events = await observedFailure(error(), 'policy_verification');
    assert.deepEqual(events, [{workspaceId:'workspace_a',at:AT0,code:'repository_relay_failed',stage:'policy_verification',
      category:'unexpected',failureCode}]);
    assert.doesNotMatch(JSON.stringify(events), /secret|sk_live|private|Users|tmp|Temp|lock\b/i);
  });
}

test('a policy verification error outside those forms keeps no failure code', async () => {
  for (const message of ['Workspace policy does not match an enrolled organization and workspace.',
    'Device configuration does not match the secure enrollment anchor. Run dharma login again. C:/Users/someone/.secret',
    'Workspace policy lost its server authorization']) {
    assert.deepEqual(await observedFailure(Error(message), 'policy_verification'), [{workspaceId:'workspace_a',at:AT0,
      code:'repository_relay_failed',stage:'policy_verification',category:'unexpected'}]);
  }
});

test('device credential failure receipts match the schema and read back for status', async () => {
  const validate = await validator('local-repository-relay-failure'), at = new Date().toISOString();
  const mtime = Date.parse(at) - 1000;
  const seen = new Set<string>();
  for (const [failureCode, error] of openFailures) {
    const [event] = await observedFailure(error());
    const value = repositoryRelayFailureReceipt(event as Parameters<typeof repositoryRelayFailureReceipt>[0],
      {organizationId: 'org_a', deviceId: 'device_a', pid: 50, relayPidMtimeMs: mtime, relayPidCtimeMs: mtime}, at);
    assert.equal(validate(value), true, JSON.stringify(validate.errors));
    assert.equal((value as {failureCode?: string}).failureCode, failureCode);
    assert.deepEqual(currentRepositoryRelayFailure({receipt: value, organizationId: 'org_a', deviceId: 'device_a',
      workspaceId: 'workspace_a', pid: 50, relayPidMtimeMs: mtime, relayPidCtimeMs: mtime, lastSuccessfulPollAt: null,
      now: Date.parse(at) + 1000}), {at, stage: 'session_open', category: 'unexpected', failureCode});
    seen.add(failureCode);
  }
  assert.deepEqual([...seen].sort(), ['connection_anchor_lock_unavailable', 'connection_identity_requires_recovery',
    'connection_identity_store_busy', 'connection_identity_store_unavailable', 'connection_trust_requires_recovery']);
});
