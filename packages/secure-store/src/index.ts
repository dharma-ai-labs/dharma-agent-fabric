import { spawn } from 'node:child_process';
import { lstat, readFile } from 'node:fs/promises';
import { createWindowsFreshReader } from './windowsFreshRead.js';
import { windowsEnrollmentAnchorWrite } from './windowsEnrollmentAnchor.js';

export interface EnrollmentAnchorWrite {
  account: string;
  legacyAccount: string;
  expectedCurrent: string | null;
  expectedLegacy: string | null;
  secret: string;
}

export interface SecureSecretStore {
  backend: 'windows-credential-manager' | 'macos-keychain' | 'linux-secret-service';
  get(account: string): Promise<string | null>;
  getFresh?(account: string): Promise<string | null>;
  /** Atomic at the shared Windows vault, including native Windows/WSL callers. */
  compareAndPutEnrollmentAnchor?(input: EnrollmentAnchorWrite): Promise<boolean>;
  put(account: string, secret: string): Promise<void>;
  delete(account: string): Promise<void>;
}

function processCachedStore(store: SecureSecretStore): SecureSecretStore {
  const values = new Map<string, string>();
  const pending = new Map<string, Promise<string | null>>();
  const revisions = new Map<string, number>();
  const invalidate = (account: string) => {
    revisions.set(account, (revisions.get(account) ?? 0) + 1);
    values.delete(account); pending.delete(account);
  };
  return {
    backend: store.backend,
    async get(account) {
      if (values.has(account)) return values.get(account)!;
      const current = pending.get(account);
      if (current) return current;
      const revision = revisions.get(account) ?? 0;
      const request = store.get(account).then((value) => {
        if (value !== null && (revisions.get(account) ?? 0) === revision) values.set(account, value);
        return value;
      }).finally(() => {if (pending.get(account) === request) pending.delete(account);});
      pending.set(account, request);
      return request;
    },
    async getFresh(account) {
      invalidate(account);
      const revision = revisions.get(account)!;
      const value = await (store.getFresh ?? store.get).call(store, account);
      if (revisions.get(account) === revision && value !== null) values.set(account, value);
      return value;
    },
    ...(store.compareAndPutEnrollmentAnchor ? {async compareAndPutEnrollmentAnchor(input: EnrollmentAnchorWrite) {
      const snapshot = structuredClone(input);
      invalidate(snapshot.account); invalidate(snapshot.legacyAccount);
      try {return await store.compareAndPutEnrollmentAnchor!(snapshot);}
      finally {invalidate(snapshot.account); invalidate(snapshot.legacyAccount);}
    }} : {}),
    async put(account, secret) {
      invalidate(account);
      try {await store.put(account, secret);}
      finally {invalidate(account);}
      values.set(account, secret);
    },
    async delete(account) {
      invalidate(account);
      try {await store.delete(account);}
      finally {invalidate(account);}
    },
  };
}

let systemStore: SecureSecretStore | null = null;

interface ProcessResult { code: number | null; stdout: string; stderr: string; timedOut?: boolean }

function run(command: string, argv: string[], input?: string, timeoutMs = 10_000, cwd?: string): Promise<ProcessResult> {
  return new Promise((accept, reject) => {
    const child = spawn(command, argv, { shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
      ...(cwd === undefined ? {} : {cwd}) });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let settled = false;
    const finish = (result: ProcessResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      accept(result);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({
        code: null,
        stdout: Buffer.concat(stdout).toString('utf8'),
        stderr: `Secure-store command timed out after ${timeoutMs} ms.`,
        timedOut: true,
      });
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code) => finish({
      code,
      stdout: Buffer.concat(stdout).toString('utf8'),
      stderr: Buffer.concat(stderr).toString('utf8'),
    }));
    if (input !== undefined) child.stdin.end(input);
    else child.stdin.end();
  });
}

function isTransientWindowsInteropFailure(result: ProcessResult) {
  return result.timedOut === true
    || /UtilAcceptVsock|accept4 failed 110|ECONNRESET|resource temporarily unavailable/i.test(result.stderr);
}

async function withTransientWindowsRetry(
  operation: () => Promise<ProcessResult>,
  options: { attempts?: number; delayMs?: number } = {},
) {
  const attempts = Math.max(1, options.attempts ?? 3);
  const delayMs = Math.max(0, options.delayMs ?? 200);
  let result: ProcessResult | null = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    result = await operation();
    if (!isTransientWindowsInteropFailure(result) || attempt === attempts) return result;
    await new Promise((accept) => setTimeout(accept, delayMs * attempt));
  }
  return result!;
}

function assertAccount(account: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(account)) throw new Error('Invalid secure-store account.');
}

const windowsPreamble = '$ErrorActionPreference="Stop"; Add-Type -AssemblyName System.Runtime.WindowsRuntime; $vault=[Windows.Security.Credentials.PasswordVault,Windows.Security.Credentials,ContentType=WindowsRuntime]::new(); ';
const windowsRead = `${windowsPreamble}try {$credential=$vault.Retrieve("Dharma Agent Fabric",$args[0]); $credential.RetrievePassword(); [Console]::Out.Write($credential.Password)} catch {if ($_.Exception.GetBaseException().HResult -eq -2147023728) {exit 3}; [Console]::Error.Write("Credential read unavailable."); exit 1}`;
const windowsWrite = `${windowsPreamble}$value=[Console]::In.ReadToEnd(); try {$old=$vault.Retrieve("Dharma Agent Fabric",$args[0]); $vault.Remove($old)} catch {}; $credential=[Windows.Security.Credentials.PasswordCredential,Windows.Security.Credentials,ContentType=WindowsRuntime]::new("Dharma Agent Fabric",$args[0],$value); $vault.Add($credential)`;
const windowsDelete = `${windowsPreamble}try {$credential=$vault.Retrieve("Dharma Agent Fabric",$args[0]); $vault.Remove($credential)} catch {exit 3}`;

interface WindowsCommandSpec {
  command: string;
  prefixArgs: string[];
  cwd?: string;
  timeoutMs: number;
  retryAttempts: number;
  freshReadBroker?: boolean;
}

function windowsCommandSpec(platform = process.platform): WindowsCommandSpec {
  if (platform === 'win32') {
    return {
      command: 'powershell.exe',
      prefixArgs: [],
      timeoutMs: 5_000,
      retryAttempts: 3,
    };
  }
  return {
    command: '/init',
    prefixArgs: ['/mnt/c/Windows/System32/WindowsPowerShell/v1.0/powershell.exe'],
    // A Linux-only caller cwd is not a valid Windows CreateProcess directory.
    cwd: '/mnt/c/Windows/System32',
    // WSL cold-start and WinRT activation routinely exceed five seconds.
    // Keep the bridge bounded while allowing one transient retry.
    timeoutMs: 15_000,
    retryAttempts: 2,
  };
}

function windowsStore(command?: string, commandSpecOverride?: WindowsCommandSpec): SecureSecretStore {
  const commandSpec = commandSpecOverride ?? (command
    ? { command, prefixArgs: [], timeoutMs: 5_000, retryAttempts: 3 }
    : windowsCommandSpec());
  const reader = commandSpecOverride?.freshReadBroker === true
    || !commandSpecOverride && !command && process.platform === 'win32'
    ? createWindowsFreshReader(commandSpec) : null;
  const invoke = (script: string, account: string, secret?: string) => withTransientWindowsRetry(
    () => run(commandSpec.command, [
      ...commandSpec.prefixArgs,
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      `& { ${script} }`,
      account,
    ], secret, commandSpec.timeoutMs, commandSpec.cwd),
    { attempts: commandSpec.retryAttempts },
  );
  return {
    backend: 'windows-credential-manager',
    async get(account) {
      assertAccount(account);
      if (reader) return reader.read(account);
      const result = await invoke(windowsRead, account);
      if (result.code === 3) return null;
      if (result.code !== 0) throw new Error(`Windows Credential Manager failed: ${result.stderr.trim()}`);
      return result.stdout;
    },
    async compareAndPutEnrollmentAnchor(input) {
      const snapshot = structuredClone(input);
      if (!/^device-enrollment-[a-f0-9]{32}$/.test(snapshot.account)
        || !/^device-enrollment-[a-f0-9]{32}$/.test(snapshot.legacyAccount)
        || snapshot.account === snapshot.legacyAccount
        || [snapshot.expectedCurrent, snapshot.expectedLegacy].some(value => value !== null && typeof value !== 'string')
        || typeof snapshot.secret !== 'string' || snapshot.secret.length === 0) {
        throw new Error('Invalid enrollment anchor operation.');
      }
      const request = JSON.stringify(snapshot);
      if (Buffer.byteLength(request, 'utf8') > 1_048_576) throw new Error('Invalid enrollment anchor operation.');
      // Never retry an uncertain mutation, including an interop timeout.
      const result = await run(commandSpec.command, [...commandSpec.prefixArgs, '-NoProfile', '-NonInteractive',
        '-Command', `& { ${windowsEnrollmentAnchorWrite} }`], request, Math.max(commandSpec.timeoutMs, 15_000), commandSpec.cwd);
      if (result.code !== 0 || !['written', 'conflict'].includes(result.stdout)) {
        throw new Error('Windows enrollment anchor operation unavailable or unconfirmed.');
      }
      return result.stdout === 'written';
    },
    async put(account, secret) {
      assertAccount(account);
      if (/^device-enrollment-/.test(account)) throw new Error('Enrollment anchors require a conditional write.');
      const result = await invoke(windowsWrite, account, secret);
      if (result.code !== 0) throw new Error(`Windows Credential Manager failed: ${result.stderr.trim()}`);
    },
    async delete(account) {
      assertAccount(account);
      const result = await invoke(windowsDelete, account);
      if (result.code !== 0 && result.code !== 3) throw new Error(`Windows Credential Manager failed: ${result.stderr.trim()}`);
    },
  };
}

function linuxStore(): SecureSecretStore {
  return {
    backend: 'linux-secret-service',
    async get(account) {
      assertAccount(account);
      const result = await run('secret-tool', ['lookup', 'service', 'dharma-agent-fabric', 'account', account]);
      if (result.code === 1) return null;
      if (result.code !== 0) throw new Error(`Linux Secret Service failed: ${result.stderr.trim()}`);
      return result.stdout.trimEnd();
    },
    async put(account, secret) {
      assertAccount(account);
      const result = await run('secret-tool', ['store', '--label=Dharma Agent Fabric', 'service', 'dharma-agent-fabric', 'account', account], secret);
      if (result.code !== 0) throw new Error(`Linux Secret Service failed: ${result.stderr.trim()}`);
    },
    async delete(account) {
      assertAccount(account);
      const result = await run('secret-tool', ['clear', 'service', 'dharma-agent-fabric', 'account', account]);
      if (result.code !== 0 && result.code !== 1) throw new Error(`Linux Secret Service failed: ${result.stderr.trim()}`);
    },
  };
}

// `security -i` reads each command into a fixed-size line buffer (4096 bytes).
const macosInteractiveLineLimit = 4000;
// Values are stored as the same bytes earlier versions stored wherever the interactive command can
// carry them, so an older CLI still reads them after a downgrade: a token-safe value is written as
// it is, and other printable ASCII as its bytes in hex (`-X`). Only a value that is neither (non-ASCII,
// several lines, or too long for hex) is stored base64-encoded behind this marker, which reads decode.
const macosEncodedValue = 'dharma-b64:';
const MACOS_TOKEN_SAFE = /^[A-Za-z0-9+/=._:][A-Za-z0-9+/=._:-]*$/;
const MACOS_PRINTABLE = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/;

/** The `add-generic-password` line for one value, in the most compatible form that fits. */
function macosWriteLine(account: string, secret: string): string {
  const line = (data: string) => `add-generic-password -U -s "Dharma Agent Fabric" -a ${account} ${data}\n`;
  const fits = (candidate: string) => candidate.length <= macosInteractiveLineLimit;
  if (!secret.startsWith(macosEncodedValue)) {
    if (MACOS_TOKEN_SAFE.test(secret) && fits(line(`-w ${secret}`))) return line(`-w ${secret}`);
    const hex = line(`-X ${Buffer.from(secret, 'utf8').toString('hex')}`);
    if (MACOS_PRINTABLE.test(secret) && fits(hex)) return hex;
  }
  return line(`-w ${macosEncodedValue}${Buffer.from(secret, 'utf8').toString('base64')}`);
}

type CommandRunner = (command: string, argv: string[], input?: string) => Promise<ProcessResult>;

function macosStore(runner: CommandRunner = run): SecureSecretStore {
  const get = async (account: string) => {
    assertAccount(account);
    const result = await runner('security', ['find-generic-password', '-s', 'Dharma Agent Fabric', '-a', account, '-w']);
    if (result.code === 44) return null;
    if (result.code !== 0) throw new Error(`macOS Keychain failed: ${result.stderr.trim()}`);
    const stored = result.stdout.trimEnd();
    return stored.startsWith(macosEncodedValue)
      ? Buffer.from(stored.slice(macosEncodedValue.length), 'base64').toString('utf8')
      : stored;
  };
  return {
    backend: 'macos-keychain',
    get,
    async put(account, secret) {
      assertAccount(account);
      // The value travels on stdin to `security -i`, never in argv or the environment, where other
      // local processes could read it. The tool's output may echo the command line, so it is never
      // included in the error.
      const line = macosWriteLine(account, secret);
      if (line.length > macosInteractiveLineLimit) throw new Error('macOS Keychain failed: the value is too large.');
      const result = await runner('security', ['-i'], line);
      if (result.code !== 0) throw new Error(`macOS Keychain failed: the write exited ${result.code ?? 'on timeout'}.`);
      // Interactive mode can exit 0 after a failed command, so confirm the write by reading it back.
      if (await get(account) !== secret) throw new Error('macOS Keychain failed: the write was not confirmed.');
    },
    async delete(account) {
      assertAccount(account);
      const result = await runner('security', ['delete-generic-password', '-s', 'Dharma Agent Fabric', '-a', account]);
      if (result.code !== 0 && result.code !== 44) throw new Error(`macOS Keychain failed: ${result.stderr.trim()}`);
    },
  };
}

async function hasContainerMarker(readMetadata: (path: string) => Promise<{
  isFile(): boolean; isSymbolicLink(): boolean;
}> = lstat): Promise<boolean> {
  for (const path of ['/.dockerenv', '/run/.containerenv']) {
    try {
      const metadata = await readMetadata(path);
      if (metadata.isFile() && !metadata.isSymbolicLink()) return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        throw new Error('Secure-store container boundary could not be determined.');
      }
    }
  }
  return false;
}

async function isWsl(probe: {
  platform?: NodeJS.Platform;
  readKernel?: () => Promise<string>;
  containerMarker?: () => Promise<boolean>;
} = {}): Promise<boolean> {
  if ((probe.platform ?? process.platform) !== 'linux') return false;
  let kernel: string;
  try { kernel = await (probe.readKernel ?? (() => readFile('/proc/version', 'utf8')))(); }
  catch { return false; }
  if (!/microsoft|wsl/i.test(kernel)) return false;
  // Containers inherit the WSL host kernel, not its Windows credential bridge.
  // They retain the ordinary Linux Secret Service path, which fails closed if unavailable.
  return !await (probe.containerMarker ?? hasContainerMarker)();
}

export async function createSystemSecureStore(): Promise<SecureSecretStore> {
  if (systemStore) return systemStore;
  if (process.platform === 'win32') systemStore = processCachedStore(windowsStore());
  else if (process.platform === 'darwin') systemStore = processCachedStore(macosStore());
  else if (await isWsl()) systemStore = processCachedStore(windowsStore());
  else if (process.platform === 'linux') systemStore = processCachedStore(linuxStore());
  if (systemStore) return systemStore;
  throw new Error(`No supported secure secret store for ${process.platform}.`);
}

export const secureStoreInternals = {
  hasContainerMarker,
  isWsl,
  run,
  windowsCommandSpec,
  isTransientWindowsInteropFailure,
  withTransientWindowsRetry,
  processCachedStore,
  windowsStore,
  linuxStore,
  macosStore,
};
