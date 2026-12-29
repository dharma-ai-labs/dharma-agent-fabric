import assert from 'node:assert/strict';
import {createHash, generateKeyPairSync, randomUUID, type JsonWebKey, type KeyObject} from 'node:crypto';
import test from 'node:test';
import {signCanonicalObject, type TrustedServerSigningKeyset} from '@dharma-ai-labs/agent-fabric-contracts';
import type {SecureSecretStore} from '@dharma-ai-labs/agent-fabric-secure-store';
import {assertDeviceEnrollmentAnchorAbsent, loadDeviceEnrollmentAnchor, saveDeviceEnrollmentAnchor, type DeviceConfig} from './index.js';

// A device that stays off longer than its signing trust lasts still holds its protected anchor. After the owner
// approves the same device in the browser, that anchor may be replaced by a keyset the pinned root signed at a
// higher generation. Every other anchor stays as it is.

const DAY = 24 * 60 * 60_000, now = Date.now();
type Pair = {privateKey: KeyObject; publicKey: KeyObject};
const publicX = (pair: Pair) => (pair.publicKey.export({format: 'jwk'}) as JsonWebKey).x!;
// Spread, so the option stays optional for callers that restore only a missing anchor.
const approved = {requireAbsent: true, orExpiredTrust: true};

function keyset(signer: Pair, generation: number, issuedAt: number, expiresAt: number): TrustedServerSigningKeyset {
  const unsigned = {schema: 'dharma.server-signing-keyset/v1' as const, organizationId: 'org_expired', generation,
    keys: [{keyVersion: 'kms/1', publicKeyEd25519: publicX(signer), status: 'active' as const,
      notBefore: new Date(now - 90 * DAY).toISOString(), notAfter: new Date(now + 300 * DAY).toISOString()}],
    signedByKeyVersion: 'kms/1', issuedAt: new Date(issuedAt).toISOString(), expiresAt: new Date(expiresAt).toISOString()};
  return {...unsigned, signature: signCanonicalObject(unsigned, signer.privateKey)};
}

function protectedStore(backend: SecureSecretStore['backend']) {
  const values = new Map<string, string>();
  const store: SecureSecretStore = {backend, get: async account => values.get(account) ?? null,
    put: async (account, value) => {values.set(account, value);}, delete: async () => {throw Error('unexpected delete');},
    ...(backend === 'windows-credential-manager' ? {compareAndPutEnrollmentAnchor: async input => {
      if ((values.get(input.account) ?? null) !== input.expectedCurrent
        || (values.get(input.legacyAccount) ?? null) !== input.expectedLegacy) return false;
      values.set(input.account, input.secret);
      return true;
    }} : {})};
  return {store, values};
}

const slot = (parts: string[]) => 'device-enrollment-' + createHash('sha256').update(parts.join(':')).digest('hex').slice(0, 32);

async function offlineDevice(backend: SecureSecretStore['backend'], stored: (root: Pair) => TrustedServerSigningKeyset) {
  const root = generateKeyPairSync('ed25519'), {store, values} = protectedStore(backend);
  const config: DeviceConfig = {schema: 'dharma.device-config/v1', hqUrl: 'https://expired.example', organizationId: 'org_expired',
    deviceId: randomUUID(), deviceName: 'Synthetic', platform: 'windows', publicKeyEd25519: 'A'.repeat(43),
    serverPublicKeyEd25519: publicX(root), serverSigningKeyset: stored(root), relayUrl: 'wss://relay.example',
    enrolledAt: new Date(now - 60 * DAY).toISOString()};
  await saveDeviceEnrollmentAnchor({config, store});
  return {root, store, values, config, current: slot([config.hqUrl, config.organizationId, config.deviceId]),
    legacy: slot([config.hqUrl, config.organizationId])};
}
const expired = (root: Pair) => keyset(root, 2, now - 40 * DAY, now - 11 * DAY);

for (const backend of ['windows-credential-manager', 'linux-secret-service', 'macos-keychain'] as const) {
  test(`an approved device replaces its expired signing trust in the protected anchor (${backend})`, async () => {
    const f = await offlineDevice(backend, expired);
    await assertDeviceEnrollmentAnchorAbsent({config: f.config, store: f.store, ...approved});
    const next = {...f.config, serverSigningKeyset: keyset(f.root, 12, now - DAY, now + 28 * DAY)};
    await saveDeviceEnrollmentAnchor({config: next, store: f.store, ...approved});
    assert.deepEqual((await loadDeviceEnrollmentAnchor({config: next, store: f.store})).serverSigningKeyset, next.serverSigningKeyset);
  });
}

test('an expired device whose anchor is still in the older slot is replaced too', async () => {
  const f = await offlineDevice('windows-credential-manager', expired);
  f.values.set(f.legacy, f.values.get(f.current)!);
  f.values.delete(f.current);
  await assertDeviceEnrollmentAnchorAbsent({config: f.config, store: f.store, ...approved});
  const next = {...f.config, serverSigningKeyset: keyset(f.root, 12, now - DAY, now + 28 * DAY)};
  await saveDeviceEnrollmentAnchor({config: next, store: f.store, ...approved});
  assert.deepEqual((await loadDeviceEnrollmentAnchor({config: next, store: f.store})).serverSigningKeyset, next.serverSigningKeyset);
});

test('approval replaces no anchor that is current, foreign, corrupt or in recovery', async () => {
  for (const state of ['current trust', 'other device', 'other key', 'other keyset', 'corrupt', 'recovery journal']) {
    const f = await offlineDevice('windows-credential-manager',
      root => state === 'current trust' ? keyset(root, 2, now - DAY, now + 20 * DAY) : expired(root));
    const anchor = JSON.parse(f.values.get(f.current)!);
    if (state === 'other device') anchor.deviceId = randomUUID();
    if (state === 'other key') anchor.devicePublicKeyEd25519 = 'C'.repeat(43);
    if (state === 'other keyset') anchor.serverSigningKeyset = keyset(f.root, 3, now - 35 * DAY, now - 6 * DAY);
    if (state === 'recovery journal') anchor.schema = 'dharma.device-enrollment-recovery-journal/v1';
    f.values.set(f.current, state === 'corrupt' ? '{broken' : JSON.stringify(anchor));
    const before = new Map(f.values);
    await assert.rejects(assertDeviceEnrollmentAnchorAbsent({config: f.config, store: f.store, ...approved}),
      /^Error: connection_existing_anchor_requires_recovery$/, state);
    assert.deepEqual(f.values, before, state);
  }
});

test('the anchor write refuses every keyset that is not a root-signed later generation', async () => {
  const other = generateKeyPairSync('ed25519');
  for (const [state, candidate] of [
    ['other root', () => keyset(other, 12, now - DAY, now + 28 * DAY)],
    ['lower generation', (root: Pair) => keyset(root, 1, now - DAY, now + 28 * DAY)],
    ['equal generation', (root: Pair) => keyset(root, 2, now - DAY, now + 28 * DAY)],
    ['expired itself', (root: Pair) => keyset(root, 12, now - 30 * DAY, now - DAY)],
    ['changed after signing', (root: Pair) => ({...keyset(root, 12, now - DAY, now + 27 * DAY),
      expiresAt: new Date(now + 28 * DAY).toISOString()})],
  ] as const) {
    const f = await offlineDevice('windows-credential-manager', expired), before = new Map(f.values);
    await assert.rejects(saveDeviceEnrollmentAnchor({config: {...f.config, serverSigningKeyset: candidate(f.root)},
      store: f.store, ...approved}), /^Error: connection_existing_anchor_requires_recovery$/, state);
    assert.deepEqual(f.values, before, state);
  }
});

test('without approval an expired anchor is never replaced', async () => {
  const f = await offlineDevice('windows-credential-manager', expired), before = new Map(f.values);
  const next = {...f.config, serverSigningKeyset: keyset(f.root, 12, now - DAY, now + 28 * DAY)};
  for (const options of [{}, {requireAbsent: true}]) {
    await assert.rejects(saveDeviceEnrollmentAnchor({config: next, store: f.store, ...options}),
      /^Error: connection_existing_anchor_requires_recovery$/);
  }
  await assert.rejects(assertDeviceEnrollmentAnchorAbsent({config: f.config, store: f.store}),
    /^Error: connection_existing_anchor_requires_recovery$/);
  assert.deepEqual(f.values, before);
});
