import {readFile} from 'node:fs/promises';
import {providerProcessEnvironment} from '@dharma-ai-labs/agent-fabric-provider-adapters';
import {SANDBOX_FIX, SANDBOX_FIX_APPARMOR_USERNS} from '@dharma-ai-labs/agent-fabric-task-runner';
import {runWithEnvironment} from './codexSetupSecureStore.js';

// What bubblewrap prints when the host refuses its namespaces. Any other failure stays with the later setup steps.
const NAMESPACE_REFUSAL = /^bwrap: (?:loopback: |setting up uid map: |Creating new namespace failed|No permissions to creat)/m;

/** Codex runs its own sandbox before a session exists, so a host that blocks it cannot start the setup session.
 * Starts that sandbox once, without a session, model or account, and returns the fix, or null when nothing is known to be wrong. */
export async function codexSetupSandboxFix(options: {run?: typeof runWithEnvironment; env?: NodeJS.ProcessEnv;
  readSetting?: (path: string) => Promise<string>} = {}): Promise<string | null> {
  const result = await (options.run ?? runWithEnvironment)('codex', ['sandbox', '--', '/bin/true'], undefined,
    options.env ?? providerProcessEnvironment(process.env)).catch(() => null);
  if (!result || result.timedOut || result.code === 0 || !NAMESPACE_REFUSAL.test(result.stderr)) return null;
  const restricted = await (options.readSetting ?? (path => readFile(path, 'utf8')))(
    '/proc/sys/kernel/apparmor_restrict_unprivileged_userns').then(value => value.trim() === '1', () => false);
  return 'Codex cannot start its sandbox on this host, so setup cannot start a Codex session. Install bubblewrap from the'
    + ' distribution (for example: sudo apt-get install bubblewrap), then run `codex sandbox -- /bin/true`. If it still prints an error: '
    + (restricted ? SANDBOX_FIX_APPARMOR_USERNS : SANDBOX_FIX.user_namespaces_unavailable)
    + ' When `codex sandbox -- /bin/true` prints no error, run setup again.';
}
