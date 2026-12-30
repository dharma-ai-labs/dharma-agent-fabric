import { createSystemSecureStore, type SecureSecretStore } from '@dharma-ai-labs/agent-fabric-secure-store';

// Stable codes for an AgentFabricClient.open failure at the relay session_open stage.
// Only exact error forms map to a code. The error text itself is never recorded:
// it can quote a path, a store's stderr or a server value.
export const RELAY_OPEN_FAILURE_CODES = ['connection_identity_requires_recovery', 'connection_trust_requires_recovery',
  'connection_identity_store_unavailable', 'connection_identity_store_busy'] as const;
export type RelayOpenFailureCode = typeof RELAY_OPEN_FAILURE_CODES[number] | 'connection_anchor_lock_unavailable';

const IDENTITY_MESSAGES = new Set(['relay_host_device_identity_unavailable',
  'Enrolled device identity does not match the secure store.']);
const TRUST_MESSAGES = new Set([
  'Legacy device enrollment must be reauthenticated with dharma login before relay access.',
  'Device configuration does not match the secure enrollment anchor. Run dharma login again.',
  'Device enrollment is not anchored in secure storage. Run dharma login again.',
  'Protected enrollment anchor is corrupt.',
  'Interrupted server signing keyset installation could not be verified. Run dharma login again.']);
// The workspace policy check runs before session open and reads the same secure enrollment anchor.
const POLICY_AUTHORIZATION_MISSING = 'Workspace policy lost its server authorization. Run dharma workspace sync again.';
export type PolicyVerificationFailureCode = 'connection_trust_requires_recovery' | 'workspace_policy_authorization_missing'
  | 'connection_identity_store_unavailable' | 'connection_identity_store_busy' | 'connection_anchor_lock_unavailable';
// Codes the secure-store package sets on a failed credential read. An unreadable answer needs the user;
// a helper that timed out or went away is transient and keeps the normal short retry.
const STORE_UNREADABLE_CODES = new Set(['read_response_invalid', 'read_response_too_large']);
// Without the fresh reader (WSL) the Windows helper reports any non-not-found vault exception with this fixed text.
const STORE_UNREADABLE_MESSAGES = new Set(['Windows Credential Manager failed: Credential read unavailable.']);
const STORE_BUSY_CODES = new Set(['read_timeout', 'read_helper_unavailable', 'read_helper_exited', 'read_helper_closed']);
const STORE_FAILURE_PREFIXES = ['Windows Credential Manager failed: ', 'Linux Secret Service failed: ', 'macOS Keychain failed: '];
// The OS-user enrollment and signing-control lock directories (relay-client enrollmentAnchorLock callers).
const LOCK_PATH = /[\\/]dharma-(?:enrollment-locks|signing-controls)-[a-f0-9]{32}[\\/]/;

function field(error: unknown, name: string): unknown {
  try { return error && typeof error === 'object' ? (error as Record<string, unknown>)[name] : undefined; }
  catch { return undefined; }
}

export function relayOpenFailureCode(error: unknown): RelayOpenFailureCode | undefined {
  const message = field(error, 'message'), code = field(error, 'code');
  if (typeof code === 'string' && STORE_UNREADABLE_CODES.has(code)) return 'connection_identity_store_unavailable';
  if (typeof code === 'string' && STORE_BUSY_CODES.has(code)) return 'connection_identity_store_busy';
  // A raw errno escapes acquireEnrollmentAnchorLock when it runs without a host scope.
  if (typeof code === 'string' && /^E[A-Z]+$/.test(code) && code !== 'ENOENT'
    && (field(error, 'syscall') === 'kill' || [field(error, 'path'), field(error, 'dest')]
      .some(path => typeof path === 'string' && LOCK_PATH.test(path)))) return 'connection_anchor_lock_unavailable';
  if (typeof message !== 'string') return undefined;
  if (IDENTITY_MESSAGES.has(message)) return 'connection_identity_requires_recovery';
  if (TRUST_MESSAGES.has(message)) return 'connection_trust_requires_recovery';
  if (STORE_UNREADABLE_MESSAGES.has(message)) return 'connection_identity_store_unavailable';
  // Any other store command that exited non-zero gives no sign that the credential is gone.
  if (STORE_FAILURE_PREFIXES.some(prefix => message.startsWith(prefix))) return 'connection_identity_store_busy';
  return undefined;
}

/** Setup cause for a relay that cannot read the device key, so setup can name the fix. */
export function setupRelayIdentityStoreCause(code: unknown): 'setup_relay_identity_store_unavailable' | undefined {
  return code === 'connection_identity_store_busy' || code === 'connection_identity_store_unavailable'
    ? 'setup_relay_identity_store_unavailable' : undefined;
}

/** The code for a workspace policy check failure, at relay start or at the policy_verification stage. */
export function policyVerificationFailureCode(error: unknown): PolicyVerificationFailureCode | undefined {
  // The policy check is the first read of the credential store and the enrollment lock, so their
  // failures keep the codes session open gives them.
  const open = relayOpenFailureCode(error);
  if (open === 'connection_identity_store_unavailable' || open === 'connection_identity_store_busy'
    || open === 'connection_anchor_lock_unavailable') return open;
  const message = field(error, 'message');
  if (typeof message !== 'string') return undefined;
  if (TRUST_MESSAGES.has(message)) return 'connection_trust_requires_recovery';
  if (message === POLICY_AUTHORIZATION_MISSING) return 'workspace_policy_authorization_missing';
  return undefined;
}

const POLICY_AUTHORIZATION_REMEDY = 'The workspace policy lost its server authorization. '
  + 'Run dharma workspace sync to fetch a signed policy again.';

const WINDOWS_CREDENTIALS_REMEDY = 'Device credentials cannot be read. If the Windows password was reset by an administrator, '
  + 'restore the previous password or re-enroll this device.';

const LOCK_RECONCILIATION_REMEDY ='A device lock needs owner-scoped reconciliation. Stop the Dharma relay and have the device owner '
  + 'inspect the dharma-signing-controls-* or dharma-enrollment-locks-* lock, or contact support.';

/** One line for `dharma status`; undefined for any code without a known next step. */
export function relayOpenFailureRemedy(code: unknown, platform: NodeJS.Platform = process.platform): string | undefined {
  switch (code) {
    case 'connection_identity_requires_recovery': return platform === 'win32' ? WINDOWS_CREDENTIALS_REMEDY
      : 'Device credentials cannot be read from the OS keychain. Unlock it for this user or re-enroll this device.';
    case 'connection_identity_store_unavailable': return platform === 'win32' ? WINDOWS_CREDENTIALS_REMEDY
      : 'The OS credential store cannot be read. Unlock it for this user; the relay retries on its own.';
    case 'connection_identity_store_busy':
      return 'The credential store did not answer in time; the relay keeps retrying.';
    case 'connection_trust_requires_recovery':
      return 'The signing trust of this device expired or cannot be verified. '
        + 'Run dharma login --reauthenticate and approve this device in the browser.';
    case 'workspace_policy_authorization_missing': return POLICY_AUTHORIZATION_REMEDY;
    case 'connection_anchor_lock_unavailable':
      return 'The device enrollment lock cannot be checked. Close other Dharma relays for this user; the relay retries on its own.';
    // An ownerless primary lock is quarantined on its own (#417). These stops are a lock that is not a regular file, a lock
    // folder that is not private, or a recovery mutex whose owner cannot be proven stopped (one that can is reclaimed
    // on its own): the relay never reclaims these, so this asks for the owner
    // and grants no destructive step.
    case 'connection_anchor_lock_invalid':
    case 'connection_anchor_recovery_required': return LOCK_RECONCILIATION_REMEDY;
    default: return undefined;
  }
}

const BACKEND_PLATFORM: Record<SecureSecretStore['backend'], NodeJS.Platform> = {
  'windows-credential-manager': 'win32', 'macos-keychain': 'darwin', 'linux-secret-service': 'linux' };

const RETRY = ' The relay service keeps retrying and recovers once the store answers; then paste a fresh setup prompt.';
const SETUP_RELAY_STORE_FIX: Record<SecureSecretStore['backend'], string> = {
  'linux-secret-service': 'The relay service could not read the device key: run an unlocked Secret Service keyring on the'
    + ' systemd user bus (unix:path=/run/user/$(id -u)/bus). The relay service keeps retrying and recovers once the keyring'
    + ' answers; then paste a fresh setup prompt.',
  // WSL keeps the device key in the Windows vault through interop.
  'windows-credential-manager': 'The relay service could not read the device key from Windows Credential Manager: keep the'
    + ' Windows user signed in and Windows interop working for this user (powershell.exe must start).' + RETRY,
  'macos-keychain': 'The relay service could not read the device key from the login Keychain: keep the user signed in with'
    + ' the login Keychain unlocked.' + RETRY };

/** Setup's fix for a relay that cannot read the device key, by this host's credential store. */
export async function setupRelayIdentityStoreFixForHost(
  openStore: () => Promise<Pick<SecureSecretStore, 'backend'>> = createSystemSecureStore): Promise<string> {
  const backend = await openStore().then(store => store.backend, () => undefined);
  return (backend && SETUP_RELAY_STORE_FIX[backend]) || 'The relay service could not read the device key from the system'
    + ' credential store: make sure the store is available and unlocked for this user.' + RETRY;
}

/** The remedy for this host's credential store: WSL uses the Windows vault, so it gets the Windows text. */
export async function relayOpenFailureRemedyForHost(code: unknown,
  openStore: () => Promise<Pick<SecureSecretStore, 'backend'>> = createSystemSecureStore): Promise<string | undefined> {
  if (relayOpenFailureRemedy(code) === undefined) return undefined;
  // The lock remedy is the same on every platform, so it never needs the credential store.
  if (code === 'connection_anchor_lock_invalid' || code === 'connection_anchor_recovery_required') return LOCK_RECONCILIATION_REMEDY;
  if (code === 'workspace_policy_authorization_missing') return POLICY_AUTHORIZATION_REMEDY;
  const platform = await openStore().then(store => BACKEND_PLATFORM[store.backend] ?? process.platform, () => process.platform);
  return relayOpenFailureRemedy(code, platform);
}
