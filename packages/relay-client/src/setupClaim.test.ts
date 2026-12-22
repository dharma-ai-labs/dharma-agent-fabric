import assert from 'node:assert/strict';
import { createHash, createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import { claimSetupReference, parseSetupClaimRecipientApproval, setupClaimFailureMessage, setupClaimSourceRegistration,
  type SetupClaimFailureDiagnostic } from './setupClaim.js';
import {loadOrganizationApiToken, saveDeviceEnrollmentAnchor, type DeviceConfig} from './index.js';
import { sealSetupClaimCredential, signCanonicalObject, setupClaimSigningPayload, validateContract,
  type SetupClaimChallenge, type SealedSetupClaimCredential, type TrustedServerSigningKeyset } from '@dharma-ai-labs/agent-fabric-contracts';
import type { SecureSecretStore } from '@dharma-ai-labs/agent-fabric-secure-store';

const correlation = '55555555-5555-4555-8555-555555555555';
const tokenShapedCode = `dharma_org_${'s'.repeat(48)}`;
const scope = {
  hqUrl: 'https://hq.example', organizationId: 'org_demo',
  setupReference: '11111111-1111-4111-8111-111111111111',
  recipientMembershipId: '22222222-2222-4222-8222-222222222222',
  repositoryFingerprint: `sha256:${'a'.repeat(64)}`, scopeDigest: `sha256:${'b'.repeat(64)}`,
  contractDigest: `sha256:${'c'.repeat(64)}`, policyRevision: 'policy-v1',
  name: 'Synthetic client', platform: 'linux' as const, configPath: 'unused-device.json',
};
function store(): SecureSecretStore {
  const values = new Map<string, string>();
  return { backend: 'linux-secret-service', get: async k => values.get(k) ?? null,
    put: async (k, v) => { values.set(k, v); }, delete: async k => { values.delete(k); } };
}
test('claim failures expose only the locally observed phase, never vendor content', async () => {
  const identityStore = store(); const get = identityStore.get;
  identityStore.get = async key => {
    if (key.startsWith('setup-claim-preflight-')) return get.call(identityStore, key);
    throw new Error('secret-canary');
  };
  const cases: Array<{phase: string; store: SecureSecretStore; input?: Partial<typeof scope>}> = [
    {phase: 'input_validation', store: store(), input: {setupReference: 'invalid'}},
    {phase: 'store_preflight', store: {...store(), put: async () => { throw new Error('secret-canary'); }}},
    {phase: 'identity', store: identityStore},
    {phase: 'challenge', store: store()},
  ];
  for (const value of cases) {
    const reports: unknown[] = []; let requests = 0;
    const onFailureDiagnostic = (report: unknown) => { reports.push(report); assert.equal(Object.isFrozen(report), true); };
    await assert.rejects(claimSetupReference({...scope, ...value.input, store: value.store,
      ...{onFailureDiagnostic}, fetcher: async () => { requests++; throw new Error('secret-canary'); }}),
    /^Error: setup_claim_failed$/);
    assert.deepEqual(reports, [{schema: 'dharma.setup-claim-failure/v1', code: 'setup_claim_failed', phase: value.phase,
      ...(value.phase === 'challenge' ? {reason: 'network_unavailable'}
        : value.phase === 'store_preflight' ? {reason: 'credential_store_unavailable'} : {})}]);
    assert.equal(JSON.stringify(reports).includes('secret-canary'), false);
    assert.equal(requests, value.phase === 'challenge' ? 1 : 0);
  }
});

test('diagnostic observer failure cannot replace the sanitized claim failure', async () => {
  let observations = 0;
  const onFailureDiagnostic = () => { observations++; throw new Error('observer-secret-canary'); };
  await assert.rejects(claimSetupReference({...scope, setupReference: 'invalid', ...{onFailureDiagnostic}}),
    /^Error: setup_claim_failed$/);
  assert.equal(observations, 1);
});

test('asynchronous diagnostic rejection cannot escape as an unhandled vendor error', async () => {
  const onFailureDiagnostic = async () => { throw new Error('observer-secret-canary'); };
  await assert.rejects(claimSetupReference({...scope, setupReference: 'invalid', ...{onFailureDiagnostic}}),
    /^Error: setup_claim_failed$/);
  await new Promise<void>(resolve => setImmediate(resolve));
});

test('phase diagnostic schema rejects private fields and unbounded error classifications', async () => {
  const schemaDir = resolve(import.meta.dirname, '../../../schemas');
  const schemaId = 'https://schemas.dharma-ai.io/setup-claim-failure/v1';
  const report = {schema: 'dharma.setup-claim-failure/v1', code: 'setup_claim_failed', phase: 'store_preflight'};
  const phases = ['input_validation', 'store_preflight', 'identity', 'challenge', 'signing', 'finalize',
    'recipient_approval', 'credential_validation', 'credential_commit'];
  for (const phase of phases) assert.equal((await validateContract(schemaDir, schemaId, {...report, phase})).ok, true);
  for (const extra of [{message: 'secret-canary'}, {exception: 'secret-canary'}, {response: {token: 'secret-canary'}},
    {phase: 'secret-canary'}, {code: 'safe_to_retry'}, {status: 'ready'}, {schema: 'foreign'}]) {
    assert.equal((await validateContract(schemaDir, schemaId, {...report, ...extra})).ok, false);
  }
});
test('additive failure fields stay bounded by the schema', async () => {
  const schemaDir = resolve(import.meta.dirname, '../../../schemas');
  const schemaId = 'https://schemas.dharma-ai.io/setup-claim-failure/v1';
  const report = {schema: 'dharma.setup-claim-failure/v1', code: 'setup_claim_failed', phase: 'finalize'};
  for (const reason of ['approval_expired', 'server_rejected', 'network_unavailable', 'response_invalid', 'canceled', 'clock_skew',
    'credential_store_unavailable']) {
    assert.equal((await validateContract(schemaDir, schemaId, {...report, reason, serverCode: 'setup_claim_expired',
      correlationId: correlation})).ok, true);
  }
  for (const clockOffsetSeconds of [-172_800, 0, 901, 3_155_760_000]) {
    assert.equal((await validateContract(schemaDir, schemaId, {...report, phase: 'challenge', reason: 'clock_skew',
      clockOffsetSeconds})).ok, true);
  }
  for (const extra of [{reason: 'secret-canary'}, {serverCode: tokenShapedCode}, {correlationId: 'secret-canary'},
    {clockOffsetSeconds: 1.5}, {clockOffsetSeconds: '901'}, {clockOffsetSeconds: 3_155_760_001},
    {clockOffsetSeconds: 300}, {reason: 'response_invalid', clockOffsetSeconds: 300}]) {
    assert.equal((await validateContract(schemaDir, schemaId, {...report, ...extra})).ok, false);
  }
});
test('locked protected store fails before any HTTP operation and sanitizes vendor errors', async () => {
  let requests = 0;
  const locked = store(); locked.get = async () => { throw new Error('secret-canary'); };
  await assert.rejects(claimSetupReference({ ...scope, store: locked,
    fetcher: async () => { requests++; throw new Error('network'); } }), /^Error: setup_claim_failed$/);
  assert.equal(requests, 0);
});
test('protected store write denial fails before challenge, including readable existing stores',async()=>{
  let requests=0; const locked=store(); locked.put=async()=>{throw new Error('secret-canary');};
  await assert.rejects(claimSetupReference({...scope,store:locked,fetcher:async()=>{
    requests++;return Response.json({});
  }}),/^Error: setup_claim_failed$/);
  assert.equal(requests,0);
});
test('transport denies redirects, oversized responses and reflected server errors', async () => {
  for (const response of [new Response(JSON.stringify({ error: 'secret-canary' }), { status: 500 }),
    new Response('x'.repeat(65_537)), new Response('{}', { status: 302 })]) {
    await assert.rejects(claimSetupReference({ ...scope, store: store(), fetcher: async (_url, init) => {
      assert.equal(init?.redirect, 'error'); return response;
    } }), /^Error: setup_claim_failed$/);
  }
});
test('wrong scope and expired challenges never finalize', async () => {
  for (const changed of [{ scopeDigest: `sha256:${'d'.repeat(64)}` }, { expiresAt: '2020-01-01T00:00:00.000Z' }]) {
    let requests = 0;
    await assert.rejects(claimSetupReference({ ...scope, store: store(), fetcher: async (_url, init) => {
      requests++; const sent = JSON.parse(String(init?.body));
      return Response.json({ ok: true, device: sent.device, challenge: {
        setupReference: scope.setupReference, organizationId: scope.organizationId,
        recipientMembershipId: scope.recipientMembershipId, repositoryFingerprint: scope.repositoryFingerprint,
        scopeDigest: scope.scopeDigest, contractDigest: scope.contractDigest, policyRevision: scope.policyRevision,
        origin: scope.hqUrl, publicKeyEd25519: sent.publicKeyEd25519,
        credentialEncryptionPublicKey: sent.credentialEncryptionPublicKey, mode: 'source',
        schema: 'dharma.setup-claim-challenge/v1', method: 'POST', path: '/api/v1/agent-fabric/bootstrap/setup-claim',
        nonce: Buffer.alloc(32, 1).toString('base64url'), authenticator: Buffer.alloc(32, 2).toString('base64url'),
        issuedAt: new Date().toISOString(), expiresAt: new Date(Date.now()+60_000).toISOString(), ...changed,
      }});
    } }), /^Error: setup_claim_failed$/);
    assert.equal(requests, 1);
  }
});

/** serverAheadMs models a server clock that differs from this machine's clock: positive means this machine is slow. */
async function fixture(change?: (payload: Record<string, unknown>) => void, pending = false, serverAheadMs = 0) {
  const root = await mkdtemp(resolve(tmpdir(), 'fabric-claim-synthetic-'));
  let time = Date.now(); let challenge: SetupClaimChallenge; let calls = 0; let stage = 'start';
  const serverTime = () => time + serverAheadMs;
  const secret = `dharma_org_${'s'.repeat(48)}`;
  const memory = store(); const server = generateKeyPairSync('ed25519');
  const publicKey = server.publicKey.export({format:'jwk'}).x!;
  const start = new Date(serverTime()-1_000).toISOString(), end = new Date(serverTime()+3_600_000).toISOString();
  const unsigned = { schema: 'dharma.server-signing-keyset/v1' as const, organizationId: scope.organizationId,
    generation: 1, keys: [{keyVersion: 'kms/1', publicKeyEd25519: publicKey, status: 'active' as const,
      notBefore: start, notAfter: end}], signedByKeyVersion: 'kms/1', issuedAt: start, expiresAt: end };
  const keyset: TrustedServerSigningKeyset = {...unsigned, signature: signCanonicalObject(unsigned, server.privateKey)};
  const fetcher: typeof fetch = async (_url, init) => {
    calls++; assert.equal(init?.redirect, 'error');
    const sent = JSON.parse(String(init?.body));
    assert.equal(String(init?.body).includes(secret), false);
    if (sent.action === 'challenge') {
      challenge = {schema:'dharma.setup-claim-challenge/v1', origin: scope.hqUrl,
        setupReference: scope.setupReference, organizationId: scope.organizationId,
        recipientMembershipId: scope.recipientMembershipId, publicKeyEd25519: sent.publicKeyEd25519,
        credentialEncryptionPublicKey: sent.credentialEncryptionPublicKey, repositoryFingerprint: scope.repositoryFingerprint,
        mode:'source', policyRevision:scope.policyRevision, scopeDigest:scope.scopeDigest, contractDigest:scope.contractDigest,
        method:'POST', path:'/api/v1/agent-fabric/bootstrap/setup-claim', nonce:Buffer.alloc(32,1).toString('base64url'),
        authenticator:Buffer.alloc(32,2).toString('base64url'), issuedAt:new Date(serverTime()).toISOString(),
        expiresAt:new Date(serverTime()+60_000).toISOString()};
      return Response.json({ok:true,challenge,device:sent.device});
    }
    stage = 'challenge-check'; assert.deepEqual(sent.challenge, challenge);
    stage = 'signature-check';
    assert.equal(verify(null, setupClaimSigningPayload(challenge), createPublicKey({format:'jwk',
      key:{kty:'OKP',crv:'Ed25519',x:challenge.publicKeyEd25519}}), Buffer.from(sent.signature,'base64url')), true);
    stage = 'signature-verified'; if (pending && calls === 2) {
      const expectedApproval = {
      url:`${scope.hqUrl}/portal/agent-fabric/setup-claim-approval#request=${Buffer.from(JSON.stringify({challenge,signature:sent.signature,device:sent.device})).toString('base64url')}`,
      expiresAt:challenge.expiresAt, repositoryFingerprint:challenge.repositoryFingerprint,
      fingerprint:`sha256:${createHash('sha256').update(Buffer.from(challenge.publicKeyEd25519,'base64url')).digest('hex')}`,
      };
      stage = 'approval-check'; parseSetupClaimRecipientApproval(expectedApproval,challenge,sent.signature,sent.device,serverTime());
      stage = 'approval-verified';
      return Response.json({ok:false,status:'recipient_approval_required',approval:expectedApproval},{status:409});
    }
    const payload: Record<string,unknown> = {ok:true,status:'approved',organizationId:scope.organizationId,
      deviceId:'33333333-3333-4333-8333-333333333333',relayUrl:'wss://relay.example',serverPublicKeyEd25519:publicKey,
      serverSigningKeyset:keyset,organizationApiToken:secret,organizationApiTokenScopes:[
        'agents:read','agents:run','evals:read','evals:run','traces:read','skills:read','skills:write','usage:read','reports:read','fabric:devices','fabric:tasks'],
      setupReference:challenge.setupReference,recipientMembershipId:challenge.recipientMembershipId,
      publicKeyEd25519:challenge.publicKeyEd25519,repositoryFingerprint:challenge.repositoryFingerprint,
      scopeDigest:challenge.scopeDigest,contractDigest:challenge.contractDigest};
    change?.(payload);
    return Response.json({ok:true,status:'approved',credential:sealSetupClaimCredential(challenge, JSON.stringify(payload))});
  };
  return { root, secret, memory, server, keyset, serverTime, setServerAhead:(ms:number)=>{serverAheadMs=ms;},
    get calls(){return calls;}, get stage(){return stage;},
    input:{...scope,configPath:resolve(root,'device.json'),store:memory,fetcher,now:()=>time,
      sleep:async(ms:number)=>{time+=ms;}}, advance:(ms:number)=>{time+=ms;} };
}

test('post-challenge failures report finalize, approval, validation and commit distinctly', async t => {
  for (const phase of ['finalize', 'recipient_approval', 'credential_validation', 'credential_commit']) {
    await t.test(phase, async () => {
      const f = await fixture(phase === 'credential_validation' ? payload => { payload.organizationApiToken = 'secret-canary'; }
        : undefined, phase === 'recipient_approval');
      const reports: unknown[] = []; const originalFetch = f.input.fetcher;
      if (phase === 'credential_commit') {
        const put = f.memory.put;
        f.memory.put = async (key, value) => {
          if (key.startsWith('organization-api-')) throw new Error('secret-canary');
          return put.call(f.memory, key, value);
        };
      }
      const onFailureDiagnostic = (report: unknown) => { reports.push(report); };
      try {
        await assert.rejects(claimSetupReference({...f.input, ...{onFailureDiagnostic},
          fetcher: async (url, init) => {
            if (phase === 'finalize' && JSON.parse(String(init?.body)).action === 'finalize') throw new Error('secret-canary');
            return originalFetch(url, init);
          }, onRecipientApprovalRequired: () => { throw new Error('secret-canary'); }}), /^Error: setup_claim_failed$/);
        assert.deepEqual(reports, [{schema: 'dharma.setup-claim-failure/v1', code: 'setup_claim_failed', phase,
          ...(phase === 'finalize' ? {reason: 'network_unavailable'} : {})}]);
        assert.equal(JSON.stringify(reports).includes(f.secret), false);
        assert.equal(JSON.stringify(reports).includes('secret-canary'), false);
        await assert.rejects(readFile(f.input.configPath), {code: 'ENOENT'});
      } finally { await rm(f.root, {recursive: true, force: true}); }
    });
  }
});

test('successful setup emits no failure diagnostic', async () => {
  const f = await fixture(); let observations = 0;
  const onFailureDiagnostic = () => { observations++; };
  try {
    const result = await claimSetupReference({...f.input, ...{onFailureDiagnostic}});
    assert.equal(result.config.setupClaimReference, scope.setupReference);
    assert.equal(observations, 0);
  } finally { await rm(f.root, {recursive: true, force: true}); }
});
test('client clock skew is corrected from the challenge round trip without waiting', async t => {
  // Positive: this machine's clock is slow (the reported case was about 9.5 s slow); negative: it is fast.
  for (const skew of [2208, 5000, 9_500, -9_500, 30_000, -30_000, 45_000, -45_000]) await t.test(`server_ahead_${skew}ms`, async () => {
    const f = await fixture(undefined, true, skew); const waits: number[] = []; const reports: unknown[] = [];
    try {
      const result = await claimSetupReference({...f.input, onFailureDiagnostic: report => { reports.push(report); },
        sleep: async ms => { waits.push(ms); f.advance(ms); }});
      assert.deepEqual(reports, []);
      assert.deepEqual(waits, [3_000]);
      assert.equal(result.config.setupClaimReference, scope.setupReference);
      assert.equal(f.calls, 3);
      assert.equal(await loadOrganizationApiToken({...scope,store:f.memory}), f.secret);
    } finally { await rm(f.root,{recursive:true,force:true}); }
  });
});
test('client clock skew too large to correct fails as clock_skew naming the measured offset', async t => {
  const cases: Array<[number, RegExp]> = [[2 * 86_400_000, /clock is about 2 days behind Dharma's time/],
    [-2 * 86_400_000, /clock is about 2 days ahead of Dharma's time/],
    [600_000, /clock is about 10 minutes behind Dharma's time/], [-600_000, /clock is about 10 minutes ahead of Dharma's time/],
    [200_000, /clock is about 200 seconds behind Dharma's time/], [-240_000, /clock is about 240 seconds ahead of Dharma's time/],
    [45_001, /clock is about 46 seconds behind Dharma's time/]];
  for (const [skew, words] of cases) await t.test(`server_ahead_${skew}ms`, async () => {
    const f = await fixture(undefined, true, skew); const reports: unknown[] = []; let waits = 0;
    try {
      await assert.rejects(claimSetupReference({...f.input, onFailureDiagnostic: report => { reports.push(report); },
        sleep: async ms => { waits++; f.advance(ms); }}), /^Error: setup_claim_failed$/);
      assert.deepEqual(reports, [{schema: 'dharma.setup-claim-failure/v1', code: 'setup_claim_failed', phase: 'challenge',
        reason: 'clock_skew', clockOffsetSeconds: Math.sign(skew) * Math.ceil(Math.abs(skew) / 1_000)}]);
      const message = setupClaimFailureMessage(reports[0] as never) ?? '';
      assert.match(message, /^setup_claim_failed \(clock_skew\): /);
      assert.match(message, words);
      assert.match(message, /more than setup corrects automatically \(45 seconds\)/);
      assert.doesNotMatch(message, /could not be verified/);
      assert.equal(f.calls, 1); assert.equal(waits, 0);
      await assert.rejects(readFile(f.input.configPath), {code:'ENOENT'});
      assert.equal(await loadOrganizationApiToken({...scope,store:f.memory}), null);
    } finally { await rm(f.root,{recursive:true,force:true}); }
  });
});
test('skew correction still enforces challenge expiry and scope in server time', async t => {
  const wrongScope = (f: Awaited<ReturnType<typeof fixture>>): typeof fetch => async (url, init) => {
    const body = await (await f.input.fetcher(url, init)).json() as {challenge: Record<string, unknown>};
    body.challenge.scopeDigest = `sha256:${'d'.repeat(64)}`;
    return Response.json(body);
  };
  for (const skew of [30_000, -30_000]) {
    await t.test(`expiry_${skew}ms`, async () => {
      const f = await fixture(undefined, true, skew); const reports: unknown[] = [];
      try {
        await assert.rejects(claimSetupReference({...f.input, onRecipientApprovalRequired: () => f.advance(60_001),
          onFailureDiagnostic: report => { reports.push(report); }}), /^Error: setup_claim_failed$/);
        assert.deepEqual(reports, [{schema: 'dharma.setup-claim-failure/v1', code: 'setup_claim_failed',
          phase: 'recipient_approval', reason: 'approval_expired'}]);
        assert.equal(f.calls, 2);
        assert.equal(await loadOrganizationApiToken({...scope,store:f.memory}), null);
        await assert.rejects(readFile(f.input.configPath), {code:'ENOENT'});
      } finally { await rm(f.root,{recursive:true,force:true}); }
    });
  }
  // A mis-bound challenge is reported as an invalid response even when its timestamps are far off.
  for (const skew of [600_000, 2 * 86_400_000]) await t.test(`wrong_scope_${skew}ms`, async () => {
    const f = await fixture(undefined, false, skew); const reports: unknown[] = [];
    try {
      await assert.rejects(claimSetupReference({...f.input, fetcher: wrongScope(f),
        onFailureDiagnostic: report => { reports.push(report); }}), /^Error: setup_claim_failed$/);
      assert.deepEqual(reports, [{schema: 'dharma.setup-claim-failure/v1', code: 'setup_claim_failed', phase: 'challenge',
        reason: 'response_invalid'}]);
      assert.equal(f.calls, 1);
      assert.equal(await loadOrganizationApiToken({...scope,store:f.memory}), null);
    } finally { await rm(f.root,{recursive:true,force:true}); }
  });
});
test('round-trip time never widens the correction beyond what the round trip proves', async t => {
  // 150 ms each way: the server stamps issuedAt mid-flight, so the true offset is skew +/- 150 ms. The smallest
  // correction (skew -/+ 150 ms) stays inside 45 seconds; one end of the interval alone would not.
  for (const skew of [0, 45_100, -45_100]) await t.test(`rtt_server_ahead_${skew}ms`, async () => {
    const f = await fixture(undefined, false, skew); const reports: unknown[] = [];
    try {
      const result = await claimSetupReference({...f.input, onFailureDiagnostic: report => { reports.push(report); },
        fetcher: async (url, init) => {
          if (JSON.parse(String(init?.body)).action !== 'challenge') return f.input.fetcher(url, init);
          f.advance(150); const response = await f.input.fetcher(url, init); f.advance(150); return response;
        }});
      assert.deepEqual(reports, []);
      assert.equal(result.config.setupClaimReference, scope.setupReference);
    } finally { await rm(f.root,{recursive:true,force:true}); }
  });
});
test('clock_skew without a measured offset still names the limit and the next step', () => {
  assert.match(setupClaimFailureMessage({schema: 'dharma.setup-claim-failure/v1', code: 'setup_claim_failed',
    phase: 'challenge', reason: 'clock_skew'}) ?? '',
  /clock is too far from Dharma's time, more than setup corrects automatically \(45 seconds\)\. Turn on automatic date and time/);
});
const keyringFix = "setup_claim_failed (credential_store_unavailable): Setup could not use the Linux Secret Service, where it keeps this device's key. Install secret-tool (libsecret-tools on Debian/Ubuntu, libsecret on Fedora/Arch) and a Secret Service keyring such as gnome-keyring or KWallet, unlocked in your user session, which the relay service also uses. A desktop login provides one. On a host without one, run loginctl enable-linger $USER, then start and unlock the keyring on the user bus (DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/<uid>/bus), and unlock it again after each reboot. Get a fresh setup prompt from Dharma and run it.";
test('a Linux host without an unlocked Secret Service names it and the fix before any request', async () => {
  const missing = Object.assign(new Error('spawn secret-tool ENOENT secret-canary'), {code: 'ENOENT'});
  const absent: SecureSecretStore = {...store(), put: async () => { throw missing; }, delete: async () => { throw missing; }};
  const locked: SecureSecretStore = {...store(), get: async () => null};
  for (const failing of [absent, locked]) {
    const reports: unknown[] = []; let requests = 0;
    await assert.rejects(claimSetupReference({...scope, store: failing, onFailureDiagnostic: report => { reports.push(report); },
      fetcher: async () => { requests++; throw new Error('network'); }}), /^Error: setup_claim_failed$/);
    assert.deepEqual(reports, [{schema: 'dharma.setup-claim-failure/v1', code: 'setup_claim_failed', phase: 'store_preflight',
      reason: 'credential_store_unavailable'}]);
    assert.equal(requests, 0);
    assert.equal(JSON.stringify(reports).includes('secret-canary'), false);
    // No request was sent, so there is no correlation ID to print.
    assert.equal(setupClaimFailureMessage(reports[0] as SetupClaimFailureDiagnostic), keyringFix);
    const schemaDir = resolve(import.meta.dirname, '../../../schemas');
    assert.equal((await validateContract(schemaDir, 'https://schemas.dharma-ai.io/setup-claim-failure/v1', reports[0])).ok, true);
  }
});
test('a store failure on other protected stores keeps the plain store_preflight diagnostic', async () => {
  for (const backend of ['macos-keychain', 'windows-credential-manager'] as const) {
    const reports: unknown[] = [];
    await assert.rejects(claimSetupReference({...scope, store: {...store(), backend, put: async () => { throw new Error('secret-canary'); }},
      onFailureDiagnostic: report => { reports.push(report); }}), /^Error: setup_claim_failed$/);
    assert.deepEqual(reports, [{schema: 'dharma.setup-claim-failure/v1', code: 'setup_claim_failed', phase: 'store_preflight'}]);
  }
});
function rotatedKeyset(f: Awaited<ReturnType<typeof fixture>>, generation: number, issuedAt: number, expiresAt: number,
  keys: TrustedServerSigningKeyset['keys']): TrustedServerSigningKeyset {
  const unsigned = {schema: 'dharma.server-signing-keyset/v1' as const, organizationId: scope.organizationId, generation, keys,
    signedByKeyVersion: 'kms/1', issuedAt: new Date(issuedAt).toISOString(), expiresAt: new Date(expiresAt).toISOString()};
  return {...unsigned, signature: signCanonicalObject(unsigned, f.server.privateKey)};
}
test('re-setup with an older anchor accepts a key that became valid moments ago in server time', async () => {
  // This machine is 40 seconds slow. The update check at approval and the anchor write use the same time.
  let next: TrustedServerSigningKeyset | undefined;
  const f = await fixture(payload => { if (next) payload.serverSigningKeyset = next; });
  try {
    const first = await claimSetupReference(f.input);
    f.setServerAhead(40_000);
    const now = f.serverTime(), signer = f.keyset.keys[0]!;
    next = rotatedKeyset(f, 2, now - 1_000, now + 7_200_000, [{...signer, status: 'overlap'},
      {keyVersion: 'kms/2', publicKeyEd25519: generateKeyPairSync('ed25519').publicKey.export({format: 'jwk'}).x!,
        status: 'active', notBefore: new Date(now - 1_000).toISOString(), notAfter: new Date(now + 7_200_000).toISOString()}]);
    const writes: string[] = []; const put = f.memory.put;
    f.memory.put = async (account, value) => { writes.push(account); return put.call(f.memory, account, value); };
    const result = await claimSetupReference({...f.input, existingConfig: first.config});
    assert.equal(result.config.serverSigningKeyset?.generation, 2);
    const anchorAccount = writes.find(account => account.startsWith('device-enrollment-'));
    assert.ok(anchorAccount);
    assert.equal(JSON.parse((await f.memory.get(anchorAccount))!).serverSigningKeyset.generation, 2);
    assert.equal(JSON.parse(await readFile(f.input.configPath, 'utf8')).serverSigningKeyset.generation, 2);
  } finally { await rm(f.root,{recursive:true,force:true}); }
});
test('a server-reported earlier time never revives an expired keyset for a keyset update', async () => {
  // The stored keyset expired 20 seconds ago on this clock. A challenge stamped 40 seconds earlier must not
  // make it current again, so a keyset it signed is rejected before anything is stored.
  let next: TrustedServerSigningKeyset | undefined;
  const f = await fixture(payload => { if (next) payload.serverSigningKeyset = next; });
  try {
    const t0 = f.serverTime(), signer = {...f.keyset.keys[0]!, notAfter: new Date(t0 + 7_200_000).toISOString()};
    next = rotatedKeyset(f, 1, t0 - 1_000, t0 + 1_800_000, [signer]);
    const first = await claimSetupReference(f.input);
    f.advance(1_820_000); f.setServerAhead(-40_000);
    const now = f.serverTime();
    next = rotatedKeyset(f, 2, now - 1_000, now + 3_600_000, [signer]);
    const config = await readFile(f.input.configPath, 'utf8');
    const writes: string[] = []; const put = f.memory.put; const reports: unknown[] = [];
    f.memory.put = async (account, value) => { writes.push(account); return put.call(f.memory, account, value); };
    await assert.rejects(claimSetupReference({...f.input, existingConfig: first.config,
      onFailureDiagnostic: report => { reports.push(report); }}), /^Error: setup_claim_failed$/);
    assert.deepEqual(reports, [{schema: 'dharma.setup-claim-failure/v1', code: 'setup_claim_failed', phase: 'credential_validation'}]);
    assert.deepEqual(writes.filter(account => account.startsWith('device-enrollment-') || account.startsWith('organization-api-')), []);
    assert.equal(await readFile(f.input.configPath, 'utf8'), config);
  } finally { await rm(f.root,{recursive:true,force:true}); }
});
test('nonTTY claim signs exact approval request and stores credential without returning it', async () => {
  const f = await fixture(undefined,true); let approvals=0;
  try {
    const result = await claimSetupReference({...f.input,onRecipientApprovalRequired:approval=>{
      approvals++; assert.equal(approval.url.includes(f.secret),false);
    }}).catch(()=>{throw new Error(`synthetic_success_failed_requests_${f.calls}_approvals_${approvals}_${f.stage}`);});
    assert.equal(approvals,1); assert.equal(f.calls,3);
    assert.equal(await loadOrganizationApiToken({...scope,store:f.memory}),f.secret);
    assert.equal(JSON.stringify(result).includes(f.secret),false);
    assert.equal(result.config.setupClaimReference,scope.setupReference);
    assert.equal(result.config.setupClaimRepositoryFingerprint,scope.repositoryFingerprint);
    assert.deepEqual(setupClaimSourceRegistration(result.config,scope.repositoryFingerprint),{setupClaimReference:scope.setupReference});
    assert.deepEqual(setupClaimSourceRegistration(result.config,`sha256:${'d'.repeat(64)}`),{});
    assert.equal((await readFile(f.input.configPath,'utf8')).includes(f.secret),false);
  } finally { await rm(f.root,{recursive:true,force:true}); }
});
test('source dispatch is exact, grant-free and does not block legacy sibling repositories',()=>{
  const config={setupClaimReference:scope.setupReference,setupClaimRepositoryFingerprint:scope.repositoryFingerprint};
  assert.deepEqual(setupClaimSourceRegistration(config,scope.repositoryFingerprint),{setupClaimReference:scope.setupReference});
  assert.deepEqual(setupClaimSourceRegistration(config,`sha256:${'d'.repeat(64)}`),{});
  assert.deepEqual(setupClaimSourceRegistration({},scope.repositoryFingerprint),{});
  assert.throws(()=>setupClaimSourceRegistration({...config,setupClaimReference:'invalid'},scope.repositoryFingerprint),/^Error: setup_claim_failed$/);
});
test('sealed authority substitution and malformed scopes/token/trust never write enrollment', async t => {
  const mutations = [
    (p:Record<string,unknown>)=>{p.recipientMembershipId='44444444-4444-4444-8444-444444444444';},
    (p:Record<string,unknown>)=>{p.publicKeyEd25519=Buffer.alloc(32).toString('base64url');},
    (p:Record<string,unknown>)=>{p.scopeDigest=`sha256:${'d'.repeat(64)}`;},
    (p:Record<string,unknown>)=>{p.repositoryFingerprint=`sha256:${'d'.repeat(64)}`;},
    (p:Record<string,unknown>)=>{p.contractDigest=`sha256:${'d'.repeat(64)}`;},
    (p:Record<string,unknown>)=>{p.organizationApiTokenScopes=['fabric:devices','admin'];},
    (p:Record<string,unknown>)=>{p.organizationApiToken='secret-canary';},
    (p:Record<string,unknown>)=>{p.serverSigningKeyset=null;},
    (p:Record<string,unknown>)=>{(p.serverSigningKeyset as TrustedServerSigningKeyset).signature=Buffer.alloc(64).toString('base64url');},
  ];
  for (const [index, change] of mutations.entries()) await t.test(String(index),async()=>{
    const f=await fixture(change); try {
      await assert.rejects(claimSetupReference(f.input),/^Error: setup_claim_failed$/);
      assert.equal(await loadOrganizationApiToken({...scope,store:f.memory}),null);
      await assert.rejects(readFile(f.input.configPath));
    } finally {await rm(f.root,{recursive:true,force:true});}
  });
});
test('expiry while recipient approval runs prevents another HTTP request/store write',async()=>{
  const f=await fixture(undefined,true); try {
    await assert.rejects(claimSetupReference({...f.input,onRecipientApprovalRequired:()=>f.advance(60_001)}),/^Error: setup_claim_failed$/);
    assert.equal(f.calls,2); assert.equal(await loadOrganizationApiToken({...scope,store:f.memory}),null);
  } finally {await rm(f.root,{recursive:true,force:true});}
});

function unansweredApproval(f:Awaited<ReturnType<typeof fixture>>, headers:Record<string,string>={}) {
  let approval:string|undefined; const sentAt:number[]=[];
  const fetcher:typeof fetch=async(url,init)=>{
    sentAt.push(f.input.now());
    if(approval) return new Response(approval,{status:409,headers});
    const response=await f.input.fetcher(url,init);
    if(response.status===409) approval=await response.clone().text();
    return response;
  };
  return {fetcher,sentAt};
}
test('an unanswered browser approval reports approval_expired at either deadline',async t=>{
  for(const [name,maximumWaitMs] of [['challenge expiry',undefined],['local wait deadline',30_000]] as const) await t.test(name,async()=>{
    const f=await fixture(undefined,true); const reports:unknown[]=[]; const limit=f.input.now()+(maximumWaitMs??60_000);
    const {fetcher,sentAt}=unansweredApproval(f);
    try{
      await assert.rejects(claimSetupReference({...f.input,fetcher,...(maximumWaitMs?{maximumWaitMs}:{}),
        onFailureDiagnostic:report=>{reports.push(report);}}),/^Error: setup_claim_failed$/);
      assert.deepEqual(reports,[{schema:'dharma.setup-claim-failure/v1',code:'setup_claim_failed',phase:'finalize',reason:'approval_expired'}]);
      assert.ok(sentAt.every(time=>time<limit));
      assert.equal(JSON.stringify(reports).includes('#request='),false);
    } finally {await rm(f.root,{recursive:true,force:true});}
  });
});
test('only an expired approval gives the claim error its fixed cause',async()=>{
  const causeOf=async(fetcher:(f:Awaited<ReturnType<typeof fixture>>)=>typeof fetch)=>{
    const f=await fixture(undefined,true);
    try{
      const error=await claimSetupReference({...f.input,fetcher:fetcher(f)}).then(()=>undefined,(caught:unknown)=>caught);
      assert.ok(error instanceof Error); assert.equal(error.message,'setup_claim_failed');
      return error.cause instanceof Error?error.cause.message:error.cause;
    } finally {await rm(f.root,{recursive:true,force:true});}
  };
  assert.equal(await causeOf(f=>unansweredApproval(f).fetcher),'setup_approval_expired');
  assert.equal(await causeOf(()=>async()=>{throw new Error('secret-canary');}),undefined);
});
test('approval expiry keeps the last server correlation ID',async()=>{
  const f=await fixture(undefined,true); const reports:unknown[]=[];
  const {fetcher}=unansweredApproval(f,{'x-dharma-correlation-id':correlation});
  try{
    await assert.rejects(claimSetupReference({...f.input,fetcher,onFailureDiagnostic:report=>{reports.push(report);}}),/^Error: setup_claim_failed$/);
    assert.deepEqual(reports,[{schema:'dharma.setup-claim-failure/v1',code:'setup_claim_failed',phase:'finalize',reason:'approval_expired',correlationId:correlation}]);
  } finally {await rm(f.root,{recursive:true,force:true});}
});
test('server expiry while approval is pending is the same approval_expired reason',async()=>{
  const f=await fixture(undefined,true); const reports:unknown[]=[]; const {fetcher:pending,sentAt}=unansweredApproval(f);
  const fetcher:typeof fetch=async(url,init)=>sentAt.length<3?pending(url,init)
    :Response.json({ok:false,error:{code:'setup_claim_expired',message:'secret-canary',correlationId:correlation}},{status:410});
  try{
    await assert.rejects(claimSetupReference({...f.input,fetcher,onFailureDiagnostic:report=>{reports.push(report);}}),/^Error: setup_claim_failed$/);
    assert.deepEqual(reports,[{schema:'dharma.setup-claim-failure/v1',code:'setup_claim_failed',phase:'finalize',
      reason:'approval_expired',serverCode:'setup_claim_expired',correlationId:correlation}]);
  } finally {await rm(f.root,{recursive:true,force:true});}
});
test('an explicit server rejection after the deadline is not reported as approval expiry',async()=>{
  const f=await fixture(undefined,true); const reports:unknown[]=[]; const {fetcher:pending,sentAt}=unansweredApproval(f);
  const fetcher:typeof fetch=async(url,init)=>{
    if(sentAt.length<3) return pending(url,init);
    f.advance(60_001);
    return Response.json({ok:false,error:{code:'setup_claim_device_mismatch',message:'secret-canary',correlationId:correlation}},{status:403});
  };
  try{
    await assert.rejects(claimSetupReference({...f.input,fetcher,onFailureDiagnostic:report=>{reports.push(report);}}),/^Error: setup_claim_failed$/);
    assert.deepEqual(reports,[{schema:'dharma.setup-claim-failure/v1',code:'setup_claim_failed',phase:'finalize',
      reason:'server_rejected',serverCode:'setup_claim_device_mismatch',correlationId:correlation}]);
  } finally {await rm(f.root,{recursive:true,force:true});}
});
test('other finalize failures report a typed reason and server correlation, never server text',async t=>{
  const header={'x-dharma-correlation-id':correlation};
  const rejected=(code:unknown,status:number,id:unknown=correlation)=>
    ()=>Response.json({ok:false,error:{code,message:'secret-canary',correlationId:id}},{status});
  const cases:Array<[string,()=>Response,Record<string,string>]>=[
    ['forbidden',rejected('setup_claim_device_mismatch',403),{reason:'server_rejected',serverCode:'setup_claim_device_mismatch',correlationId:correlation}],
    ['conflict',rejected('setup_claim_consume_unavailable',409),{reason:'server_rejected',serverCode:'setup_claim_consume_unavailable',correlationId:correlation}],
    ['unreadable body',()=>new Response('<html>secret-canary</html>',{status:502,headers:header}),{reason:'server_rejected',correlationId:correlation}],
    ['unsafe code',rejected('secret canary https://hq.example/#request=x',403),{reason:'server_rejected',correlationId:correlation}],
    ['token-shaped code',rejected(tokenShapedCode,403),{reason:'server_rejected',correlationId:correlation}],
    ['unsafe correlation',rejected('setup_claim_proof_invalid',403,'secret-canary'),{reason:'server_rejected',serverCode:'setup_claim_proof_invalid'}],
    ['malformed success',()=>Response.json({ok:true,status:'secret-canary'}),{reason:'response_invalid'}],
    ['network',()=>{throw new Error('secret-canary');},{reason:'network_unavailable'}],
  ];
  for(const [name,respond,expected] of cases) await t.test(name,async()=>{
    const f=await fixture(); const reports:unknown[]=[];
    const fetcher:typeof fetch=async(url,init)=>JSON.parse(String(init?.body)).action==='finalize'?respond():f.input.fetcher(url,init);
    try{
      await assert.rejects(claimSetupReference({...f.input,fetcher,onFailureDiagnostic:report=>{reports.push(report);}}),/^Error: setup_claim_failed$/);
      assert.deepEqual(reports,[{schema:'dharma.setup-claim-failure/v1',code:'setup_claim_failed',phase:'finalize',...expected}]);
      assert.equal(JSON.stringify(reports).includes('secret-canary'),false);
    } finally {await rm(f.root,{recursive:true,force:true});}
  });
});

test('approval URL never allows another origin/path/query/signature/device context', async t=>{
  for(const field of ['origin','path','query','fingerprint','device'] as const) await t.test(field,async()=>{
    const f=await fixture(undefined,true); const fetcher:typeof fetch=async(url,init)=>{
      const response=await f.input.fetcher(url,init);
      if(response.status!==409)return response;
      const body=await response.json() as {approval:{url:string;fingerprint:string}};
      if(field==='origin')body.approval.url=body.approval.url.replace('hq.example','foreign.example');
      if(field==='path')body.approval.url=body.approval.url.replace('setup-claim-approval','bootstrap-approval');
      if(field==='query')body.approval.url=body.approval.url.replace('#','?redirect=foreign#');
      if(field==='fingerprint')body.approval.fingerprint=`sha256:${'0'.repeat(64)}`;
      if(field==='device'){
        const uri=new URL(body.approval.url); const value=JSON.parse(Buffer.from(uri.hash.slice(9),'base64url').toString());
        value.device.name='foreign';uri.hash=`request=${Buffer.from(JSON.stringify(value)).toString('base64url')}`;
        body.approval.url=uri.toString();
      }
      return Response.json(body,{status:409});
    };
    try{await assert.rejects(claimSetupReference({...f.input,fetcher}),/^Error: setup_claim_failed$/);
      assert.equal(await loadOrganizationApiToken({...scope,store:f.memory}),null);
    }finally{await rm(f.root,{recursive:true,force:true});}
  });
});
test('sealed ciphertext substitution and live response expiry do not commit credentials',async t=>{
  for(const field of ['tag','ephemeralPublicKey','expiresAt','clock'] as const)await t.test(field,async()=>{
    const f=await fixture();const fetcher:typeof fetch=async(url,init)=>{
      const response=await f.input.fetcher(url,init);
      const sent=JSON.parse(String(init?.body)); if(sent.action!=='finalize')return response;
      const body=await response.json() as {credential:SealedSetupClaimCredential};
      if(field==='clock')f.advance(60_001);
      else if(field==='expiresAt')body.credential.expiresAt='2030-01-01T00:00:00.000Z';
      else body.credential[field]=Buffer.alloc(field==='tag'?16:32).toString('base64url');
      return Response.json(body);
    };
    try{await assert.rejects(claimSetupReference({...f.input,fetcher}),/^Error: setup_claim_failed$/);
      assert.equal(await loadOrganizationApiToken({...scope,store:f.memory}),null);
    }finally{await rm(f.root,{recursive:true,force:true});}
  });
});
test('runtime requests and response envelopes agree with strict published schemas',async()=>{
  const f=await fixture(undefined,true);const schemas=resolve(import.meta.dirname,'../../../schemas');
  const fetcher:typeof fetch=async(url,init)=>{
    const request=JSON.parse(String(init?.body));
    assert.equal((await validateContract(schemas,'https://schemas.dharma-ai.io/setup-claim-request/v1',request)).ok,true);
    assert.equal((await validateContract(schemas,'https://schemas.dharma-ai.io/setup-claim-request/v1',{...request,grant:'forbidden'})).ok,false);
    const response=await f.input.fetcher(url,init);const body=await response.json() as Record<string,unknown>;
    assert.equal((await validateContract(schemas,'https://schemas.dharma-ai.io/setup-claim-response/v1',body)).ok,true);
    assert.equal((await validateContract(schemas,'https://schemas.dharma-ai.io/setup-claim-response/v1',{...body,organizationApiToken:'forbidden'})).ok,false);
    return Response.json(body,{status:response.status});
  };
  try{await claimSetupReference({...f.input,fetcher});}finally{await rm(f.root,{recursive:true,force:true});}
});
test('lost response recovery uses the same protected device key with a fresh encrypted challenge',async()=>{
  const f=await fixture();let firstKey='';let lost=true;
  const fetcher:typeof fetch=async(url,init)=>{
    const request=JSON.parse(String(init?.body));
    if(request.action==='challenge'){
      if(firstKey)assert.equal(request.publicKeyEd25519,firstKey);else firstKey=request.publicKeyEd25519;
    }
    const response=await f.input.fetcher(url,init);
    if(request.action==='finalize'&&lost){lost=false;throw new Error('synthetic-lost-response-secret-canary');}
    return response;
  };
  try{
    await assert.rejects(claimSetupReference({...f.input,fetcher}),/^Error: setup_claim_failed$/);
    assert.equal(await loadOrganizationApiToken({...scope,store:f.memory}),null);
    const result=await claimSetupReference({...f.input,fetcher});
    assert.equal(result.config.publicKeyEd25519,firstKey);
    assert.equal(JSON.stringify(result).includes(f.secret),false);
    assert.equal(f.calls,4);
  }finally{await rm(f.root,{recursive:true,force:true});}
});

test('claim name boundary rejects 121 characters and short/control names before store or HTTP effects',async()=>{
  for(const name of ['a'.repeat(121),'a','a\n']){
    let effects=0;const forbidden:SecureSecretStore={backend:'linux-secret-service',
      get:async()=>{effects++;return null;},put:async()=>{effects++;},delete:async()=>{effects++;}};
    await assert.rejects(claimSetupReference({...scope,name,store:forbidden,fetcher:async()=>{
      effects++;return Response.json({});
    }}),/^Error: setup_claim_failed$/);
    assert.equal(effects,0);
  }
});
test('claim name boundary permits 120 characters and request schema agrees',async()=>{
  const f=await fixture();const name='a'.repeat(120);
  const fetcher:typeof fetch=async(url,init)=>{
    const request=JSON.parse(String(init?.body));
    if(request.action==='challenge'){
      const schemas=resolve(import.meta.dirname,'../../../schemas');
      assert.equal((await validateContract(schemas,'https://schemas.dharma-ai.io/setup-claim-request/v1',request)).ok,true);
      assert.equal((await validateContract(schemas,'https://schemas.dharma-ai.io/setup-claim-request/v1',{
        ...request,device:{...request.device,name:'a'.repeat(121)}})).ok,false);
    }
    return f.input.fetcher(url,init);
  };
  try{const result=await claimSetupReference({...f.input,name,fetcher});assert.equal(result.config.deviceName,name);}
  finally{await rm(f.root,{recursive:true,force:true});}
});
test('approved rate limit retries exact signed request with Retry-After and preserves request timeout',async()=>{
  const f=await fixture();const finalized:string[]=[];let limited=true;const waits:number[]=[];
  const fetcher:typeof fetch=async(url,init)=>{
    const request=JSON.parse(String(init?.body));
    assert.ok(init?.signal);
    if(request.action==='finalize'){
      finalized.push(String(init?.body));
      if(limited){limited=false;return Response.json({ok:false,error:{code:'rate_limited',message:'secret-canary'}},
        {status:429,headers:{'retry-after':'1'}});}
    }
    return f.input.fetcher(url,init);
  };
  try{
    const result=await claimSetupReference({...f.input,fetcher,sleep:async ms=>{waits.push(ms);f.advance(ms);}});
    assert.equal(result.config.setupClaimReference,scope.setupReference);
    assert.equal(finalized.length,2);assert.equal(finalized[0],finalized[1]);
    assert.deepEqual(waits,[1_000]);assert.equal(f.calls,2);
  }finally{await rm(f.root,{recursive:true,force:true});}
});
test('rate limit retry cannot exceed fixed expiry or accept malformed Retry-After/error context',async t=>{
  for(const kind of ['deadline','missing','malformed','wrong-code'] as const)await t.test(kind,async()=>{
    const f=await fixture();let finalized=0,waits=0;
    const fetcher:typeof fetch=async(url,init)=>{
      const request=JSON.parse(String(init?.body));
      if(request.action==='finalize'){
        finalized++;return Response.json({ok:false,error:{code:kind==='wrong-code'?'foreign':'rate_limited'}},
          {status:429,headers:kind==='missing'?{}:{'retry-after':kind==='deadline'?'60':kind==='malformed'?'invalid':'1'}});
      }
      return f.input.fetcher(url,init);
    };
    try{
      await assert.rejects(claimSetupReference({...f.input,fetcher,sleep:async()=>{waits++;}}),/^Error: setup_claim_failed$/);
      assert.equal(finalized,1);assert.equal(waits,0);
      assert.equal(await loadOrganizationApiToken({...scope,store:f.memory}),null);
    }finally{await rm(f.root,{recursive:true,force:true});}
  });
});
test('repeated approved rate limits stop at overall deadline without new challenge or proof',async()=>{
  const f=await fixture();const finalized:string[]=[];const waits:number[]=[];
  const fetcher:typeof fetch=async(url,init)=>{
    const request=JSON.parse(String(init?.body));if(request.action!=='finalize')return f.input.fetcher(url,init);
    finalized.push(String(init?.body));return Response.json({ok:false,error:{code:'rate_limited'}},
      {status:429,headers:{'retry-after':'1'}});
  };
  try{
    await assert.rejects(claimSetupReference({...f.input,fetcher,maximumWaitMs:2_500,
      sleep:async ms=>{waits.push(ms);f.advance(ms);}}),/^Error: setup_claim_failed$/);
    assert.deepEqual(waits,[1_000,1_000]);assert.equal(finalized.length,3);
    assert.equal(new Set(finalized).size,1);assert.equal(f.calls,1);
    assert.equal(await loadOrganizationApiToken({...scope,store:f.memory}),null);
  }finally{await rm(f.root,{recursive:true,force:true});}
});

test('relay normalization never returns or persists an untrusted path canary',async()=>{
  const canary='synthetic-relay-path-canary';const f=await fixture(p=>{p.relayUrl=`wss://relay.example/${canary}`;});
  try{
    const result=await claimSetupReference(f.input);
    assert.equal(result.config.relayUrl,'wss://relay.example');
    assert.equal(JSON.stringify(result).includes(canary),false);
    assert.equal((await readFile(f.input.configPath,'utf8')).includes(canary),false);
  }finally{await rm(f.root,{recursive:true,force:true});}
});
test('relay query or userinfo secrets are rejected without public output or credential commit',async t=>{
  for(const relayUrl of ['wss://relay.example/?token=synthetic-canary','wss://synthetic-canary@relay.example'])
    await t.test('invalid relay authority',async()=>{
      const f=await fixture(p=>{p.relayUrl=relayUrl;});
      try{await assert.rejects(claimSetupReference(f.input),/^Error: setup_claim_failed$/);
        assert.equal(await loadOrganizationApiToken({...scope,store:f.memory}),null);}
      finally{await rm(f.root,{recursive:true,force:true});}
    });
});
test('protected device key changes after approval cannot commit enrollment credentials',async()=>{
  const f=await fixture();const currentGet=f.memory.get;
  f.memory.getFresh=async account=>account.startsWith('device-key-')?null:currentGet(account);
  try{
    await assert.rejects(claimSetupReference(f.input),/^Error: setup_claim_failed$/);
    assert.equal(await loadOrganizationApiToken({...scope,store:f.memory}),null);
    await assert.rejects(readFile(f.input.configPath));
  }finally{await rm(f.root,{recursive:true,force:true});}
});
test('expiry during protected token write stops later anchor/config publication without destructive rollback',async()=>{
  const f=await fixture();const put=f.memory.put;let anchors=0;
  f.memory.put=async(account,value)=>{
    await put(account,value);
    if(account.startsWith('organization-api-'))f.advance(60_001);
    if(account.startsWith('device-enrollment-'))anchors++;
  };
  try{
    await assert.rejects(claimSetupReference(f.input),/^Error: setup_claim_failed$/);
    assert.equal(anchors,0);await assert.rejects(readFile(f.input.configPath));
    // The already-written protected credential is preserved for authenticated
    // same-key recovery; no claim of transactional native-store rollback.
    assert.equal(Boolean(await loadOrganizationApiToken({...scope,store:f.memory})),true);
  }finally{await rm(f.root,{recursive:true,force:true});}
});
test('protected token write interruption is sanitized and cannot publish a device config',async()=>{
  const f=await fixture();const put=f.memory.put;let anchors=0;
  f.memory.put=async(account,value)=>{
    if(account.startsWith('organization-api-'))throw new Error('synthetic-secret-interruption');
    if(account.startsWith('device-enrollment-'))anchors++;
    await put(account,value);
  };
  try{
    await assert.rejects(claimSetupReference(f.input),/^Error: setup_claim_failed$/);
    assert.equal(anchors,0);await assert.rejects(readFile(f.input.configPath));
  }finally{await rm(f.root,{recursive:true,force:true});}
});
test('recipient approval cancellation stops without credential writes or a public config',async()=>{
  const f=await fixture(undefined,true);
  try{
    await assert.rejects(claimSetupReference({...f.input,onRecipientApprovalRequired:()=>{
      throw new Error('synthetic-private-cancellation');
    }}),/^Error: setup_claim_failed$/);
    assert.equal(await loadOrganizationApiToken({...scope,store:f.memory}),null);
    await assert.rejects(readFile(f.input.configPath));assert.equal(f.calls,2);
  }finally{await rm(f.root,{recursive:true,force:true});}
});

for (const reason of ['cancelled', 'policy'] as const) test(`owning host ${reason} scope denies claim before any protected effect`, async () => {
  const f = await fixture(); const controller = new AbortController(); let accesses = 0;
  if (reason === 'cancelled') controller.abort(new Error('PRIVATE_HOST_CANCELLATION_CANARY'));
  for (const method of ['get', 'put', 'delete'] as const) {
    const original = f.memory[method].bind(f.memory);
    if (method === 'put') f.memory.put = async (account, value) => {accesses++; await (original as typeof f.memory.put)(account, value);};
    else if (method === 'get') f.memory.get = async account => {accesses++; return (original as typeof f.memory.get)(account);};
    else f.memory.delete = async account => {accesses++; await (original as typeof f.memory.delete)(account);};
  }
  const hostScope = {signal: controller.signal, current: async () => reason !== 'policy'};
  try {
    await assert.rejects(claimSetupReference({...f.input, ...{hostScope}}), /^Error: setup_claim_failed$/);
    assert.equal(accesses, 0); assert.equal(f.calls, 0);
    await assert.rejects(readFile(f.input.configPath), {code: 'ENOENT'});
  } finally {await rm(f.root, {recursive: true, force: true});}
});

test('owning host cancellation after browser notification stops polling and credential installation', async () => {
  const f = await fixture(undefined, true); const controller = new AbortController();
  const hostScope = {signal: controller.signal, current: async () => true};
  try {
    await assert.rejects(claimSetupReference({...f.input, ...{hostScope},
      onRecipientApprovalRequired: () => {controller.abort(new Error('PRIVATE_HOST_CANCELLATION_CANARY'));}}),
    /^Error: setup_claim_failed$/);
    assert.equal(f.calls, 2);
    assert.equal(await loadOrganizationApiToken({...scope, store: f.memory}), null);
    await assert.rejects(readFile(f.input.configPath), {code: 'ENOENT'});
  } finally {await rm(f.root, {recursive: true, force: true});}
});

test('owning host policy revocation on approved response prevents credential commit', async () => {
  let permitted = true;
  const f = await fixture(() => {permitted = false;});
  const hostScope = {signal: new AbortController().signal, current: async () => permitted};
  try {
    await assert.rejects(claimSetupReference({...f.input, ...{hostScope}}), /^Error: setup_claim_failed$/);
    assert.equal(f.calls, 2);
    assert.equal(await loadOrganizationApiToken({...scope, store: f.memory}), null);
    await assert.rejects(readFile(f.input.configPath), {code: 'ENOENT'});
  } finally {await rm(f.root, {recursive: true, force: true});}
});

test('owning host revocation during token write preserves the partial effect but prevents later publication', async () => {
  const f = await fixture(); let permitted = true; let anchors = 0;
  const put = f.memory.put.bind(f.memory);
  f.memory.put = async (account, value) => {
    await put(account, value);
    if (account.startsWith('organization-api-')) permitted = false;
    if (account.startsWith('device-enrollment-')) anchors++;
  };
  const hostScope = {signal: new AbortController().signal, current: async () => permitted};
  try {
    await assert.rejects(claimSetupReference({...f.input, ...{hostScope}}), /^Error: setup_claim_failed$/);
    assert.equal(anchors, 0);
    assert.equal(Boolean(await loadOrganizationApiToken({...scope, store: f.memory})), true);
    await assert.rejects(readFile(f.input.configPath), {code: 'ENOENT'});
  } finally {await rm(f.root, {recursive: true, force: true});}
});

test('owning host malformed or non-boolean authority fails before protected storage', async () => {
  const f = await fixture(); let accesses = 0;
  const put = f.memory.put.bind(f.memory);
  f.memory.put = async (account, value) => {accesses++; await put(account, value);};
  const cases = [
    {signal: {} as AbortSignal, current: async () => true},
    {signal: new AbortController().signal, current: async () => 1 as unknown as boolean},
    {signal: new AbortController().signal, current: async () => {throw new Error('PRIVATE_SCOPE_CHECK_CANARY');}},
  ];
  try {
    for (const hostScope of cases) await assert.rejects(claimSetupReference({...f.input, hostScope}), /^Error: setup_claim_failed$/);
    assert.equal(accesses, 0); assert.equal(f.calls, 0);
    await assert.rejects(readFile(f.input.configPath), {code: 'ENOENT'});
  } finally {await rm(f.root, {recursive: true, force: true});}
});

test('owning host cancellation reaches the pending official fetch signal without vendor-error disclosure', async () => {
  const f = await fixture(); const controller = new AbortController();
  let entered!: () => void; const request = new Promise<void>(done => {entered = done;});
  let signal: AbortSignal | undefined;
  const operation = claimSetupReference({...f.input,
    hostScope: {signal: controller.signal, current: async () => true},
    fetcher: async (_url, init) => {
      signal = init?.signal as AbortSignal;
      return await new Promise<Response>((_done, reject) => {
        signal!.addEventListener('abort', () => reject(new Error('PRIVATE_FETCH_CANCELLATION_CANARY')), {once: true});
        entered();
      });
    }});
  const failure = assert.rejects(operation, /^Error: setup_claim_failed$/);
  try {
    await request; assert.equal(signal?.aborted, false);
    controller.abort(new Error('PRIVATE_HOST_CANCELLATION_CANARY'));
    await failure; assert.equal(signal?.aborted, true);
    assert.equal(await loadOrganizationApiToken({...scope, store: f.memory}), null);
    await assert.rejects(readFile(f.input.configPath), {code: 'ENOENT'});
  } finally {controller.abort(); await failure; await rm(f.root, {recursive: true, force: true});}
});

test('owning host current scope completes the official encrypted claim without relaxing binding', async () => {
  const f = await fixture(undefined, true); const controller = new AbortController(); let checks = 0;
  try {
    const result = await claimSetupReference({...f.input,
      hostScope: {signal: controller.signal, current: async () => {checks++; return true;}}});
    assert.equal(result.config.setupClaimReference, scope.setupReference);
    assert.equal(result.config.setupClaimRepositoryFingerprint, scope.repositoryFingerprint);
    assert.equal(result.config.organizationId, scope.organizationId);
    assert.equal(result.scopes.length, 11); assert.equal(f.calls, 3); assert.ok(checks > 10);
    assert.equal(controller.signal.aborted, false);
    assert.equal((await readFile(f.input.configPath, 'utf8')).includes(f.secret), false);
  } finally {await rm(f.root, {recursive: true, force: true});}
});

test('owning host cancellation interrupts the official approval sleep without another request', async () => {
  const f = await fixture(undefined, true); const controller = new AbortController(); const reports: unknown[] = [];
  try {
    await assert.rejects(claimSetupReference({...f.input, sleep: undefined, onFailureDiagnostic: report => {reports.push(report);},
      hostScope: {signal: controller.signal, current: async () => true}, pollIntervalMs: 10000,
      onRecipientApprovalRequired: () => {setImmediate(() => controller.abort());}}), /^Error: setup_claim_failed$/);
    assert.equal(f.calls, 2);
    assert.equal(await loadOrganizationApiToken({...scope, store: f.memory}), null);
    await assert.rejects(readFile(f.input.configPath), {code: 'ENOENT'});
    assert.deepEqual(reports, [{schema: 'dharma.setup-claim-failure/v1', code: 'setup_claim_failed',
      phase: 'recipient_approval', reason: 'canceled'}]);
  } finally {controller.abort(); await rm(f.root, {recursive: true, force: true});}
});

test('actual setup claim and missing-anchor restoration preserve the first anchor in both orderings', async () => {
  for (const first of ['claim', 'restoration'] as const) {
    let approved!: Record<string, unknown>, entered!: () => void, resume!: () => void;
    const reached = new Promise<void>(resolvePromise => entered = resolvePromise);
    const released = new Promise<void>(resolvePromise => resume = resolvePromise);
    const f = await fixture(payload => approved = payload), writes: Array<{account: string; bytes: string}> = [];
    const put = f.memory.put, fetcher = f.input.fetcher;
    f.memory.put = async (account, bytes) => {
      if (account.startsWith('device-enrollment-') && first === 'claim') {entered(); await released;}
      await put.call(f.memory, account, bytes);
      if (account.startsWith('device-enrollment-')) writes.push({account, bytes});
    };
    try {
      const claim = claimSetupReference({...f.input, fetcher: async (url, init) => {
        const response = await fetcher(url, init);
        if (JSON.parse(String(init?.body)).action === 'finalize' && first === 'restoration') {entered(); await released;}
        return response;
      }});
      // Install rejection observation before the controlled interleaving.
      const claimOutcome = claim.then(value => ({ok: true as const, value}), error => ({ok: false as const, error}));
      await reached;
      const competing: DeviceConfig = {schema: 'dharma.device-config/v1', hqUrl: scope.hqUrl,
        organizationId: scope.organizationId, deviceId: String(approved.deviceId), deviceName: 'Synthetic competitor',
        platform: 'linux', publicKeyEd25519: 'C'.repeat(43), serverPublicKeyEd25519: String(approved.serverPublicKeyEd25519),
        serverSigningKeyset: approved.serverSigningKeyset as TrustedServerSigningKeyset,
        relayUrl: String(approved.relayUrl), enrolledAt: new Date(f.input.now()).toISOString()};
      const restoration = saveDeviceEnrollmentAnchor({config: competing, store: f.memory, requireAbsent: true});
      const restorationOutcome = restoration.then(value => ({ok: true as const, value}), error => ({ok: false as const, error}));
      if (first === 'restoration') await restorationOutcome;
      resume();
      const [claimed, restored] = await Promise.all([claimOutcome, restorationOutcome]);
      assert.equal(writes.length, 1);
      assert.equal(await f.memory.get(writes[0]!.account), writes[0]!.bytes);
      if (first === 'claim') {
        assert.equal(claimed.ok, true); assert.equal(restored.ok, false);
        if (!restored.ok) assert.equal(restored.error.message, 'connection_existing_anchor_requires_recovery');
        assert.equal(JSON.parse(writes[0]!.bytes).devicePublicKeyEd25519, approved.publicKeyEd25519);
      } else {
        assert.equal(restored.ok, true); assert.equal(claimed.ok, false);
        if (!claimed.ok) assert.equal(claimed.error.message, 'setup_claim_failed');
        assert.equal(JSON.parse(writes[0]!.bytes).devicePublicKeyEd25519, competing.publicKeyEd25519);
        await assert.rejects(readFile(f.input.configPath), {code: 'ENOENT'});
      }
    } finally {resume(); await rm(f.root, {recursive: true, force: true});}
  }
});
