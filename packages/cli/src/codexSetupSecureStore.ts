import {randomBytes} from 'node:crypto';
import {createSystemSecureStore, secureStoreInternals} from '@dharma-ai-labs/agent-fabric-secure-store';

type Runner = (command: string, argv: string[]) => Promise<{code: number | null; stderr: string; timedOut?: boolean}>;

/** One harmless lookup under an attribute no stored entry uses; it never reads, writes or deletes a secret. */
export async function preflightCodexSetupSecureStore(options: {backend?: () => Promise<string>; run?: Runner} = {}): Promise<boolean> {
  try {
    const backend = await (options.backend ?? (async () => (await createSystemSecureStore()).backend))();
    if (backend !== 'linux-secret-service') return true;
    const run = options.run ?? secureStoreInternals.run;
    const result = await run('secret-tool', ['lookup', 'service', 'dharma-agent-fabric-preflight',
      'probe', randomBytes(16).toString('hex')]);
    // secret-tool exits 1 both when nothing matches and on failure; only a failure prints a reason.
    return !result.timedOut && (result.code === 0 || result.code === 1) && result.stderr.trim() === '';
  } catch {return false;}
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
