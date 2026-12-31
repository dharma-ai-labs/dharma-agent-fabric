import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, readFile, readlink, realpath, rename, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';
import { dirname, join, posix, win32 } from 'node:path';
import { promisify } from 'node:util';

type Launchers = { shell: string; windows: string };
const VERSION = /^(?=.{1,64}$)\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/;
// providerDirectory lists the bin directories of the set-up providers, the first one first on PATH.
type LauncherRuntime = {platform: NodeJS.Platform; nodeDirectory: string; npmCliPath?: string;
  providerDirectory?: string | readonly string[]};
// Executable names of the local provider adapters. A launcher prepends the bin directories of the ones set up.
const PROVIDER_COMMANDS = ['codex', 'claude', 'agy', 'hermes'] as const;
export type ProviderCommand = typeof PROVIDER_COMMANDS[number];
const OWN_DIRECTORY = 'export DHARMA_LAUNCH_DIRECTORY="$PWD"\ncd /\n';
const WINDOWS_OWN_DIRECTORY = 'set "NoDefaultCurrentDirectoryInExePath=1"\r\nset "DHARMA_LAUNCH_DIRECTORY=%CD%"\r\n'
  + 'cd /d "%SystemRoot%" || exit /b 1\r\n';
const quotedPath = (path: string) => `'${path.replace(/'/g, "'\\''")}'`;
// When the check names an entry others can write, setup's error names it and the chmod that fixes it, as `dharma
// status` does (GA clean-host finding, CLI 0.2.231).
const unsafeProviderOnPath = (provider: ProviderCommand, error?: unknown) => `relay_startup_${provider}_path_invalid: the first ${provider} on PATH `
  + 'belongs to another user or is not protected.'
  + (error instanceof UnsafeProviderEntry && error.writable
    ? ` Other users can write to ${error.path}. Run chmod go-w ${quotedPath(error.path)}, then set up again.` : '')
  + ` Put your own ${provider} first on PATH, or remove the other one from PATH.`
  + ` If you set up another provider, pass --provider <${PROVIDER_COMMANDS.join('|')}>.`;

/**
 * The resolved provider bin directories, once each, in the order of the PATH they were resolved from. A symlinked
 * entry's real directory takes that entry's place, so each provider stays first on PATH where setup found it (CLI
 * 0.2.224 review round 2). One no PATH entry reaches, kept from the launcher being replaced, follows in the given order.
 */
export async function providerDirectoriesInPathOrder(directories: readonly (string | undefined)[],
  searchPath: string | undefined): Promise<string[]> {
  const order = (searchPath ?? '').split(':');
  const unique = [...new Set(directories.filter((directory): directory is string => directory !== undefined))];
  let real: (string | undefined)[] | undefined;
  const rank = new Map<string, number>();
  for (const directory of unique) {
    let index = order.indexOf(directory);
    if (index < 0) {
      real ??= await Promise.all(order.map(entry => posix.isAbsolute(entry) ? realpath(entry).catch(() => undefined) : undefined));
      index = real.indexOf(directory);
    }
    rank.set(directory, index < 0 ? order.length : index);
  }
  return unique.sort((left, right) => rank.get(left)! - rank.get(right)!);
}

function providerDirectoryPath(value: string) {
  if (!value || value.length > 4096 || !posix.isAbsolute(value) || value === '/'
    || posix.resolve(value) !== value || /[\x00-\x1f\x7f:]/.test(value)) {
    throw new Error('relay_startup_provider_path_invalid');
  }
  return value;
}

export function stableRepositoryLauncherContents(version: string,
  runtime?: LauncherRuntime): Launchers {
  if (!VERSION.test(version)) throw new Error('Managed launcher version is invalid.');
  // Preserve journal/rollback bytes; newly extracted packages must not inherit group-writable modes.
  const [major, minor, patch] = version.split('-')[0]!.split('.').map(Number);
  const since = (release: number) => major! > 0 || minor! > 2 || minor === 2 && patch! >= release;
  const privatePackageFiles = since(206);
  // Start npm from a fixed directory; the CLI returns to the recorded one (launchDirectory.ts).
  const ownDirectory = since(267);
  const windowsLocal = 'setlocal DisableDelayedExpansion\r\n';
  let shellEnvironment = '', windowsEnvironment = ownDirectory ? windowsLocal : '';
  if (runtime) {
    const directory = runtime.nodeDirectory;
    if (!directory || directory.length > 4096 || /[\r\n\0]/.test(directory)
      || !(runtime.platform === 'win32' ? win32 : posix).isAbsolute(directory)) {
      throw new Error('Managed launcher runtime directory is invalid.');
    }
    if (runtime.platform === 'win32') {
      if (directory.includes('"')) throw new Error('Managed launcher runtime directory is invalid.');
      windowsEnvironment = `${windowsLocal}set "PATH=${directory.replace(/%/g, '%%')};%PATH%"\r\n`;
    } else shellEnvironment = `export PATH='${directory.replace(/'/g, "'\\''")}':"$PATH"\n`;
  }
  const invocation = `npm exec --yes -- @dharma-ai-labs/agent-fabric@${version}`;
  const npmArguments = `exec --yes ${privatePackageFiles ? '--umask=077 ' : ''}-- @dharma-ai-labs/agent-fabric@${version}`;
  let shellInvocation = `npm ${npmArguments}`;
  if (runtime?.npmCliPath !== undefined) {
    const entry = runtime.npmCliPath;
    if (runtime.platform !== 'linux' || !posix.isAbsolute(entry) || posix.basename(entry) !== 'npm-cli.js'
      || entry.length > 4096 || /[\r\n\0]/.test(entry)) {
      throw new Error('Managed launcher npm path is invalid.');
    }
    const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
    shellInvocation = `${quote(posix.join(runtime.nodeDirectory, 'node'))} ${quote(entry)} ${npmArguments}`;
  }
  if (runtime?.providerDirectory !== undefined) {
    const directories = typeof runtime.providerDirectory === 'string' ? [runtime.providerDirectory] : [...runtime.providerDirectory];
    if (runtime.platform !== 'linux' || !directories.length || new Set(directories).size !== directories.length) {
      throw new Error('relay_startup_provider_path_invalid');
    }
    // Preserve only the qualified provider bin directories, not the login environment. Each line prepends, so the
    // last one written is first on PATH.
    for (const directory of directories.reverse().map(providerDirectoryPath)) {
      shellEnvironment += `export PATH='${directory.replace(/'/g, "'\\''")}':"$PATH"\n`;
    }
  }
  if (ownDirectory) {
    shellEnvironment += OWN_DIRECTORY;
    windowsEnvironment += WINDOWS_OWN_DIRECTORY;
  }
  return { shell: `#!/bin/sh\n${shellEnvironment}${privatePackageFiles ? 'umask 077\n' : ''}exec ${shellInvocation} "$@"\n`,
    windows: `@echo off\r\n${windowsEnvironment}${invocation} %*\r\n` };
}

function recordedRuntime(version: string, launchers: Launchers, platform: NodeJS.Platform) {
  try {
    if (typeof launchers.shell !== 'string' || typeof launchers.windows !== 'string'
      || launchers.shell.length > 16384 || launchers.windows.length > 16384) return undefined;
    // Normalize only for parsing. Exact regeneration below still requires every protection clause.
    let shell = launchers.shell.replace(`\n${OWN_DIRECTORY}umask 077\nexec `, '\nexec ').replace('\numask 077\nexec ', '\nexec ')
      .replace(' exec --yes --umask=077 -- ', ' exec --yes -- ');
    const providerPrefix = platform === 'linux'
      ? shell.match(/^#!\/bin\/sh\nexport PATH='([^\n]*)':"\$PATH"\n((?:export PATH='[^\n]*':"\$PATH"\n)+)/) : undefined;
    const providerDirectories = providerPrefix ? [...providerPrefix[2]!.matchAll(/export PATH='([^\n]*)':"\$PATH"\n/g)]
      .map(line => providerDirectoryPath(line[1]!.replace(/'\\''/g, "'"))).reverse() : undefined;
    const providerDirectory = providerDirectories?.length === 1 ? providerDirectories[0] : providerDirectories;
    if (providerPrefix) shell = `#!/bin/sh\nexport PATH='${providerPrefix[1]}':"$PATH"\n` + shell.slice(providerPrefix[0].length);
    const captured = platform === 'win32'
      ? launchers.windows.match(/^@echo off\r\nsetlocal DisableDelayedExpansion\r\nset "PATH=([^\r\n]*);%PATH%"\r\n/)?.[1]
      : shell.match(/^#!\/bin\/sh\nexport PATH='([^\n]*)':"\$PATH"\n/)?.[1];
    if (!captured) return undefined;
    const directory = platform === 'win32' ? captured.replace(/%%/g, '%') : captured.replace(/'\\''/g, "'");
    let npmCliPath: string | undefined;
    if (platform === 'linux') {
      const quote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;
      const prefix = `#!/bin/sh\nexport PATH=${quote(directory)}:"$PATH"\nexec ${quote(posix.join(directory, 'node'))} `;
      const suffix = ` exec --yes -- @dharma-ai-labs/agent-fabric@${version} "$@"\n`;
      if (shell.startsWith(prefix) && shell.endsWith(suffix)) {
        const token = shell.slice(prefix.length, -suffix.length);
        if (!token.startsWith("'") || !token.endsWith("'")) return undefined;
        npmCliPath = token.slice(1, -1).replace(/'\\''/g, "'");
      }
    }
    const runtime = {platform, nodeDirectory: directory, ...(npmCliPath === undefined ? {} : {npmCliPath}),
      ...(providerDirectory === undefined ? {} : {providerDirectory})};
    const expected = stableRepositoryLauncherContents(version, runtime);
    return expected.shell === launchers.shell && expected.windows === launchers.windows ? runtime : undefined;
  } catch { return undefined; }
}

export function recordedRepositoryNodeDirectory(version: string, launchers: Launchers, platform: NodeJS.Platform) {
  return recordedRuntime(version, launchers, platform)?.nodeDirectory;
}

async function protectedNpmCli(path: string, platform: NodeJS.Platform) {
  if (!(platform === 'win32' ? win32 : posix).isAbsolute(path)) throw Error();
  const entry = await realpath(path);
  const packageRoot = dirname(dirname(entry));
  if (!(platform === 'win32' ? win32 : posix).isAbsolute(entry)
    || !entry.endsWith(`${platform === 'win32' ? '\\' : '/'}bin${platform === 'win32' ? '\\' : '/'}npm-cli.js`)) throw Error();
  for (const directory of [packageRoot, dirname(entry)]) {
    const stat = await lstat(directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || await realpath(directory) !== directory
      || platform !== 'win32' && (![0, process.getuid!()].includes(stat.uid) || (stat.mode & 0o022))) throw Error();
  }
  const manifestPath = join(packageRoot, 'package.json');
  const manifestStat = await lstat(manifestPath);
  const entryStat = await lstat(entry);
  if (manifestStat.size > 64 * 1024 || entryStat.size > 1024 * 1024) throw Error();
  await protectedBinaryHash(entry, platform);
  const manifestHash = await protectedBinaryHash(manifestPath, platform);
  const manifestBytes = await readFile(manifestPath);
  if (createHash('sha256').update(manifestBytes).digest('hex') !== manifestHash) throw Error();
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  if (manifest.name !== 'npm' || manifest.bin?.npm !== 'bin/npm-cli.js') throw Error();
  return entry;
}

export async function resolveRepositoryNpmCli(options: {npmExecPath?: string; searchPath?: string; platform?: NodeJS.Platform} = {}) {
  const platform = options.platform ?? process.platform;
  const selected = options.npmExecPath ?? process.env.npm_execpath;
  try {
    // Invalid explicit context is not permission to search for another executable.
    if (selected !== undefined) return await protectedNpmCli(selected, platform);
    for (const directory of (options.searchPath ?? process.env.PATH ?? '').split(platform === 'win32' ? ';' : ':')) {
      if (!directory || !(platform === 'win32' ? win32 : posix).isAbsolute(directory)) continue;
      const candidate = join(directory, 'npm');
      try {await lstat(candidate);} catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue;
        throw error;
      }
      return await protectedNpmCli(candidate, platform);
    }
  } catch { throw new Error('relay_startup_npm_unavailable'); }
  throw new Error('relay_startup_npm_unavailable');
}

/**
 * The account databases that say whether a group of this user is private to them. Tests pass copies, and a stand-in
 * for the NSS group lookup, which returns the `getent group` line for a group id, if any. With copies and no stand-in,
 * the copies are the whole database: NSS is not asked.
 */
export type AccountFiles = {group?: string; passwd?: string;
  groupLookup?: (gid: number) => Promise<string | undefined>};

// The NSS group entry for `gid`, as `getent group` prints it, run without a shell. Undefined when there is none.
async function nssGroupEntry(gid: number) {
  try {
    const {stdout} = await promisify(execFile)('getent', ['group', String(gid)], {timeout: 5000, maxBuffer: 64 * 1024, windowsHide: true});
    return stdout.split('\n')[0] || undefined;
  } catch {return undefined;}
}

/** The group ids whose write bit grants no one but this user anything. */
type PrivateGroups = ReadonlySet<number>;

/**
 * This user's groups that are private to them, so their write bit grants no one else anything. The primary group
 * counts when it is named after the user, with no other member and no other user's primary group: stock Ubuntu login
 * sessions use umask 0002 with such groups, so a provider installed under ~ has 0775 directories (PR #424 F3). A
 * supplementary group counts when /etc/group lists this user as its only member and no /etc/passwd entry has it as
 * primary group, as the devcontainers node feature's nvm group, which owns a g+rws /usr/local/share/nvm (PR #424 C1).
 * NSS user private groups, as sssd's auto_private_groups and FreeIPA make them, are not in /etc/group: a primary group
 * missing there whose id is the user's id is looked up through NSS and held to the same rule (PR #424 R424-2).
 */
async function ownPrivateGroups(accounts: AccountFiles = {}): Promise<PrivateGroups> {
  const found = new Set<number>();
  try {
    const primary = process.getgid!(), user = userInfo().username;
    const entries = async (path: string) => (await readFile(path, 'utf8')).split('\n').filter(Boolean).map(line => line.split(':'));
    const groupEntries = await entries(accounts.group ?? '/etc/group');
    const passwdEntries = await entries(accounts.passwd ?? '/etc/passwd');
    for (const gid of new Set([primary, ...process.getgroups!()])) {
      let groups = groupEntries.filter(fields => fields[2] === String(gid));
      if (!groups.length && gid === primary && gid === process.getuid!()) {
        const lookup = accounts.groupLookup ?? (accounts.group === undefined ? nssGroupEntry : undefined);
        const fields = (await lookup?.(gid))?.split(':');
        if (fields && fields.length >= 4 && fields[2] === String(gid)) groups = [fields];
      }
      const members = (groups[0]?.[3] ?? '').split(',').filter(Boolean);
      const sharers = passwdEntries.filter(fields => fields[3] === String(gid) && (gid !== primary || fields[0] !== user));
      // A supplementary group must list this user, and only them: with no member listed, this user is in it by other
      // means, such as NSS or --group-add, and who else is in it is unknown (PR #424 N2).
      if (groups.length === 1 && (gid !== primary ? members.length > 0 : groups[0]![0] === user)
        && members.every(member => member === user) && !sharers.length) found.add(gid);
    }
  } catch {}
  return found;
}

// A path that ends at a name missing from a directory no other user can write: no one else can create it, so it stays
// missing as execvp sees it (CLI 0.2.224 review N1b).
class AbsentEntry extends Error {}

// A provider directory whose sibling node is not the launcher's Node: it stays off the launcher (CLI 0.2.224 review R6-1).
class ForeignSiblingNode extends Error {}

// Names the entry a provider check refused, so `dharma status` can say which one and how to fix it.
class UnsafeProviderEntry extends Error {
  constructor(readonly path: string, readonly writable: boolean, readonly group?: number) {
    super('unsafe_provider_entry');
  }
}

// Whether `path` has no POSIX access ACL, as GNU ls marks one with '+' after the mode, run without a shell. With an ACL
// the group bits of the mode are the ACL mask, which also bounds named users and groups, so a group write bit may let
// another user write. False when that cannot be told (CLI 0.2.224 review A1).
async function withoutAccessAcl(path: string) {
  for (const ls of ['/usr/bin/ls', '/bin/ls']) {
    try {
      const {stdout} = await promisify(execFile)(ls, ['-ld', '--', path], {timeout: 5000, maxBuffer: 64 * 1024, env: {LC_ALL: 'C'}, windowsHide: true});
      return /^[-d][r-][w-][xsS-][r-][w-][xsS-][r-][w-][xtT-]\.? /.test(stdout);
    } catch {}
  }
  return false;
}

async function protectedEntry(path: string, stat: {uid: number; gid: number; mode: number}, privateGroups: PrivateGroups,
  exempt = false) {
  if (![0, process.getuid!()].includes(stat.uid)) throw new UnsafeProviderEntry(path, false);
  if (!exempt && (stat.mode & 0o002)) throw new UnsafeProviderEntry(path, true);
  // Name the group, so `dharma status` can say when a group counts as private (PR #424 R424-2). The group write bit of
  // an entry with an ACL is its mask, so only an entry with no ACL is exempt; otherwise 0.2.223's rule applies (A1).
  if (!exempt && (stat.mode & 0o020) && (!privateGroups.has(stat.gid) || !await withoutAccessAcl(path))) {
    throw new UnsafeProviderEntry(path, true, stat.gid);
  }
}

async function protectParents(path: string, privateGroups: PrivateGroups) {
  for (let current = path; ; current = dirname(current)) {
    const parent = await lstat(current);
    // Root-owned sticky temporary roots cannot replace this user's child directories.
    const stickyRoot = current !== path && parent.uid === 0 && (parent.mode & 0o1000) !== 0;
    if (!parent.isDirectory() || parent.isSymbolicLink()) throw new UnsafeProviderEntry(current, false);
    await protectedEntry(current, parent, privateGroups, stickyRoot);
    if (dirname(current) === current) break;
  }
}

// Resolves an absolute path as realpath does, one component at a time. Every link followed and every directory passed
// on the way, through link targets too, is owned by this user or root, and every such directory is closed to others
// (a root-owned sticky directory above the end excepted), so no other user can repoint the path after the check. A
// link's own mode is not checked: Linux ignores it. Protected links, such as a linked bin directory or fnm's per-shell
// directory in the user's own state directory, pass; a link in a directory others can write does not (CLI 0.2.224 R2b).
// With `file`, the path may end in a regular file, such as a provider executable, whose own checks follow (F1). A name
// missing on the way throws AbsentEntry when its directory is closed to others, with no sticky exemption, and names
// that directory as unsafe when it is not (N1b).
async function protectedPathResolution(path: string, privateGroups: PrivateGroups, file = false) {
  providerDirectoryPath(path);
  const pending = path.split('/').filter(Boolean);
  let resolved = '/', links = 0;
  const protectedDirectory = async (directory: string, end: boolean) => {
    const stat = await lstat(directory);
    if (!stat.isDirectory()) throw new UnsafeProviderEntry(directory, false);
    await protectedEntry(directory, stat, privateGroups, !end && stat.uid === 0 && (stat.mode & 0o1000) !== 0);
  };
  await protectedDirectory(resolved, !pending.length);
  while (pending.length) {
    const name = pending.shift()!;
    if (name === '.') continue;
    if (name === '..') {resolved = posix.dirname(resolved); continue;}
    const next = posix.join(resolved, name);
    let stat;
    try {stat = await lstat(next);} catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      await protectedEntry(resolved, await lstat(resolved), privateGroups);
      throw new AbsentEntry();
    }
    if (stat.isSymbolicLink()) {
      await protectedEntry(next, stat, privateGroups, true);
      if (++links > 40) throw Error();
      const target = await readlink(next);
      if (target.startsWith('/')) resolved = '/';
      pending.unshift(...target.split('/').filter(Boolean));
      continue;
    }
    if (file && !pending.length && stat.isFile()) return next;
    await protectedDirectory(next, !pending.length);
    resolved = next;
  }
  return resolved;
}

// The provider bin directory and the executable it resolves to are owned by this user or root, and neither they
// nor their parents can be written by anyone else; the user's own private group is not anyone else. A codex PATH
// entry must be its own real path, as in 0.2.223. Another provider's entry may be a symlink, as fnm's per-shell bin
// directory is: its real directory is checked and is the one the launcher records (CLI 0.2.224 review R2). The relay
// and the launcher run the provider by name, so the kernel follows the executable's own link chain again at launch:
// every link and directory on it is checked as well (F1).
async function protectedProviderExecutable(directory: string, provider: ProviderCommand, privateGroups: PrivateGroups) {
  providerDirectoryPath(directory);
  const real = await realpath(directory);
  if (real !== directory && (provider === 'codex' || providerDirectoryPath(real) !== real)) throw Error();
  await protectParents(real, privateGroups);
  const executable = await protectedPathResolution(join(real, provider), privateGroups, true);
  await protectParents(dirname(executable), privateGroups);
  return {directory: real, executable};
}

async function protectedExecutableFile(executable: string, privateGroups: PrivateGroups) {
  const stat = await lstat(executable);
  if (!stat.isFile()) throw new UnsafeProviderEntry(executable, false);
  await protectedEntry(executable, stat, privateGroups);
}

// The node beside a provider is the env-node a node-script provider, and npm's CLI child, run with: the launcher and
// the relay put the provider directory before the recorded Node directory on PATH. When there is one, its own link
// chain and file are checked as the provider executable's are, for every provider (CLI 0.2.224 review N1). Beside a
// provider other than codex, a node that execvp skips, a link to a name missing from directories closed to others or
// a protected file without an exec bit, counts as absent, as before 0.2.224; codex keeps the 0.2.223 rule and refuses
// it (N1b).
async function protectedSiblingNode(directory: string, provider: ProviderCommand, privateGroups: PrivateGroups) {
  try {await lstat(join(directory, 'node'));} catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
  let selected: string;
  try {selected = await protectedPathResolution(join(directory, 'node'), privateGroups, true);} catch (error) {
    if (provider !== 'codex' && error instanceof AbsentEntry) return undefined;
    throw error;
  }
  await protectParents(dirname(selected), privateGroups);
  await protectedExecutableFile(selected, privateGroups);
  if (!((await lstat(selected)).mode & 0o111)) {
    if (provider !== 'codex') return undefined;
    throw Error();
  }
  return selected;
}

async function protectedProviderDirectory(path: string, provider: ProviderCommand, nodePath: string,
  privateGroups: PrivateGroups) {
  const {directory, executable} = await protectedProviderExecutable(path, provider, privateGroups);
  if (provider === 'codex') await protectedBinaryHash(executable, 'linux', privateGroups);
  // A native Claude binary can exceed the hashing bound; its ownership and mode are what protect it.
  else await protectedExecutableFile(executable, privateGroups);
  if (!((await lstat(executable)).mode & 0o111)) throw Error();
  const selectedNode = await protectedSiblingNode(directory, provider, privateGroups);
  // The launcher puts every provider directory before the recorded Node directory, and npm exec starts the CLI
  // through env-node, so a node beside any provider must be the launcher's own Node: provider priority must not replace
  // its runtime, as in 0.2.223 for codex. Beside claude, agy or hermes, another node, such as an older nvm version's or
  // /usr/bin's behind an nvm Node, leaves the directory off the launcher; the relay guard still runs that provider
  // (CLI 0.2.224 review R6-1). fnm's or nvm's bin directory holding the setup Node passes (R2).
  if (selectedNode !== undefined && await protectedBinaryHash(selectedNode, 'linux').catch(() => undefined)
    !== await protectedBinaryHash(nodePath, 'linux')) {
    throw provider === 'codex' ? Error() : new ForeignSiblingNode();
  }
  return directory;
}

export async function resolveRepositoryProviderDirectory(options: {provider?: ProviderCommand; searchPath?: string;
  platform?: NodeJS.Platform; accounts?: AccountFiles} = {}) {
  if ((options.platform ?? process.platform) !== 'linux') return undefined;
  const provider = options.provider ?? 'codex';
  const privateGroups = await ownPrivateGroups(options.accounts);
  return firstProviderOnPath(provider, options.searchPath,
    directory => protectedProviderDirectory(directory, provider, process.execPath, privateGroups).catch(error => {
      if (error instanceof ForeignSiblingNode) return undefined;
      throw error;
    }));
}

// An absolute PATH entry in its normal form: a trailing '/', a doubled '/' or a '.' part, which the shell resolves the
// same way, are dropped, so 'dir/', '//dir' and '/./dir' are checked, and recorded, as '/dir' (CLI 0.2.224 review
// R424-1). A '..' part stays, since the kernel resolves it after links, and the checks refuse it as a relative entry.
function normalPathEntry(entry: string) {
  if (!entry.startsWith('/')) return entry;
  return `/${entry.split('/').filter(part => part && part !== '.').join('/')}`;
}

// execvp moves past an entry that holds no such provider (ENOENT), that this user cannot search (EACCES) or that is not
// a directory (ENOTDIR). Every provider but codex skips those entries as execvp does; codex keeps the 0.2.223 rule and
// skips only a missing one (CLI 0.2.224 review R5-1).
function skippedPathEntry(provider: ProviderCommand, error: unknown) {
  const code = (error as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || (provider !== 'codex' && (code === 'EACCES' || code === 'ENOTDIR'));
}

async function firstProviderOnPath<T>(provider: ProviderCommand, searchPath: string | undefined,
  check: (directory: string) => Promise<T>): Promise<T | undefined> {
  for (const entry of (searchPath ?? process.env.PATH ?? '').split(':')) {
    if (!entry) continue;
    const directory = normalPathEntry(entry);
    // Probed as execvp finds it, at '<entry>/<provider>' resolved by the kernel: path.join drops a '..' part as text,
    // and so missed a provider reached through a link (CLI 0.2.224 review S1).
    try {await lstat(`${directory}/${provider}`);} catch (error) {
      if (skippedPathEntry(provider, error)) continue;
      throw new Error(unsafeProviderOnPath(provider));
    }
    // Do not skip an unsafe first match and silently select a different executable.
    try {return await check(directory);} catch (error) {throw new Error(unsafeProviderOnPath(provider, error));}
  }
  return undefined;
}

/**
 * Whether the first `provider` on PATH fails setup's ownership and mode rules, as on a shared host where it belongs
 * to another user. Setup refuses such a provider; the relay, which writes no launcher, must not run it either. Only
 * the launcher's own Node and hashing checks are left out. Linux only, as setup's check.
 */
export async function providerFirstOnPathUnsafe(provider: ProviderCommand,
  options: {searchPath?: string; platform?: NodeJS.Platform; accounts?: AccountFiles} = {}): Promise<boolean> {
  if ((options.platform ?? process.platform) !== 'linux') return false;
  const privateGroups = await ownPrivateGroups(options.accounts);
  return firstProviderOnPath(provider, options.searchPath, directory => relayProviderExecutable(directory, provider, privateGroups))
    .then(() => false, () => true);
}

async function relayProviderExecutable(directory: string, provider: ProviderCommand, privateGroups: PrivateGroups) {
  // The relay runs the provider through this entry, so no other user may be able to repoint it after the check
  // (CLI 0.2.224 review round 2). The launcher writes each set-up provider's real directory first on the relay PATH.
  await protectedPathResolution(directory, privateGroups);
  const {directory: real, executable} = await protectedProviderExecutable(directory, provider, privateGroups);
  await protectedExecutableFile(executable, privateGroups);
  if (!((await lstat(executable)).mode & 0o111)) throw Error();
  await protectedSiblingNode(real, provider, privateGroups);
}

/**
 * For `dharma status`: the PATH entry that makes the first `provider` unsafe under providerFirstOnPathUnsafe's rules,
 * and the command that fixes it. Null when that provider is safe or absent. Linux only, as the check.
 */
export async function providerUnsafePathDiagnosis(provider: ProviderCommand,
  options: {searchPath?: string; platform?: NodeJS.Platform; accounts?: AccountFiles} = {}): Promise<{path: string; remedy: string} | null> {
  if ((options.platform ?? process.platform) !== 'linux') return null;
  const privateGroups = await ownPrivateGroups(options.accounts);
  for (const entry of (options.searchPath ?? process.env.PATH ?? '').split(':')) {
    if (!entry) continue;
    const directory = normalPathEntry(entry);
    try {
      try {await lstat(`${directory}/${provider}`);} catch (error) {
        if (skippedPathEntry(provider, error)) continue;
        throw error;
      }
      await relayProviderExecutable(directory, provider, privateGroups);
      return null;
    } catch (error) {
      const entry = error instanceof UnsafeProviderEntry ? error : null;
      const path = entry?.path ?? directory;
      return {path, remedy: entry?.writable
        ? `Other users can write to ${path}. Run chmod go-w ${quotedPath(path)}, or put your own ${provider} first on PATH.`
          + (entry.group === undefined ? '' : ` Its group ${entry.group} counts as private to you only when /etc/group`
            + ' lists you as its only member or, for your primary group with your user id as its id, when'
            + ` getent group ${entry.group} names it after you with no other member (sssd, FreeIPA).`)
        : `${path} belongs to another user or is not a protected ${provider}. Put your own ${provider} first on PATH, or remove ${directory} from PATH.`};
    }
  }
  return null;
}

// A recorded launcher names only the directories, each written as its real path. Verify each for one of the set-up
// providers; when none is known, accept a directory once any provider command in it passes. Returns that command.
async function protectedRecordedProviderDirectory(directory: string, providers: ProviderCommand | readonly ProviderCommand[] | undefined,
  nodePath: string, privateGroups: PrivateGroups): Promise<ProviderCommand> {
  for (const command of providers === undefined ? PROVIDER_COMMANDS : typeof providers === 'string' ? [providers] : providers) {
    try {if (await protectedProviderDirectory(directory, command, nodePath, privateGroups) === directory) return command;} catch {}
  }
  throw Error();
}

const SET_UP_PROVIDERS = 'dharma.repository-launcher-providers/v1';
// This device's record of the provider directories it wrote on a workspace's launcher, in its own state directory.
const setUpProvidersPath = (home: string, workspace: string) => join(home, 'relay', 'launcher-providers',
  `${createHash('sha256').update(workspace).digest('hex').slice(0, 32)}.json`);

/** Records the provider directories setup or relay upgrade wrote on the workspace's launcher. Linux only. */
export async function recordSetUpProviderDirectories(options: {home: string; workspace: string;
  providerDirectory: readonly string[]; platform?: NodeJS.Platform}) {
  if ((options.platform ?? process.platform) !== 'linux') return;
  const path = setUpProvidersPath(options.home, options.workspace);
  await mkdir(dirname(path), {recursive: true, mode: 0o700});
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify({schema: SET_UP_PROVIDERS, workspace: options.workspace,
    providerDirectory: [...options.providerDirectory]})}
`, {mode: 0o600, flag: 'wx'});
  await rename(temporary, path);
}

/**
 * The provider directories this device recorded for the workspace's launcher that still pass setup's check today,
 * each with the provider command it passes for. Setup and relay upgrade keep them, so an agent whose shared package is
 * still pending stays on the relay PATH (CLI 0.2.224 review R1). They come from this user's own state, never from the
 * launcher in the working tree, which anyone who writes to the repository can commit, and none whose real path is
 * inside the workspace is kept (K1). With no record yet for the workspace, as on a 0.2.223 device, the codex first on
 * the setup or upgrade `searchPath` is kept when it passes the check, as 0.2.223 always carried it, and left off when it
 * is absent or unsafe (K1 regression). Linux only.
 */
export async function protectedSetUpProviderDirectories(options: {home: string; workspace: string; searchPath?: string;
  platform?: NodeJS.Platform}): Promise<{provider: ProviderCommand; directory: string}[]> {
  if ((options.platform ?? process.platform) !== 'linux') return [];
  const workspaces = [options.workspace, await realpath(options.workspace).catch(() => options.workspace)];
  const inside = (path: string) => workspaces.some(workspace => path === workspace || path.startsWith(`${workspace}/`));
  let record: {schema?: unknown; workspace?: unknown; providerDirectory?: unknown};
  try {
    const path = setUpProvidersPath(options.home, options.workspace), stat = await lstat(path);
    if (!stat.isFile() || stat.uid !== process.getuid!() || (stat.mode & 0o077) || stat.size > 65536) return [];
    record = JSON.parse(await readFile(path, 'utf8')) ?? {};
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return [];
    const directory = await resolveRepositoryProviderDirectory({provider: 'codex', searchPath: options.searchPath})
      .catch(() => undefined);
    return directory === undefined || inside(directory) || inside(await realpath(directory).catch(() => directory)) ? []
      : [{provider: 'codex', directory}];
  }
  if (record.schema !== SET_UP_PROVIDERS || record.workspace !== options.workspace
    || !Array.isArray(record.providerDirectory) || record.providerDirectory.length > 16) return [];
  const kept: {provider: ProviderCommand; directory: string}[] = [];
  const privateGroups = await ownPrivateGroups();
  for (const directory of record.providerDirectory) {
    try {
      if (typeof directory !== 'string' || inside(providerDirectoryPath(directory)) || inside(await realpath(directory))) continue;
      kept.push({provider: await protectedRecordedProviderDirectory(directory, undefined, process.execPath, privateGroups), directory});
    } catch {}
  }
  return kept;
}

// With `privateGroups`, as for the codex executable, the file is held to its directories' rule: a group write bit of
// this user's own private group, with no ACL, grants no one else anything. npm i -g under umask 0002 leaves codex.js
// 0775 (GA clean-host finding, CLI 0.2.231). Without it, as for the Node binary, any group write bit is refused.
async function protectedBinaryHash(path: string, platform: NodeJS.Platform, privateGroups?: PrivateGroups) {
  if (await realpath(path) !== path) throw new Error('noncanonical_node_binary');
  const file = await open(path, constants.O_RDONLY | (platform === 'win32' ? 0 : constants.O_NOFOLLOW));
  try {
    const before = await file.stat();
    if (!before.isFile() || before.size < 1 || before.size > 256 * 1024 * 1024) throw new Error('unprotected_node_binary');
    if (platform !== 'win32' && privateGroups) await protectedEntry(path, before, privateGroups);
    else if (platform !== 'win32' && (![0, process.getuid!()].includes(before.uid) || (before.mode & 0o022))) {
      throw new Error('unprotected_node_binary');
    }
    const digest = createHash('sha256');
    for await (const chunk of file.createReadStream({ autoClose: false })) digest.update(chunk);
    const after = await file.stat();
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size
      || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs || await realpath(path) !== path) {
      throw new Error('node_binary_changed');
    }
    return digest.digest('hex');
  } finally { await file.close(); }
}

type VerifiedRuntime = {platform: NodeJS.Platform; nodePath: string; npmCliPath?: string;
  provider?: ProviderCommand | readonly ProviderCommand[]};

export async function verifyRecordedRepositoryLaunchers(version: string, launchers: Launchers,
  runtime: VerifiedRuntime = { platform: process.platform, nodePath: process.execPath }): Promise<boolean> {
  return verifyRecordedRuntime(version, launchers, runtime, 'active');
}

// Recovery compares stored bytes but never executes the recorded replacement launcher.
export async function verifyRollbackRepositoryLaunchers(version: string, launchers: Launchers,
  provider?: ProviderCommand | readonly ProviderCommand[]): Promise<boolean> {
  return verifyRecordedRuntime(version, launchers, {platform: process.platform, nodePath: process.execPath,
    ...(provider === undefined ? {} : {provider})}, 'recorded');
}

async function verifyRecordedRuntime(version: string, launchers: Launchers,
  runtime: VerifiedRuntime, npmContext: 'active' | 'recorded'): Promise<boolean> {
  const recorded = recordedRuntime(version, launchers, runtime.platform);
  if (!recorded) return false;
  const directory = recorded.nodeDirectory;
  // A changed npm cache path is not a new trust root: require the already running Node bytes.
  const node = join(directory, runtime.platform === 'win32' ? 'node.exe' : 'node');
  try {
    const privateGroups = runtime.platform === 'linux' ? await ownPrivateGroups() : new Set<number>();
    for (const providerDirectory of [recorded.providerDirectory ?? []].flat()) {
      await protectedRecordedProviderDirectory(providerDirectory, runtime.provider, runtime.nodePath, privateGroups);
    }
    if (recorded.npmCliPath !== undefined) {
      const activeNpm = npmContext === 'recorded' ? await protectedNpmCli(recorded.npmCliPath, runtime.platform)
        : await resolveRepositoryNpmCli({npmExecPath: runtime.npmCliPath, platform: runtime.platform});
      if (activeNpm !== recorded.npmCliPath) return false;
    }
    if (directory === dirname(runtime.nodePath)) {
      await protectedBinaryHash(node, runtime.platform);
      return true;
    }
    const binaryName = runtime.platform === 'win32' ? 'node.exe' : 'node';
    // The old cache directory may supply Node, but must not shadow npm or another PATH executable.
    const entries = await readdir(directory);
    if (entries.length !== 1 || entries[0] !== binaryName) return false;
    const matched = await protectedBinaryHash(node, runtime.platform) === await protectedBinaryHash(runtime.nodePath, runtime.platform);
    const after = await readdir(directory);
    return matched && after.length === 1 && after[0] === binaryName;
  } catch { return false; }
}
