import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {createSystemSecureStore, secureStoreInternals} from '@dharma-ai-labs/agent-fabric-secure-store';

type Result = {code: number | null; stdout: string; stderr: string; timedOut?: boolean};
type Runner = (command: string, argv: string[], input?: string, env?: NodeJS.ProcessEnv) => Promise<Result>;

/** The secure-store runner with another environment: bounded, shell:false, input on stdin only. */
const OUTPUT_LIMIT = 64 * 1024;

/** Runs a store command on another session bus: bounded output, ten seconds, and a closed or refused input is no crash. */
export const runWithEnvironment: Runner = (command, argv, input, env) => new Promise((accept, reject) => {
  const child = spawn(command, argv, {shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'], env});
  const stdout: Buffer[] = [], stderr: Buffer[] = [];
  const kept = {stdout: 0, stderr: 0};
  let settled = false;
  const timer = setTimeout(() => {
    if (settled) return;
    settled = true; child.kill('SIGKILL');
    accept({code: null, stdout: '', stderr: '', timedOut: true});
  }, 10_000);
  const collect = (name: 'stdout' | 'stderr', chunks: Buffer[]) => (chunk: Buffer) => {
    const room = OUTPUT_LIMIT - kept[name];
    if (room <= 0) return;
    const part = chunk.subarray(0, room);
    chunks.push(part); kept[name] += part.length;
  };
  child.stdout.on('data', collect('stdout', stdout));
  child.stderr.on('data', collect('stderr', stderr));
  // A command that exits before reading its input closes the pipe (EPIPE); its exit code still decides.
  child.stdin.on('error', () => undefined);
  child.once('error', error => {if (!settled) {settled = true; clearTimeout(timer); reject(error);}});
  child.once('close', code => {
    if (settled) return;
    settled = true; clearTimeout(timer);
    accept({code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8')});
  });
  child.stdin.end(input);
});

const PROBE_VALUE = 'dharma-preflight-probe-v1';

/** Round trip of one non-secret probe entry under a dedicated service and a fresh random attribute.
 * A lookup alone cannot tell a locked or missing keyring from a healthy one. */
export async function preflightCodexSetupSecureStore(options: {backend?: () => Promise<string>; run?: Runner;
  /** Probe another session bus, such as the one the relay unit gets. */
  env?: NodeJS.ProcessEnv} = {}): Promise<boolean> {
  let backend: string;
  try {backend = await (options.backend ?? (async () => (await createSystemSecureStore()).backend))();}
  catch {return false;}
  if (backend !== 'linux-secret-service') return true;
  const base: Runner = options.run ?? (options.env ? runWithEnvironment
    : (command, argv, input) => secureStoreInternals.run(command, argv, input));
  const run: Runner = (command, argv, input) => options.env ? base(command, argv, input, options.env) : base(command, argv, input);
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
