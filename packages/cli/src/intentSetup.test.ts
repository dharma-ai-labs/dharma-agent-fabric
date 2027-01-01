import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import test from 'node:test';
import type { SecureSecretStore } from '@dharma-ai-labs/agent-fabric-relay-client';
import { run, runIntentSetup } from './index.js';

test('tasks intent-setup requires an explicit unambiguous plan or confirmation', async () => {
  const args = ['tasks', 'intent-setup', '--workspace-id', 'w', '--policy-file', 'private.json'];
  for (const extra of [[], ['--confirm', '--dry-run'], ['--confirm=false'], ['--confirm', '--confirm'],
    ['--confirm', '--workspace-id', 'other'], ['--dry-run', '--output', 'elsewhere']]) {
    await assert.rejects(run([...args, ...extra]), /intent_setup_options_invalid/);
  }
});

test('local setup checks the registered workspace, secure anchor, keys and immutable policy before writing', async t => {
  const home = await mkdtemp(resolve(tmpdir(), 'intent-setup-'));
  const previous = process.env.DHARMA_HOME;
  process.env.DHARMA_HOME = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.DHARMA_HOME;
    else process.env.DHARMA_HOME = previous;
    await rm(home, { recursive: true, force: true });
  });
  const server = generateKeyPairSync('ed25519').publicKey;
  const pem = () => generateKeyPairSync('ed25519').publicKey.export({ format: 'pem', type: 'spki' }).toString();
  const config = { schema: 'dharma.device-config/v1', hqUrl: 'https://fixture.example', organizationId: 'org_fixture',
    deviceId: '44444444-4444-4444-8444-444444444444', deviceName: 'Synthetic', platform: 'linux',
    publicKeyEd25519: 'A'.repeat(43), serverPublicKeyEd25519: server.export({ format: 'jwk' }).x,
    relayUrl: 'wss://relay.example', enrolledAt: '2026-10-01T00:00:00.000Z' };
  const account = 'device-enrollment-' + createHash('sha256')
    .update([config.hqUrl, config.organizationId, config.deviceId].join(':')).digest('hex').slice(0, 32);
  const anchor = JSON.stringify({ schema: 'dharma.device-enrollment-anchor/v1', hqUrl: config.hqUrl,
    organizationId: config.organizationId, deviceId: config.deviceId, devicePublicKeyEd25519: config.publicKeyEd25519,
    serverPublicKeyEd25519: config.serverPublicKeyEd25519, enrolledAt: config.enrolledAt });
  let enrolled = false;
  const get = async (key: string) => enrolled && key === account ? anchor : null;
  const store: SecureSecretStore = { backend: 'linux-secret-service', get, getFresh: get,
    put: async () => assert.fail(), delete: async () => assert.fail() };
  const policy = { schema: 'dharma.intent-policy/v1', organizationId: config.organizationId, workspaceId: 'Sample',
    originalGoal: 'check', expression: 'PRIVATE-SOURCE', reviewerKey: pem(), ownerKey: pem() };
  const file = resolve(home, 'input.json');
  const flags = new Map<string, string | boolean>([['workspace-id', 'Sample'], ['policy-file', file], ['dry-run', true]]);
  const setup = () => runIntentSetup(flags, store);
  await writeFile(resolve(home, 'device.json'), JSON.stringify(config));
  await writeFile(file, JSON.stringify(policy));
  await assert.rejects(setup(), /registered/);
  await mkdir(resolve(home, 'registry'));
  await writeFile(resolve(home, 'registry', 'workspaces.json'), JSON.stringify([
    { organizationId: config.organizationId, workspaceId: 'Sample' },
  ]));
  await assert.rejects(setup(), /anchor/);
  enrolled = true;
  const plan = await setup();
  assert.doesNotMatch(JSON.stringify(plan), /PRIVATE-|PUBLIC KEY/);
  await assert.rejects(readdir(resolve(home, 'relay')), { code: 'ENOENT' });
  flags.delete('dry-run');
  flags.set('confirm', true);
  for (const change of [{ workspaceId: 'sample' }, { organizationId: 'other' }, { ownerKey: policy.reviewerKey },
    { reviewerKey: server.export({ format: 'pem', type: 'spki' }).toString() },
    { ownerKey: policy.ownerKey + 'PRIVATE-MATERIAL' }, { expression: 'x'.repeat(65536) }]) {
    await writeFile(file, JSON.stringify({ ...policy, ...change }));
    await assert.rejects(setup(), /Intent setup refused/);
  }
  await assert.rejects(readdir(resolve(home, 'relay')), { code: 'ENOENT' });
  await writeFile(file, JSON.stringify(policy));
  const result = await setup();
  assert.equal(result.changed, true);
  assert.equal((await setup()).changed, false);
  await writeFile(file, JSON.stringify({ ...policy, expression: 'replacement' }));
  await assert.rejects(setup(), /Intent setup refused/);
  assert.deepEqual(JSON.parse(await readFile(resolve(result.directory, 'policy.json'), 'utf8')), policy);
  await writeFile(file, JSON.stringify(policy));
  const requests = resolve(result.directory, 'requests');
  await rm(requests, { recursive: true });
  assert.equal((await setup()).changed, true, 'opt a manual directory in without replacing the policy');
  await rm(requests, { recursive: true });
  await symlink(home, requests, 'junction');
  await assert.rejects(setup(), /Intent setup refused/);
});
