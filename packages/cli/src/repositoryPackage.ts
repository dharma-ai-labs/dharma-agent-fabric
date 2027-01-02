import { createHash, randomUUID } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { link as nativeLink, lstat as nativeLstat, mkdir as nativeMkdir, open, opendir, realpath as nativeRealpath,
  rename as nativeRename, rmdir as nativeRmdir, unlink as nativeUnlink } from 'node:fs/promises';
import { isAbsolute, posix, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {types} from 'node:util';
import {currentBootstrapHostScope, type BootstrapHostScope} from './bootstrapHostScope.js';
import { canonicalize, validateContract } from '@dharma-ai-labs/agent-fabric-contracts';
import { redactValue, type RedactionStats } from '@dharma-ai-labs/agent-fabric-evidence-reduction';
import { readRepositoryKnowledgeSource, validateRepositoryKnowledgeCatalog, validateRepositoryKnowledgeRetention,
  REPOSITORY_KNOWLEDGE_CATALOG_PATH, REPOSITORY_KNOWLEDGE_RELEASE_MANIFEST_PATH,
  type RepositoryKnowledgeRetentionReference } from './repositoryKnowledge.js';
import { repositorySourcePathAllowed, repositorySourcePathSafe, validateRepositorySourceAuthorization,
  type RepositorySourceAuthorization } from './repositorySourceAuthorization.js';

export const REPOSITORY_SKILL_ROOTS = ['.agents/skills', '.claude/skills', '.codex/skills', 'skills'] as const;
const GENERATED_ROOT = '.agents/skills/dharma-agent-fabric';
const DEFAULT_LIMITS = { maximumEntries: 4096, maximumFiles: 512, maximumFileBytes: 262_144,
  maximumTotalBytes: 4_194_304, maximumDepth: 12, maximumDependencies: 256,
  maximumScannedSourceEntries: 65_536 };
export type RepositoryPackageLimits = typeof DEFAULT_LIMITS;
export interface RepositoryPackageObservation {
  skillPath: string;
  skillHash: string;
  sourcePath: string;
  sourceHash: string;
}
export interface RepositoryPackageFile {
  path: string;
  managedPath?: string;
  sha256: string;
  sizeBytes: number;
  role: 'skill' | 'dependency' | 'approved_output' | 'repository_content' | 'knowledge';
}
export interface RepositoryPackageManifest {
  schema: 'dharma.repository-package/v1' | 'dharma.repository-package/v2' | 'dharma.repository-package/v3';
  sourceAuthorization?: RepositorySourceAuthorization;
  sourceFingerprint?: string;
  organizationId: string;
  workspaceId: string;
  snapshotId: string;
  snapshotHash: string;
  authority: 'local_inventory_not_signed';
  roots: string[];
  files: RepositoryPackageFile[];
  skills: Array<{ path: string; managedPath?: string; providerRoot: string; entryPath: string; contentHash: string;
    availability: 'available' | 'partial' | 'unavailable'; filePaths: string[];
    observation: { state: 'not_observed' | 'reported_observed'; authority: 'caller_supplied_not_runtime_verified';
      references: RepositoryPackageObservation[] } }>;
  exclusions: Array<{ path: string; reason: string }>;
  knowledge?: { repositoryAgentId: string; knowledgeBaseId: string; catalogPath: string;
    catalogHash: string; authority: 'locally_initialized_unsigned'; atlasAssociation: 'local_scope_only' }
    | { repositoryAgentId: string; knowledgeBaseId: string; catalogPath: string; catalogHash: string;
      authority: 'unverified_prior_release_reference'; atlasAssociation: 'requires_verified_release';
      priorRelease: RepositoryKnowledgeRetentionReference };
}
export interface RepositoryPackageSnapshot {
  schema: 'dharma.repository-package-snapshot/v1';
  capturedAt: string;
  manifest: RepositoryPackageManifest;
  blobs: Array<{ sha256: string; contentBase64: string }>;
}
export interface RepositoryPackageInventoryInput {
  workspace: string;
  organizationId: string;
  workspaceId: string;
  repositoryAgentId?: string | null;
  repositoryBindingId?: string | null;
  sourceAuthorization?: unknown;
  approvedOutputs?: string[];
  observations?: RepositoryPackageObservation[];
  limits?: Partial<RepositoryPackageLimits>;
  now?: Date;
  retainedKnowledge?: { catalogBytes: Buffer; manifestBytes: Buffer } | null;
}

function digest(value: string | Buffer) { return `sha256:${createHash('sha256').update(value).digest('hex')}`; }
function compare(a: string, b: string) { return a < b ? -1 : a > b ? 1 : 0; }
function errorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || types.isProxy(error)) return undefined;
  const field = Object.getOwnPropertyDescriptor(error, 'code');
  return field && Object.hasOwn(field, 'value') && typeof field.value === 'string' ? field.value : undefined;
}
function missing(error: unknown) { return ['ENOENT', 'ENOTDIR'].includes(errorCode(error) || ''); }
async function packageEffect<T>(scope: BootstrapHostScope | undefined, operation: () => Promise<T>): Promise<T> {
  if (!scope) return operation();
  try {return await scope.step(operation);}
  catch (error) {
    if (error && typeof error === 'object' && cleanupFailures.has(error)) throw error;
    await scope.assert();
    const code = errorCode(error);
    throw Object.assign(new Error('repository_package_storage_unavailable'),
      ['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM', 'EEXIST', 'ENOTEMPTY', 'ESRCH'].includes(code || '') ? {code} : {});
  }
}
function admitted<F extends (...args: any[]) => Promise<any>>(operation: F): F {
  return ((...args: Parameters<F>) => packageEffect(currentBootstrapHostScope(), () => operation(...args))) as F;
}
const lstat = admitted(nativeLstat), realpath = admitted(nativeRealpath), mkdir = admitted(nativeMkdir),
  link = admitted(nativeLink), rename = admitted(nativeRename), rmdir = admitted(nativeRmdir), unlink = admitted(nativeUnlink);
const cleanupFailures = new WeakSet<object>();
function cleanupFailure() {
  const failure = new Error('repository_package_cleanup_unconfirmed'); cleanupFailures.add(failure); return failure;
}
async function closeReadHandle(handle: {close(): Promise<void>} | undefined, scope: BootstrapHostScope | undefined) {
  try {await handle?.close();}
  catch (error) {
    if (!scope) throw error;
    throw cleanupFailure();
  }
}
async function* directoryEntries(source: string) {
  const scope = currentBootstrapHostScope();
  let directory: Awaited<ReturnType<typeof opendir>> | undefined;
  try {
    await packageEffect(scope, async () => {directory = await opendir(source);});
    for (;;) {
      const entry = await packageEffect(scope, () => directory!.read());
      if (!entry) break;
      yield entry;
    }
  } finally {await closeReadHandle(directory, scope);}
}
function snapshotPackageInput<T extends object>(input: T, scope: BootstrapHostScope | undefined, keys: readonly string[]): T {
  if (!scope) return input;
  let nodes = 0, bytes = 0;
  const invalid = () => new Error('repository_package_input_invalid');
  const clone = (value: unknown, depth: number): any => {
    if (++nodes > 65_536 || depth > 16) throw invalid();
    if (value === null || value === undefined || typeof value === 'boolean') return value;
    if (typeof value === 'number') {if (!Number.isFinite(value)) throw invalid(); return value;}
    if (typeof value === 'string') {bytes += Buffer.byteLength(value); if (bytes > 16_777_216) throw invalid(); return value;}
    if (typeof value !== 'object' || types.isProxy(value)) throw invalid();
    if (types.isDate(value)) {
      const time = Date.prototype.getTime.call(value); if (!Number.isFinite(time)) throw invalid(); return new Date(time);
    }
    if (Buffer.isBuffer(value)) {
      const length = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), 'byteLength')!.get!.call(value);
      bytes += length; if (bytes > 16_777_216) throw invalid();
      const copy = Buffer.alloc(length); Uint8Array.prototype.set.call(copy, value); return copy;
    }
    const array = Array.isArray(value), prototype = Object.getPrototypeOf(value);
    if (!array && prototype !== null && (types.isProxy(prototype) || Object.getPrototypeOf(prototype) !== null)) throw invalid();
    const fields = Object.getOwnPropertyDescriptors(value), result: any = array ? [] : Object.create(null);
    if (Object.getOwnPropertySymbols(value).length || array && (fields.length!.value > 8192
      || Object.keys(fields).length !== fields.length!.value + 1)) throw invalid();
    for (const [key, field] of Object.entries(fields)) {
      if (array && key === 'length') continue;
      if (!Object.hasOwn(field, 'value') || array && !/^(?:0|[1-9][0-9]*)$/.test(key)) throw invalid();
      Object.defineProperty(result, key, {value: clone(field.value, depth + 1), enumerable: true});
    }
    return Object.freeze(result);
  };
  if (!input || typeof input !== 'object' || types.isProxy(input)) throw invalid();
  const result: Record<string, unknown> = {};
  for (const key of keys) {
    const field = Object.getOwnPropertyDescriptor(input, key);
    if (!field) continue;
    if (!Object.hasOwn(field, 'value')) throw invalid();
    result[key] = clone(field.value, 0);
  }
  return Object.freeze(result) as T;
}
function pathKey(value: string) {
  if (!value || value.includes('\\') || isAbsolute(value) || /^[A-Za-z]:/.test(value)) throw new Error('Invalid repository package path.');
  const parts = value.split('/');
  if (parts.some(part => !part || part === '.' || part === '..' || !/^[A-Za-z0-9._ -]{1,160}$/.test(part))) {
    throw new Error('Invalid repository package path.');
  }
  if (value.length > 500) throw new Error('Repository package path limit exceeded.');
  if (safeContent(Buffer.from(value))) throw new Error('Unsafe repository package path.');
  return value;
}
function generated(path: string) {
  return REPOSITORY_SKILL_ROOTS.some(root => {
    const child = path === root ? '' : path.startsWith(`${root}/`) ? path.slice(root.length + 1).split('/')[0] ?? '' : '';
    return child === 'dharma-agent-fabric' || child === '.dharma-managed'
      || child.startsWith('.dharma-activation-');
  });
}
/** Marks a lesson in a provider's skill folder. Not the package's marker: the package path takes every folder with that one. */
export const LESSON_MARKER = '.dharma-agent-fabric-lesson.json';
/** A lesson that the local relay shows in a skill folder, beside the package, is not the repository's own skill. */
async function shownLesson(workspace: string, path: string) {
  if (!/(?:^|\/)skills\/[^/]+$/.test(path)) return false;
  // A copy under another name is the user's own skill.
  try { return (JSON.parse((await readStable(workspace, `${path}/${LESSON_MARKER}`, 4_096)).toString('utf8')) as { skillId?: unknown })
    .skillId === posix.basename(path); }
  catch { return false; }
}
function prohibited(path: string) {
  return generated(path) || path.split('/').some(part => /^(?:\.env.*|\.netrc|\.npmrc|\.pypirc|\.git|\.gitnexus|\.context|\.dharma|node_modules|\.ssh|\.aws|\.gnupg|id_rsa|id_ed25519)$/i.test(part)
    || /(?:^|[._ -])(?:secrets?|credentials?|passwords?|private[-_ ]?keys?|keystore)(?:[._ -]|$)/i.test(part)
    || /\.(?:pem|key|p12|pfx|jks|kdbx)$/i.test(part));
}
function safeContent(bytes: Buffer) {
  const text = bytes.toString('utf8');
  if (!Buffer.from(text).equals(bytes) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(text)) return 'binary_content';
  const stats: RedactionStats = { classes: new Set(), redactedValues: 0, excludedPaths: 0,
    inputBytes: bytes.length, outputBytes: bytes.length };
  let value: unknown = text;
  try { value = JSON.parse(text); } catch { /* Non-JSON companions are scanned as text. */ }
  redactValue(value, stats);
  // Evidence's local-path heuristic also matches ordinary relative links. Keep
  // its secret classes, and check absolute paths at an actual path boundary.
  if ([...stats.classes].some(name => name !== 'local_path') || /-----BEGIN (?:[A-Z ]*PRIVATE KEY|OPENSSH PRIVATE KEY)-----/.test(text)
    || /\b(?:[A-Za-z0-9_]*(?:password|passwd|secret|api_key|access_token|refresh_token|credential)[A-Za-z0-9_]*|token)["']?\s*[:=]\s*["']?[^\s"',;]+/i.test(text)) return 'secret_content';
  // Inspect decoded strings, including object keys. JSON serialization escapes
  // quotation marks and backslashes; those bytes are not themselves UNC paths.
  const pending: unknown[] = [value];
  while (pending.length) {
    const item = pending.pop();
    if (typeof item === 'string') {
      if (/(?:^|[\s"'(=])(?:\/(?:home|Users|root|mnt)\/|[A-Za-z]:[\\/]|\\\\)/m.test(item)) return 'local_path_content';
    } else if (Array.isArray(item)) {
      for (const child of item) pending.push(child);
    } else if (item && typeof item === 'object') {
      for (const [key, child] of Object.entries(item)) pending.push(key, child);
    }
  }
  return null;
}

// Reject every symlink component, not just links escaping the repository.
async function checkedPath(workspace: string, path: string) {
  pathKey(path);
  const root = await realpath(workspace);
  let current = root;
  for (const part of path.split('/')) {
    current = resolve(current, part);
    const metadata = await lstat(current);
    if (metadata.isSymbolicLink()) throw new Error('Repository package symlink is excluded.');
  }
  const resolved = await realpath(current);
  const route = relative(root, resolved);
  if (route === '..' || route.startsWith(`..${process.platform === 'win32' ? '\\' : '/'}`) || isAbsolute(route)) {
    throw new Error('Repository package path escapes its workspace.');
  }
  return current;
}
async function readStable(workspace: string, path: string, maximumBytes: number) {
  const scope = currentBootstrapHostScope();
  const source = await checkedPath(workspace, path);
  if (!(await lstat(source)).isFile()) throw new Error('Repository package requires regular files.');
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    await packageEffect(scope, async () => {handle = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));});
    const before = await packageEffect(scope, () => handle!.stat());
    if (!before.isFile()) throw new Error('Repository package requires regular files.');
    if (before.size > maximumBytes) throw new Error('Repository package file byte limit exceeded.');
    const buffer = Buffer.alloc(before.size + 1);
    let size = 0;
    while (size < buffer.length) {
      const result = await packageEffect(scope, () => handle!.read(buffer, size, buffer.length - size, size));
      if (!result.bytesRead) break;
      size += result.bytesRead;
    }
    const after = await packageEffect(scope, () => handle!.stat());
    const current = await lstat(await checkedPath(workspace, path));
    if (size !== before.size || before.size !== after.size || before.mtimeMs !== after.mtimeMs
      || before.ctimeMs !== after.ctimeMs || current.ino !== before.ino || current.dev !== before.dev
      || current.size !== after.size || current.mtimeMs !== after.mtimeMs) throw new Error('Repository package source changed during snapshot.');
    return buffer.subarray(0, size);
  } finally {await closeReadHandle(handle, scope);}
}
function dependencies(text: string) {
  const paths = new Set<string>();
  for (const match of text.matchAll(/\]\(([^\s)]+)(?:\s+[^)]*)?\)|`((?:\.\.?\/|references\/|scripts\/|assets\/)[^`\s]+)`/g)) {
    const value = (match[1] || match[2] || '').split('#')[0]!.split('?')[0]!;
    if (value && !/^[a-z][a-z0-9+.-]*:/i.test(value) && !value.startsWith('#')) paths.add(value);
  }
  return [...paths].sort(compare);
}

function sourceContentType(path: string) {
  return /\.(?:md|txt|rst|json|jsonl|csv|yaml|yml|toml|py|ts|tsx|js|jsx|mjs|cjs|sh|sql|go|rs|java|c|cpp|h|r)$/i.test(path)
    || /^(?:README|LICENSE|Makefile|Dockerfile)$/i.test(posix.basename(path));
}

export async function inventoryRepositoryPackage(input: RepositoryPackageInventoryInput): Promise<RepositoryPackageSnapshot> {
  const scope = currentBootstrapHostScope();
  input = snapshotPackageInput(input, scope, ['workspace', 'organizationId', 'workspaceId', 'repositoryAgentId', 'repositoryBindingId',
    'sourceAuthorization', 'approvedOutputs', 'observations', 'limits', 'now', 'retainedKnowledge']);
  if (scope) await scope.assert();
  if (![input.organizationId, input.workspaceId].every(value => /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/.test(value))) {
    throw new Error('Repository package requires bounded organization and workspace identities.');
  }
  const authorization = input.sourceAuthorization === undefined ? undefined
    : validateRepositorySourceAuthorization(input.sourceAuthorization, input, input.now || new Date());
  let retained: { catalogBytes: Buffer; manifestBytes: Buffer } | undefined;
  if (input.retainedKnowledge) {
    if (!authorization || !input.repositoryAgentId) throw new Error('Retained repository knowledge requires governed scope.');
    const { catalogBytes, manifestBytes } = input.retainedKnowledge;
    if (![catalogBytes, manifestBytes].every(value => Buffer.isBuffer(value) && value.length > 0 && value.length <= 262144)) {
      throw new Error('Retained repository knowledge byte limit exceeded.');
    }
    retained = { catalogBytes: Buffer.from(catalogBytes), manifestBytes: Buffer.from(manifestBytes) };
  }
  const workspace = await realpath(input.workspace);
  const limits = { ...DEFAULT_LIMITS, ...input.limits };
  for (const key of Object.keys(DEFAULT_LIMITS) as Array<keyof RepositoryPackageLimits>) {
    if (!Number.isSafeInteger(limits[key]) || limits[key] < 1 || limits[key] > DEFAULT_LIMITS[key]) throw new Error('Invalid repository package limit.');
  }
  if (authorization) {
    limits.maximumFileBytes = Math.min(limits.maximumFileBytes, authorization.policy.maximumFileBytes);
    limits.maximumTotalBytes = Math.min(limits.maximumTotalBytes, authorization.policy.maximumSnapshotBytes);
  }
  const exclusions = new Map<string, string>();
  const affectedPaths = new Set<string>();
  const diskFiles = new Set<string>();
  const skillRoots = new Map<string, string>();
  let entries = 0;
  function exclude(path: string, reason: string) {
    affectedPaths.add(path);
    const key = (() => { try { return pathKey(path); } catch { return `excluded-${digest(path).slice(7)}`; } })();
    exclusions.set(key, reason);
  }
  async function walk(path: string, depth: number, providerRoot: string) {
    if (generated(path)) return;
    if (++entries > limits.maximumEntries || depth > limits.maximumDepth) throw new Error('Repository package traversal limit exceeded.');
    try { pathKey(path); } catch { exclude(path, 'unsupported_path'); return; }
    if (prohibited(path)) { exclude(path, 'excluded_path'); return; }
    try {
      const source = await checkedPath(workspace, path);
      const metadata = await lstat(source);
      if (metadata.isDirectory()) {
        if (await shownLesson(workspace, path)) return;
        const names: string[] = [];
        for await (const entry of directoryEntries(source)) {
          const child = `${path}/${entry.name}`;
          if (generated(child)) continue;
          if (prohibited(child)) { exclude(child, 'excluded_path'); continue; }
          names.push(entry.name);
          if (names.length + entries > limits.maximumEntries) throw new Error('Repository package directory entry limit exceeded.');
        }
        for (const name of names.sort(compare)) await walk(`${path}/${name}`, depth + 1, providerRoot);
      } else if (metadata.isFile()) {
        diskFiles.add(path);
        if (posix.basename(path) === 'SKILL.md') skillRoots.set(posix.dirname(path), providerRoot);
      } else exclude(path, 'not_regular_file');
    } catch (error) {
      if (scope) await scope.assert();
      if (missing(error)) return;
      if (String(error).includes('symlink')) { exclude(path, 'symlink'); return; }
      if (String(error).includes('limit')) throw error;
      if (['EACCES', 'EPERM'].includes(errorCode(error) || '')) { exclude(path, 'unavailable'); return; }
      throw error;
    }
  }
  for (const root of REPOSITORY_SKILL_ROOTS) await walk(root, 0, root);
  const approved = new Set((input.approvedOutputs || []).map(pathKey));
  if (approved.size > limits.maximumFiles || [...approved].some(prohibited)) throw new Error('Approved repository outputs exceed scope or limit.');
  if (authorization && [...approved].some(path => !repositorySourcePathAllowed(authorization, path, 'approved_outputs'))) {
    throw new Error('Approved repository outputs exceed source authorization scope.');
  }
  async function governedSources() {
    const scoped = new Map<string, RepositoryPackageFile['role']>();
    const witnesses = new Map<string, string>();
    const countedFiles = new Set<string>();
    let scanned = 0;
    async function capture(path: string, depth: number, role: 'repository_content' | 'approved_output', broadRoot = false): Promise<boolean> {
      if (path !== '.' && (!repositorySourcePathSafe(path) || broadRoot && path === 'output')) {
        exclude(path, 'excluded_path'); return false;
      }
      if (depth > limits.maximumDepth) throw new Error('Repository source traversal limit exceeded.');
      let source: string;
      try { source = path === '.' ? workspace : await checkedPath(workspace, path); }
      catch (error) {
        if (scope) await scope.assert();
        if (missing(error)) { witnesses.set(path, 'missing'); return false; }
        if (String(error).includes('symlink')) { exclude(path, 'symlink'); witnesses.set(path, 'symlink'); return false; }
        throw error;
      }
      const metadata = await lstat(source);
      if (metadata.isDirectory()) {
        if (await shownLesson(workspace, path)) return false;
        const names: string[] = [];
        for await (const entry of directoryEntries(source)) {
          if (++scanned > limits.maximumScannedSourceEntries) throw new Error('Repository source scan limit exceeded.');
          const child = path === '.' ? entry.name : `${path}/${entry.name}`;
          if (broadRoot && child === 'output') continue;
          if (!repositorySourcePathSafe(child)) {
            if (child.split('/').some(part => ['.codex-pr-worktrees', '.worktrees', '.gitnexus', '.context', '.dharma'].includes(part.toLowerCase()))) continue;
            exclude(child, 'excluded_path'); continue;
          }
          if (entry.isFile() && !sourceContentType(child)) {
            if (role === 'repository_content') exclude(child, 'unsupported_content_type');
            continue;
          }
          names.push(entry.name);
        }
        names.sort(compare);
        const children: string[] = [];
        for (const name of names) {
          const child = path === '.' ? name : `${path}/${name}`;
          if (await capture(child, depth + 1, role, broadRoot)) children.push(child);
        }
        if (children.length) witnesses.set(path, canonicalize({ ino: metadata.ino, dev: metadata.dev, children }));
        return children.length > 0;
      } else if (metadata.isFile()) {
        if (!sourceContentType(path)) {
          exclude(path, 'unsupported_content_type'); return false;
        }
        countedFiles.add(path);
        if (countedFiles.size > limits.maximumEntries) throw new Error('Repository source document limit exceeded.');
        witnesses.set(path, canonicalize({ ino: metadata.ino, dev: metadata.dev, size: metadata.size,
          mtime: metadata.mtimeMs, ctime: metadata.ctimeMs }));
        if (role === 'approved_output' || !scoped.has(path)) scoped.set(path, role);
        return true;
      } else { exclude(path, 'not_regular_file'); witnesses.set(path, 'not_regular_file'); return true; }
    }
    for (const path of authorization!.policy.approvedRepositoryPaths) await capture(path, 0, 'repository_content', path === '.');
    for (const path of authorization!.policy.approvedOutputFolders) await capture(path, 0, 'approved_output');
    return { scoped, witnesses: [...witnesses].sort(([a], [b]) => compare(a, b)) };
  }
  const governed = authorization ? await governedSources() : undefined;
  const files = new Map<string, RepositoryPackageFile>();
  const blobs = new Map<string, string>();
  const texts = new Map<string, string>();
  const edges = new Map<string, Set<string>>();
  const queue = new Map<string, RepositoryPackageFile['role']>();
  for (const path of [...diskFiles].sort(compare)) {
    if ([...skillRoots.keys()].some(root => path.startsWith(`${root}/`))) queue.set(path, 'skill');
  }
  for (const path of [...approved].sort(compare)) queue.set(path, queue.get(path) || 'approved_output');
  // A file that skills share inside a skills folder belongs to the package, also when the repository scan found it.
  const linkedRole = (path: string): RepositoryPackageFile['role'] => {
    const scoped = governed?.scoped.get(path);
    if (approved.has(path)) return 'approved_output';
    return scoped && !(scoped === 'repository_content' && repositorySourcePathAllowed(authorization!, path, 'repository_skills'))
      ? scoped : 'dependency';
  };
  // Skills and the files they link to come first, so that a link decides the role of a shared file.
  const remaining = [...(governed?.scoped || [])].sort(([a], [b]) => compare(a, b));
  const visited = new Set<string>();
  let totalBytes = 0;
  let dependencyCount = 0;
  while (queue.size || remaining.length) {
    const [path, role] = queue.entries().next().value ?? remaining.shift()!;
    queue.delete(path);
    if (visited.has(path)) continue;
    visited.add(path);
    if (visited.size > limits.maximumFiles) throw new Error('Repository package file count limit exceeded.');
    if (prohibited(path)) { if (!generated(path)) exclude(path, 'excluded_path'); continue; }
    if (authorization && ((role === 'approved_output' || role === 'repository_content')
      || !repositorySourcePathAllowed(authorization, path, 'repository_skills')) && !sourceContentType(path)) {
      exclude(path, 'unsupported_content_type'); continue;
    }
    if (authorization && !repositorySourcePathAllowed(authorization, path, 'repository_skills')
      && !repositorySourcePathAllowed(authorization, path, 'repository_content')
      && !repositorySourcePathAllowed(authorization, path, 'approved_outputs')) {
      exclude(path, 'unauthorized_dependency'); continue;
    }
    let content: Buffer;
    try { content = await readStable(workspace, path, limits.maximumFileBytes); }
    catch (error) {
      if (error && typeof error === 'object' && cleanupFailures.has(error)) throw error;
      if (scope) await scope.assert();
      if (String(error).includes('limit') || String(error).includes('changed during')) throw error;
      exclude(path, missing(error) ? 'missing_dependency' : String(error).includes('symlink') ? 'symlink' : 'unavailable');
      continue;
    }
    const unsafe = safeContent(content);
    if (unsafe) { exclude(path, unsafe); continue; }
    totalBytes += content.length;
    if (totalBytes > limits.maximumTotalBytes) throw new Error('Repository package total byte limit exceeded.');
    const hash = digest(content);
    files.set(path, { path, role, sha256: hash, sizeBytes: content.length });
    blobs.set(hash, content.toString('base64'));
    texts.set(path, content.toString('utf8'));
    // Outputs are opaque approved snapshots; they never trigger more collection.
    if (role === 'approved_output' || role === 'repository_content') continue;
    for (const reference of dependencies(texts.get(path)!)) {
      if (++dependencyCount > limits.maximumDependencies) throw new Error('Repository package dependency limit exceeded.');
      const target = posix.normalize(posix.join(posix.dirname(path), reference));
      try {
        if (isAbsolute(reference) || reference.includes('\\')) throw new Error('Invalid dependency.');
        pathKey(target);
      } catch { exclude(path, 'invalid_dependency'); continue; }
      const targets = edges.get(path) || new Set<string>();
      targets.add(target);
      edges.set(path, targets);
      if (generated(target)) { exclude(path, 'generated_dependency'); continue; }
      if (!visited.has(target) && !queue.has(target)) queue.set(target, linkedRole(target));
    }
  }
  const skills: RepositoryPackageManifest['skills'] = [];
  for (const [path, providerRoot] of [...skillRoots].sort(([a], [b]) => compare(a, b))) {
    const owned = new Set([...diskFiles].filter(file => file.startsWith(`${path}/`)));
    const pending = [...owned];
    const seen = new Set<string>();
    while (pending.length) {
      const file = pending.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      for (const target of edges.get(file) || []) { owned.add(target); if (!seen.has(target)) pending.push(target); }
    }
    // Only skill and dependency files are packaged. A linked document keeps its own role in the repository.
    const packaged = (file: string) => ['skill', 'dependency'].includes(files.get(file)?.role ?? '');
    const filePaths = [...owned].filter(packaged).sort(compare);
    const partial = [...owned].some(file => !packaged(file)) || [...affectedPaths].some(file => file === path || file.startsWith(`${path}/`) || owned.has(file));
    skills.push({ path, managedPath: copyPath(path), providerRoot, entryPath: `${path}/SKILL.md`, filePaths,
      contentHash: digest(canonicalize(filePaths.map(file => ({ path: file, sha256: files.get(file)!.sha256 })))),
      availability: !files.has(`${path}/SKILL.md`) ? 'unavailable' : partial ? 'partial' : 'available',
      observation: { state: 'not_observed', authority: 'caller_supplied_not_runtime_verified', references: [] } });
  }
  for (const path of new Set(skills.flatMap(skill => skill.filePaths))) files.get(path)!.managedPath = copyPath(path);
  if ((input.observations || []).length > 256) throw new Error('Repository package observation limit exceeded.');
  for (const reference of input.observations || []) {
    const skill = skills.find(skill => skill.path === reference.skillPath);
    const source = files.get(reference.sourcePath);
    if (!skill || skill.availability !== 'available' || skill.contentHash !== reference.skillHash
      || !approved.has(reference.sourcePath) || source?.sha256 !== reference.sourceHash
      || Object.keys(reference).sort().join(',') !== 'skillHash,skillPath,sourceHash,sourcePath') {
      throw new Error('Repository package observation is not bound to an available skill and approved source snapshot.');
    }
    skill.observation.state = 'reported_observed';
    if (!skill.observation.references.some(item => canonicalize(item) === canonicalize(reference))) skill.observation.references.push({ ...reference });
    skill.observation.references.sort((a, b) => compare(canonicalize(a), canonicalize(b)));
  }
  let knowledge: RepositoryPackageManifest['knowledge'];
  if (input.repositoryAgentId) {
    const source = retained ? { kind: 'delivered_v2_requires_verified_release' as const, ...retained,
      ...validateRepositoryKnowledgeRetention({ identity: { organizationId: input.organizationId,
        repositoryAgentId: input.repositoryAgentId, repositoryBindingId: authorization!.repositoryBindingId }, ...retained }) }
      : await readRepositoryKnowledgeSource({ workspace, organizationId: input.organizationId,
      repositoryAgentId: input.repositoryAgentId, workspaceId: input.workspaceId,
      repositoryBindingId: authorization?.repositoryBindingId || input.repositoryBindingId });
    if (source) {
      const knowledgeFiles: Array<[string, Buffer]> = [[REPOSITORY_KNOWLEDGE_CATALOG_PATH, source.catalogBytes]];
      if (source.kind === 'local_v1_unsigned') {
        for (const concept of source.catalog.concepts) {
          const path = `${GENERATED_ROOT}/knowledge/${concept.relativePath}`;
          knowledgeFiles.push([path, await readStable(workspace, path, limits.maximumFileBytes)]);
        }
        knowledge = { repositoryAgentId: source.catalog.repositoryAgentId, knowledgeBaseId: source.catalog.knowledgeBaseId,
          catalogPath: REPOSITORY_KNOWLEDGE_CATALOG_PATH, catalogHash: source.catalog.catalogHash,
          authority: 'locally_initialized_unsigned', atlasAssociation: 'local_scope_only' };
      } else {
        if (!authorization) throw new Error('Repository knowledge retention requires governed source authorization.');
        knowledgeFiles.push([REPOSITORY_KNOWLEDGE_RELEASE_MANIFEST_PATH, source.manifestBytes]);
        knowledge = { repositoryAgentId: source.catalog.repositoryAgentId, knowledgeBaseId: source.catalog.knowledgeBaseId,
          catalogPath: REPOSITORY_KNOWLEDGE_CATALOG_PATH, catalogHash: source.reference.catalogHash,
          authority: 'unverified_prior_release_reference', atlasAssociation: 'requires_verified_release', priorRelease: source.reference };
      }
      for (const [path, content] of knowledgeFiles) {
        pathKey(path);
        if (content.length > limits.maximumFileBytes) throw new Error('Repository knowledge file byte limit exceeded.');
        if (safeContent(content)) throw new Error('Repository knowledge contains unsafe content.');
        totalBytes += content.length;
        const hash = digest(content);
        files.set(path, { path, role: 'knowledge', sha256: hash, sizeBytes: content.length });
        blobs.set(hash, content.toString('base64'));
      }
      if (files.size > limits.maximumFiles || totalBytes > limits.maximumTotalBytes) throw new Error('Repository knowledge package limit exceeded.');
    }
  }
  if (governed) {
    if (!knowledge) throw new Error('Governed repository package requires its initialized knowledge base.');
    if (canonicalize(governed.witnesses) !== canonicalize((await governedSources()).witnesses)) {
      throw new Error('Repository source changed during snapshot.');
    }
    for (const file of files.values()) {
      if (file.role !== 'knowledge' && digest(await readStable(workspace, file.path, limits.maximumFileBytes)) !== file.sha256) {
        throw new Error('Repository source changed during snapshot.');
      }
    }
  }
  const base = { schema: knowledge?.authority === 'unverified_prior_release_reference' ? 'dharma.repository-package/v3' as const
    : authorization ? 'dharma.repository-package/v2' as const : 'dharma.repository-package/v1' as const, organizationId: input.organizationId,
    workspaceId: input.workspaceId, authority: 'local_inventory_not_signed' as const, roots: [...REPOSITORY_SKILL_ROOTS],
    files: [...files.values()].sort((a, b) => compare(a.path, b.path)), skills,
    exclusions: [...exclusions].sort(([a], [b]) => compare(a, b)).map(([path, reason]) => ({ path, reason })),
    ...(knowledge ? { knowledge } : {}), ...(authorization ? { sourceAuthorization: authorization } : {}) };
  const fingerprinted = authorization ? { ...base, sourceFingerprint: sourceFingerprint(base) } : base;
  const snapshotHash = digest(canonicalize(fingerprinted));
  if (scope) await scope.assert();
  return { schema: 'dharma.repository-package-snapshot/v1', capturedAt: (input.now || new Date()).toISOString(),
    manifest: { ...fingerprinted, snapshotHash, snapshotId: `repository-package-${snapshotHash.slice(7)}` },
    blobs: [...blobs].sort(([a], [b]) => compare(a, b)).map(([sha256, contentBase64]) => ({ sha256, contentBase64 })) };
}

function sourceFingerprint(manifest: Pick<RepositoryPackageManifest, 'organizationId' | 'files' | 'skills' | 'sourceAuthorization'>) {
  const authorization = manifest.sourceAuthorization!;
  return digest(canonicalize({ organizationId: manifest.organizationId,
    repositoryBindingId: authorization.repositoryBindingId, repositoryAgentId: authorization.repositoryAgentId,
    generationId: authorization.generationId, policyHash: authorization.policyHash,
    files: manifest.files.filter(file => file.role !== 'knowledge'), skills: manifest.skills }));
}

export function rebuildRepositoryPackageSnapshot(input: RepositoryPackageSnapshot, source: {
  files: RepositoryPackageFile[];
  skills: RepositoryPackageManifest['skills'];
  blobs: RepositoryPackageSnapshot['blobs'];
}): RepositoryPackageSnapshot {
  if (!input.manifest.sourceAuthorization || !input.manifest.sourceFingerprint) {
    throw new Error('Repository source reconciliation requires governed inventory.');
  }
  const comparePath = (a: { path: string }, b: { path: string }) => compare(a.path, b.path);
  const { snapshotHash: _snapshotHash, snapshotId: _snapshotId,
    sourceFingerprint: _sourceFingerprint, ...base } = input.manifest;
  const manifestBase = { ...base, files: [...source.files].sort(comparePath),
    skills: [...source.skills].sort(comparePath) };
  const fingerprinted = { ...manifestBase, sourceFingerprint: sourceFingerprint(manifestBase) };
  const snapshotHash = digest(canonicalize(fingerprinted));
  const snapshot: RepositoryPackageSnapshot = {
    ...input,
    manifest: { ...fingerprinted, snapshotHash, snapshotId: `repository-package-${snapshotHash.slice(7)}` },
    blobs: [...source.blobs].sort((a, b) => compare(a.sha256, b.sha256)),
  };
  serializeRepositoryPackageSnapshot(snapshot);
  return snapshot;
}

export function serializeRepositoryPackageSnapshot(snapshot: RepositoryPackageSnapshot): string {
  const { snapshotHash, snapshotId, ...base } = snapshot.manifest;
  if (safeContent(Buffer.from(canonicalize(base)))) throw new Error('Repository package metadata contains unsafe content.');
  if (snapshot.schema !== 'dharma.repository-package-snapshot/v1'
    || !['dharma.repository-package/v1', 'dharma.repository-package/v2', 'dharma.repository-package/v3'].includes(base.schema)
    || base.authority !== 'local_inventory_not_signed' || digest(canonicalize(base)) !== snapshotHash
    || snapshotId !== `repository-package-${snapshotHash.slice(7)}`) throw new Error('Repository package manifest integrity failed.');
  if (base.schema === 'dharma.repository-package/v2' || base.schema === 'dharma.repository-package/v3') {
    if (!base.sourceAuthorization) throw new Error('Repository source authorization is missing.');
    validateRepositorySourceAuthorization(base.sourceAuthorization, { organizationId: base.organizationId,
      workspaceId: base.workspaceId, repositoryAgentId: base.knowledge?.repositoryAgentId,
      repositoryBindingId: base.sourceAuthorization.repositoryBindingId });
    if (base.sourceFingerprint !== sourceFingerprint(base)) throw new Error('Repository source fingerprint integrity failed.');
  } else if (base.sourceAuthorization !== undefined || base.sourceFingerprint !== undefined
    || base.files.some(file => file.role === 'repository_content')) throw new Error('Legacy repository package version mismatch.');
  const blobs = new Map<string, Buffer>();
  if (snapshot.blobs.length > DEFAULT_LIMITS.maximumFiles || base.files.length > DEFAULT_LIMITS.maximumFiles
    || base.skills.length > DEFAULT_LIMITS.maximumFiles || base.skills.some(skill => skill.filePaths.length > DEFAULT_LIMITS.maximumFiles)
    || Buffer.byteLength(canonicalize(snapshot.manifest)) + 1 > METADATA_LIMIT) throw new Error('Repository package serialization limit exceeded.');
  let bytes = 0;
  for (const blob of snapshot.blobs) {
    if (blob.contentBase64.length > Math.ceil(DEFAULT_LIMITS.maximumFileBytes / 3) * 4) throw new Error('Repository package blob limit exceeded.');
    const content = Buffer.from(blob.contentBase64, 'base64');
    bytes += content.length;
    if (blobs.has(blob.sha256) || content.toString('base64') !== blob.contentBase64 || digest(content) !== blob.sha256 || safeContent(content)) {
      throw new Error('Repository package blob integrity failed.');
    }
    blobs.set(blob.sha256, content);
  }
  if (bytes > DEFAULT_LIMITS.maximumTotalBytes) throw new Error('Repository package serialization byte limit exceeded.');
  if (base.sourceAuthorization && (bytes > base.sourceAuthorization.policy.maximumSnapshotBytes
    || base.files.some(file => file.sizeBytes > base.sourceAuthorization!.policy.maximumFileBytes))) {
    throw new Error('Repository source policy byte limit exceeded.');
  }
  const paths = new Set<string>();
  const knowledgePaths = new Set<string>();
  if (base.knowledge) {
    if (base.knowledge.catalogPath !== REPOSITORY_KNOWLEDGE_CATALOG_PATH) throw new Error('Repository knowledge mapping integrity failed.');
    const catalogFile = base.files.find(file => file.path === REPOSITORY_KNOWLEDGE_CATALOG_PATH && file.role === 'knowledge');
    const bytes = catalogFile ? blobs.get(catalogFile.sha256) : undefined;
    if (!bytes) throw new Error('Repository knowledge catalog blob is missing.');
    if (base.schema === 'dharma.repository-package/v3') {
      if (base.knowledge.authority !== 'unverified_prior_release_reference'
        || base.knowledge.atlasAssociation !== 'requires_verified_release' || !base.knowledge.priorRelease || !base.sourceAuthorization) {
        throw new Error('Repository knowledge retention mapping integrity failed.');
      }
      const manifestFile = base.files.find(file => file.path === REPOSITORY_KNOWLEDGE_RELEASE_MANIFEST_PATH && file.role === 'knowledge');
      const manifestBytes = manifestFile ? blobs.get(manifestFile.sha256) : undefined;
      if (!manifestBytes) throw new Error('Repository knowledge retention manifest blob missing.');
      const retained = validateRepositoryKnowledgeRetention({ identity: { organizationId: base.organizationId,
        repositoryAgentId: base.knowledge.repositoryAgentId, repositoryBindingId: base.sourceAuthorization.repositoryBindingId },
        catalogBytes: bytes, manifestBytes, reference: base.knowledge.priorRelease });
      if (retained.catalog.knowledgeBaseId !== base.knowledge.knowledgeBaseId || digest(bytes) !== base.knowledge.catalogHash) {
        throw new Error('Repository knowledge retention mapping integrity failed.');
      }
      knowledgePaths.add(REPOSITORY_KNOWLEDGE_CATALOG_PATH);
      knowledgePaths.add(REPOSITORY_KNOWLEDGE_RELEASE_MANIFEST_PATH);
    } else {
      if (base.knowledge.authority !== 'locally_initialized_unsigned' || base.knowledge.atlasAssociation !== 'local_scope_only'
        || Object.hasOwn(base.knowledge, 'priorRelease')) throw new Error('Repository knowledge mapping integrity failed.');
      const catalog = validateRepositoryKnowledgeCatalog(JSON.parse(bytes.toString('utf8')),
        { organizationId: base.organizationId, repositoryAgentId: base.knowledge.repositoryAgentId });
      if (catalog.knowledgeBaseId !== base.knowledge.knowledgeBaseId || catalog.catalogHash !== base.knowledge.catalogHash) {
        throw new Error('Repository knowledge mapping integrity failed.');
      }
      knowledgePaths.add(REPOSITORY_KNOWLEDGE_CATALOG_PATH);
      for (const concept of catalog.concepts) {
        const path = `${GENERATED_ROOT}/knowledge/${concept.relativePath}`;
        const file = base.files.find(item => item.path === path && item.role === 'knowledge');
        if (file?.sha256 !== concept.sha256) throw new Error('Repository knowledge concept integrity failed.');
        knowledgePaths.add(path);
      }
    }
  } else if (base.schema === 'dharma.repository-package/v3') throw new Error('Repository knowledge retention is missing.');
  let logicalBytes = 0;
  for (const file of base.files) {
    pathKey(file.path);
    const approvedKnowledge = file.role === 'knowledge' && knowledgePaths.has(file.path) && file.managedPath === undefined;
    if ((file.role === 'knowledge' ? !approvedKnowledge : prohibited(file.path))
      || paths.has(file.path) || blobs.get(file.sha256)?.length !== file.sizeBytes) throw new Error('Repository package file integrity failed.');
    paths.add(file.path);
    logicalBytes += file.sizeBytes;
    if (logicalBytes > DEFAULT_LIMITS.maximumTotalBytes) throw new Error('Repository package logical byte limit exceeded.');
    if (base.sourceAuthorization && logicalBytes > base.sourceAuthorization.policy.maximumSnapshotBytes) {
      throw new Error('Repository source policy logical byte limit exceeded.');
    }
    if (base.sourceAuthorization && file.role !== 'knowledge'
      && ((file.role === 'approved_output' || file.role === 'repository_content')
        || !repositorySourcePathAllowed(base.sourceAuthorization, file.path, 'repository_skills')) && !sourceContentType(file.path)) {
      throw new Error('Repository source content type integrity failed.');
    }
    if (base.sourceAuthorization && file.role !== 'knowledge'
      && !repositorySourcePathAllowed(base.sourceAuthorization, file.path,
        file.role === 'approved_output' ? 'approved_outputs' : file.role === 'repository_content' ? 'repository_content' : 'repository_skills')
      && !(file.role === 'dependency' && (repositorySourcePathAllowed(base.sourceAuthorization, file.path, 'repository_content')
        || repositorySourcePathAllowed(base.sourceAuthorization, file.path, 'approved_outputs')))) {
      throw new Error('Repository source file scope integrity failed.');
    }
  }
  const copied = new Set(base.skills.flatMap(skill => skill.filePaths));
  const byPath = new Map(base.files.map(file => [file.path, file]));
  for (const skill of base.skills) {
    pathKey(skill.path);
    if (!REPOSITORY_SKILL_ROOTS.includes(skill.providerRoot as typeof REPOSITORY_SKILL_ROOTS[number])
      || !(skill.path === skill.providerRoot || skill.path.startsWith(`${skill.providerRoot}/`))
      || prohibited(skill.path) || skill.entryPath !== `${skill.path}/SKILL.md`
      || new Set(skill.filePaths).size !== skill.filePaths.length
      || skill.filePaths.some(path => !paths.has(path))
      || skill.contentHash !== digest(canonicalize(skill.filePaths.map(path => ({ path, sha256: byPath.get(path)!.sha256 }))))
      || (skill.managedPath !== undefined && skill.managedPath !== copyPath(skill.path))) {
      throw new Error('Repository package skill mapping integrity failed.');
    }
  }
  for (const file of base.files) {
    if (file.managedPath !== undefined && (!copied.has(file.path) || file.managedPath !== copyPath(file.path))) {
      throw new Error('Repository package file mapping integrity failed.');
    }
  }
  if (blobs.size !== new Set(base.files.map(file => file.sha256)).size) throw new Error('Repository package contains unreferenced blobs.');
  // Capture time is envelope metadata, not part of the immutable CAS object.
  return `${canonicalize({ manifest: snapshot.manifest, blobs: snapshot.blobs })}\n`;
}

async function persistSnapshot(input: RepositoryPackageWriteInput, workspace: string) {
  const scope = currentBootstrapHostScope();
  if (scope) await scope.assert();
  const serialized = serializeRepositoryPackageSnapshot(input.snapshot);
  const validated = await packageEffect(scope, () => validateContract(fileURLToPath(new URL('./schemas/', import.meta.url)),
    `https://schemas.dharma-ai.io/repository-package/${input.snapshot.manifest.schema.split('/')[1]}`, input.snapshot.manifest));
  if (!validated.ok) throw new Error('Repository package manifest schema is invalid.');
  const activeManifestPath = `${GENERATED_ROOT}/MANIFEST.json`;
  const activeManifest = input.candidateOnly ? null : await optionalBytes(workspace, activeManifestPath);
  const releaseManifest = activeManifest !== null
    && JSON.parse(activeManifest.toString('utf8')).schema === 'dharma.repository-release-manifest/v1';
  const alreadyCandidateOnly = input.candidateOnly === true
    || input.snapshot.manifest.schema === 'dharma.repository-package/v3' || releaseManifest;
  const existingSkill = await checkedPath(workspace, `${GENERATED_ROOT}/SKILL.md`).then(() => true, error => {
    if (missing(error)) return false;
    throw error;
  });
  let signedSkill = false;
  if (existingSkill && !alreadyCandidateOnly) {
    let marker: Record<string, unknown>;
    try {
      marker = JSON.parse((await readStable(workspace, `${GENERATED_ROOT}/.dharma-agent-fabric.json`, 4096)).toString('utf8'));
    } catch (error) {
      if (scope) await scope.assert();
      if (String(error).includes('symlink')) throw error;
      throw new Error('Refusing to write into an unmanaged repository skill.');
    }
    signedSkill = marker.skillId === 'dharma-agent-fabric'
      && marker.workspaceId === input.snapshot.manifest.workspaceId
      && typeof marker.bundleId === 'string';
    if (!signedSkill && (marker.managedBy !== 'dharma-agent-fabric'
      || marker.workspaceId !== input.snapshot.manifest.workspaceId)) {
      throw new Error('Refusing to write into an unmanaged repository skill.');
    }
  }
  // Recognizing a release prevents local mutation; it does not establish trust.
  const candidateOnly = alreadyCandidateOnly || signedSkill;
  const snapshotRoot = '.dharma/repository-source/snapshots';
  const snapshotPath = `${snapshotRoot}/${input.snapshot.manifest.snapshotHash.slice(7)}.json`;
  const candidateManifestPath = `${snapshotRoot}/${input.snapshot.manifest.snapshotHash.slice(7)}.manifest.json`;
  const manifestPath = candidateOnly ? candidateManifestPath : activeManifestPath;
  let current = '';
  for (const part of posix.dirname(snapshotPath).split('/')) {
    current = current ? `${current}/${part}` : part;
    try { await mkdir(resolve(workspace, current), { mode: 0o700 }); } catch (error) {
      if (errorCode(error) !== 'EEXIST') throw error;
    }
    await checkedPath(workspace, current);
  }
  await checkedPath(workspace, posix.dirname(snapshotPath));
  for (const [path, content] of [[snapshotPath, serialized], [candidateManifestPath, `${canonicalize(input.snapshot.manifest)}\n`]] as const) {
    const stagedSnapshot = `${snapshotRoot}/.snapshot-${randomUUID()}.tmp`;
    let identity: StagingIdentity | undefined;
    try {
      identity = await freshFile(workspace, stagedSnapshot, content);
      await checkedPath(workspace, snapshotRoot);
      await verifyStaging(workspace, stagedSnapshot, identity);
      try { await link(resolve(workspace, stagedSnapshot), resolve(workspace, path)); }
      catch (error) {
        if (errorCode(error) !== 'EEXIST') throw error;
        const existing = await readStable(workspace, path, 8_388_608);
        if (existing.toString('utf8') !== content) throw new Error('Repository package CAS conflict.');
      }
    } finally {if (identity) await cleanupStaging(workspace, stagedSnapshot, identity);}
  }
  await syncDirectory(workspace, posix.dirname(snapshotPath));
  if (!candidateOnly) {
    await directories(workspace, GENERATED_ROOT);
    await withCopyLock(workspace, async () => {
      await recoverCopies(workspace);
      await prepareCopies(workspace, input.snapshot, input.onCopyCheckpoint);
    });
  }
  if (scope) await scope.assert();
  return { manifestPath, snapshotPath, snapshotHash: input.snapshot.manifest.snapshotHash,
    managedCopiesPath: candidateOnly ? null : `${GENERATED_ROOT}/skills/source`,
    disposition: candidateOnly ? 'candidate_only' as const : 'local_bootstrap_inventory' as const,
    authority: 'local_inventory_not_signed' as const };
}

export type RepositoryPackageCopyCheckpoint = 'journal_prepared' | 'file_backed_up' | 'file_installed'
  | 'copies_index_written' | 'manifest_written' | 'cleanup_file_removed';
export interface RepositoryPackageWriteInput {
  workspace: string;
  snapshot: RepositoryPackageSnapshot;
  candidateOnly?: boolean;
  onCopyCheckpoint?: (point: RepositoryPackageCopyCheckpoint) => void | Promise<void>;
}
const writers = new Map<string, Promise<unknown>>();
export async function writeRepositoryPackageSnapshot(input: RepositoryPackageWriteInput) {
  const scope = currentBootstrapHostScope();
  if (scope) {
    const copied = snapshotPackageInput(input, scope, ['workspace', 'snapshot', 'candidateOnly']);
    const field = Object.getOwnPropertyDescriptor(input, 'onCopyCheckpoint');
    if (field && (!Object.hasOwn(field, 'value') || field.value !== undefined
      && (typeof field.value !== 'function' || types.isProxy(field.value)))) throw new Error('repository_package_input_invalid');
    input = Object.freeze({...copied, onCopyCheckpoint: field?.value});
    await scope.assert();
  }
  const workspace = await realpath(input.workspace);
  const previous = writers.get(workspace) || Promise.resolve();
  const operation = previous.catch(() => {}).then(async () => {if (scope) await scope.assert(); return persistSnapshot(input, workspace);});
  writers.set(workspace, operation);
  try { return await operation; } finally { if (writers.get(workspace) === operation) writers.delete(workspace); }
}

function copyPath(source: string) {
  pathKey(source);
  const path = `skills/source/${source}`;
  pathKey(`${GENERATED_ROOT}/${path}`);
  if (process.platform === 'win32' && source.split('/').some(part => /[. ]$/.test(part)
    || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) throw new Error('Unsupported Windows managed mapping.');
  return path;
}
type CopyFile = { path: string; sha256: string; sizeBytes: number };
interface CopyIndex {
  schema: 'dharma.repository-package-copies/v1'; snapshotHash: string;
  organizationId: string; workspaceId: string; files: CopyFile[]; indexHash: string;
}
interface CopyJournal {
  schema: 'dharma.repository-package-copy-journal/v1'; transactionId: string;
  previous: CopyIndex | null; previousManifestHash: string | null; desired: CopyIndex; journalHash: string;
}
const INDEX_PATH = `${GENERATED_ROOT}/COPY-INDEX.json`;
const JOURNAL_PATH = `${GENERATED_ROOT}/COPY-JOURNAL.json`;
const LOCK_PATH = `${GENERATED_ROOT}/COPY-LOCK.json`;
const METADATA_LIMIT = 1_048_576;
function indexFor(manifest: RepositoryPackageManifest): CopyIndex {
  const copied = new Set(manifest.skills.flatMap(skill => skill.filePaths));
  const files = manifest.files.filter(file => copied.has(file.path)).map(file => ({
    path: file.path, sha256: file.sha256, sizeBytes: file.sizeBytes,
  })).sort((a, b) => compare(a.path, b.path));
  if (process.platform === 'win32' && new Set(files.map(file => file.path.toLowerCase())).size !== files.length) {
    throw new Error('Windows managed mapping collision.');
  }
  for (const file of files) copyPath(file.path);
  const base = { schema: 'dharma.repository-package-copies/v1' as const, snapshotHash: manifest.snapshotHash,
    organizationId: manifest.organizationId, workspaceId: manifest.workspaceId, files };
  return { ...base, indexHash: digest(canonicalize(base)) };
}
async function optionalBytes(workspace: string, path: string, limit = METADATA_LIMIT) {
  try { return await readStable(workspace, path, limit); } catch (error) { if (missing(error)) return null; throw error; }
}
async function directories(workspace: string, path: string) {
  let current = '';
  for (const part of pathKey(path).split('/')) {
    current = current ? `${current}/${part}` : part;
    try { await mkdir(resolve(workspace, current), { mode: 0o700 }); }
    catch (error) { if (errorCode(error) !== 'EEXIST') throw error; }
    if (!(await lstat(await checkedPath(workspace, current))).isDirectory()) throw new Error('Managed mapping directory conflict.');
  }
}
async function syncDirectory(workspace: string, path: string) {
  const scope = currentBootstrapHostScope();
  if (scope) await scope.assert();
  if (process.platform === 'win32') return; // Windows does not support opening directories for fsync.
  const source = await checkedPath(workspace, path);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    await packageEffect(scope, async () => {handle = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));});
    await packageEffect(scope, () => handle!.sync());
  } finally {await closeReadHandle(handle, scope);}
}
type StagingIdentity = {dev: bigint; ino: bigint; parentDev: bigint; parentIno: bigint; sizeBytes: number; sha256: string};
async function freshFile(workspace: string, path: string, bytes: string | Buffer) {
  const scope = currentBootstrapHostScope();
  const content = Buffer.from(bytes);
  await directories(workspace, posix.dirname(path));
  const parent = await lstat(await checkedPath(workspace, posix.dirname(path)), {bigint: true});
  let handle: Awaited<ReturnType<typeof open>> | undefined, identity: StagingIdentity | undefined;
  try {
    await packageEffect(scope, async () => {handle = await open(resolve(workspace, path),
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW || 0), 0o600);});
    const metadata = await packageEffect(scope, () => handle!.stat({bigint: true}));
    if (!metadata.isFile() || metadata.ino === 0n || metadata.nlink !== 1n) throw cleanupFailure();
    identity = {dev: metadata.dev, ino: metadata.ino, parentDev: parent.dev, parentIno: parent.ino,
      sizeBytes: content.length, sha256: digest(content)};
    await packageEffect(scope, () => handle!.writeFile(content));
    await packageEffect(scope, () => handle!.sync());
  } finally {await closeReadHandle(handle, scope);}
  await syncDirectory(workspace, posix.dirname(path));
  return identity!;
}
async function verifyStaging(workspace: string, path: string, identity: StagingIdentity) {
  const parent = await lstat(await checkedPath(workspace, posix.dirname(path)), {bigint: true});
  const metadata = await lstat(await checkedPath(workspace, path), {bigint: true});
  if (!parent.isDirectory() || parent.dev !== identity.parentDev || parent.ino !== identity.parentIno
    || !ownedLockMetadata(metadata, identity) || metadata.size !== BigInt(identity.sizeBytes)) throw cleanupFailure();
  const bytes = await readStable(workspace, path, identity.sizeBytes);
  const current = await lstat(await checkedPath(workspace, path), {bigint: true});
  if (!ownedLockMetadata(current, identity) || bytes.length !== identity.sizeBytes || digest(bytes) !== identity.sha256) throw cleanupFailure();
}
async function cleanupStaging(workspace: string, path: string, identity: StagingIdentity) {
  const scope = currentBootstrapHostScope();
  if (scope && !await scope.current()) return; // Interrupted generated evidence is retained.
  try {
    const parent = await lstat(await checkedPath(workspace, posix.dirname(path)), {bigint: true});
    if (parent.dev !== identity.parentDev || parent.ino !== identity.parentIno) throw cleanupFailure();
    const metadata = await lstat(resolve(workspace, path), {bigint: true}).catch(error => {if (missing(error)) return null; throw error;});
    if (!metadata) return;
    if (metadata.isSymbolicLink() || !metadata.isFile() || metadata.dev !== identity.dev || metadata.ino !== identity.ino
      || metadata.nlink < 1n || metadata.nlink > 2n) throw cleanupFailure();
    await verifyStaging(workspace, path, identity);
    await unlink(resolve(workspace, path));
  } catch (error) {
    if (scope) await scope.assert();
    throw cleanupFailure();
  }
}
async function atomicMetadata(workspace: string, path: string, value: unknown) {
  const temporary = `${GENERATED_ROOT}/.metadata-${randomUUID()}.tmp`;
  const identity = await freshFile(workspace, temporary, `${canonicalize(value)}\n`);
  try {
    await checkedPath(workspace, GENERATED_ROOT);
    await optionalBytes(workspace, path);
    await verifyStaging(workspace, temporary, identity);
    await rename(resolve(workspace, temporary), resolve(workspace, path));
    await syncDirectory(workspace, GENERATED_ROOT);
  } finally {await cleanupStaging(workspace, temporary, identity);}
}
async function snapshotFor(workspace: string, hash: string) {
  if (!/^sha256:[a-f0-9]{64}$/.test(hash)) throw new Error('Managed copies snapshot integrity failed.');
  const bytes = await optionalBytes(workspace, `.dharma/repository-source/snapshots/${hash.slice(7)}.json`, 8_388_608)
    ?? await readStable(workspace, `${GENERATED_ROOT}/snapshots/${hash.slice(7)}.json`, 8_388_608);
  const snapshot: RepositoryPackageSnapshot = { ...JSON.parse(bytes.toString('utf8')), schema: 'dharma.repository-package-snapshot/v1', capturedAt: '' };
  if (snapshot.manifest.snapshotHash !== hash || serializeRepositoryPackageSnapshot(snapshot) !== bytes.toString('utf8')) {
    throw new Error('Managed copies snapshot integrity failed.');
  }
  const validated = await packageEffect(currentBootstrapHostScope(), () => validateContract(fileURLToPath(new URL('./schemas/', import.meta.url)),
    `https://schemas.dharma-ai.io/repository-package/${snapshot.manifest.schema.split('/')[1]}`, snapshot.manifest));
  if (!validated.ok) throw new Error('Managed copies snapshot schema integrity failed.');
  return snapshot;
}
export async function readRepositoryPackageSnapshot(workspace: string, hash: string) {
  return snapshotFor(workspace, hash);
}
export async function readRepositorySourceBaselineSnapshot(workspace: string, publishedHash: string) {
  try { return await snapshotFor(workspace, publishedHash); }
  catch (error) {
    if (!missing(error)) {
      if (error instanceof SyntaxError || error instanceof TypeError) {
        throw new Error('Published repository source baseline integrity failed.', { cause: error });
      }
      throw error;
    }
  }
  const bytes = await optionalBytes(workspace, `${GENERATED_ROOT}/MANIFEST.json`, DEFAULT_LIMITS.maximumFileBytes);
  if (!bytes) throw new Error('Local repository source baseline is unavailable.');
  let hash: unknown;
  try { hash = (JSON.parse(bytes.toString('utf8')) as { snapshotHash?: unknown }).snapshotHash; }
  catch { throw new Error('Local repository source baseline integrity failed.'); }
  if (typeof hash !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(hash)) {
    throw new Error('Local repository source baseline integrity failed.');
  }
  const local = await snapshotFor(workspace, hash);
  if (bytes.toString('utf8') !== `${canonicalize(local.manifest)}\n`) {
    throw new Error('Local repository source baseline integrity failed.');
  }
  return local;
}
async function verifyIndex(workspace: string, index: CopyIndex) {
  if (!index || canonicalize(index) !== canonicalize(indexFor((await snapshotFor(workspace, index.snapshotHash)).manifest))) {
    throw new Error('Managed copies ownership index integrity failed.');
  }
}
function changes(journal: CopyJournal) {
  const before = new Map((journal.previous?.files || []).map(file => [file.path, file]));
  const after = new Map(journal.desired.files.map(file => [file.path, file]));
  return [...new Set([...before.keys(), ...after.keys()])].sort(compare)
    .filter(path => before.get(path)?.sha256 !== after.get(path)?.sha256)
    .map(path => ({ path, before: before.get(path), after: after.get(path) }));
}
function stagePaths(journal: CopyJournal, number: number) {
  const root = `${GENERATED_ROOT}/.copy-transactions/${journal.transactionId}`;
  return { root, staged: `${root}/new/${number}`, backup: `${root}/old/${number}` };
}
async function matches(workspace: string, path: string, file: CopyFile | undefined) {
  const bytes = await optionalBytes(workspace, path, DEFAULT_LIMITS.maximumFileBytes);
  if (bytes && (!file || bytes.length !== file.sizeBytes || digest(bytes) !== file.sha256)) throw new Error('Managed copies file conflict.');
  return bytes !== null;
}
async function sameFile(workspace: string, a: string, b: string) {
  const one = await lstat(await checkedPath(workspace, a));
  const two = await lstat(await checkedPath(workspace, b));
  return one.ino === two.ino && one.dev === two.dev && one.ino !== 0;
}
async function prepareCopies(workspace: string, snapshot: RepositoryPackageSnapshot, checkpoint?: RepositoryPackageWriteInput['onCopyCheckpoint']) {
  const desired = indexFor(snapshot.manifest);
  const bytes = await optionalBytes(workspace, INDEX_PATH);
  const previous: CopyIndex | null = bytes ? JSON.parse(bytes.toString('utf8')) : null;
  if (previous) {
    await verifyIndex(workspace, previous);
    if (previous.organizationId !== desired.organizationId || previous.workspaceId !== desired.workspaceId) throw new Error('Managed copies identity conflict.');
  }
  const manifestBytes = await optionalBytes(workspace, `${GENERATED_ROOT}/MANIFEST.json`);
  const previousManifestHash: string | null = manifestBytes ? JSON.parse(manifestBytes.toString('utf8')).snapshotHash : null;
  if (manifestBytes) {
    const prior = await snapshotFor(workspace, previousManifestHash!);
    if (manifestBytes.toString('utf8') !== `${canonicalize(prior.manifest)}\n`
      || prior.manifest.organizationId !== desired.organizationId || prior.manifest.workspaceId !== desired.workspaceId
      || (previous && previous.snapshotHash !== previousManifestHash)) throw new Error('Managed copies unmanaged manifest conflict.');
  } else if (previous) throw new Error('Managed copies missing manifest conflict.');
  const old = new Map((previous?.files || []).map(file => [file.path, file]));
  for (const file of previous?.files || []) {
    if (!await matches(workspace, `${GENERATED_ROOT}/${copyPath(file.path)}`, file)) throw new Error('Managed copies missing owned file conflict.');
  }
  for (const file of desired.files) {
    if (!old.has(file.path) && await optionalBytes(workspace, `${GENERATED_ROOT}/${copyPath(file.path)}`, DEFAULT_LIMITS.maximumFileBytes)) {
      throw new Error('Refusing unmanaged managed-copy destination conflict.');
    }
  }
  const base = { schema: 'dharma.repository-package-copy-journal/v1' as const, transactionId: randomUUID(), previous, previousManifestHash, desired };
  const journal = { ...base, journalHash: digest(canonicalize(base)) };
  const operations = changes(journal);
  const blobs = new Map(snapshot.blobs.map(blob => [blob.sha256, Buffer.from(blob.contentBase64, 'base64')]));
  for (const [number, operation] of operations.entries()) {
    const { staged, backup } = stagePaths(journal, number);
    await directories(workspace, posix.dirname(backup));
    if (operation.after) await freshFile(workspace, staged, blobs.get(operation.after.sha256)!);
  }
  await atomicMetadata(workspace, JOURNAL_PATH, journal);
  await copyCheckpoint(checkpoint, 'journal_prepared');
  await applyJournal(workspace, journal, snapshot, checkpoint);
}
async function recoverCopies(workspace: string) {
  const bytes = await optionalBytes(workspace, JOURNAL_PATH);
  if (!bytes) return;
  const journal: CopyJournal = JSON.parse(bytes.toString('utf8'));
  const { journalHash, ...base } = journal;
  if (journal.schema !== 'dharma.repository-package-copy-journal/v1'
    || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(journal.transactionId)
    || journalHash !== digest(canonicalize(base))) throw new Error('Managed copies journal integrity failed.');
  await verifyIndex(workspace, journal.desired);
  if (journal.previous) {
    await verifyIndex(workspace, journal.previous);
    if (journal.previous.organizationId !== journal.desired.organizationId || journal.previous.workspaceId !== journal.desired.workspaceId) {
      throw new Error('Managed copies journal identity conflict.');
    }
  }
  if (journal.previousManifestHash !== null) {
    const prior = (await snapshotFor(workspace, journal.previousManifestHash)).manifest;
    if (prior.organizationId !== journal.desired.organizationId || prior.workspaceId !== journal.desired.workspaceId
      || (journal.previous && journal.previous.snapshotHash !== journal.previousManifestHash)) throw new Error('Managed copies journal manifest conflict.');
  } else if (journal.previous) throw new Error('Managed copies journal manifest integrity failed.');
  await applyJournal(workspace, journal, await snapshotFor(workspace, journal.desired.snapshotHash));
}
async function verifyMetadata(workspace: string, journal: CopyJournal, desiredManifest: string) {
  const currentIndex = await optionalBytes(workspace, INDEX_PATH);
  const currentManifest = await optionalBytes(workspace, `${GENERATED_ROOT}/MANIFEST.json`);
  const previousManifest = journal.previousManifestHash === null ? null
    : `${canonicalize((await snapshotFor(workspace, journal.previousManifestHash)).manifest)}\n`;
  if (currentIndex && currentIndex.toString('utf8') !== `${canonicalize(journal.desired)}\n`
    && currentIndex.toString('utf8') !== `${canonicalize(journal.previous)}\n`) throw new Error('Managed copies index conflict.');
  if (!currentIndex && journal.previous) throw new Error('Managed copies missing index conflict.');
  if (currentManifest && currentManifest.toString('utf8') !== desiredManifest && currentManifest.toString('utf8') !== previousManifest) {
    throw new Error('Managed copies unmanaged manifest conflict.');
  }
  if (!currentManifest && previousManifest) throw new Error('Managed copies missing manifest conflict.');
  return currentIndex?.toString('utf8') === `${canonicalize(journal.desired)}\n` && currentManifest?.toString('utf8') === desiredManifest;
}
async function verifyCopies(workspace: string, journal: CopyJournal) {
  for (const file of journal.desired.files) {
    if (!await matches(workspace, `${GENERATED_ROOT}/${copyPath(file.path)}`, file)) throw new Error('Managed copies missing desired file conflict.');
  }
  for (const operation of changes(journal).filter(operation => !operation.after)) {
    if (await optionalBytes(workspace, `${GENERATED_ROOT}/${copyPath(operation.path)}`, DEFAULT_LIMITS.maximumFileBytes)) {
      throw new Error('Managed copies stale destination conflict.');
    }
  }
}
async function applyJournal(workspace: string, journal: CopyJournal, snapshot: RepositoryPackageSnapshot,
  checkpoint?: RepositoryPackageWriteInput['onCopyCheckpoint']) {
  const desiredManifest = `${canonicalize(snapshot.manifest)}\n`;
  const committed = await verifyMetadata(workspace, journal, desiredManifest);
  const operations = changes(journal);
  if (!committed) {
    for (const [number, operation] of operations.entries()) {
      const target = `${GENERATED_ROOT}/${copyPath(operation.path)}`;
      const { staged, backup } = stagePaths(journal, number);
      const saved = await matches(workspace, backup, operation.before);
      const targetBytes = await optionalBytes(workspace, target, DEFAULT_LIMITS.maximumFileBytes);
      const installed = !!operation.after && !!targetBytes && digest(targetBytes) === operation.after.sha256
        && await matches(workspace, staged, operation.after) && await sameFile(workspace, target, staged);
      if (targetBytes && !installed) {
        if (!operation.before || saved || !await matches(workspace, target, operation.before)) throw new Error('Managed copies unmanaged destination conflict.');
        await rename(resolve(workspace, target), resolve(workspace, backup));
        await syncDirectory(workspace, posix.dirname(target));
        await syncDirectory(workspace, posix.dirname(backup));
        await copyCheckpoint(checkpoint, 'file_backed_up');
      } else if (operation.before && !saved && !installed) throw new Error('Managed copies missing backup conflict.');
      if (operation.after && !installed) {
        if (!await matches(workspace, staged, operation.after)) throw new Error('Managed copies missing staged file conflict.');
        await directories(workspace, posix.dirname(target));
        try { await link(resolve(workspace, staged), resolve(workspace, target)); }
        catch (error) { if (errorCode(error) === 'EEXIST') throw new Error('Managed copies unmanaged destination conflict.'); throw error; }
        await syncDirectory(workspace, posix.dirname(target));
        await copyCheckpoint(checkpoint, 'file_installed');
      }
    }
    await verifyCopies(workspace, journal);
    await verifyMetadata(workspace, journal, desiredManifest);
    await atomicMetadata(workspace, INDEX_PATH, journal.desired);
    await copyCheckpoint(checkpoint, 'copies_index_written');
    await verifyMetadata(workspace, journal, desiredManifest);
    await atomicMetadata(workspace, `${GENERATED_ROOT}/MANIFEST.json`, snapshot.manifest);
    await copyCheckpoint(checkpoint, 'manifest_written');
  }
  await verifyCopies(workspace, journal);
  for (const [number, operation] of operations.entries()) {
    const { staged, backup } = stagePaths(journal, number);
    for (const [path, file] of [[staged, operation.after], [backup, operation.before]] as const) {
      if (await matches(workspace, path, file)) {
        await unlink(resolve(workspace, path));
        await syncDirectory(workspace, posix.dirname(path));
        await copyCheckpoint(checkpoint, 'cleanup_file_removed');
      }
    }
  }
  // Only empty known directories are removed; unmanaged neighbors remain untouched.
  const folders = new Set<string>();
  for (const [number, operation] of operations.entries()) {
    const { root, staged, backup } = stagePaths(journal, number);
    for (const folder of [posix.dirname(staged), posix.dirname(backup), root]) folders.add(folder);
    if (!operation.after) {
      let folder = posix.dirname(`${GENERATED_ROOT}/${copyPath(operation.path)}`);
      while (folder.startsWith(`${GENERATED_ROOT}/skills/source/`)) { folders.add(folder); folder = posix.dirname(folder); }
    }
  }
  for (const folder of [...folders].sort((a, b) => b.split('/').length - a.split('/').length || compare(a, b))) {
    try { await rmdir(await checkedPath(workspace, folder)); }
    catch (error) { if (!missing(error) && !['ENOTEMPTY', 'EEXIST'].includes(errorCode(error) || '')) throw error; }
  }
  const bytes = await readStable(workspace, JOURNAL_PATH, METADATA_LIMIT);
  if (bytes.toString('utf8') !== `${canonicalize(journal)}\n`) throw new Error('Managed copies journal conflict.');
  await unlink(resolve(workspace, JOURNAL_PATH));
  await syncDirectory(workspace, GENERATED_ROOT);
}
async function copyCheckpoint(checkpoint: RepositoryPackageWriteInput['onCopyCheckpoint'], point: RepositoryPackageCopyCheckpoint) {
  await packageEffect(currentBootstrapHostScope(), async () => {await checkpoint?.(point);});
}
function ownedLockMetadata(metadata: BigIntStats, identity: StagingIdentity) {
  return metadata.isFile() && !metadata.isSymbolicLink() && metadata.dev === identity.dev && metadata.ino === identity.ino
    && metadata.nlink >= 1n && metadata.nlink <= 2n;
}
// Cooperative release can inspect/delete only this acquired inode and nonce,
// even after ordinary setup admission closes. It never resumes journal work.
async function releaseLockFile(workspace: string, path: string, identity: StagingIdentity, text: string) {
  const scope = currentBootstrapHostScope(), parentPath = resolve(workspace, posix.dirname(path)), source = resolve(workspace, path);
  try {
    const parent = await nativeLstat(parentPath, {bigint: true});
    if (!parent.isDirectory() || parent.isSymbolicLink() || parent.dev !== identity.parentDev || parent.ino !== identity.parentIno) throw cleanupFailure();
    const metadata = await nativeLstat(source, {bigint: true}).catch(error => {if (missing(error)) return null; throw error;});
    if (!metadata) return;
    if (!ownedLockMetadata(metadata, identity)) throw cleanupFailure();
    const expected = Buffer.from(text), bytes = Buffer.alloc(expected.length + 1);
    let handle: Awaited<ReturnType<typeof open>> | undefined, before: BigIntStats | undefined;
    try {
      handle = await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | (constants.O_NONBLOCK || 0));
      before = await handle.stat({bigint: true});
      if (!ownedLockMetadata(before, identity) || before.size !== BigInt(expected.length)) throw cleanupFailure();
      let size = 0;
      while (size < bytes.length) {
        const result = await handle.read(bytes, size, bytes.length - size, size);
        if (!result.bytesRead) break;
        size += result.bytesRead;
      }
      const after = await handle.stat({bigint: true});
      if (!ownedLockMetadata(after, identity) || size !== expected.length || !bytes.subarray(0, size).equals(expected)
        || before.size !== after.size || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw cleanupFailure();
    } finally {await closeReadHandle(handle, scope);}
    const current = await nativeLstat(source, {bigint: true});
    if (!ownedLockMetadata(current, identity) || before!.size !== current.size
      || before!.mtimeNs !== current.mtimeNs || before!.ctimeNs !== current.ctimeNs) throw cleanupFailure();
    await nativeUnlink(source);
    if (process.platform !== 'win32') {
      let directory: Awaited<ReturnType<typeof open>> | undefined;
      try {
        directory = await open(parentPath, constants.O_RDONLY | (constants.O_NOFOLLOW || 0));
        const currentParent = await directory.stat({bigint: true});
        if (!currentParent.isDirectory() || currentParent.dev !== identity.parentDev || currentParent.ino !== identity.parentIno) throw cleanupFailure();
        await directory.sync();
      } finally {await closeReadHandle(directory, scope);}
    }
  } catch {throw cleanupFailure();}
}
async function withCopyLock(workspace: string, action: () => Promise<void>) {
  const scope = currentBootstrapHostScope();
  const lock = { schema: 'dharma.repository-package-copy-lock/v1', platform: process.platform, pid: process.pid, nonce: randomUUID() };
  const text = `${canonicalize(lock)}\n`;
  const temporary = `${GENERATED_ROOT}/.lock-${lock.nonce}.tmp`;
  const identity = await freshFile(workspace, temporary, text);
  let acquired = false;
  try {
    await verifyStaging(workspace, temporary, identity);
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await packageEffect(scope, async () => {await nativeLink(resolve(workspace, temporary), resolve(workspace, LOCK_PATH)); acquired = true;});
        break;
      }
      catch (error) {
        if (errorCode(error) !== 'EEXIST') throw error;
        const bytes = await readStable(workspace, LOCK_PATH, 4096);
        const existing = JSON.parse(bytes.toString('utf8'));
        if (existing.schema !== lock.schema || existing.platform !== lock.platform || !Number.isSafeInteger(existing.pid) || existing.pid < 1) {
          throw new Error('Managed copies lock conflict.');
        }
        try {await packageEffect(scope, async () => {process.kill(existing.pid, 0);}); throw new Error('Managed copies writer is active; retry later.');}
        catch (error) { if (errorCode(error) !== 'ESRCH') throw error; }
        if (!(await readStable(workspace, LOCK_PATH, 4096)).equals(bytes)) throw new Error('Managed copies lock conflict.');
        await unlink(resolve(workspace, LOCK_PATH));
      }
    }
    if (!acquired) throw new Error('Managed copies lock conflict.');
    await packageEffect(scope, action);
  } finally {
    let failed = false;
    if (acquired) try {await releaseLockFile(workspace, LOCK_PATH, identity, text);} catch {failed = true;}
    try {await releaseLockFile(workspace, temporary, identity, text);} catch {failed = true;}
    if (failed) throw cleanupFailure();
  }
}
