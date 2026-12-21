import {randomBytes} from 'node:crypto';
import {createSystemSecureStore, secureStoreInternals} from '@dharma-ai-labs/agent-fabric-secure-store';

type Runner = (command: string, argv: string[], input?: string) => Promise<{code: number | null; stdout: string;
  stderr: string; timedOut?: boolean}>;

const PROBE_VALUE = 'dharma-preflight-probe-v1';

/** Round trip of one non-secret probe entry under a dedicated service and a fresh random attribute.
 * A lookup alone cannot tell a locked or missing keyring from a healthy one. */
export async function preflightCodexSetupSecureStore(options: {backend?: () => Promise<string>; run?: Runner} = {}): Promise<boolean> {
  let backend: string;
  try {backend = await (options.backend ?? (async () => (await createSystemSecureStore()).backend))();}
  catch {return false;}
  if (backend !== 'linux-secret-service') return true;
  const run = options.run ?? secureStoreInternals.run;
  const attributes = ['service', 'dharma-agent-fabric-preflight', 'probe', randomBytes(16).toString('hex')];
  // Exit codes and the value decide; a warning on stderr alone does not.
  const succeeded = (result: {code: number | null; timedOut?: boolean}) => !result.timedOut && result.code === 0;
  let ran = false, healthy = false;
  try {
    const stored = await run('secret-tool', ['store', '--label=dharma preflight probe', ...attributes], PROBE_VALUE);
    ran = true;
    if (succeeded(stored)) {
      const found = await run('secret-tool', ['lookup', ...attributes]);
      healthy = succeeded(found) && found.stdout.replace(/\n$/, '') === PROBE_VALUE;
    }
  } catch {healthy = false;}
  // Clear whenever the store ran, even if it or a later step failed.
  if (!ran) return false;
  try {return succeeded(await run('secret-tool', ['clear', ...attributes])) && healthy;}
  catch {return false;}
}

/** Bounded cause for a failed vault open: never its message, path or tool output. */
export function codexSetupVaultFailureCode(error: unknown): 'setup_secure_store_unavailable' | 'setup_vault_unavailable' {
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 4 && error instanceof Error && !seen.has(error); depth++) {
    seen.add(error);
    const {code, syscall} = error as NodeJS.ErrnoException;
    if (code === 'ENOENT' && typeof syscall === 'string' && syscall.startsWith('spawn ')
      || /^(?:Linux Secret Service failed|macOS Keychain failed|Windows Credential Manager failed|Secure store did not confirm)/.test(error.message)
      || /^Secure-store command timed out/.test(error.message)) return 'setup_secure_store_unavailable';
    error = error.cause;
  }
  return 'setup_vault_unavailable';
}
