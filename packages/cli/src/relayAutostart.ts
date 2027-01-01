import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, posix, win32 } from 'node:path';
import { promisify } from 'node:util';
import { assertContainerStartupOwnership, containerEntrypointAvailable, containerStartupControl, containerStartupState, ownsContainerStartup,
  containerStartupPaused,writeContainerRegistration, readContainerRegistration, type ContainerRuntime, type ContainerRelayRegistration } from './containerRelayLifecycle.js';
import { currentBootstrapHostScope } from './bootstrapHostScope.js';
import { preflightCodexSetupSecureStore } from './codexSetupSecureStore.js';
import {assertWslHostPreflight,assertWslRelayHostPaused,pauseWslRelayHost, disableWslRelayHost, enableWslRelayHost, startWslRelayHost,
  wslRelayHostStatus, type WslHostOptions} from './wslRelayHost.js';

const execFileAsync = promisify(execFile);
const UNIT_NAME = 'dharma-agent-fabric.service';
const MAC_LABEL = 'io.dharma.agent-fabric.relay';
const VERSION = /^(?=.{1,64}$)\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/;

type Runner = (file: string, args: string[]) => Promise<{ stdout: string }>;

export interface RelayAutostartOptions extends WslHostOptions {
  home: string;
  userHome?: string;
  platform?: NodeJS.Platform;
  uid?: number;
  run?: Runner;
  /** Between two looks at a stopping macOS relay. */
  pause?: () => Promise<void>;
  containerRuntime?: ContainerRuntime;
  pinnedControllerRollback?: boolean;
  /** Non-secret native profile location, never its contents or credentials. */
  codexHome?: string;
  /** Set only from the verified runtime-upgrade journal during rollback. */
  restoreCodexHome?: string | null;
}

interface RegistrationFields {
  backend: 'systemd-user' | 'windows-task' | 'launchd-user' | 'container-entrypoint';
  launcher: string;
  workspace: string;
  version: string;
  taskName: string | null;
}

export type RelayAutostartRegistration = RegistrationFields & ({ schema: 'dharma.relay-autostart/v1'; policy: string }
  | { schema: 'dharma.relay-autostart/v2'; mode: 'demo-only'; policy: null }
  | { schema: 'dharma.relay-autostart/v3'; policy: string }
  | { schema: 'dharma.relay-autostart/v4'; backend: 'systemd-user'; policy: string; codexHome: string });
type Registration = RelayAutostartRegistration;

export type RelayAutostartState = {
  state: 'enabled' | 'disabled' | 'unavailable' | 'unsupported';
  backend: Registration['backend'] | null;
  version?: string;
  reason?: string;
  lifecycle?: 'configured' | 'unconfigured' | 'paused' | 'blocked' | 'starting' | 'running';
  restartCoverage?: 'container-entrypoint-only' | 'wsl-host-logon';
  hostLifecycle?: 'registered' | 'running';
};

/** For systemctl --user only: Codex's long-lived app-server may have started without XDG_RUNTIME_DIR
 * (su, sudo, ssh without a session, or before lingering). Supply the user's own runtime directory
 * when it is unset and is a real directory owned by this uid with mode 0700. A set value is kept. */
export async function systemdUserEnvironment(source: NodeJS.ProcessEnv, uid: number | undefined,
  inspect: (path: string) => Promise<unknown> = lstat): Promise<NodeJS.ProcessEnv | undefined> {
  if (source.XDG_RUNTIME_DIR !== undefined || uid === undefined || !Number.isSafeInteger(uid) || uid < 0) return undefined;
  const directory = `/run/user/${uid}`;
  try {
    const info = await inspect(directory) as {isDirectory(): boolean; isSymbolicLink(): boolean; uid: number; mode: number};
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== uid || (info.mode & 0o777) !== 0o700) return undefined;
  } catch { return undefined; }
  return { ...source, XDG_RUNTIME_DIR: directory };
}

const defaultRunner: Runner = async (file, args) => {
  const env = file === 'systemctl' && args[0] === '--user' ? await systemdUserEnvironment(process.env, process.getuid?.()) : undefined;
  const { stdout } = await execFileAsync(file, args, { timeout: 15_000, maxBuffer: 64 * 1024, windowsHide: true,
    ...(env ? { env } : {}) });
  return { stdout };
};

function safeLine(value: string) {
  if (!value || value.length > 4096 || /[\r\n\0]/.test(value)) {
    throw new Error('Autostart paths must be bounded nonempty single lines.');
  }
  return value;
}

function codexProfilePath(value: unknown): string {
  if (typeof value !== 'string' || value.length > 4096 || !value.startsWith('/') || value === '/'
    || /[\x00-\x1f\x7f]/.test(value) || posix.resolve(value) !== value || /\s$|\\$/.test(value)) {
    throw new Error('relay_startup_provider_context_invalid');
  }
  return value;
}

function recordedCodexHome(registration: Registration) {
  return registration.schema === 'dharma.relay-autostart/v4' ? registration.codexHome : undefined;
}

function systemdValue(value: string) {
  return `"${safeLine(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%')}"`;
}

function psLiteral(value: string) {
  return `'${safeLine(value).replace(/'/g, "''")}'`;
}

function xmlString(value: string) {
  const line = safeLine(value);
  if (/[\x00-\x1f]/.test(line)) throw new Error('Invalid LaunchAgent path.');
  return `<string>${line.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;')}</string>`;
}

export function macRelayLaunchAgent(launcher: string, policy: string | null, workspace: string, home: string) {
  if (![launcher, workspace, home, ...(policy === null ? [] : [policy])].every(isAbsolute)) {
    throw new Error('LaunchAgent paths must be absolute.');
  }
  const args = [launcher, 'relay', 'supervise', ...(policy === null ? ['--demo-only'] : ['--policy', policy])];
  return '<?xml version="1.0" encoding="UTF-8"?>\n'
    + '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n'
    + '<plist version="1.0"><dict>\n'
    + `<key>Label</key>${xmlString(MAC_LABEL)}\n`
    + `<key>ProgramArguments</key><array>${args.map(xmlString).join('')}</array>\n`
    + `<key>WorkingDirectory</key>${xmlString(workspace)}\n`
    + `<key>EnvironmentVariables</key><dict><key>DHARMA_HOME</key>${xmlString(home)}</dict>\n`
    + '<key>RunAtLoad</key><true/>\n<key>KeepAlive</key><true/>\n'
    + '<key>ThrottleInterval</key><integer>10</integer>\n'
    + '<key>LimitLoadToSessionType</key><string>Aqua</string>\n'
    + '<key>StandardOutPath</key><string>/dev/null</string>\n'
    + '<key>StandardErrorPath</key><string>/dev/null</string>\n'
    + '</dict></plist>\n';
}

function backendPlatform(backend: Registration['backend']): NodeJS.Platform {
  return backend === 'systemd-user' || backend === 'container-entrypoint' ? 'linux' : backend === 'launchd-user' ? 'darwin' : 'win32';
}

function macDomain(options: RelayAutostartOptions) {
  const uid = options.uid ?? process.getuid?.();
  if (!Number.isSafeInteger(uid) || uid! <= 0) throw new Error('launchd_user_unavailable: a non-root signed-in user is required.');
  return `gui/${uid}`;
}

function macPath(options: RelayAutostartOptions) {
  return join(options.userHome || homedir(), 'Library', 'LaunchAgents', `${MAC_LABEL}.plist`);
}

function startupPath(options: RelayAutostartOptions, backend: Registration['backend']) {
  return backend === 'systemd-user' ? unitPath(options.userHome || homedir())
    : backend === 'launchd-user' ? macPath(options) : scriptPath(options.home);
}

function startupContents(options: RelayAutostartOptions, registration: Registration) {
  return registration.backend === 'systemd-user'
    ? linuxRelayUnit(registration.launcher, registration.policy, registration.workspace, options.home, recordedCodexHome(registration))
    : registration.backend === 'launchd-user'
      ? macRelayLaunchAgent(registration.launcher, registration.policy, registration.workspace, options.home)
      : windowsRelayStartupScript(registration.launcher, registration.policy, options.home);
}

// launchctl print is diagnostic text: unknown layouts fail closed until qualified.
async function macLoaded(options: RelayAutostartOptions, registration: Registration): Promise<boolean> {
  let output: string;
  try {
    output = (await (options.run || defaultRunner)('/bin/launchctl', ['print', `${macDomain(options)}/${MAC_LABEL}`])).stdout;
  } catch (error) {
    const failure = error as { code?: number; stderr?: string };
    if (failure.code === 113 && /Could not find service/.test(failure.stderr || '')) return false;
    throw error;
  }
  const path = output.match(/^\s*path = (.+)$/m)?.[1];
  const program = output.match(/^\s*program = (.+)$/m)?.[1];
  const workspace = output.match(/^\s*working directory = (.+)$/m)?.[1];
  const environment = output.match(/^\s*environment = \{\n([\s\S]*?)^\s*\}/m)?.[1];
  const home = environment?.match(/^\s*DHARMA_HOME => (.+)$/m)?.[1];
  const args = output.match(/^\s*arguments = \{\n([\s\S]*?)^\s*\}/m)?.[1]
    ?.trim().split('\n').map(line => line.trim());
  const expected = [registration.launcher, 'relay', 'supervise',
    ...(registration.policy === null ? ['--demo-only'] : ['--policy', registration.policy])];
  if (path !== macPath(options) || program !== registration.launcher
    || workspace !== registration.workspace || home !== options.home
    || JSON.stringify(args) !== JSON.stringify(expected)) {
    throw new Error('autostart_conflict: loaded LaunchAgent does not match its ownership receipt.');
  }
  return true;
}

const MAC_STOP_ATTEMPTS = 140;
const macStopPause = (options: RelayAutostartOptions) => options.pause ? options.pause() : new Promise<void>(resolve => setTimeout(resolve, 250));

// launchctl bootout can return while the relay is still stopping. launchd ends it after at most 20 seconds.
async function macUnload(options: RelayAutostartOptions) {
  const run = options.run || defaultRunner, service = `${macDomain(options)}/${MAC_LABEL}`;
  const failure = await run('/bin/launchctl', ['bootout', service]).then(() => null, (error: unknown) => error);
  for (let attempt = 0; attempt < MAC_STOP_ATTEMPTS; attempt++) {
    try { await run('/bin/launchctl', ['print', service]); }
    catch (error) {
      if ((error as { code?: number }).code === 113) return;
      throw error;
    }
    await macStopPause(options);
  }
  throw failure ?? new Error('launchd_user_unavailable: the relay did not stop.');
}

// Just after a stop, launchd can refuse the same service with error 5 for a moment.
async function macLoad(options: RelayAutostartOptions, path: string) {
  const run = options.run || defaultRunner;
  for (let attempt = 1; ; attempt++) {
    try { await run('/bin/launchctl', ['bootstrap', macDomain(options), path]); return; }
    catch (error) {
      if ((error as { code?: number }).code !== 5 || attempt >= MAC_STOP_ATTEMPTS) throw error;
    }
    await macStopPause(options);
  }
}

export function linuxRelayUnit(launcher: string, policy: string | null, workspace: string, home?: string, codexHome?: string) {
  return renderLinuxRelayUnit(launcher, policy, workspace, home, false, codexHome);
}

function renderLinuxRelayUnit(launcher: string, policy: string | null, workspace: string,
  home: string | undefined, legacy: boolean, codexHome?: string) {
  // WorkingDirectory is a literal path, unlike ExecStart/Environment word lists.
  const directory = legacy ? systemdValue(workspace) : safeLine(workspace).replace(/%/g, '%%');
  if (!legacy && (!workspace.startsWith('/') || /[\x00-\x1f]|\s$|\\$/.test(workspace))) {
    throw new Error('Linux autostart working directory must be an absolute representable path.');
  }
  return `[Unit]\nDescription=Dharma Agent Fabric relay\nAfter=network-online.target\nWants=network-online.target\n\n`
    + `[Service]\nType=simple\nWorkingDirectory=${directory}\n`
    + (home ? `Environment=${systemdValue(`DHARMA_HOME=${home}`)}\n` : '')
    + (codexHome === undefined ? '' : `Environment=${systemdValue(`CODEX_HOME=${codexProfilePath(codexHome)}`)}\n`)
    + `ExecStart=${systemdValue(launcher)} relay supervise `
    + (policy === null ? '--demo-only\n' : `--policy ${systemdValue(policy)}\n`)
    + `Restart=on-failure\nRestartSec=10s\nTimeoutStopSec=30s\n\n`
    + `[Install]\nWantedBy=default.target\n`;
}

export function windowsRelayStartupScript(launcher: string, policy: string | null, home?: string) {
  return `$ErrorActionPreference = 'Stop'\r\n`
    + (home ? `$env:DHARMA_HOME = ${psLiteral(home)}\r\n` : '')
    + `& ${psLiteral(launcher)} relay supervise `
    + (policy === null ? '--demo-only\r\n' : `--policy ${psLiteral(policy)}\r\n`)
    + `exit $LASTEXITCODE\r\n`;
}

function encodedPowerShell(command: string) {
  return ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(command, 'utf16le').toString('base64')];
}

function registrationPath(home: string) { return join(home, 'relay', 'autostart.json'); }
function unitPath(userHome: string) { return join(userHome, '.config', 'systemd', 'user', UNIT_NAME); }
function scriptPath(home: string) { return join(home, 'relay', 'autostart.ps1'); }
// PowerShell that sets $headlessExecute and $headlessArguments to the task action.
// It runs PowerShell under a headless console host, so no console window opens at
// logon. Closing a visible window would also stop the supervisor. Both programs are
// absolute paths under the Windows directory: conhost starts its client with the
// normal search order, which tries the task's working directory (the enrolled
// repository) before PATH.
function windowsTaskAction(home: string) {
  return `$system = Join-Path $env:SystemRoot 'System32'; `
    + `$headlessExecute = Join-Path $system 'conhost.exe'; `
    + `$headlessArguments = '--headless "' + (Join-Path $system 'WindowsPowerShell\\v1.0\\powershell.exe') + '" ' `
    + `+ ${psLiteral(`-NoProfile -NonInteractive -WindowStyle Hidden -File "${scriptPath(home)}"`)}; `;
}
// Earlier releases registered this visible action. It is still owned, and the
// next setup or upgrade registers the headless action in its place.
const LEGACY_WINDOWS_TASK_EXECUTE = 'powershell.exe';
function legacyWindowsTaskArguments(home: string) { return `-NoProfile -NonInteractive -File "${scriptPath(home)}"`; }
// The first release whose ownership guards accept the headless actions of the Windows
// task and the WSL host task. Earlier releases own only the PowerShell actions, so a
// rollback to one registers those actions again. scripts/verify-headless-task-gate.mjs
// fails when this differs from the first release that carries the guard: set it to the
// version of the release that first includes this code.
const WINDOWS_HEADLESS_TASK_SINCE = [0, 2, 227];
function windowsHeadlessTaskOwned(version: string) {
  const numbers = version.split('-')[0]!.split('.').map(Number);
  for (let index = 0; index < WINDOWS_HEADLESS_TASK_SINCE.length; index++) {
    if (numbers[index] !== WINDOWS_HEADLESS_TASK_SINCE[index]) return numbers[index]! > WINDOWS_HEADLESS_TASK_SINCE[index]!;
  }
  return true;
}
function taskName(home: string) {
  return `DharmaAgentFabric-${createHash('sha256').update(home.toLowerCase()).digest('hex').slice(0, 12)}`;
}

async function readRegistration(options: RelayAutostartOptions): Promise<Registration | null> {
  const home = options.home;
  try {
    if ((options.platform || process.platform) === 'linux' && await containerEntrypointAvailable(options)) {
      return await readContainerRegistration(options);
    }
    const value = JSON.parse(await readFile(registrationPath(home), 'utf8')) as Registration;
    if (!value || typeof value !== 'object' || Array.isArray(value)
      || !['systemd-user', 'windows-task', 'launchd-user', 'container-entrypoint'].includes(value.backend)
      || typeof value.version !== 'string' || !VERSION.test(value.version)
      || typeof value.launcher !== 'string' || typeof value.workspace !== 'string'
      || (value.backend === 'windows-task' ? value.taskName !== taskName(home) : value.taskName !== null)) {
      throw new Error('Invalid startup receipt.');
    }
    const keys = ['schema', 'backend', 'launcher', 'policy', 'workspace', 'version', 'taskName'];
    if (value.schema === 'dharma.relay-autostart/v1' || value.schema === 'dharma.relay-autostart/v3'
      || value.schema === 'dharma.relay-autostart/v4') {
      if (typeof value.policy !== 'string') throw new Error('Invalid startup receipt.');
      safeLine(value.policy);
      if (value.schema === 'dharma.relay-autostart/v4') {
        if (value.backend !== 'systemd-user') throw new Error('Invalid startup receipt.');
        codexProfilePath(value.codexHome);
        keys.push('codexHome');
      }
    } else if (value.schema === 'dharma.relay-autostart/v2') {
      if (value.policy !== null || value.mode !== 'demo-only') throw new Error('Invalid startup receipt.');
      keys.push('mode');
    } else throw new Error('Invalid startup receipt.');
    if (Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) {
      throw new Error('Invalid startup receipt.');
    }
    safeLine(value.launcher);
    safeLine(value.workspace);
    if ((value.schema === 'dharma.relay-autostart/v3' && value.backend !== 'container-entrypoint')
      || value.backend === 'container-entrypoint' && (value.schema !== 'dharma.relay-autostart/v3'
      || !isAbsolute(value.launcher) || !isAbsolute(value.workspace) || value.policy !== join(value.workspace, '.dharma', 'approved-policy.json'))) {
      throw new Error('Invalid container startup receipt.');
    }
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    if (error instanceof Error && error.message.startsWith('container_startup_unavailable:')) throw error;
    throw new Error('autostart_receipt_invalid: startup ownership could not be verified.');
  }
}

async function ownsStartupFile(options: RelayAutostartOptions, registration: Registration, allowLegacy = false) {
  if (registration.backend === 'container-entrypoint') return ownsContainerStartup(options, registration as ContainerRelayRegistration);
  const path = startupPath(options, registration.backend);
  if (registration.backend === 'launchd-user') {
    const stat = await lstat(path).catch(() => null);
    if (!stat?.isFile() || stat.isSymbolicLink() || (stat.mode & 0o022) !== 0) return false;
  }
  const expected = startupContents(options, registration);
  const actual = await readFile(path, 'utf8').catch(() => null);
  return actual === expected || (allowLegacy && registration.backend === 'systemd-user'
    && registration.schema !== 'dharma.relay-autostart/v4'
    && actual === renderLinuxRelayUnit(registration.launcher, registration.policy,
      registration.workspace, options.home, true));
}

async function assertNoUnreceiptedWindowsTask(run: Runner, name: string) {
  let stdout: string;
  try {
    ({ stdout } = await run('powershell.exe', encodedPowerShell(
      `$task = Get-ScheduledTask -TaskName ${psLiteral(name)} -ErrorAction SilentlyContinue; `
      + `if ($null -ne $task) { 'exists' } else { 'absent' }`,
    )));
  } catch { throw new Error('task_scheduler_unavailable: the Windows Task Scheduler could not be read.'); }
  if (stdout.trim() !== 'absent') {
    throw new Error(`autostart_conflict: Windows startup task ${name} exists without this enrollment receipt. `
      + `If it is left over from an earlier setup, run Unregister-ScheduledTask -TaskName '${name}' -Confirm:$false in PowerShell, then run setup again.`);
  }
}

const LEFTOVER_WINDOWS_TASK = /^autostart_conflict: (Windows startup task DharmaAgentFabric-[0-9a-f]{12} .+)$/;
const NOT_CHANGED = 'setup has not redeemed authority or changed enrollment.';
const SERVICE_CHECK = "Check that this user's startup service is running, then run setup again;";
const STARTUP_BLOCKERS: Readonly<Record<string, string>> = {
  autostart_conflict: `This user already has a startup entry owned by another installation. Use the existing enrolled installation or an eligible clean client; ${NOT_CHANGED}`,
  relay_runtime_upgrade_required: `Upgrade the existing enrolled startup runtime through the supported same-device update flow before retrying; ${NOT_CHANGED}`,
  relay_workspace_conflict: `The existing startup anchor does not match this device and its approved repository policy. Recover that enrolled repository through the supported same-device flow before retrying; ${NOT_CHANGED}`,
  wsl_host_startup_unavailable: `The WSL host startup owner could not be verified. Restore the supported user-logon host binding before retrying; ${NOT_CHANGED}`,
};
const STARTUP_UNAVAILABLE: Readonly<Record<string, string>> = {
  autostart_receipt_invalid: `The startup receipt relay/autostart.json in this DHARMA_HOME is invalid. Use a separate DHARMA_HOME or restore that file before retrying; ${NOT_CHANGED}`,
  platform_mismatch: `The startup receipt in this DHARMA_HOME belongs to another operating system. Use a separate DHARMA_HOME; ${NOT_CHANGED}`,
  systemd_user_unavailable: `The systemd user manager did not answer. ${SERVICE_CHECK} ${NOT_CHANGED}`,
  launchd_user_unavailable: `launchd did not answer for this signed-in user. ${SERVICE_CHECK} ${NOT_CHANGED}`,
  task_scheduler_unavailable: `Windows Task Scheduler did not answer. ${SERVICE_CHECK} ${NOT_CHANGED}`,
  container_startup_unavailable: `The container startup entry could not be verified. Check that the container entrypoint owns the relay, then run setup again; ${NOT_CHANGED}`,
};

/** Fixed setup text only: a task name is the sole value taken from the failure, and it holds no path or secret. */
export function startupPreflightFailure(error: unknown): { code: string; reason?: string; message: string } {
  const text = error instanceof Error ? error.message : '';
  const leftoverTask = LEFTOVER_WINDOWS_TASK.exec(text)?.[1];
  if (leftoverTask) return { code: 'autostart_conflict', message: `${leftoverTask} So far, ${NOT_CHANGED}` };
  const token = /^[a-z_]+(?=:|$)/.exec(text)?.[0] ?? '';
  if (Object.hasOwn(STARTUP_BLOCKERS, token)) return { code: token, message: STARTUP_BLOCKERS[token]! };
  const code = 'startup_preflight_unavailable';
  if (Object.hasOwn(STARTUP_UNAVAILABLE, token)) return { code, reason: token, message: STARTUP_UNAVAILABLE[token]! };
  const errno = (error as NodeJS.ErrnoException | undefined)?.code;
  if (typeof errno === 'string' && /^E[A-Z]+$/.test(errno)) {
    return { code, reason: `filesystem_${errno}`,
      message: `A startup file could not be read (${errno}). Check the permissions on this DHARMA_HOME and this user's startup folder, then run setup again; ${NOT_CHANGED}` };
  }
  return { code, reason: 'unclassified',
    message: `Startup ownership could not be verified. Check that this user's startup service is running (systemd user service on Linux and WSL, launchd on macOS, Task Scheduler on Windows), then run setup again; ${NOT_CHANGED}` };
}

/** Every code startupPreflightFailure can return. */
export const startupPreflightCodes: readonly string[] = [...Object.keys(STARTUP_BLOCKERS), 'startup_preflight_unavailable'];

interface RelayUpgradeSetupOptions {
  version: string; home: string; codexHome?: string;
  processState(pidPath: string): Promise<'running' | 'stopped' | 'unknown'>;
  readSession(home: string, name: string): Promise<{ maintenanceFence?: unknown; identity: { workspaceId: string } } | null>;
}

/** Reads what relay upgrade would refuse only after the relay is stopped: an unfinished upgrade and live named sessions.
 * Throws for a state that no command given here can pass. */
async function relayUpgradeObstacles(workspace: string, options: RelayUpgradeSetupOptions) {
  const absent = (error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return null; throw error; };
  const saved = await readFile(join(options.home, 'relay', 'runtime-upgrade.json'), 'utf8').catch(absent);
  const journal = saved === null ? null : JSON.parse(saved) as { state?: unknown; version?: unknown; workspace?: unknown } | null;
  const finished = saved === null || ['completed', 'rolled_back'].includes(String(journal?.state));
  if (saved !== null && (!journal || journal.workspace !== workspace || typeof journal.version !== 'string' || !VERSION.test(journal.version)
    || !finished && !['prepared', 'installed', 'rollback_failed'].includes(String(journal.state)))) {
    throw new Error('relay_upgrade_journal_invalid');
  }
  const sessions: { name: string; workspaceId: string }[] = [];
  for (const entry of await readdir(join(options.home, 'sessions'), { withFileTypes: true }).catch(absent) ?? []) {
    if (!entry.isDirectory() || !/^[a-z][a-z0-9-]{0,47}$/.test(entry.name)) continue;
    const state = await options.processState(join(options.home, 'sessions', entry.name, 'service.lock'));
    if (state === 'stopped') continue;
    const registration = await options.readSession(options.home, entry.name);
    // A fenced session refuses an ordinary stop.
    if (state !== 'running' || !registration || registration.maintenanceFence) throw new Error('relay_upgrade_session_busy');
    sessions.push({ name: entry.name, workspaceId: registration.identity.workspaceId });
  }
  return { unfinished: finished ? null : journal!.version as string, sessions };
}

/** The commands that `relay upgrade` accepts for this owned startup entry, ready to run as printed. A container image owns
 * its own runtime, so it has no such command. */
export async function relayUpgradeSetupFix(anchor: RelayAutostartRegistration, options: RelayUpgradeSetupOptions): Promise<string | null> {
  if (anchor.backend !== 'systemd-user') return null;
  const [from, to] = [anchor.version, options.version].map(value => value.split('-')[0]!.split('.').map(Number));
  // Relay upgrade refuses a downgrade.
  if ((from!.map((part, index) => part - to![index]!).find(difference => difference !== 0) ?? 0) > 0) {
    return `This device's background relay runs CLI ${anchor.version}, which is newer than this setup's CLI ${options.version}.`
      + ` Setup does not downgrade it; paste a fresh setup prompt that uses CLI ${anchor.version} or later.`;
  }
  const obstacles = await relayUpgradeObstacles(anchor.workspace, options).catch(() => null);
  if (!obstacles) return null;
  const { unfinished, sessions } = obstacles;
  const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
  const home = `DHARMA_HOME=${quote(options.home)}`;
  // The upgrade refuses a CODEX_HOME other than the recorded one, so name it instead of inheriting the caller's.
  const codexHome = recordedCodexHome(anchor) ?? options.codexHome;
  const environment = `${home}${codexHome ? ` CODEX_HOME=${quote(codexHome)}` : ''}`;
  const cli = (version: string) => `npm exec --yes --umask=077 -- @dharma-ai-labs/agent-fabric@${version}`;
  // The checkout's launcher always matches the installed relay, before and after the upgrade.
  const session = (action: 'stop' | 'start') => sessions.map(item => `${environment} ${quote(anchor.launcher)} sessions ${action}`
    + ` --name ${item.name} --workspace-id ${quote(item.workspaceId)} --apply`);
  // An unfinished upgrade refuses every new one. Only the release that recorded it can roll it back, and that stops the relay itself.
  const steps = [...session('stop'), ...(unfinished
    ? [`${home} ${cli(unfinished)} relay upgrade --workspace ${quote(anchor.workspace)} --rollback --apply`]
    : [`${home} ${cli(options.version)} relay stop`,
      `${environment} ${cli(options.version)} relay upgrade --workspace ${quote(anchor.workspace)} --apply`])];
  return `This device's background relay runs CLI ${anchor.version} and this setup needs CLI ${options.version}.`
    + (unfinished ? ` An earlier relay upgrade to CLI ${unfinished} did not finish.` : '')
    + ` Let any task the relay ${sessions.length ? 'and its named sessions are' : 'is'} running finish, then run this command: ${steps.join(' && ')}`
    + ` When it reports "state": "${unfinished ? 'rolled_back' : 'completed'}", `
    + (sessions.length ? `run this command to start the named sessions again: ${session('start').join(' && ')} Then ` : '')
    + `paste a fresh setup prompt. For any other result, run systemctl --user start ${UNIT_NAME} to start the relay again,`
    + (sessions.length ? ' start the named sessions with the same command,' : '')
    + ' then resolve the reported error before you run setup again.';
}

// A fresh device home is not a fresh OS-user startup context. Check before
// enrollment; the existing enable-time guard still protects against races.
export async function assertRelayStartupOwnership(options: RelayAutostartOptions & { version?: string }): Promise<void> {
  const platform = options.platform || process.platform;
  if (platform === 'win32' && !await readRegistration(options)) {
    await assertNoUnreceiptedWindowsTask(options.run || defaultRunner, taskName(options.home));
  }
  if (platform !== 'linux') return;
  if (options.version !== undefined && !VERSION.test(options.version)) throw new Error('Invalid startup runtime version.');
  if (await containerEntrypointAvailable(options)) {
    await assertContainerStartupOwnership(options, options.version);
    return;
  }
  const registration = await readRegistration(options);
  if (registration && registration.backend !== 'systemd-user') {
    throw new Error('autostart_conflict: startup ownership does not match this platform.');
  }
  const path = unitPath(options.userHome || homedir());
  let stat;
  try { stat = await lstat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      if (registration) throw new Error('autostart_conflict: the registered user startup entry is missing.');
      await assertWslHostPreflight(options);
      return;
    }
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 32_768
    || !registration || !await ownsStartupFile(options, registration, true)) {
    throw new Error('autostart_conflict: the user startup entry is not owned by this enrollment.');
  }
  if (options.version && registration.policy !== null && registration.version !== options.version
    && !await discardUnfinishedLinuxRegistration(options)) {
    throw new Error('relay_runtime_upgrade_required: upgrade the existing startup anchor before connecting another repository.');
  }
  await assertWslHostPreflight(options);
}

function windowsTaskGuard(registration: Registration, home: string) {
  return `$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent(); `
    + `$principalMatches = $false; try { `
    + `$definition = [xml](Export-ScheduledTask -TaskName ${psLiteral(registration.taskName || '')} `
    + `-TaskPath $task.TaskPath -ErrorAction Stop); `
    + `$principals = @($definition.Task.Principals.Principal); `
    + `$principalMatches = $principals.Count -eq 1 -and $principals[0].UserId -eq $identity.User.Value `
    + `} catch { $principalMatches = $false }; `
    + `$actions = @($task.Actions); ${windowsTaskAction(home)}`
    + `$headlessAction = $actions.Count -eq 1 -and $actions[0].Execute -ceq $headlessExecute `
    + `-and $actions[0].Arguments -ceq $headlessArguments; `
    + `$legacyAction = $actions.Count -eq 1 -and $actions[0].Execute -ceq ${psLiteral(LEGACY_WINDOWS_TASK_EXECUTE)} `
    + `-and $actions[0].Arguments -ceq ${psLiteral(legacyWindowsTaskArguments(home))}; `
    + `if ($null -eq $task -or -not ($headlessAction -or $legacyAction) `
    + `-or $actions[0].WorkingDirectory -cne ${psLiteral(registration.workspace)} `
    + `-or -not $principalMatches) `
    + `{ throw 'autostart_conflict' }; `;
}

function windowsTaskLookup(registration: Registration) {
  return `$task = Get-ScheduledTask -TaskName ${psLiteral(registration.taskName || '')} -ErrorAction SilentlyContinue; `;
}

/** C8 telemetry: true or false only when the owned startup state is read, otherwise undefined. Never throws. */
export async function relayAutostartTelemetry(options: RelayAutostartOptions): Promise<boolean | undefined> {
  try {
    const status = await relayAutostartStatus(options);
    return status.state === 'enabled' ? true : status.state === 'disabled' ? false : undefined;
  } catch {
    return undefined;
  }
}

export async function relayAutostartStatus(options: RelayAutostartOptions): Promise<RelayAutostartState> {
  let registration;
  try { registration = await readRegistration(options); }
  catch { return { state: 'unavailable', backend: null, reason: 'autostart_receipt_invalid' }; }
  if (!registration) return { state: 'disabled', backend: null };
  const platform = options.platform || process.platform;
  const run = options.run || defaultRunner;
  if (platform !== backendPlatform(registration.backend)) {
    return { state: 'unavailable', backend: registration.backend, version: registration.version, reason: 'platform_mismatch' };
  }
  if (!await ownsStartupFile(options, registration)) {
    return { state: 'unavailable', backend: registration.backend, version: registration.version,
      reason: 'autostart_conflict' };
  }
  try {
    if (registration.backend === 'container-entrypoint') return await containerStartupState(options, registration as ContainerRelayRegistration);
    if (registration.backend === 'launchd-user') {
      await macLoaded(options, registration);
      const disabled = (await run('/bin/launchctl', ['print-disabled', macDomain(options)])).stdout;
      // Whether the entry is disabled: false or true before, and the word enabled or disabled on newer macOS. Without an
      // entry, setup registers the service again, which writes it. Another word does not prove that the relay starts.
      const word = disabled.match(/"io\.dharma\.agent-fabric\.relay"\s*=>\s*(\S+)/)?.[1];
      return { state: word === 'false' || word === 'enabled' ? 'enabled' : 'disabled',
        backend: registration.backend, version: registration.version };
    }
    const result = registration.backend === 'systemd-user'
      ? await run('systemctl', ['--user', 'is-enabled', UNIT_NAME])
      : await run('powershell.exe', encodedPowerShell(
        windowsTaskLookup(registration)
        + `if ($null -eq $task) { 'disabled'; exit 0 }; `
        + `try { ${windowsTaskGuard(registration, options.home)} } catch { 'conflict'; exit 0 }; `
        + `if ($task.State -ne 'Disabled') { 'enabled' } else { 'disabled' }`,
      ));
    if (result.stdout.trim() === 'conflict') return { state: 'unavailable', backend: registration.backend,
      version: registration.version, reason: 'autostart_conflict' };
    if (registration.backend === 'systemd-user' && result.stdout.trim() === 'enabled') {
      const host = await wslRelayHostStatus(options);
      if (host) return {state: host.exists && host.enabled ? 'enabled' : 'unavailable',
        backend: registration.backend, version: registration.version, restartCoverage: 'wsl-host-logon',
        hostLifecycle: host.running ? 'running' : 'registered',
        ...(!host.exists || !host.enabled ? {reason: 'wsl_host_startup_unavailable'} : {})};
    }
    return { state: result.stdout.trim() === 'enabled' ? 'enabled' : 'disabled',
      backend: registration.backend, version: registration.version };
  } catch (error) {
    // is-enabled exits 1 for a disabled unit; transport failures are not disablement.
    const failure = error as { code?: unknown; stdout?: unknown; stderr?: unknown; killed?: unknown; signal?: unknown };
    if (registration.backend === 'systemd-user' && failure?.code === 1
      && typeof failure.stdout === 'string' && failure.stdout.trim() === 'disabled'
      && failure.stderr === '' && !failure.killed && !failure.signal) {
      return { state: 'disabled', backend: registration.backend, version: registration.version };
    }
    return { state: 'unavailable', backend: registration.backend, version: registration.version,
      reason: error instanceof Error && error.message.startsWith('autostart_conflict:') ? 'autostart_conflict'
        : error instanceof Error && error.message === 'wsl_host_startup_unavailable' ? 'wsl_host_startup_unavailable'
        : registration.backend === 'container-entrypoint' ? 'container_startup_unavailable'
        : registration.backend === 'systemd-user' ? 'systemd_user_unavailable'
        : registration.backend === 'launchd-user' ? 'launchd_user_unavailable' : 'task_scheduler_unavailable' };
  }
}

/** Read-only: the same manager call daemon-reload needs. Its output and error text are never kept. */
async function assertSystemdUserManager(run: Runner) {
  try { await run('systemctl', ['--user', 'show-environment']); }
  catch {
    throw new Error('systemd_user_unavailable: the systemd user manager did not answer; no startup entry was written.',
      {cause: new Error('setup_systemd_user_unavailable', {cause: new Error('setup_runtime_startup_unconfirmed')})});
  }
}

// One D-Bus server address without its optional guid, so the same server compares equal.
const busServer = (address: string | undefined) => address?.split(';')
  .map(entry => entry.split(',').filter(part => !part.startsWith('guid=')).join(',')).join(';') || undefined;

/** Setup preflight: the relay unit reads the device key on the bus its systemd user manager holds, which can be an
 * imported desktop or dbus-run-session bus, or none (the unit then uses /run/user/<uid>/bus). True when that bus
 * differs from the caller's and a secure-store round trip there fails (a locked keyring fails it). */
export async function systemdUserBusSecureStoreUnavailable(options: RelayAutostartOptions & {
  env?: NodeJS.ProcessEnv; probe?: (env: NodeJS.ProcessEnv) => Promise<boolean>;
}): Promise<boolean> {
  if ((options.platform || process.platform) !== 'linux' || await containerEntrypointAvailable(options)) return false;
  const uid = options.uid ?? process.getuid?.();
  if (uid === undefined) return false;
  let manager: Map<string, string>;
  try {
    const { stdout } = await (options.run || defaultRunner)('systemctl', ['--user', 'show-environment']);
    manager = new Map(stdout.split('\n').flatMap(line => {
      const split = line.indexOf('=');
      return split > 0 ? [[line.slice(0, split), line.slice(split + 1)] as [string, string]] : [];
    }));
  } catch { return false; } // No user manager: its own preflight reports that.
  // show-environment shell-quotes some values ('...', "..." or $'...'). A quoted value is not an address this check
  // can use, so it fails open rather than block a working machine.
  if (['DBUS_SESSION_BUS_ADDRESS', 'XDG_RUNTIME_DIR'].some(name => /^(?:'|"|\$')/.test(manager.get(name) ?? ''))) return false;
  const source = options.env ?? process.env;
  const bus = manager.get('DBUS_SESSION_BUS_ADDRESS') || `unix:path=/run/user/${uid}/bus`;
  // The caller's own preflight already probed this bus.
  if (busServer(source.DBUS_SESSION_BUS_ADDRESS) === busServer(bus)) return false;
  const probe = options.probe ?? (env => preflightCodexSetupSecureStore({env}));
  return !await probe({...source, XDG_RUNTIME_DIR: manager.get('XDG_RUNTIME_DIR') || `/run/user/${uid}`,
    DBUS_SESSION_BUS_ADDRESS: bus});
}

/** Setup preflight: true only where Linux setup will register with a systemd user manager that does not answer. */
export async function systemdUserManagerUnavailable(options: RelayAutostartOptions): Promise<boolean> {
  if ((options.platform || process.platform) !== 'linux' || await containerEntrypointAvailable(options)) return false;
  try { await assertSystemdUserManager(options.run || defaultRunner); return false; }
  catch { return true; }
}

// Releases before this check wrote the unit and receipt, then ran daemon-reload. Where no
// user manager answered, that failed before `systemctl --user enable`, so the owned unit was
// never linked and can never run, yet it blocks every later setup. Remove exactly those two
// files. An enabled unit is kept: its manager may answer in another session (su, sudo).
async function discardUnfinishedLinuxRegistration(options: RelayAutostartOptions): Promise<boolean> {
  const userHome = options.userHome || homedir();
  const wanted = join(userHome, '.config', 'systemd', 'user', 'default.target.wants', UNIT_NAME);
  if (await lstat(wanted).then(() => true, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT')) return false;
  try {
    await assertSystemdUserManager(options.run || defaultRunner);
    return false;
  } catch { /* No manager answers: the unit was never loaded. */ }
  await rm(unitPath(userHome), { force: true });
  await rm(registrationPath(options.home), { force: true });
  return true;
}

/** A resume has no setup-reference preflight, so it clears the same unfinished registration itself. It changes nothing
 * it cannot prove a failed setup left: the owned receipt and unit of another version, never enabled, no manager that
 * answers, and no relay ever run from this home. A paused or disabled registration has run one, so it is kept. */
export async function discardUnfinishedRelayStartup(options: RelayAutostartOptions & { version: string }): Promise<boolean> {
  if ((options.platform || process.platform) !== 'linux') return false;
  // An invalid receipt is kept; the startup check that follows reports it.
  const registration = await readRegistration(options).catch(() => null);
  if (registration?.backend !== 'systemd-user' || registration.policy === null || registration.version === options.version) return false;
  const stat = await lstat(unitPath(options.userHome || homedir())).catch(() => null);
  if (!stat?.isFile() || stat.isSymbolicLink() || stat.size > 32_768 || !await ownsStartupFile(options, registration, true)) return false;
  // Only a running relay writes these; releases up to 0.2.119 wrote just the second one.
  for (const record of ['repositories', 'last-successful-poll.json']) {
    if (await lstat(join(options.home, 'relay', record))
      .then(() => true, (error: NodeJS.ErrnoException) => error.code !== 'ENOENT')) return false;
  }
  return discardUnfinishedLinuxRegistration(options);
}

export async function enableRelayAutostart(options: RelayAutostartOptions & {
  workspace: string; launcher: string; policy: string | null; version: string;
  preserveStandardAnchor?: boolean;
  /** Existing Linux registration only; keep its controller paused during a signing-maintenance upgrade. */
  pauseForSigningMaintenance?: boolean;
}): Promise<RelayAutostartState> {
  const platform = options.platform || process.platform;
  if(options.pauseForSigningMaintenance&&(platform!=='linux'||options.preserveStandardAnchor)){
    throw new Error('relay_signing_maintenance_startup_scope_invalid');
  }
  if (platform !== 'linux' && platform !== 'win32' && platform !== 'darwin') {
    throw new Error(`Relay autostart is unsupported on ${platform}.`);
  }
  if (!VERSION.test(options.version)) throw new Error('Autostart version must be a bounded release version.');
  const userHome = options.userHome || homedir();
  const run = options.run || defaultRunner;
  const previous = await readRegistration(options);
  if(options.pauseForSigningMaintenance&&!previous)throw new Error('relay_signing_maintenance_startup_scope_invalid');
  const backend = platform === 'linux'
    ? await containerEntrypointAvailable(options) ? 'container-entrypoint' : 'systemd-user'
    : platform === 'darwin' ? 'launchd-user' : 'windows-task';
  if (previous && previous.backend !== backend) {
    throw new Error('Existing relay autostart belongs to a different operating system.');
  }
  const previousCodexHome = previous && recordedCodexHome(previous);
  if (options.restoreCodexHome !== undefined && (options.codexHome !== undefined || options.preserveStandardAnchor)) {
    throw new Error('relay_startup_provider_context_conflict');
  }
  if (previousCodexHome && options.codexHome !== undefined && options.codexHome !== previousCodexHome) {
    throw new Error('relay_startup_provider_context_conflict');
  }
  // Demo scopes share a standard service when one already owns this user's startup entry.
  const preserve = options.preserveStandardAnchor && previous?.policy !== null && Boolean(previous);
  if (preserve && previous!.version !== options.version) {
    throw new Error('relay_runtime_upgrade_required: upgrade the existing startup anchor before connecting another repository.');
  }
  const policy = preserve ? previous!.policy : options.policy ?? previous?.policy ?? null;
  const codexHome = backend === 'systemd-user' && policy !== null
    ? options.restoreCodexHome !== undefined ? options.restoreCodexHome === null ? undefined : codexProfilePath(options.restoreCodexHome)
      : options.codexHome === undefined ? previousCodexHome : codexProfilePath(options.codexHome) : undefined;
  if (preserve && options.workspace !== previous!.workspace && codexHome !== previousCodexHome) {
    throw new Error('relay_startup_provider_context_conflict');
  }
  const workspace = preserve || (options.policy === null && previous?.policy) ? previous!.workspace : options.workspace;
  const fields: RegistrationFields = {
    backend,
    launcher: safeLine(preserve ? previous!.launcher : options.launcher),
    workspace: safeLine(workspace), version: options.version,
    taskName: platform === 'win32' ? taskName(options.home) : null,
  };
  const registration: Registration = codexHome
    ? {...fields, schema: 'dharma.relay-autostart/v4', backend: 'systemd-user', policy: safeLine(policy!), codexHome}
    : {...fields, ...(policy === null ? {schema: 'dharma.relay-autostart/v2', mode: 'demo-only', policy: null}
      : {schema: backend === 'container-entrypoint' ? 'dharma.relay-autostart/v3' : 'dharma.relay-autostart/v1', policy: safeLine(policy)})};
  if (backend === 'container-entrypoint') {
    if (registration.schema !== 'dharma.relay-autostart/v3' || !isAbsolute(registration.launcher)
      || !isAbsolute(registration.workspace) || registration.policy !== join(registration.workspace, '.dharma', 'approved-policy.json')) {
      throw new Error('container_startup_unavailable: a canonical enrolled repository policy is required.');
    }
    if (previous && !await ownsStartupFile(options, previous)) throw new Error('autostart_conflict: container startup is not owned.');
    await writeContainerRegistration(options, registration as ContainerRelayRegistration);
    await containerStartupControl(options, registration as ContainerRelayRegistration, !options.pauseForSigningMaintenance);
    return containerStartupState(options, registration as ContainerRelayRegistration);
  }
  if (platform === 'win32' && !previous) await assertNoUnreceiptedWindowsTask(run, registration.taskName!);
  const destination = startupPath({ ...options, userHome }, backend);
  if (platform === 'darwin') {
    const stat = await lstat(destination).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (stat && (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o022) !== 0)) {
      throw new Error('autostart_conflict: LaunchAgent must be a private regular file.');
    }
    // Validate paths before touching an already loaded service.
    startupContents(options, registration);
  }
  const existingContents = await readFile(destination, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const ownedContents = previous && startupContents(options, previous);
  const ownedLegacyContents = previous && platform === 'linux' && previous.schema !== 'dharma.relay-autostart/v4'
    ? renderLinuxRelayUnit(previous.launcher, previous.policy, previous.workspace, options.home, true) : null;
  if (existingContents !== null && existingContents !== ownedContents && existingContents !== ownedLegacyContents) {
    throw new Error('autostart_conflict: the user startup entry is not owned by this enrollment.');
  }
  if (backend === 'systemd-user') await assertWslHostPreflight(options);
  let legacyWindowsAction = false;
  if (platform === 'win32' && previous) {
    const result = await run('powershell.exe', encodedPowerShell(windowsTaskLookup(previous)
      + `if ($null -ne $task) { ${windowsTaskGuard(previous, options.home)}if ($legacyAction) { 'legacy-action' } }`));
    legacyWindowsAction = result?.stdout?.trim() === 'legacy-action';
  }
  // A task with the earlier visible action is registered again even when the anchor is preserved.
  if (preserve && !legacyWindowsAction) {
    const status = await relayAutostartStatus(options);
    if (status.state === 'enabled' && codexHome === previousCodexHome) return status;
  }
  if (platform === 'darwin') {
    const loaded = await macLoaded(options, previous || registration);
    if (loaded && !previous) throw new Error('autostart_conflict: LaunchAgent exists without an ownership receipt.');
    if (loaded) await macUnload(options);
  }
  const contents = startupContents(options, registration);
  // A first Linux registration needs a systemd user manager that answers. WSL without
  // systemd, containers, su or sudo shells and private session buses have none, and
  // daemon-reload then fails after the unit is written. Ask first and write nothing.
  if (backend === 'systemd-user' && !previous) await assertSystemdUserManager(run);
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
  await mkdir(dirname(registrationPath(options.home)), { recursive: true, mode: 0o700 });
  await writeFile(destination, contents, { mode: 0o600 });
  await writeFile(registrationPath(options.home), `${JSON.stringify(registration, null, 2)}\n`, { mode: 0o600 });
  // A rollback restores the task action that the restored release owns, for the
  // Windows task and for the WSL host task.
  const legacyRollback = options.restoreCodexHome !== undefined && !windowsHeadlessTaskOwned(options.version);
  if (platform === 'linux') {
    await run('systemctl', ['--user', 'daemon-reload']);
    await run('systemctl', ['--user', options.pauseForSigningMaintenance?'disable':'enable', UNIT_NAME]);
    if(options.pauseForSigningMaintenance)await pauseWslRelayHost(options);
    else await enableWslRelayHost(options, legacyRollback);
  } else if (platform === 'darwin') {
    await run('/usr/bin/plutil', ['-lint', destination]);
    await run('/bin/launchctl', ['enable', `${macDomain(options)}/${MAC_LABEL}`]);
    await macLoad(options, destination);
  } else {
    const command = `$identity = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name; ${windowsTaskAction(options.home)}`
      + (legacyRollback
        ? `$action = New-ScheduledTaskAction -Execute ${psLiteral(LEGACY_WINDOWS_TASK_EXECUTE)} `
          + `-Argument ${psLiteral(legacyWindowsTaskArguments(options.home))} `
        : `$action = New-ScheduledTaskAction -Execute $headlessExecute -Argument $headlessArguments `)
      + `-WorkingDirectory ${psLiteral(registration.workspace)}; `
      + `$trigger = New-ScheduledTaskTrigger -AtLogOn -User $identity; `
      + `$principal = New-ScheduledTaskPrincipal -UserId $identity -LogonType Interactive -RunLevel Limited; `
      + `$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) `
      + `-RestartCount 10 -RestartInterval (New-TimeSpan -Minutes 1); `
      + `Register-ScheduledTask -TaskName ${psLiteral(registration.taskName!)} -Action $action `
      + `-Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null`;
    await run('powershell.exe', encodedPowerShell(command));
  }
  const status = await relayAutostartStatus(options);
  if (status.state !== (options.pauseForSigningMaintenance?'disabled':'enabled')) throw new Error(`Relay autostart registration was not verified (${status.state}).`);
  return status;
}

export async function disableRelayAutostart(options: RelayAutostartOptions): Promise<RelayAutostartState> {
  const registration = await readRegistration(options);
  if (!registration) return { state: 'disabled', backend: null };
  const platform = options.platform || process.platform;
  if (platform !== backendPlatform(registration.backend)) {
    throw new Error('autostart_conflict: startup registration belongs to a different operating system.');
  }
  if (!await ownsStartupFile(options, registration, true)) {
    throw new Error('autostart_conflict: the startup file no longer matches its ownership receipt.');
  }
  const run = options.run || defaultRunner;
  if (registration.backend === 'container-entrypoint') {
    await containerStartupControl(options, registration as ContainerRelayRegistration, false);
    await rm(join(options.home, 'relay', 'container-control.json'), { force: true });
  } else if (registration.backend === 'systemd-user') {
    await disableWslRelayHost(options);
    await run('systemctl', ['--user', 'disable', UNIT_NAME]);
    await rm(unitPath(options.userHome || homedir()), { force: true });
    await run('systemctl', ['--user', 'daemon-reload']);
  } else if (registration.backend === 'launchd-user') {
    if (await macLoaded(options, registration)) await macUnload(options);
    await run('/bin/launchctl', ['disable', `${macDomain(options)}/${MAC_LABEL}`]);
    await rm(macPath(options), { force: true });
  } else {
    if (registration.taskName !== taskName(options.home)) throw new Error('Relay autostart task identity is invalid.');
    await run('powershell.exe', encodedPowerShell(
      windowsTaskLookup(registration) + `if ($null -ne $task) { ${windowsTaskGuard(registration, options.home)} `
      + `Unregister-ScheduledTask -TaskName ${psLiteral(registration.taskName)} -Confirm:$false }`,
    ));
    await rm(scriptPath(options.home), { force: true });
  }
  await rm(registrationPath(options.home), { force: true });
  return { state: 'disabled', backend: registration.backend, version: registration.version };
}

export async function startRelayAutostart(options: RelayAutostartOptions) {
  const scope = currentBootstrapHostScope();
  const step = <T>(operation: () => Promise<T>) => scope ? scope.step(operation) : operation();
  const registration = await step(() => readRegistration(options));
  const status = await step(() => relayAutostartStatus(options));
  if (!registration || status.state !== 'enabled') {
    throw new Error(`autostart_conflict: an enabled owned startup entry is required (${status.reason ?? status.state}).`);
  }
  const run = options.run || defaultRunner;
  if (registration.backend === 'container-entrypoint') {
    await step(() => containerStartupControl(options, registration as ContainerRelayRegistration, true));
  } else if (registration.backend === 'systemd-user') {
    await step(() => run('systemctl', ['--user', 'start', UNIT_NAME]));
    await step(() => startWslRelayHost(options));
  } else if (registration.backend === 'launchd-user') {
    if (!await step(() => macLoaded(options, registration))) {
      await step(() => macLoad(options, macPath(options)));
    }
    await step(() => run('/bin/launchctl', ['kickstart', `${macDomain(options)}/${MAC_LABEL}`]));
  } else {
    await step(() => run('powershell.exe', encodedPowerShell(windowsTaskLookup(registration)
      + windowsTaskGuard(registration, options.home)
      + `Start-ScheduledTask -TaskName ${psLiteral(registration.taskName || '')}`)));
  }
  return { state: 'start_requested' as const, backend: registration.backend, version: registration.version };
}

export async function inspectOwnedRelayAutostart(options: RelayAutostartOptions, inspection: { allowLegacy?: boolean } = {}) {
  const registration = await readRegistration(options);
  if (!registration || !await ownsStartupFile(options, registration, inspection.allowLegacy === true)) {
    throw new Error('autostart_conflict: a verified owned startup entry is required.');
  }
  const platform = options.platform || process.platform;
  if (platform !== backendPlatform(registration.backend)) {
    throw new Error('autostart_conflict: startup registration belongs to another operating system.');
  }
  if (registration.backend === 'windows-task') {
    await (options.run || defaultRunner)('powershell.exe', encodedPowerShell(
      windowsTaskLookup(registration) + windowsTaskGuard(registration, options.home)));
  }
  if (registration.backend === 'launchd-user') await macLoaded(options, registration);
  return registration;
}

export async function assertRelayAutostartPaused(options:RelayAutostartOptions){
  const registration=await inspectOwnedRelayAutostart(options);
  if(registration.backend==='container-entrypoint'){
    // Only a valid paused control awaiting its new matching heartbeat is polled.
    // Identity, permission, malformed metadata and other failures stop immediately.
    for(let attempt=0;attempt<50;attempt++){
      if(await containerStartupPaused(options,registration as ContainerRelayRegistration))return;
      if(attempt<49)await new Promise(resolve=>setTimeout(resolve,100));
    }
    throw Error('relay_startup_pause_unconfirmed');
  }
  if(registration.backend!=='systemd-user'||(await relayAutostartStatus(options)).state!=='disabled'){
    throw Error('relay_startup_pause_unconfirmed');
  }
  const run=options.run||defaultRunner;
  let active:string;
  try{active=(await run('systemctl',['--user','is-active',UNIT_NAME])).stdout.trim();}
  catch(error){const e=error as {code?:unknown;stdout?:unknown};
    if(e.code!==3||typeof e.stdout!=='string'||e.stdout.trim()!=='inactive')throw error;
    active='inactive';}
  if(active!=='inactive')throw Error('relay_startup_pause_unconfirmed');
  await assertWslRelayHostPaused(options);
}

export async function stopRelayAutostart(options: RelayAutostartOptions) {
  const registration = await inspectOwnedRelayAutostart(options);
  const run = options.run || defaultRunner;
  if (registration.backend === 'container-entrypoint') {
    await containerStartupControl(options, registration as ContainerRelayRegistration, false);
  } else if (registration.backend === 'systemd-user') {
    await run('systemctl', ['--user', 'stop', UNIT_NAME]);
  } else if (registration.backend === 'launchd-user') {
    if (await macLoaded(options, registration)) await macUnload(options);
  } else {
    await run('powershell.exe', encodedPowerShell(windowsTaskLookup(registration)
      + windowsTaskGuard(registration, options.home)
      + `Stop-ScheduledTask -TaskName ${psLiteral(registration.taskName || '')}`));
  }
  return { state: 'stop_requested' as const, backend: registration.backend, version: registration.version };
}

/** For an update that the running supervisor hosts. The startup entry does not hold the version, so only the receipt
 * changes; registering the entry again would make the service manager end the updater. */
export async function recordRelayAutostartVersion(options: RelayAutostartOptions, version: string): Promise<void> {
  if (!VERSION.test(version)) throw new Error('Autostart version must be a bounded release version.');
  const registration = await readRegistration(options);
  if (registration?.backend === 'container-entrypoint') throw new Error('relay_update_container_managed');
  if (!registration || !await ownsStartupFile(options, registration)) {
    throw new Error('autostart_conflict: a verified owned startup entry is required.');
  }
  const path = registrationPath(options.home), temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, `${JSON.stringify({ ...registration, version }, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

/** The command the registered startup entry runs, for a supervisor that hosts it. */
export function relayStartupCommand(registration: Pick<Registration, 'backend' | 'launcher' | 'policy' | 'workspace'>,
  home: string, env: NodeJS.ProcessEnv = process.env): { file: string; args: string[]; cwd: string } {
  if (registration.backend === 'container-entrypoint') throw new Error('relay_update_container_managed');
  if (registration.policy === null) throw new Error('relay_update_policy_required');
  if (registration.backend === 'windows-task') {
    const root = env.SystemRoot || env.SYSTEMROOT || '';
    return { file: win32.join(win32.isAbsolute(root) ? root : 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      args: ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-File', win32.join(home, 'relay', 'autostart.ps1')],
      cwd: registration.workspace };
  }
  return { file: registration.launcher, args: ['relay', 'supervise', '--policy', registration.policy], cwd: registration.workspace };
}
