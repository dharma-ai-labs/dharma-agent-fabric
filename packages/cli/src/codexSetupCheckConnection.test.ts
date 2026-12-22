import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import test from 'node:test';
import type {LocalCodexSetupSessionRequest} from '@dharma-ai-labs/agent-fabric-local-vault';
import {AgentFabricClient, loadOrCreateDeviceIdentity, saveDeviceConfig, saveDeviceEnrollmentAnchor,
  type DeviceConfig} from '@dharma-ai-labs/agent-fabric-relay-client';
import type {SecureSecretStore} from '@dharma-ai-labs/agent-fabric-secure-store';
import {createCodexSetupCheckConnection} from './codexSetupCheckConnection.js';
import {admitSignedRequests} from './signedRequestAdmission.js';

const request = {organizationId: 'org_a', deviceId: 'device-a'} as LocalCodexSetupSessionRequest;
const config = {organizationId: 'org_a', deviceId: 'device-a', hqUrl: 'https://hq.example', relayUrl: 'wss://relay.example',
  publicKeyEd25519: 'key-a', serverPublicKeyEd25519: 'server-a', enrolledAt: '2026-01-01T00:00:00.000Z'} as DeviceConfig;
function opener(clientConfig: DeviceConfig = config) {
  let opened = 0;
  return {opened: () => opened, open: async () => {opened++; return {config: clientConfig} as AgentFabricClient;}};
}
const read = async () => 'live';

test('a connection serves only its own request object and only while its startup is active', async () => {
  const connection = createCodexSetupCheckConnection(request), f = opener();
  assert.equal(await connection.read(request, config, f.open, read), 'live');
  await assert.rejects(connection.read({...request}, config, f.open, read), /setup_check_connection_unavailable/);
  connection.close();
  await assert.rejects(connection.read(request, config, f.open, read), /setup_check_connection_unavailable/);
  assert.equal(f.opened(), 1);
});

for (const field of ['organizationId', 'deviceId', 'publicKeyEd25519', 'serverPublicKeyEd25519', 'hqUrl', 'relayUrl', 'enrolledAt'] as const) {
  test(`a changed ${field} refuses the check instead of using the open session`, async () => {
    const connection = createCodexSetupCheckConnection(request), f = opener(); let reads = 0;
    const count = async () => {reads++;};
    await connection.read(request, config, f.open, count);
    await assert.rejects(connection.read(request, {...config, [field]: 'changed'}, f.open, count), /setup_check_connection_unavailable/);
    // A client that opened with another enrollment than the checked one is refused too.
    await assert.rejects(createCodexSetupCheckConnection(request).read(request, config, opener({...config, [field]: 'changed'}).open, count),
      /setup_check_connection_unavailable/);
    assert.equal(reads, 1); assert.equal(f.opened(), 1);
  });
}

test('a failed read or a failed open refuses that check and is never reused', async () => {
  const connection = createCodexSetupCheckConnection(request), f = opener();
  await assert.rejects(connection.read(request, config, f.open, async () => {throw new Error('synthetic-expired');}), /synthetic-expired/);
  await assert.rejects(connection.read(request, config, async () => {throw new Error('synthetic-open');}, read), /synthetic-open/);
  assert.equal(await connection.read(request, config, f.open, read), 'live');
  assert.equal(f.opened(), 2);
});

test('a read that ends after its startup closed is withheld', async () => {
  const connection = createCodexSetupCheckConnection(request), f = opener();
  await assert.rejects(connection.read(request, config, f.open, async () => {connection.close(); return 'late';}),
    /setup_check_connection_unavailable/);
});

test('actual signed clients that share one home keep their own gapless sequences while their checks interleave', async t => {
  const root = await mkdtemp(resolve(tmpdir(), 'dharma-check-connection-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  const values = new Map<string, string>();
  const store: SecureSecretStore = {backend: 'linux-secret-service', async get(account) {return values.get(account) ?? null;},
    async put(account, value) {values.set(account, value);}, async delete(account) {values.delete(account);}};
  const hqUrl = 'https://hq.example', organizationId = 'org_a', identity = await loadOrCreateDeviceIdentity({hqUrl, organizationId, store});
  const device: DeviceConfig = {schema: 'dharma.device-config/v1', hqUrl, organizationId, deviceId: randomUUID(),
    deviceName: 'Synthetic', platform: 'linux', publicKeyEd25519: identity.publicKeyEd25519,
    serverPublicKeyEd25519: identity.publicKeyEd25519, relayUrl: 'wss://relay.example', enrolledAt: new Date().toISOString()};
  const configPath = resolve(root, 'device.json'), statePath = resolve(root, 'state.json');
  await saveDeviceConfig(configPath, device); await saveDeviceEnrollmentAnchor({config: device, store});
  // The server's rule: a session opens at sequence 1 and then accepts exactly the next number.
  const sessions = new Map<string, number>(), refused = new Set<string>(); let inFlight = 0, overlapped = false;
  const fetcher = (async (url: string | URL | Request, init?: RequestInit) => {
    overlapped ||= ++inFlight > 1; await new Promise(done => setTimeout(done, 5)); inFlight--;
    const headers = init!.headers as Record<string, string>, id = headers['x-dharma-session-id']!, sequence = Number(headers['x-dharma-sequence']);
    const opening = String(url).endsWith('/agent-fabric/sessions');
    if (refused.has(id) || sequence !== (opening ? 0 : sessions.get(id) ?? NaN) + 1) {
      return new Response(JSON.stringify({ok: false, error: {code: 'sequence_out_of_order'}}), {status: 409});
    }
    sessions.set(id, sequence);
    return new Response(JSON.stringify({ok: true, session: id}), {status: 200});
  }) as typeof fetch;
  const open = async () => {
    const client = admitSignedRequests(await AgentFabricClient.open({configPath, statePath, store, fetcher}));
    await client.openSession(); return client;
  };
  const scoped = {organizationId, deviceId: device.deviceId} as LocalCodexSetupSessionRequest;
  const relay = createCodexSetupCheckConnection(scoped), child = createCodexSetupCheckConnection(scoped), bystander = await open();
  const check = (connection: typeof relay) => connection.read(scoped, device, open, client => client.signedGet('/agent-fabric/check'));
  const run = async (connection: typeof relay) => {for (let count = 0; count < 6; count++) await check(connection);};
  await Promise.all([run(relay), run(child), (async () => {for (let count = 0; count < 6; count++) await bystander.signedGet('/agent-fabric/other');})()]);
  assert.equal(sessions.size, 3); assert.deepEqual([...sessions.values()], [7, 7, 7]); assert.equal(overlapped, false);
  // The server ends the relay side's session: that check fails, and the next one opens its own session.
  const ended = (await check(relay)).session as string; refused.add(ended);
  await assert.rejects(check(relay), /409|sequence_out_of_order/);
  const replacement = (await check(relay)).session as string;
  assert.notEqual(replacement, ended); assert.equal(sessions.get(replacement), 2); assert.equal(sessions.size, 4);
  assert.equal(sessions.get(ended), 8);
});
