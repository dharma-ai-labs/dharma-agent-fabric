import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { RELAY_OPEN_FAILURE_CODES, relayOpenFailureRemedy, relayOpenFailureRemedyForHost as forHost } from './relayOpenFailure.js';

const LOCK_STOP_CODES = ['connection_anchor_lock_invalid', 'connection_anchor_recovery_required'] as const;

const windows = 'Device credentials cannot be read. If the Windows password was reset by an administrator, '
  + 'restore the previous password or re-enroll this device.';

test('Windows names the administrator password reset for an unreadable device identity or store', () => {
  for (const code of ['connection_identity_requires_recovery', 'connection_identity_store_unavailable']) {
    assert.equal(relayOpenFailureRemedy(code, 'win32'), windows);
    for (const platform of ['linux', 'darwin'] as const) {
      const remedy = relayOpenFailureRemedy(code, platform);
      assert.ok(remedy && !/Windows/.test(remedy), `${code} ${platform}`);
    }
  }
});

test('every open failure code has one bounded line and other codes have none', () => {
  for (const platform of ['win32', 'linux', 'darwin'] as const) {
    for (const code of [...RELAY_OPEN_FAILURE_CODES, 'connection_anchor_lock_unavailable', ...LOCK_STOP_CODES]) {
      assert.match(relayOpenFailureRemedy(code, platform) ?? '', /^[^\n]{1,200}$/, `${code} ${platform}`);
    }
    for (const code of ['connection_anchor_busy', 'repository_relay_failed', undefined, 7, 'C:/Users/someone/.secret']) {
      assert.equal(relayOpenFailureRemedy(code, platform), undefined);
    }
  }
});

test('a relay that stops at the workspace policy check names the command that recovers it', async () => {
  for (const platform of ['win32', 'linux', 'darwin'] as const) {
    assert.match(relayOpenFailureRemedy('connection_trust_requires_recovery', platform) ?? '', /Run dharma login/);
    assert.match(relayOpenFailureRemedy('workspace_policy_authorization_missing', platform) ?? '',
      /^[^\n]{1,200}$/);
    assert.match(relayOpenFailureRemedy('workspace_policy_authorization_missing', platform) ?? '', /dharma workspace sync/);
  }
  let opened = 0;
  assert.match(await forHost('workspace_policy_authorization_missing', async () => { opened++; return { backend: 'macos-keychain' }; }) ?? '',
    /dharma workspace sync/);
  assert.equal(opened, 0, 'the policy remedy is the same on every platform, so it never opens the store');
});

test('the relay guide names the workspace policy check codes', async () => {
  const guide = (await readFile(new URL('../../../docs/03-local-relay-and-vault.md', import.meta.url), 'utf8')).replace(/\s+/g, ' ');
  assert.ok(guide.includes('`workspace_policy_authorization_missing`'));
  assert.match(guide, /`policy_verification`[^.]*`connection_trust_requires_recovery`/);
});

test('the relay guide names every open failure code and the Windows password reset loss', async () => {
  const guide = (await readFile(new URL('../../../docs/03-local-relay-and-vault.md', import.meta.url), 'utf8')).replace(/\s+/g, ' ');
  for (const code of [...RELAY_OPEN_FAILURE_CODES, 'connection_anchor_lock_unavailable', ...LOCK_STOP_CODES]) {
    assert.ok(guide.includes(`\`${code}\``), code);
  }
  assert.match(guide, /Registration or a preserved profile path alone does not prove protected-store recovery[^.]*\. An administrator reset of a local Windows account's password, including a cloud console password reset[^.]*, makes the stored device credentials unrecoverable[^.]*\. Users must change their own password instead/);
});

test('the remedy follows the credential store backend, so WSL gets the Windows password reset text', async () => {
  let opened = 0;
  const store = (backend: 'windows-credential-manager' | 'macos-keychain' | 'linux-secret-service') =>
    async () => { opened++; return { backend }; };
  for (const code of ['connection_identity_requires_recovery', 'connection_identity_store_unavailable']) {
    // A Linux process on WSL uses the Windows vault through the interop bridge.
    assert.equal(await forHost(code, store('windows-credential-manager')), windows);
    for (const backend of ['linux-secret-service', 'macos-keychain'] as const) {
      const remedy = await forHost(code, store(backend));
      assert.ok(remedy && !/Windows/.test(remedy), `${code} ${backend}`);
    }
  }
  assert.equal(await forHost('connection_identity_store_busy', store('windows-credential-manager')),
    relayOpenFailureRemedy('connection_identity_store_busy', 'win32'));
  const before = opened;
  assert.equal(await forHost('repository_relay_failed', store('windows-credential-manager')), undefined);
  assert.equal(opened, before, 'a code without a remedy never opens the store');
  assert.equal(await forHost('connection_identity_requires_recovery', async () => { throw Error('no store'); }),
    relayOpenFailureRemedy('connection_identity_requires_recovery', process.platform));
});

// #484: a lock the relay stops on left status with a code and no next step. An ownerless primary lock is
// quarantined automatically (#417); a lock that is not a regular file, a lock folder that is not private,
// and an abandoned recovery mutex still stop, and those need owner-scoped reconciliation.
const LOCK_RECONCILIATION_REMEDY = 'A device lock needs owner-scoped reconciliation. Stop the Dharma relay and have the device owner '
  + 'inspect the dharma-signing-controls-* or dharma-enrollment-locks-* lock, or contact support.';

test('a lock the relay stops on asks for owner reconciliation and never permits a destructive step', () => {
  for (const code of LOCK_STOP_CODES) {
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      assert.equal(relayOpenFailureRemedy(code, platform), LOCK_RECONCILIATION_REMEDY, `${code} ${platform}`);
    }
  }
  assert.match(LOCK_RECONCILIATION_REMEDY, /^[^\n]{1,200}$/);
  assert.doesNotMatch(LOCK_RECONCILIATION_REMEDY, /delete|remov|move|renam|renew|re-?enroll|login|sync|replay|retry/i);
});

test('the relay guide gives the same lock remedy and says only an ownerless primary lock is recovered on its own', async () => {
  const guide = (await readFile(new URL('../../../docs/03-local-relay-and-vault.md', import.meta.url), 'utf8')).replace(/\s+/g, ' ');
  assert.ok(guide.includes(LOCK_RECONCILIATION_REMEDY));
  // Malformed lock contents no longer stop the relay: #417 quarantines them.
  assert.doesNotMatch(guide, /never deletes, renames or retries such a lock/);
  assert.doesNotMatch(guide, /its contents are not a process id, such as an empty or NUL-filled lock left by a host crash, it is not a regular file/);
  assert.match(guide, /A primary lock whose contents are not a process id[^.]* is moved aside under the recovery mutex and taken by the next owner/);
  assert.match(guide, /The relay never deletes, renames or retries a lock that records `connection_anchor_lock_invalid` or `connection_anchor_recovery_required` on its own/);
});

test('the lock remedy never opens the credential store', async () => {
  let opened = 0;
  const windowsStore = async () => { opened++; return { backend: 'windows-credential-manager' as const }; };
  for (const code of LOCK_STOP_CODES) assert.equal(await forHost(code, windowsStore), LOCK_RECONCILIATION_REMEDY, code);
  assert.equal(opened, 0, 'the lock remedy never opens the credential store');
});

test('a relay that cannot read the device key gives setup its own cause', async () => {
  const module = await import('./relayOpenFailure.js') as unknown as Record<string, unknown>;
  const cause = module.setupRelayIdentityStoreCause as (code: unknown) => string | undefined;
  assert.equal(typeof cause, 'function', 'the setup cause for a relay store failure is absent');
  for (const code of ['connection_identity_store_busy', 'connection_identity_store_unavailable']) {
    assert.equal(cause(code), 'setup_relay_identity_store_unavailable');
  }
  for (const code of ['connection_trust_requires_recovery', 'connection_anchor_lock_unavailable', undefined, 'private-placeholder']) {
    assert.equal(cause(code), undefined);
  }
});

test('the setup fix for a relay that cannot read the device key follows the host credential store', async () => {
  const module = await import('./relayOpenFailure.js') as unknown as Record<string, unknown>;
  const fix = module.setupRelayIdentityStoreFixForHost as (openStore: () => Promise<{backend: string}>) => Promise<string>;
  assert.equal(typeof fix, 'function', 'the host-aware setup fix is absent');
  const linux = await fix(async () => ({backend: 'linux-secret-service'}));
  assert.match(linux, /unlocked Secret Service keyring on the systemd user bus/); assert.match(linux, /keeps retrying/);
  // WSL keeps the device key in Windows Credential Manager through interop.
  const wsl = await fix(async () => ({backend: 'windows-credential-manager'}));
  assert.match(wsl, /Windows Credential Manager/); assert.doesNotMatch(wsl, /Secret Service|keyring/);
  const mac = await fix(async () => ({backend: 'macos-keychain'}));
  assert.match(mac, /Keychain/); assert.doesNotMatch(mac, /Secret Service/);
  assert.match(await fix(async () => {throw new Error('private-placeholder');}), /credential store/);
});
