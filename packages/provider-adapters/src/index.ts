import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { access, mkdtemp, open, readFile, readdir, realpath, rm, stat, type FileHandle } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { EvidenceState, ProviderCapability, ProviderId } from '@dharma-ai-labs/agent-fabric-contracts';
import { validateTaskKnowledgeScope, type TaskKnowledgeScope } from './knowledge-server.js';
import { prepareProviderExecutionQualification, snapshotProviderExecutionQualification,
  type ProviderExecutionQualification, type ProviderExecutionQualificationReceipt } from './executionQualification.js';
import { providerLaunch } from './windowsNpmShim.js';

export { reportedProviderExecutionQualification, snapshotProviderExecutionQualification } from './executionQualification.js';
export type { ProviderExecutionQualification, ProviderExecutionQualificationReceipt } from './executionQualification.js';
export { createCooperativeSessionMcpServer } from './cooperative-session-server.js';
export { providerLaunch } from './windowsNpmShim.js';
export type { CooperativeSessionMcpAnswer, CooperativeSessionMcpConsumer } from './cooperative-session-server.js';

const execFileAsync = promisify(execFile);

export interface SourceRecord {
  native: Record<string, unknown>;
  sourcePath: string;
  line: number;
  workspace: string | null;
  timestamp: string | null;
  kind: string;
  coverage?: EvidenceState;
}

export interface ProviderSession {
  provider: ProviderId;
  sessionId: string;
  sourcePath: string;
  workspace: string;
  records: SourceRecord[];
  coverage: EvidenceState;
  startedAt: string;
  endedAt: string;
}

export interface DiscoveryRequest {
  workspace: string;
  roots?: string[];
  sessionIds?: string[];
  since?: Date;
  maximumSessions?: number;
  maximumBytesPerSession?: number;
  maximumRecordBytes?: number;
}

export interface ProviderAdapter {
  providerId: ProviderId;
  capability(): Promise<ProviderCapability & { skillRollback: 'available' | 'partial' | 'unavailable' }>;
  discover(request: DiscoveryRequest): Promise<ProviderSession[]>;
}

export interface ProviderExecutionResult {
  provider: ProviderId;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
  stdoutSha256: string;
  stderrSha256: string;
  failureCategory?: ProviderFailureCategory | null;
  qualificationReceipt?: ProviderExecutionQualificationReceipt;
}

export type ProviderFailureCategory = 'quota' | 'authentication' | 'model_unavailable' | 'transport' | 'timeout' | 'unknown';

export function providerFailureCategory(input: {
  provider: ProviderId; exitCode: number | null; timedOut: boolean; stdout: string; stderr: string;
}): ProviderFailureCategory | null {
  if (input.timedOut) return 'timeout';
  if (input.exitCode === 0) return null;
  const messages: string[] = [input.stderr.slice(-32_768)];
  if (input.provider === 'codex' || input.provider === 'claude') {
    for (const line of input.stdout.slice(-262_144).split(/\r?\n/)) {
      if (line.length > 32_768) continue;
      try {
        const event = JSON.parse(line) as { type?: unknown; message?: unknown; error?: { message?: unknown } };
        if (event.type === 'error' || event.type === 'turn.failed') {
          if (typeof event.message === 'string') messages.push(event.message);
          if (typeof event.error?.message === 'string') messages.push(event.error.message);
        }
      } catch { /* Non-JSON output is not a structured provider error. */ }
    }
  }
  const diagnostic = messages.join('\n').slice(-65_536);
  if (/usage limit|quota exceeded|rate limit|too many requests|insufficient credits|insufficient quota|billing limit/i.test(diagnostic)) return 'quota';
  if (/authentication required|not logged in|log in to|login required|unauthori[sz]ed|invalid api key|oauth.*(?:expired|failed)|invalid token/i.test(diagnostic)) return 'authentication';
  if (/model not found|unknown model|model .* unavailable|unsupported model|model .* does not exist/i.test(diagnostic)) return 'model_unavailable';
  if (/connection refused|connection reset|network error|dns error|econnrefused|enotfound|fetch failed/i.test(diagnostic)) return 'transport';
  return 'unknown';
}

export function hasClaudeRequiredSkillReads(stdout: string, requiredPaths: string[]): boolean {
  const comparable = (path: string) => (process.platform === 'win32' ? resolve(path).toLowerCase() : resolve(path));
  const pendingReads = new Map<string, string>();
  const completedReads = new Set<string>();
  for (const line of stdout.split(/\r?\n/)) {
    let event: { message?: { content?: unknown } };
    try { event = JSON.parse(line); } catch { continue; }
    const content = event?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content as Array<Record<string, unknown>>) {
      const filePath = (block?.input as { file_path?: unknown } | undefined)?.file_path;
      if (block?.type === 'tool_use' && block.name === 'Read' && typeof block.id === 'string' && typeof filePath === 'string') {
        pendingReads.set(block.id, comparable(filePath));
      } else if (block?.type === 'tool_result' && block.is_error !== true) {
        const path = pendingReads.get(String(block.tool_use_id));
        if (path) completedReads.add(path);
      }
    }
  }
  return requiredPaths.every(path => completedReads.has(comparable(path)));
}

export function hasVerifiedCodexKnowledgeRead(stdout: string, scope: TaskKnowledgeScope): boolean {
  for (const line of stdout.split(/\r?\n/)) {
    if (line.length > 131_072) continue;
    let event: {
      type?: unknown;
      item?: { type?: unknown; server?: unknown; tool?: unknown; status?: unknown;
        error?: unknown; result?: { content?: Array<{ type?: unknown; text?: unknown }> } };
    };
    try { event = JSON.parse(line); } catch { continue; }
    const item = event.item;
    if (event.type !== 'item.completed' || item?.type !== 'mcp_tool_call'
      || item.server !== 'dharma_task_knowledge' || item.status !== 'completed'
      || item.error || !Array.isArray(item.result?.content)
      || !['read_document', 'catalog_search', 'catalog_concept'].includes(String(item.tool))) continue;
    for (const block of item.result.content) {
      if (block.type !== 'text' || typeof block.text !== 'string' || block.text.length > 65_536) continue;
      try {
        const value = JSON.parse(block.text) as { sha256?: unknown; catalogSha256?: unknown };
        if (item.tool === 'read_document'
          && (value.sha256 === scope.manifestSha256 || value.sha256 === scope.catalogSha256)) return true;
        if ((item.tool === 'catalog_search' || item.tool === 'catalog_concept')
          && value.catalogSha256 === scope.catalogSha256) return true;
      } catch { /* Tool errors are not verified document reads. */ }
    }
  }
  return false;
}

export type ProviderProcessRunner = (input: {
  command: string; argv: string[]; cwd: string; stdin: string; timeoutMs: number; signal?: AbortSignal;
  completeOnResultJson?: boolean;
  environment?: Record<string, string>;
}) => Promise<{ exitCode: number | null; signal: NodeJS.Signals | null; timedOut: boolean; stdout: Buffer; stderr: Buffer }>;

/**
 * The global npm bin directory of the Codex that started this process, or null. Codex runs commands through a login
 * shell (`bash -lc`), and a login shell can reset PATH (Debian's /etc/profile does), so a codex under a per-user npm
 * prefix such as ~/.npm-global is then not on PATH for the setup it runs. Codex's npm launcher names its package root
 * in CODEX_MANAGED_PACKAGE_ROOT; only the npm global layout `<prefix>/lib/node_modules/@openai/codex` is used, and
 * its `<prefix>/bin` goes after every PATH entry, so it only matters when no other codex is found. The Linux PATH
 * protection checks still apply to it.
 */
function codexNpmBinDirectory(packageRoot: string | undefined): string | null {
  if (typeof packageRoot !== 'string' || !isAbsolute(packageRoot)) return null;
  const scope = dirname(packageRoot), modules = dirname(scope), lib = dirname(modules);
  if (basename(packageRoot) !== 'codex' || basename(scope) !== '@openai' || basename(modules) !== 'node_modules'
    || basename(lib) !== 'lib') return null;
  const bin = join(dirname(lib), 'bin');
  // An nvm, fnm or asdf prefix holds its own node, which runs that codex. The Linux launcher accepts a codex only
  // beside the node that runs the CLI, so such a prefix is used only when its node is this process's node.
  const prefixNode = join(bin, 'node');
  try {
    if (existsSync(prefixNode) && realpathSync(prefixNode) !== realpathSync(process.execPath)) return null;
  } catch {
    return null;
  }
  return bin;
}

export function providerProcessEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const allowed = [
    'PATH', 'Path', 'HOME', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA', 'TMP', 'TEMP', 'TMPDIR',
    'SHELL', 'COMSPEC', 'SYSTEMROOT', 'WINDIR', 'PATHEXT', 'LANG', 'LC_ALL', 'TERM',
    'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'AGY_CONFIG_DIR', 'HERMES_HOME',
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const name of allowed) {
    if (typeof source[name] === 'string') env[name] = source[name];
  }
  const pathName = typeof env.PATH === 'string' ? 'PATH' : typeof env.Path === 'string' ? 'Path' : 'PATH';
  const home = source.HOME || source.USERPROFILE || homedir();
  const localBin = resolve(home, '.local', 'bin');
  const pathEntries = (env[pathName] || '').split(delimiter).filter(Boolean);
  if (!pathEntries.includes(localBin)) pathEntries.push(localBin);
  const codexBin = codexNpmBinDirectory(source.CODEX_MANAGED_PACKAGE_ROOT);
  if (codexBin && !pathEntries.includes(codexBin)) pathEntries.push(codexBin);
  env[pathName] = pathEntries.join(delimiter);
  env.NO_COLOR = '1';
  env.DHARMA_AGENT_FABRIC_TASK = '1';
  return env;
}

function terminateProcessTree(child: ReturnType<typeof spawn>, force: boolean) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(child.pid), '/t', ...(force ? ['/f'] : [])], {
      windowsHide: true,
      stdio: 'ignore',
    });
    killer.unref();
    child.kill(force ? 'SIGKILL' : 'SIGTERM');
    return;
  }
  try { process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM'); }
  catch { child.kill(force ? 'SIGKILL' : 'SIGTERM'); }
}

export const defaultProcessRunner: ProviderProcessRunner = (input) => new Promise((accept, reject) => {
  const env = { ...providerProcessEnvironment(), ...(input.environment || {}) };
  const launch = providerLaunch(input.command, input.argv, env);
  const child = spawn(launch.command, launch.argv, {
    cwd: input.cwd, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    env,
    detached: process.platform !== 'win32',
  });
  const maximum = 5_000_000;
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let timedOut = false;
  let terminalResultCode: number | null = null;
  let terminalEscalation: NodeJS.Timeout | undefined;
  let pendingJson = '';
  const collect = (target: Buffer[], chunk: Buffer, current: number) => {
    if (current < maximum) target.push(chunk.subarray(0, Math.max(0, maximum - current)));
    return current + chunk.length;
  };
  child.stdout.on('data', (chunk: Buffer) => {
    stdoutBytes = collect(stdout, chunk, stdoutBytes);
    if (!input.completeOnResultJson || terminalResultCode !== null) return;
    pendingJson += chunk.toString('utf8');
    const complete = (line: string): boolean => {
      try {
        const event = JSON.parse(line) as { type?: unknown; is_error?: unknown; subtype?: unknown };
        const type = String(event.type || '');
        if (!['result', 'turn.completed', 'turn.failed'].includes(type)) return false;
        terminalResultCode = type === 'turn.failed'
          || event.is_error === true
          || String(event.subtype || '').includes('error')
          ? 1
          : 0;
        terminateProcessTree(child, false);
        terminalEscalation = setTimeout(() => terminateProcessTree(child, true), 1_000);
        terminalEscalation.unref();
        return true;
      } catch {
        return false;
      }
    };
    const lines = pendingJson.split(/\r?\n/);
    pendingJson = lines.pop() || '';
    for (const line of lines) {
      if (complete(line)) break;
    }
    if (terminalResultCode === null && complete(pendingJson)) pendingJson = '';
  });
  child.stderr.on('data', (chunk: Buffer) => { stderrBytes = collect(stderr, chunk, stderrBytes); });
  let escalation: NodeJS.Timeout | undefined;
  const cancel = () => {
    terminateProcessTree(child, false);
    escalation = setTimeout(() => terminateProcessTree(child, true), 1_000);
    escalation.unref();
  };
  input.signal?.addEventListener('abort', cancel, { once: true });
  const timeout = setTimeout(() => { timedOut = true; terminateProcessTree(child, true); }, input.timeoutMs);
  child.once('error', reject);
  child.once('close', (exitCode, signal) => {
    clearTimeout(timeout);
    if (terminalEscalation) clearTimeout(terminalEscalation);
    if (escalation) clearTimeout(escalation);
    input.signal?.removeEventListener('abort', cancel);
    accept({
      exitCode: terminalResultCode ?? exitCode,
      signal: terminalResultCode === null ? signal : null,
      timedOut,
      stdout: Buffer.concat(stdout),
      stderr: Buffer.concat(stderr),
    });
  });
  child.stdin.end(input.stdin);
});

function windowsArgumentUnits(argument: string): number {
  if (argument.length === 0) return 2;
  if (!/[ \t"]/.test(argument)) return argument.length;
  // Match libuv's non-verbatim quoting, counting UTF-16 units, not bytes.
  let units = argument.length + 2;
  let escapeBackslashes = true;
  for (let index = argument.length - 1; index >= 0; index--) {
    if (argument[index] === '\\' && escapeBackslashes) units++;
    else if (argument[index] === '"') { units++; escapeBackslashes = true; }
    else escapeBackslashes = false;
  }
  return units;
}

export async function executeProviderTask(input: {
  provider: ProviderId;
  workspace: string;
  instructions: string;
  artifactContext?: string;
  timeoutSeconds: number;
  allowedCommandArgv: string[][];
  allowWrites: boolean;
  taskKnowledge?: TaskKnowledgeScope;
  requiredSkillPaths?: string[];
  externalIdempotencyKey?: string;
  actionDigest?: string;
  signal?: AbortSignal;
  runner?: ProviderProcessRunner;
  qualification?: ProviderExecutionQualification;
}): Promise<ProviderExecutionResult> {
  const qualification = input.qualification === undefined ? undefined
    : snapshotProviderExecutionQualification(input.qualification);
  if (!insideWorkspace(input.workspace, input.workspace)) throw new Error('Provider workspace is invalid.');
  if (!input.instructions.trim() || input.instructions.length > 20_000) throw new Error('Provider task instructions are invalid.');
  if (input.artifactContext !== undefined
    && (typeof input.artifactContext !== 'string' || input.artifactContext.length > 256_000)) {
    throw new Error('Provider artifact context is invalid.');
  }
  const instructions = input.instructions + (input.artifactContext ?? '');
  if (input.taskKnowledge) {
    validateTaskKnowledgeScope(input.taskKnowledge);
    if (input.provider !== 'codex' || input.allowWrites
      || resolve(input.taskKnowledge.directory) !== resolve(input.workspace, '.dharma-task-knowledge')) {
      throw new Error('Task knowledge tool requires the bounded read-only Codex workspace.');
    }
  }
  const runner = input.runner || defaultProcessRunner;
  let command: string;
  let argv: string[];
  let stdin = instructions;
  let temporaryDirectory: string | null = null;
  let agyLogPath: string | null = null;
  let providerEnvironment: Record<string, string> = {};
  if (input.provider === 'codex') {
    command = 'codex';
    const configuredModel = (process.env.DHARMA_CODEX_MODEL || '').trim();
    if (configuredModel && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(configuredModel)) {
      throw new Error('DHARMA_CODEX_MODEL is invalid.');
    }
    const knowledgeConfig = input.taskKnowledge ? [
      '-c', `mcp_servers.dharma_task_knowledge.command=${JSON.stringify(process.execPath)}`,
      '-c', `mcp_servers.dharma_task_knowledge.args=${JSON.stringify([
        fileURLToPath(new URL('./knowledge-server.js', import.meta.url)),
        input.taskKnowledge.directory, input.taskKnowledge.manifestSha256, input.taskKnowledge.catalogSha256,
      ])}`,
      '-c', 'mcp_servers.dharma_task_knowledge.required=true',
      '-c', 'mcp_servers.dharma_task_knowledge.default_tools_approval_mode="auto"',
      '-c', 'mcp_servers.dharma_task_knowledge.enabled_tools=["read_document","catalog_search","catalog_concept"]',
    ] : [];
    argv = input.allowWrites
      ? ['exec', '--ignore-user-config', '--json', '--ignore-rules', ...(configuredModel ? ['--model', configuredModel] : []), '--color', 'never', '--sandbox', 'workspace-write', '-c', 'sandbox_workspace_write.network_access=false', '-C', input.workspace, '-']
      : ['exec', '--ignore-user-config', '--json', '--ignore-rules', ...(configuredModel ? ['--model', configuredModel] : []), '--color', 'never', '--sandbox', 'read-only', ...knowledgeConfig, '-C', input.workspace, '-'];
  } else if (input.provider === 'claude') {
    command = 'claude';
    const configuredModel = (process.env.DHARMA_CLAUDE_MODEL || '').trim();
    if (configuredModel && !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(configuredModel)) {
      throw new Error('DHARMA_CLAUDE_MODEL is invalid.');
    }
    const bashTools = input.allowedCommandArgv.map((parts) => `Bash(${parts.join(' ')})`);
    const allowedTools = input.allowWrites ? ['Read', 'Edit', 'Write', ...bashTools] : ['Read', ...bashTools];
    // --allowedTools only pre-approves tools; --tools removes every other built-in
    // tool, so Edit and Write do not exist for a read-only task. Glob and Grep
    // only read and need no approval inside the worktree. acceptEdits also
    // auto-approves edits and filesystem shell commands such as touch, so a
    // read-only task uses dontAsk, which denies any built-in tool call that
    // --allowedTools does not pre-approve. These flags limit built-in tools only.
    // Allow rules from the settings sources Claude loads (user and project), MCP
    // tools and project hooks are not limited here.
    const availableTools = [
      'Read', 'Glob', 'Grep',
      ...(input.allowWrites ? ['Edit', 'Write'] : []),
      ...(bashTools.length > 0 ? ['Bash'] : []),
    ];
    argv = [
      '--print', '--verbose', '--safe-mode', '--no-session-persistence',
      ...(configuredModel ? ['--model', configuredModel] : []),
      '--input-format', 'text', '--output-format', 'stream-json',
      '--permission-mode', input.allowWrites ? 'acceptEdits' : 'dontAsk',
      '--tools', availableTools.join(','),
      '--allowedTools', allowedTools.join(','), '--disallowedTools', 'WebFetch,WebSearch',
    ];
  } else if (input.provider === 'agy') {
    if (input.allowWrites) {
      throw new Error('Agy write tasks are disabled because its supported CLI does not expose a path and command allowlist.');
    }
    if (input.allowedCommandArgv.length > 0) {
      throw new Error('Agy tasks cannot receive registered shell commands.');
    }
    command = 'agy';
    temporaryDirectory = await mkdtemp(resolve(tmpdir(), 'dharma-agy-task-'));
    agyLogPath = resolve(temporaryDirectory, 'agy.log');
    // Agy's sandbox and plan mode are the structural boundary. The prompt is
    // defense in depth and must not be treated as delegated write authority.
    const guardedInstructions = [
      'Operate only inside the current repository. Use file-reading tools only. Do not modify files, run shell commands, use the network, or inspect parent/sibling directories.',
      instructions,
    ].join('\n\n');
    argv = [
      '--new-project',
      '--print', guardedInstructions,
      '--output-format', 'json',
      '--sandbox',
      '--mode', 'plan',
      '--log-file', agyLogPath,
      '--print-timeout', `${Math.min(Math.max(input.timeoutSeconds, 1), 3_600)}s`,
    ];
    stdin = '';
  } else {
    if (input.allowWrites) {
      throw new Error('Hermes write tasks are disabled because its safe mode does not expose a Dharma-verifiable path allowlist.');
    }
    if (input.allowedCommandArgv.length > 0) {
      throw new Error('Hermes tasks cannot receive registered shell commands.');
    }
    command = 'hermes';
    temporaryDirectory = await mkdtemp(resolve(tmpdir(), 'dharma-hermes-task-'));
    const usagePath = resolve(temporaryDirectory, 'usage.json');
    const configuredProvider = (process.env.DHARMA_HERMES_PROVIDER || '').trim();
    const configuredModel = (process.env.DHARMA_HERMES_MODEL || '').trim();
    const configuredVertexProject = (process.env.DHARMA_HERMES_VERTEX_PROJECT_ID || '').trim();
    const configuredVertexRegion = (process.env.DHARMA_HERMES_VERTEX_REGION || '').trim();
    if (configuredProvider && !/^[a-z0-9][a-z0-9-]{0,63}$/.test(configuredProvider)) {
      throw new Error('DHARMA_HERMES_PROVIDER is invalid.');
    }
    if (configuredModel && !/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,191}$/.test(configuredModel)) {
      throw new Error('DHARMA_HERMES_MODEL is invalid.');
    }
    if (configuredVertexProject && !/^[a-z][a-z0-9-]{4,62}$/.test(configuredVertexProject)) {
      throw new Error('DHARMA_HERMES_VERTEX_PROJECT_ID is invalid.');
    }
    if (configuredVertexRegion && !/^(?:global|[a-z]+-[a-z]+[0-9])$/.test(configuredVertexRegion)) {
      throw new Error('DHARMA_HERMES_VERTEX_REGION is invalid.');
    }
    providerEnvironment = {
      ...(configuredVertexProject ? { VERTEX_PROJECT_ID: configuredVertexProject } : {}),
      ...(configuredVertexRegion ? { VERTEX_REGION: configuredVertexRegion } : {}),
    };
    const guardedInstructions = [
      'Operate only inside the current repository. Remain in safe mode. Read files only. Do not modify files, run shell commands, use the network, or inspect parent or sibling directories.',
      instructions,
    ].join('\n\n');
    argv = [
      '--ignore-user-config', '--safe-mode', '--usage-file', usagePath,
      ...(configuredProvider ? ['--provider', configuredProvider] : []),
      ...(configuredModel ? ['--model', configuredModel] : []),
      '--oneshot', guardedInstructions,
    ];
    stdin = '';
  }
  try {
    if (input.provider === 'agy' || input.provider === 'hermes') {
      const argumentsSize = process.platform === 'win32'
        ? [command, ...argv].reduce((sum, argument) => sum + windowsArgumentUnits(argument) + 1, 0)
        : [command, ...argv].reduce((sum, argument) => sum + Buffer.byteLength(argument, 'utf8') + 1, 0);
      if (argumentsSize > (process.platform === 'win32' ? 32_760 : 65_536)) {
        throw new Error('Provider argument size exceeds the supported platform limit.');
      }
    }
    const call: Parameters<ProviderProcessRunner>[0] = {
      command, argv, cwd: input.workspace, stdin,
      timeoutMs: Math.min(Math.max(input.timeoutSeconds, 1), 3_600) * 1_000,
      signal: input.signal,
      completeOnResultJson: input.provider === 'claude' || input.provider === 'codex',
      environment: {
        ...providerEnvironment,
        ...(input.externalIdempotencyKey ? { DHARMA_EXTERNAL_IDEMPOTENCY_KEY: input.externalIdempotencyKey } : {}),
        ...(input.actionDigest ? { DHARMA_ACTION_DIGEST: input.actionDigest } : {}),
      },
    };
    const qualify = qualification ? prepareProviderExecutionQualification(qualification, call, {
      provider: input.provider, injected: Boolean(input.runner),
      allowedCommandArgv: input.allowedCommandArgv, allowWrites: input.allowWrites,
    }) : undefined;
    const result = await runner(call);
    let stderr = result.stderr.toString('utf8');
    let exitCode = result.exitCode;
    if (input.provider === 'codex' && input.taskKnowledge && exitCode === 0
      && !hasVerifiedCodexKnowledgeRead(result.stdout.toString('utf8'), input.taskKnowledge)) {
      exitCode = 1;
      stderr = `${stderr}${stderr ? '\n' : ''}task_knowledge_not_read: no completed, hash-verified task knowledge tool call.`;
    }
    if (input.provider === 'claude' && input.requiredSkillPaths?.length && exitCode === 0
      && !hasClaudeRequiredSkillReads(result.stdout.toString('utf8'), input.requiredSkillPaths)) {
      exitCode = 1;
      stderr = `${stderr}${stderr ? '\n' : ''}required_skill_not_read: no completed Read of every required skill file.`;
    }
    if (input.provider === 'agy') {
      let log = '';
      try { log = await readFile(agyLogPath!, 'utf8'); } catch {}
      const stdout = result.stdout.toString('utf8');
      const diagnostic = `${stdout}\n${stderr}\n${log}`;
      const userFacingDiagnostic = `${stdout}\n${stderr}`;
      let structuredStatus: string | null = null;
      try {
        const parsed = JSON.parse(stdout) as { status?: unknown };
        if (typeof parsed.status === 'string') structuredStatus = parsed.status.toUpperCase();
      } catch {}
      if (/not logged into antigravity|auth(?:entication)? (?:timed out|required|failed)|please (?:log in|authenticate)|oauth.*(?:failed|expired)/i.test(userFacingDiagnostic)
        || /no output produced.*auto-denied/i.test(diagnostic)
        || structuredStatus !== 'SUCCESS'
        || (result.exitCode === 0 && !stdout.trim())) {
        exitCode = 1;
        stderr = `${stderr}${stderr ? '\n' : ''}Agy authentication or execution failed. Run agy interactively to authenticate this device.`;
      }
    } else if (input.provider === 'hermes' && result.exitCode === 0) {
      const stdout = result.stdout.toString('utf8').trim();
      const providerFailure = /API call failed after \d+ retries|Parameter validation failed|Invalid length for parameter modelId|configure an inference provider/i.test(stdout);
      if (!stdout || providerFailure) {
        exitCode = 1;
        stderr = `${stderr}${stderr ? '\n' : ''}${providerFailure
          ? 'Hermes inference failed before returning a task result.'
          : 'Hermes returned no task result. Configure an inference provider with hermes model.'}`;
      }
    }
    const stderrBuffer = Buffer.from(stderr, 'utf8');
    const stdout = result.stdout.toString('utf8');
    const execution: ProviderExecutionResult = {
      provider: input.provider, exitCode, signal: result.signal, timedOut: result.timedOut,
      stdout, stderr,
      stdoutSha256: `sha256:${createHash('sha256').update(result.stdout).digest('hex')}`,
      stderrSha256: `sha256:${createHash('sha256').update(stderrBuffer).digest('hex')}`,
      failureCategory: providerFailureCategory({ provider: input.provider, exitCode, timedOut: result.timedOut, stdout, stderr }),
    };
    if (qualify) execution.qualificationReceipt = qualify(execution);
    return execution;
  } finally {
    if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true });
  }
}

export async function executableVersion(
  command: string,
  source: NodeJS.ProcessEnv = process.env,
  probe?: (
    executable: string,
    argv: string[],
    options: { encoding: 'utf8'; timeout: number; env: NodeJS.ProcessEnv; windowsHide: boolean },
  ) => { status: number | null; stdout: string; stderr: string },
): Promise<string | null> {
  const run = probe || (await import('node:child_process')).spawnSync;
  const env = providerProcessEnvironment(source);
  const launch = providerLaunch(command, ['--version'], env);
  const result = run(launch.command, launch.argv, { encoding: 'utf8', timeout: 5_000, env, windowsHide: true });
  if (result.status !== 0) return null;
  const stdout = typeof result.stdout === 'string' ? result.stdout : result.stdout?.toString('utf8') || '';
  const stderr = typeof result.stderr === 'string' ? result.stderr : result.stderr?.toString('utf8') || '';
  return (stdout || stderr).trim().split('\n')[0] || null;
}

type SynchronousProbe = (
  executable: string,
  argv: string[],
  options: { encoding: 'utf8'; timeout: number; env: NodeJS.ProcessEnv; windowsHide: boolean },
) => { status: number | null; stdout: string | Buffer; stderr: string | Buffer };

function probeText(value: string | Buffer): string {
  return typeof value === 'string' ? value : value.toString('utf8');
}

export async function providerTaskReadiness(
  provider: Extract<ProviderId, 'codex' | 'claude'>,
  command: string,
  source: NodeJS.ProcessEnv = process.env,
  probe?: SynchronousProbe,
): Promise<'available' | 'partial'> {
  const run = probe || (await import('node:child_process')).spawnSync;
  const env = providerProcessEnvironment(source);
  const launch = providerLaunch(command, provider === 'claude' ? ['auth', 'status'] : ['login', 'status'], env);
  const result = run(launch.command, launch.argv, { encoding: 'utf8', timeout: 5_000, env, windowsHide: true });
  const stdout = probeText(result.stdout);
  const stderr = probeText(result.stderr);
  if (result.status !== 0) return 'partial';
  if (provider === 'claude') {
    try {
      const parsed = JSON.parse(stdout) as { loggedIn?: unknown };
      return parsed.loggedIn === true ? 'available' : 'partial';
    } catch {
      return 'partial';
    }
  }
  return /logged in/i.test(`${stdout}\n${stderr}`) ? 'available' : 'partial';
}

function insideWorkspace(workspace: string, candidate: string): boolean {
  const normalizeHostPath = (value: string): string => {
    const slashed = value.replaceAll('\\', '/');
    const wsl = slashed.match(/^\/{2}wsl\.localhost\/[^/]+(\/.*)$/i);
    if (wsl?.[1]) return wsl[1];
    const drive = slashed.match(/^([A-Za-z]):\/(.*)$/);
    if (drive?.[1] && drive[2] && process.platform !== 'win32') {
      return `/mnt/${drive[1].toLowerCase()}/${drive[2]}`;
    }
    return value;
  };
  const route = relative(resolve(normalizeHostPath(workspace)), resolve(normalizeHostPath(candidate)));
  return route === '' || (!route.startsWith('..') && !isAbsolute(route));
}

function findString(record: Record<string, unknown>, keys: string[]): string | null {
  const queue: unknown[] = [record];
  let visited = 0;
  while (queue.length > 0 && visited < 200) {
    const value = queue.shift();
    visited += 1;
    if (!value || typeof value !== 'object') continue;
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (keys.includes(key) && typeof child === 'string' && child.length > 0) return child;
      if (child && typeof child === 'object') queue.push(child);
    }
  }
  return null;
}

function normalizeTimestamp(value: string | null, fallback: Date): string {
  const parsed = value ? Date.parse(value) : Number.NaN;
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : fallback.toISOString();
}

// A session's time range comes from its records' own timestamps. Record order is
// not time order (Claude writes attachments a millisecond before their message),
// and file birthtime/mtime are only a fallback for sessions with no timestamp.
function recordTimeRange(records: SourceRecord[], fallbackStart: Date, fallbackEnd: Date) {
  let earliest = Number.POSITIVE_INFINITY;
  let latest = Number.NEGATIVE_INFINITY;
  for (const record of records) {
    const parsed = record.timestamp ? Date.parse(record.timestamp) : Number.NaN;
    if (!Number.isFinite(parsed)) continue;
    earliest = Math.min(earliest, parsed);
    latest = Math.max(latest, parsed);
  }
  if (!Number.isFinite(earliest)) {
    return { startedAt: fallbackStart.toISOString(), endedAt: fallbackEnd.toISOString() };
  }
  return { startedAt: new Date(earliest).toISOString(), endedAt: new Date(latest).toISOString() };
}

function contentBlockTypes(record: Record<string, unknown>): string[] {
  const message = record.message && typeof record.message === 'object'
    ? record.message as Record<string, unknown>
    : {};
  return Array.isArray(message.content)
    ? message.content.map((block) => block && typeof block === 'object' ? (block as Record<string, unknown>).type : null)
      .filter((type): type is string => typeof type === 'string')
    : [];
}

// Claude Code session records carry tool calls and results inside assistant and
// user messages, plus a "tools-used" summary that repeats calls already recorded.
function claudeSessionRecordKind(record: Record<string, unknown>): string {
  if (record.type === 'assistant' && contentBlockTypes(record).includes('tool_use')) return 'tool_call';
  if (record.type === 'user' && contentBlockTypes(record).includes('tool_result')) return 'tool_result';
  if (record.type === 'tools-used') return 'metadata';
  return inferKind(record);
}

function inferKind(record: Record<string, unknown>): string {
  const payload = record.payload && typeof record.payload === 'object'
    ? record.payload as Record<string, unknown>
    : {};
  const item = payload.item && typeof payload.item === 'object'
    ? payload.item as Record<string, unknown>
    : {};
  const raw = [payload.type, payload.role, item.type, item.role, record.type, record.kind, record.event_type, record.role]
    .filter((value): value is string => typeof value === 'string')
    .join(' ')
    .toLowerCase();
  if (raw.includes('user')) return 'user_message';
  if (raw.includes('assistant') || raw.includes('agent')) return 'agent_message';
  if (raw.includes('tool') && (raw.includes('result') || raw.includes('end') || raw.includes('output'))) return 'tool_result';
  if (raw.includes('function_call_output') || raw.includes('patch_apply_end')) return 'tool_result';
  if (raw.includes('tool') || raw.includes('function_call') || raw.includes('patch_apply')) return 'tool_call';
  if (raw.includes('command') || raw.includes('shell')) return 'command';
  if (raw.includes('error')) return 'error';
  if (raw.includes('retry')) return 'retry';
  return 'metadata';
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function providerRecord(input: {
  native: Record<string, unknown>;
  workspace: string;
  line: number;
  timestamp: string;
  kind?: string;
}): SourceRecord {
  return {
    native: stripProtectedNativeContent(input.native) as Record<string, unknown>,
    sourcePath: 'dharma-task-receipt',
    line: input.line,
    workspace: input.workspace,
    timestamp: input.timestamp,
    kind: input.kind || inferKind(input.native),
    coverage: 'observed',
  };
}

function claudeExecutionRecords(input: {
  stdout: string;
  workspace: string;
  startedAt: string;
  endedAt: string;
}): SourceRecord[] {
  const records: SourceRecord[] = [];
  let line = 0;
  let finalTextObserved = false;
  for (const rawLine of input.stdout.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    line += 1;
    let event: Record<string, unknown>;
    try { event = object(JSON.parse(rawLine)); } catch { continue; }
    const eventType = String(event.type || '');
    const message = object(event.message);
    const content = Array.isArray(message.content) ? message.content : [];
    if (eventType === 'assistant') {
      for (const [contentIndex, rawBlock] of content.entries()) {
        const block = object(rawBlock);
        const blockType = String(block.type || '');
        if (blockType === 'tool_use') {
          records.push(providerRecord({
            native: {
              type: 'tool_call',
              providerEventType: eventType,
              toolUseId: block.id,
              toolName: block.name,
              input: block.input,
            },
            workspace: input.workspace,
            line: line * 1_000 + contentIndex,
            timestamp: input.startedAt,
            kind: 'tool_call',
          }));
        } else if (blockType === 'text' && typeof block.text === 'string' && block.text.trim()) {
          finalTextObserved = true;
          records.push(providerRecord({
            native: { type: 'agent_message', role: 'assistant', content: block.text },
            workspace: input.workspace,
            line: line * 1_000 + contentIndex,
            timestamp: input.endedAt,
            kind: 'agent_message',
          }));
        }
      }
    } else if (eventType === 'user') {
      for (const [contentIndex, rawBlock] of content.entries()) {
        const block = object(rawBlock);
        if (String(block.type || '') !== 'tool_result') continue;
        records.push(providerRecord({
          native: {
            type: 'tool_result',
            role: 'tool',
            toolUseId: block.tool_use_id,
            isError: block.is_error === true,
            content: block.content,
          },
          workspace: input.workspace,
          line: line * 1_000 + contentIndex,
          timestamp: input.endedAt,
          kind: 'tool_result',
        }));
      }
    } else if (eventType === 'result' && !finalTextObserved && typeof event.result === 'string' && event.result.trim()) {
      records.push(providerRecord({
        native: { type: 'agent_message', role: 'assistant', content: event.result },
        workspace: input.workspace,
        line: line * 1_000,
        timestamp: input.endedAt,
        kind: 'agent_message',
      }));
      finalTextObserved = true;
    }
  }
  return records;
}

export function providerExecutionRecords(input: {
  provider: ProviderId;
  stdout: string;
  workspace: string;
  startedAt: string;
  endedAt: string;
}): SourceRecord[] {
  const claudeRecords = input.provider === 'claude' ? claudeExecutionRecords(input) : [];
  if (claudeRecords.length > 0) return claudeRecords;

  const records: SourceRecord[] = [];
  let line = 0;
  for (const rawLine of input.stdout.split(/\r?\n/)) {
    if (!rawLine.trim()) continue;
    line += 1;
    let native: Record<string, unknown>;
    try { native = object(JSON.parse(rawLine)); } catch { continue; }
    const kind = inferKind(native);
    if (kind === 'metadata') continue;
    records.push(providerRecord({
      native,
      workspace: input.workspace,
      line,
      timestamp: kind === 'agent_message' ? input.endedAt : input.startedAt,
      kind,
    }));
  }
  if (records.length > 0) return records;
  return [providerRecord({
    native: { type: 'agent_message', role: 'assistant', content: input.stdout },
    workspace: input.workspace,
    line: 1,
    timestamp: input.endedAt,
    kind: 'agent_message',
  })];
}

const PROTECTED_NATIVE_FIELDS = new Set([
  'encrypted_content',
  'encryptedContent',
  'encrypted_reasoning',
  'encryptedReasoning',
]);

function stripProtectedNativeContent(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripProtectedNativeContent);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>)
    .filter(([key]) => !PROTECTED_NATIVE_FIELDS.has(key))
    .map(([key, child]) => [key, stripProtectedNativeContent(child)]));
}

async function jsonlFiles(root: string): Promise<string[]> {
  try { await access(root); } catch { return []; }
  const rootStat = await stat(root);
  if (rootStat.isFile()) return root.endsWith('.jsonl') ? [root] : [];
  const output: string[] = [];
  const queue = [root];
  while (queue.length > 0) {
    const current = queue.pop()!;
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const path = resolve(current, entry.name);
      if (entry.isDirectory()) queue.push(path);
      else if (entry.name.endsWith('.jsonl') && entry.isFile()) output.push(path);
      else if (entry.name.endsWith('.jsonl') && entry.isSymbolicLink() && (await stat(path)).isFile()) {
        output.push(await realpath(path));
      }
    }
  }
  return output.sort();
}

async function boundedJsonlLines(
  path: string,
  size: number,
  maximumBytes: number,
): Promise<{ lines: string[]; tailOffset: number | null }> {
  const handle = await open(path, 'r');
  try {
    async function readRange(position: number, length: number): Promise<Buffer> {
      const buffer = Buffer.alloc(length);
      let offset = 0;
      while (offset < length) {
        const {bytesRead} = await handle.read(buffer, offset, length - offset, position + offset);
        if (!Number.isSafeInteger(bytesRead) || bytesRead < 1 || bytesRead > length - offset) {
          throw new Error('provider_session_source_changed');
        }
        offset += bytesRead;
      }
      return buffer;
    }
    if (size <= maximumBytes) {
      const buffer = await readRange(0, size);
      return { lines: buffer.toString('utf8').split(/\r?\n/).filter(Boolean), tailOffset: null };
    }
    const headSize = Math.min(1_048_576, Math.floor(maximumBytes / 2));
    const tailSize = maximumBytes - headSize;
    const head = await readRange(0, headSize);
    const tail = await readRange(size - tailSize, tailSize);
    const headLines = head.toString('utf8').split(/\r?\n/);
    headLines.pop();
    const tailLines = tail.toString('utf8').split(/\r?\n/);
    tailLines.shift();
    const boundedHead = headLines.filter(Boolean);
    return { lines: [...boundedHead, ...tailLines.filter(Boolean)], tailOffset: boundedHead.length };
  } finally {
    await handle.close();
  }
}

// The fields that state a provider session's working directory: a record's own top-level `cwd`
// (Claude writes it on each record), and for Codex the session header and each turn's context.
// Paths inside tool inputs and outputs are content, not context, and never bind a record.
function contextWorkspace(provider: 'claude' | 'codex', native: Record<string, unknown>): string | null {
  if (typeof native.cwd === 'string' && native.cwd.length > 0) return native.cwd;
  if (provider !== 'codex' || (native.type !== 'session_meta' && native.type !== 'turn_context')) return null;
  const payload = object(native.payload);
  return typeof payload.cwd === 'string' && payload.cwd.length > 0 ? payload.cwd : null;
}

type WorkspaceContext = 'inside' | 'outside' | 'unknown';

/**
 * Follows the working directory a session is in. A record that states one is admitted when it is
 * inside the workspace; a record that states none inherits the context in effect. Claude writes
 * `cwd` on its conversation records, so its few cwd-less records are admitted unless the last
 * context was outside. A Codex record is admitted only under a context known to be inside, and
 * Codex writes a turn's opening records (its prompt and environment text) before that turn's
 * context: from a turn start until the turn's own context arrives, its records wait, then are
 * admitted or dropped together. Records still waiting when their part ends are dropped.
 */
function workspaceContextTracker<T>(provider: 'claude' | 'codex', workspace: string, initial: WorkspaceContext) {
  let context = initial;
  let awaitingTurnContext = false;
  let waiting: T[] = [];
  const take = () => { const taken = waiting; waiting = []; return taken; };
  return {
    /** A new Codex turn starts. Returns the records that were still waiting, now dropped. */
    startTurn(): T[] {
      if (provider !== 'codex') return [];
      awaitingTurnContext = true;
      return take();
    },
    /** The context is no longer known (a gap in the file). Returns the records dropped. */
    reset(): T[] {
      context = 'unknown';
      awaitingTurnContext = false;
      return take();
    },
    /** Decides one record, and any waiting records its context settles. */
    observe(item: T, cwd: string | null): { admitted: T[]; dropped: T[] } {
      if (cwd) {
        context = insideWorkspace(workspace, cwd) ? 'inside' : 'outside';
        awaitingTurnContext = false;
        const settled = [...take(), item];
        return context === 'inside' ? { admitted: settled, dropped: [] } : { admitted: [], dropped: settled };
      }
      if (provider === 'claude') return context === 'outside' ? { admitted: [], dropped: [item] } : { admitted: [item], dropped: [] };
      if (awaitingTurnContext || context === 'unknown') {
        waiting.push(item);
        return { admitted: [], dropped: [] };
      }
      return context === 'inside' ? { admitted: [item], dropped: [] } : { admitted: [], dropped: [item] };
    },
    /** The part ends: records still waiting for a context are dropped. */
    flush(): T[] { return take(); },
  };
}

/**
 * The Codex context in effect at `offset`: the last context record before it. A read resumed
 * inside a file starts from it rather than assuming the earlier part was admitted.
 */
async function codexContextBefore(handle: FileHandle, workspace: string, offset: number): Promise<WorkspaceContext> {
  const chunkSize = 1_048_576;
  let position = offset;
  let carry = Buffer.alloc(0);
  let scanned = 0;
  const decide = (line: Buffer): WorkspaceContext | null => {
    if (!line.includes('"cwd"')) return null;
    let native: unknown;
    try { native = JSON.parse(line.toString('utf8')); } catch { return null; }
    if (!native || typeof native !== 'object' || Array.isArray(native)) return null;
    const cwd = contextWorkspace('codex', native as Record<string, unknown>);
    return cwd ? (insideWorkspace(workspace, cwd) ? 'inside' : 'outside') : null;
  };
  while (position > 0 && scanned < 64 * chunkSize) {
    const start = Math.max(0, position - chunkSize);
    const buffer = Buffer.alloc(position - start);
    let read = 0;
    while (read < buffer.length) {
      const { bytesRead } = await handle.read(buffer, read, buffer.length - read, start + read);
      if (bytesRead < 1) throw new Error('provider_session_source_changed');
      read += bytesRead;
    }
    scanned += buffer.length;
    position = start;
    let combined = Buffer.concat([buffer, carry]);
    if (start > 0) {
      const firstNewline = combined.indexOf(0x0a);
      if (firstNewline === -1) { carry = combined; continue; }
      carry = combined.subarray(0, firstNewline);
      combined = combined.subarray(firstNewline + 1);
    } else {
      carry = Buffer.alloc(0);
    }
    let end = combined.length;
    while (end > 0) {
      const lineStart = combined.lastIndexOf(0x0a, end - 1) + 1;
      const found = decide(combined.subarray(lineStart, end));
      if (found) return found;
      end = lineStart - 1;
    }
  }
  return 'unknown';
}

async function parseSessionFile(
  provider: Exclude<ProviderId, 'agy' | 'hermes'>,
  path: string,
  workspace: string,
  limits: { maximumBytes?: number; maximumRecordBytes?: number } = {},
): Promise<ProviderSession | null> {
  const fileStat = await stat(path);
  const records: SourceRecord[] = [];
  const maximumBytes = Math.min(Math.max(limits.maximumBytes ?? 8_388_608, 65_536), 67_108_864);
  const maximumRecordBytes = Math.min(Math.max(limits.maximumRecordBytes ?? 262_144, 4_096), 1_048_576);
  let line = 0;
  let omitted = fileStat.size > maximumBytes;
  const bounded = await boundedJsonlLines(path, fileStat.size, maximumBytes);
  let tailTurnReady = bounded.tailOffset === null;
  let currentTurnStart = 0;
  const markCurrentTurnPartial = () => {
    for (const record of records.slice(currentTurnStart)) record.coverage = 'partial';
  };
  const context = workspaceContextTracker<SourceRecord>(provider, workspace, 'unknown');
  const admitted = new Set<SourceRecord>();
  let codexTurnId: string | null = null;
  for (const [index, value] of bounded.lines.entries()) {
    line += 1;
    // The head and tail windows are not contiguous: a context seen in the head does not reach the tail.
    if (index === bounded.tailOffset) context.reset();
    if (!value.trim()) continue;
    if (Buffer.byteLength(value) > maximumRecordBytes) {
      omitted = true;
      markCurrentTurnPartial();
      continue;
    }
    let native: Record<string, unknown>;
    try { native = stripProtectedNativeContent(JSON.parse(value)) as Record<string, unknown>; } catch {
      omitted = true;
      markCurrentTurnPartial();
      continue;
    }
    const inTail = bounded.tailOffset !== null && index >= bounded.tailOffset;
    if (inTail && !tailTurnReady) {
      const candidate: SourceRecord = {
        native,
        sourcePath: path,
        line,
        workspace: null,
        timestamp: null,
        kind: 'metadata',
      };
      if (!recordTurnId(candidate)) continue;
      tailTurnReady = true;
    }
    const turnId = recordTurnId({ native, sourcePath: path, line, workspace: null, timestamp: null, kind: 'metadata' });
    if (turnId) currentTurnStart = records.length;
    if (provider === 'codex' && turnId && turnId !== codexTurnId) {
      codexTurnId = turnId;
      context.startTurn();
    }
    const cwd = contextWorkspace(provider, native);
    const timestamp = findString(native, ['timestamp', 'created_at', 'createdAt', 'time']);
    const record: SourceRecord = {
      native,
      sourcePath: path,
      line,
      workspace: cwd,
      timestamp,
      kind: provider === 'claude' ? claudeSessionRecordKind(native) : inferKind(native),
      coverage: bounded.tailOffset === null || (inTail && tailTurnReady) ? 'observed' : 'partial',
    };
    records.push(record);
    for (const settled of context.observe(record, cwd).admitted) admitted.add(settled);
  }
  const bound = records.filter((record) => record.workspace && insideWorkspace(workspace, record.workspace));
  if (bound.length === 0) return null;
  const effective = records.filter((record) => admitted.has(record));
  const { startedAt, endedAt } = recordTimeRange(effective, fileStat.birthtime, fileStat.mtime);
  const sourceHash = createHash('sha256').update(path).digest('hex');
  return {
    provider,
    sessionId: `${provider}-${sourceHash.slice(0, 24)}`,
    sourcePath: path,
    workspace: resolve(workspace),
    records: effective,
    coverage: !omitted && effective.length === records.length ? 'observed' : 'partial',
    startedAt,
    endedAt,
  };
}

export interface SessionTurn {
  records: SourceRecord[];
  coverage: EvidenceState;
  startOffset: number;
  endOffset: number;
  atEndOfFile: boolean;
  /**
   * Where this part of the turn began, which bounds its size. It is before
   * `startOffset` only for the first part of a read resumed inside a part.
   */
  partStartOffset: number;
  /** The turn goes on in the next part: this part ended at the turn byte limit. */
  continues: boolean;
  /** The Codex turn id in effect at the end of this part, if any. */
  turnId: string | null;
}

/** Where a read resumed inside a turn picks up: the start of its part and its turn id. */
export interface SessionTurnResume {
  partStartOffset: number;
  turnId: string | null;
}

// A typed Claude prompt opens a turn; tool results, meta caveats and subagent
// records continue the turn that is already open.
function claudeTurnStart(native: Record<string, unknown>): boolean {
  return native.type === 'user' && native.isMeta !== true && native.isSidechain !== true
    && !contentBlockTypes(native).includes('tool_result');
}

/**
 * Streams a whole Claude or Codex session file as consecutive turns, without
 * the head/tail window used by discovery. Each turn is a contiguous byte range,
 * so a caller can resume from any turn's end offset. A final line without its
 * newline is still being written and is left for the next read. A turn whose
 * byte range would pass the turn limit is yielded in consecutive parts, so one
 * turn (or a file without turn boundaries) is never held in memory whole.
 *
 * Part boundaries are counted from the start of each part. A read that starts
 * inside a turn passes `resume` with the start of the part it starts in, so
 * it yields the same parts, and ends the turn at the same next turn start, as
 * a read from the beginning of the file.
 */
export async function* readSessionTurns(input: {
  provider: 'claude' | 'codex'; path: string; workspace: string; startOffset?: number; maximumRecordBytes?: number;
  maximumTurnBytes?: number; resume?: SessionTurnResume;
}): AsyncGenerator<SessionTurn> {
  const maximumRecordBytes = Math.min(Math.max(input.maximumRecordBytes ?? 16 * 1_048_576, 4_096), 64 * 1_048_576);
  const maximumTurnBytes = Math.min(Math.max(input.maximumTurnBytes ?? 32 * 1_048_576, maximumRecordBytes), 128 * 1_048_576);
  const startOffset = input.startOffset ?? 0;
  if (!Number.isSafeInteger(startOffset) || startOffset < 0) throw new Error('provider_session_offset_invalid');
  const resume = input.resume;
  if (resume && (!Number.isSafeInteger(resume.partStartOffset) || resume.partStartOffset < 0
    || resume.partStartOffset > startOffset || (resume.turnId !== null && typeof resume.turnId !== 'string'))) {
    throw new Error('provider_session_offset_invalid');
  }
  const handle = await open(input.path, 'r');
  let turn: SessionTurn | null = null;
  // A read resumed inside a part continues it: the part already holds records.
  let resumedPart = Boolean(resume && resume.partStartOffset < startOffset);
  let codexTurnId: string | null = resume?.turnId ?? null;
  // Codex records the working directory on the turn context, not on each item:
  // the last one seen governs the items after it. A read resumed inside a file
  // starts from the last context before its offset.
  const context = workspaceContextTracker<SourceRecord>(input.provider, input.workspace,
    input.provider === 'codex' && startOffset > 0
      ? await codexContextBefore(handle, input.workspace, startOffset).catch(async (error: unknown) => {
        await handle.close();
        throw error;
      })
      : 'unknown');
  // Inside a turn, the next turn start ends it, as in a read from the start of the file.
  let opened = Boolean(resume);
  let position = startOffset;
  const pending: Buffer[] = [];
  let pendingBytes = 0;
  let oversizedLine = false;
  const accept = (line: Buffer, lineStart: number, lineEnd: number): SessionTurn | null => {
    let text = line.toString('utf8');
    if (text.endsWith('\r')) text = text.slice(0, -1);
    let native: Record<string, unknown> | null = null;
    if (!oversizedLine && text.trim()) {
      try {
        const parsed = JSON.parse(text) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          native = stripProtectedNativeContent(parsed) as Record<string, unknown>;
        }
      } catch { native = null; }
    }
    let starts = false;
    if (native && input.provider === 'claude') starts = claudeTurnStart(native);
    if (native && input.provider === 'codex') {
      const turnId = recordTurnId({ native, sourcePath: input.path, line: 0, workspace: null, timestamp: null, kind: 'metadata' });
      starts = Boolean(turnId && turnId !== codexTurnId);
      if (turnId) codexTurnId = turnId;
    }
    // Records before the first turn start (a summary, a session header, or the
    // rest of a turn a resumed read starts inside) belong to that first turn.
    let completed: SessionTurn | null = null;
    const hasRecords = turn !== null && (turn.records.length > 0 || resumedPart);
    const full = hasRecords && lineEnd - turn!.partStartOffset > maximumTurnBytes;
    if (!turn || (starts && opened && hasRecords) || full) {
      if (turn) turn.continues = full && !(starts && opened);
      completed = turn;
      if (turn) resumedPart = false;
      if (completed && context.flush().length > 0) completed.coverage = 'partial';
      turn = {
        records: [], coverage: 'observed', startOffset: lineStart, endOffset: lineStart, atEndOfFile: false,
        partStartOffset: !completed && resume ? resume.partStartOffset : lineStart, continues: false, turnId: codexTurnId,
      };
    }
    if (starts) opened = true;
    if (starts && context.startTurn().length > 0) turn.coverage = 'partial';
    turn.turnId = codexTurnId;
    turn.endOffset = lineEnd;
    if (!oversizedLine && !text.trim()) return completed;
    if (!native) {
      turn.coverage = 'partial';
      return completed;
    }
    const cwd = contextWorkspace(input.provider, native);
    const decision = context.observe({
      native,
      sourcePath: input.path,
      line: lineStart,
      workspace: cwd,
      timestamp: findString(native, ['timestamp', 'created_at', 'createdAt', 'time']),
      kind: input.provider === 'claude' ? claudeSessionRecordKind(native) : inferKind(native),
      coverage: 'observed',
    }, cwd);
    if (decision.dropped.length > 0) turn.coverage = 'partial';
    turn.records.push(...decision.admitted);
    return completed;
  };
  try {
    const chunk = Buffer.alloc(1_048_576);
    let lineStart = startOffset;
    for (;;) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (bytesRead === 0) break;
      let cursor = 0;
      while (cursor < bytesRead) {
        const newline = chunk.indexOf(0x0a, cursor);
        const end = newline === -1 || newline >= bytesRead ? bytesRead : newline;
        const piece = chunk.subarray(cursor, end);
        if (!oversizedLine) {
          if (pendingBytes + piece.length > maximumRecordBytes) {
            oversizedLine = true;
            pending.length = 0;
            pendingBytes = 0;
          } else {
            pending.push(Buffer.from(piece));
            pendingBytes += piece.length;
          }
        }
        if (end === bytesRead) break;
        const lineEnd = position + end + 1;
        const completed = accept(Buffer.concat(pending, pendingBytes), lineStart, lineEnd);
        if (completed) yield completed;
        pending.length = 0;
        pendingBytes = 0;
        oversizedLine = false;
        lineStart = lineEnd;
        cursor = end + 1;
      }
      position += bytesRead;
    }
  } finally {
    await handle.close();
  }
  const last = turn as SessionTurn | null;
  if (last && context.flush().length > 0) last.coverage = 'partial';
  if (last) yield { ...last, atEndOfFile: true };
}

/** The local session identifier that discovery uses for the same session file. */
export function providerSessionId(provider: 'claude' | 'codex', path: string): string {
  return `${provider}-${createHash('sha256').update(path).digest('hex').slice(0, 24)}`;
}

/**
 * Session files under the provider roots, newest first. `include` is asked about each path before
 * its file details are read, so a caller with an allowlist does not read the details of every
 * transcript in a large provider home.
 */
export async function listProviderSessionFiles(provider: 'claude' | 'codex', roots?: string[],
  options: { include?: (path: string) => boolean } = {}): Promise<Array<{ path: string; modifiedAt: Date; size: number }>> {
  const files: Array<{ path: string; modifiedAt: Date; size: number }> = [];
  for (const root of roots ?? defaultRoots(provider)) {
    for (const path of await jsonlFiles(root)) {
      if (options.include && !options.include(path)) continue;
      const fileStat = await stat(path);
      files.push({ path, modifiedAt: fileStat.mtime, size: fileStat.size });
    }
  }
  return files.sort((left, right) => right.modifiedAt.getTime() - left.modifiedAt.getTime());
}

/** A session belongs to a workspace when its first recorded working directory is inside it. */
export async function sessionWorkspaceQualified(provider: 'claude' | 'codex', path: string, workspace: string): Promise<boolean> {
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(4 * 1_048_576);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const lines = buffer.subarray(0, bytesRead).toString('utf8').split('\n');
    lines.pop();
    for (const line of lines) {
      let native: unknown;
      try { native = JSON.parse(line); } catch { continue; }
      if (!native || typeof native !== 'object' || Array.isArray(native)) continue;
      const cwd = contextWorkspace(provider, native as Record<string, unknown>);
      if (cwd) return insideWorkspace(workspace, cwd);
    }
    return false;
  } finally {
    await handle.close();
  }
}

function recordTurnId(record: SourceRecord): string | null {
  const payload = record.native.payload && typeof record.native.payload === 'object'
    ? record.native.payload as Record<string, unknown>
    : {};
  const value = payload.turn_id ?? payload.turnId;
  return typeof value === 'string' && /^[0-9a-f-]{36}$/i.test(value) ? value : null;
}

export function segmentProviderSession(session: ProviderSession): ProviderSession[] {
  const explicitTurns = session.records
    .map((record) => recordTurnId(record))
    .filter((value): value is string => Boolean(value));
  if (explicitTurns.length === 0) return [session];

  const prefix: SourceRecord[] = [];
  const ordered: Array<{ turnId: string; records: SourceRecord[] }> = [];
  const byTurn = new Map<string, SourceRecord[]>();
  let currentTurnId: string | null = null;
  for (const record of session.records) {
    const turnId = recordTurnId(record);
    if (turnId) currentTurnId = turnId;
    if (!currentTurnId) {
      prefix.push(record);
      continue;
    }
    let records = byTurn.get(currentTurnId);
    if (!records) {
      records = ordered.length === 0 ? [...prefix] : [];
      byTurn.set(currentTurnId, records);
      ordered.push({ turnId: currentTurnId, records });
    }
    records.push(record);
  }

  return ordered.map(({ turnId, records }) => ({
    ...session,
    sessionId: `${session.sessionId}:turn:${turnId}`,
    records,
    coverage: records.every((record) => record.coverage === 'observed') ? 'observed' : 'partial',
    ...recordTimeRange(records, new Date(session.startedAt), new Date(session.endedAt)),
  }));
}

async function parseAgyHistoryFile(path: string, workspace: string): Promise<ProviderSession[]> {
  const fileStat = await stat(path);
  const bounded = await boundedJsonlLines(path, fileStat.size, 8_388_608);
  const sessions: ProviderSession[] = [];
  for (const [index, value] of bounded.lines.entries()) {
    let native: Record<string, unknown>;
    try { native = JSON.parse(value) as Record<string, unknown>; } catch { continue; }
    const recordedWorkspace = typeof native.workspace === 'string' ? native.workspace : null;
    if (!recordedWorkspace || !insideWorkspace(workspace, recordedWorkspace)) continue;
    const rawTimestamp = native.timestamp;
    const timestamp = typeof rawTimestamp === 'number'
      ? new Date(rawTimestamp > 10_000_000_000 ? rawTimestamp : rawTimestamp * 1_000).toISOString()
      : normalizeTimestamp(typeof rawTimestamp === 'string' ? rawTimestamp : null, fileStat.mtime);
    const conversationId = typeof native.conversationId === 'string' ? native.conversationId : null;
    const identity = conversationId || `${recordedWorkspace}:${timestamp}:${String(native.display || '')}:${index}`;
    const sessionId = `agy-${createHash('sha256').update(identity).digest('hex').slice(0, 24)}`;
    sessions.push({
      provider: 'agy',
      sessionId,
      sourcePath: path,
      workspace: resolve(workspace),
      records: [{
        native,
        sourcePath: path,
        line: index + 1,
        workspace: recordedWorkspace,
        timestamp,
        kind: 'metadata',
        coverage: 'partial',
      }],
      coverage: 'partial',
      startedAt: timestamp,
      endedAt: timestamp,
    });
  }
  return sessions;
}

async function parseAgyTranscriptFile(
  path: string,
  workspace: string,
  conversationId: string,
  limits: { maximumBytes?: number; maximumRecordBytes?: number } = {},
): Promise<ProviderSession | null> {
  const fileStat = await stat(path);
  const maximumBytes = Math.min(Math.max(limits.maximumBytes ?? 8_388_608, 65_536), 67_108_864);
  const maximumRecordBytes = Math.min(Math.max(limits.maximumRecordBytes ?? 262_144, 4_096), 1_048_576);
  const bounded = await boundedJsonlLines(path, fileStat.size, maximumBytes);
  const records: SourceRecord[] = [];
  let omitted = fileStat.size > maximumBytes;
  for (const [index, value] of bounded.lines.entries()) {
    if (Buffer.byteLength(value) > maximumRecordBytes) {
      omitted = true;
      continue;
    }
    let native: Record<string, unknown>;
    try { native = JSON.parse(value) as Record<string, unknown>; }
    catch {
      omitted = true;
      continue;
    }
    const timestamp = normalizeTimestamp(
      findString(native, ['created_at', 'createdAt', 'timestamp', 'time']),
      fileStat.mtime,
    );
    records.push({
      native,
      sourcePath: path,
      line: index + 1,
      workspace: resolve(workspace),
      timestamp,
      kind: inferKind(native),
      coverage: omitted ? 'partial' : 'observed',
    });
  }
  if (records.length === 0) return null;
  const sourceHash = createHash('sha256').update(conversationId).digest('hex').slice(0, 24);
  return {
    provider: 'agy',
    sessionId: `agy-${sourceHash}`,
    sourcePath: path,
    workspace: resolve(workspace),
    records,
    coverage: omitted ? 'partial' : 'observed',
    startedAt: records[0]!.timestamp!,
    endedAt: records.at(-1)!.timestamp!,
  };
}

async function discoverAgyNativeTranscripts(
  configRoot: string,
  request: DiscoveryRequest,
): Promise<ProviderSession[]> {
  const mappingPath = resolve(configRoot, 'cache', 'last_conversations.json');
  let mapping: Record<string, unknown>;
  try { mapping = JSON.parse(await readFile(mappingPath, 'utf8')) as Record<string, unknown>; }
  catch { return []; }
  const sessions: ProviderSession[] = [];
  for (const [recordedWorkspace, rawConversationId] of Object.entries(mapping)) {
    if (resolve(recordedWorkspace) !== resolve(request.workspace)) continue;
    if (typeof rawConversationId !== 'string' || !/^[0-9a-f-]{36}$/i.test(rawConversationId)) continue;
    const candidates = [
      resolve(configRoot, 'brain', rawConversationId, '.system_generated', 'logs', 'transcript_full.jsonl'),
      resolve(configRoot, 'brain', rawConversationId, '.system_generated', 'logs', 'transcript.jsonl'),
    ];
    for (const path of candidates) {
      try {
        const session = await parseAgyTranscriptFile(path, request.workspace, rawConversationId, {
          maximumBytes: request.maximumBytesPerSession,
          maximumRecordBytes: request.maximumRecordBytes,
        });
        if (session) sessions.push(session);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }
  return sessions;
}

export function parseHermesSessionExport(
  jsonl: string,
  workspace: string,
  options: { sessionIds?: string[]; since?: Date; maximumSessions?: number } = {},
): ProviderSession[] {
  const requested = options.sessionIds ? new Set(options.sessionIds) : null;
  const maximumSessions = Math.min(Math.max(options.maximumSessions ?? 100, 1), 1_000);
  const sessions: ProviderSession[] = [];
  for (const [rowIndex, line] of jsonl.split(/\r?\n/).entries()) {
    if (!line.trim()) continue;
    let session: Record<string, unknown>;
    try { session = object(JSON.parse(line)); } catch { continue; }
    const recordedWorkspace = findString(session, ['cwd', 'workspace', 'working_directory']);
    if (!recordedWorkspace || !insideWorkspace(workspace, recordedWorkspace)) continue;
    const rawId = session.id ?? session.session_id;
    if (typeof rawId !== 'string' || !rawId.trim()) continue;
    const sessionId = `hermes-${createHash('sha256').update(rawId).digest('hex').slice(0, 24)}`;
    if (requested && !requested.has(sessionId) && !requested.has(rawId)) continue;
    const rawMessages = Array.isArray(session.messages) ? session.messages : [];
    const records: SourceRecord[] = rawMessages
      .filter((message): message is Record<string, unknown> => Boolean(message && typeof message === 'object' && !Array.isArray(message)))
      .map((message, messageIndex) => {
        const role = String(message.role || '').toLowerCase();
        const kind = role === 'user' ? 'user_message'
          : role === 'assistant' ? 'agent_message'
            : role === 'tool' ? 'tool_result' : inferKind(message);
        const timestamp = normalizeTimestamp(
          findString(message, ['timestamp', 'created_at', 'createdAt', 'time']),
          new Date(),
        );
        return {
          native: stripProtectedNativeContent(message) as Record<string, unknown>,
          sourcePath: 'hermes:sessions-export',
          line: rowIndex * 10_000 + messageIndex + 1,
          workspace: recordedWorkspace,
          timestamp,
          kind,
          coverage: 'observed' as const,
        };
      });
    if (records.length === 0) continue;
    const startedAt = normalizeTimestamp(
      findString(session, ['started_at', 'created_at', 'createdAt', 'timestamp']),
      new Date(records[0]!.timestamp!),
    );
    const endedAt = normalizeTimestamp(
      findString(session, ['ended_at', 'updated_at', 'updatedAt', 'last_active_at']),
      new Date(records.at(-1)!.timestamp!),
    );
    if (options.since && Date.parse(endedAt) < options.since.getTime()) continue;
    sessions.push({
      provider: 'hermes', sessionId, sourcePath: 'hermes:sessions-export', workspace: resolve(workspace),
      records, coverage: 'observed', startedAt, endedAt,
    });
  }
  const ordered = sessions.sort((left, right) => left.startedAt.localeCompare(right.startedAt));
  return requested ? ordered : ordered.slice(-maximumSessions);
}

export function hermesCapability(version: string | null): ProviderCapability & { skillRollback: 'available' | 'unavailable' } {
  return {
    provider: 'hermes',
    version,
    evidence: version ? 'available' : 'unavailable',
    configuredAssets: version ? 'partial' : 'unavailable',
    taskExecution: version ? 'partial' : 'unavailable',
    sessionContinuation: 'unavailable',
    skillInstall: version ? 'available' : 'unavailable',
    activation: version ? 'next_session' : 'unavailable',
    skillRollback: version ? 'available' : 'unavailable',
    usageEvidence: version ? 'partial' : 'unavailable',
  };
}

export const hermesAdapter: ProviderAdapter = {
  providerId: 'hermes',
  async capability() {
    return hermesCapability(await executableVersion('hermes'));
  },
  async discover(request) {
    if (request.roots) {
      const sessions: ProviderSession[] = [];
      for (const root of request.roots) {
        for (const path of await jsonlFiles(root)) {
          sessions.push(...parseHermesSessionExport(await readFile(path, 'utf8'), request.workspace, request));
        }
      }
      return sessions
        .sort((left, right) => left.startedAt.localeCompare(right.startedAt))
        .slice(-(request.maximumSessions ?? 100));
    }
    const argv = ['sessions', 'export', '-', '--format', 'jsonl', '--cwd', resolve(request.workspace), '--yes', '--redact'];
    if (request.since) argv.push('--after', request.since.toISOString());
    const env = providerProcessEnvironment();
    const launch = providerLaunch('hermes', argv, env);
    const { stdout } = await execFileAsync(launch.command, launch.argv, {
      timeout: 60_000,
      maxBuffer: 67_108_864,
      env, windowsHide: true,
    });
    return parseHermesSessionExport(String(stdout), request.workspace, request);
  },
};

function defaultRoots(provider: ProviderId): string[] {
  if (provider === 'codex') {
    return [resolve(process.env.CODEX_HOME || resolve(homedir(), '.codex'), 'sessions')];
  }
  if (provider === 'claude') {
    return [resolve(process.env.CLAUDE_CONFIG_DIR || resolve(homedir(), '.claude'), 'projects')];
  }
  if (provider === 'hermes') return [];
  return [resolve(process.env.AGY_CONFIG_DIR || resolve(homedir(), '.gemini', 'antigravity-cli'), 'history.jsonl')];
}

function cliCapability(provider: Exclude<ProviderId, 'agy' | 'hermes'>, version: string | null,
  taskExecution: ProviderCapability['taskExecution']): ProviderCapability & { skillRollback: 'available' | 'unavailable' } {
  return {
    provider,
    version,
    // With no executable the provider cannot run, so it reports nothing available, like Agy and Hermes. The platform
    // marks an endpoint offline only when evidence and task execution are both unavailable.
    evidence: version ? 'available' : 'unavailable',
    configuredAssets: version ? 'partial' : 'unavailable',
    taskExecution,
    sessionContinuation: 'unavailable',
    skillInstall: version ? 'available' : 'unavailable',
    activation: version ? 'next_session' : 'unavailable',
    skillRollback: version ? 'available' : 'unavailable',
    usageEvidence: version ? 'partial' : 'unavailable',
  };
}

/** What a provider's adapter reports when its executable is not on PATH, without running anything. */
export function providerCapabilityWithoutExecutable(provider: ProviderId): ProviderCapability & { skillRollback: 'available' | 'unavailable' } {
  if (provider === 'agy') return agyCapability(null);
  if (provider === 'hermes') return hermesCapability(null);
  return cliCapability(provider, null, 'unavailable');
}

function adapter(provider: Exclude<ProviderId, 'agy' | 'hermes'>, command: string): ProviderAdapter {
  return {
    providerId: provider,
    async capability() {
      const version = await executableVersion(command);
      return cliCapability(provider, version, version ? await providerTaskReadiness(provider, command) : 'unavailable');
    },
    async discover(request) {
      const sessions: ProviderSession[] = [];
      const maximumSessions = Math.min(Math.max(request.maximumSessions ?? 100, 1), 1_000);
      const requestedSessionIds = request.sessionIds ? new Set(request.sessionIds) : null;
      const candidates: Array<{ path: string; modified: number }> = [];
      for (const root of request.roots ?? defaultRoots(provider)) {
        for (const path of await jsonlFiles(root)) {
          const fileStat = await stat(path);
          if (!request.since || fileStat.mtime >= request.since) candidates.push({ path, modified: fileStat.mtimeMs });
        }
      }
      candidates.sort((left, right) => right.modified - left.modified);
      for (const candidate of candidates) {
        const session = await parseSessionFile(provider, candidate.path, request.workspace, {
          maximumBytes: request.maximumBytesPerSession,
          maximumRecordBytes: request.maximumRecordBytes,
        });
        if (session) {
          const discovered = segmentProviderSession(session);
          sessions.push(...(requestedSessionIds
            ? discovered.filter((candidate) => requestedSessionIds.has(candidate.sessionId))
            : discovered));
        }
        if (requestedSessionIds
          ? sessions.length >= requestedSessionIds.size
          : sessions.length >= maximumSessions) break;
      }
      const ordered = sessions.sort((left, right) => left.startedAt.localeCompare(right.startedAt));
      return requestedSessionIds ? ordered : ordered.slice(-maximumSessions);
    },
  };
}

function versionAtLeast(version: string, minimum: [number, number, number]) {
  const parsed = version.match(/^(\d+)\.(\d+)\.(\d+)/)?.slice(1).map(Number);
  if (!parsed || parsed.some((value) => !Number.isInteger(value))) return false;
  for (let index = 0; index < minimum.length; index += 1) {
    if (parsed[index]! > minimum[index]!) return true;
    if (parsed[index]! < minimum[index]!) return false;
  }
  return true;
}

export function agyCapability(version: string | null): ProviderCapability & { skillRollback: 'available' | 'unavailable' } {
  const signedLifecycle = Boolean(version && versionAtLeast(version, [1, 1, 15]));
  return {
    provider: 'agy',
    version,
    evidence: version ? 'partial' : 'unavailable',
    configuredAssets: version ? 'partial' : 'unavailable',
    taskExecution: version ? 'partial' : 'unavailable',
    sessionContinuation: version ? 'partial' : 'unavailable',
    skillInstall: version ? 'partial' : 'unavailable',
    activation: signedLifecycle ? 'next_session' : 'unavailable',
    skillRollback: signedLifecycle ? 'available' : 'unavailable',
    usageEvidence: 'unavailable',
  };
}

export const agyAdapter: ProviderAdapter = {
  providerId: 'agy',
  async capability() {
    return agyCapability(await executableVersion('agy'));
  },
  async discover(request) {
    const maximumSessions = Math.min(Math.max(request.maximumSessions ?? 100, 1), 1_000);
    const requestedSessionIds = request.sessionIds ? new Set(request.sessionIds) : null;
    const sessions: ProviderSession[] = [];
    const roots = request.roots;
    for (const root of roots ?? defaultRoots('agy')) {
      for (const path of await jsonlFiles(root)) {
        sessions.push(...await parseAgyHistoryFile(path, request.workspace));
      }
    }
    if (!roots) {
      const configRoot = resolve(process.env.AGY_CONFIG_DIR || resolve(homedir(), '.gemini', 'antigravity-cli'));
      sessions.push(...await discoverAgyNativeTranscripts(configRoot, request));
    }
    const ordered = sessions
      .filter((session) => !request.since || Date.parse(session.endedAt) >= request.since.getTime())
      .filter((session) => !requestedSessionIds || requestedSessionIds.has(session.sessionId))
      .sort((left, right) => left.startedAt.localeCompare(right.startedAt));
    return requestedSessionIds ? ordered : ordered.slice(-maximumSessions);
  },
};

export const codexAdapter = adapter('codex', 'codex');
export const claudeAdapter = adapter('claude', 'claude');
export const providerAdapters: ProviderAdapter[] = [codexAdapter, claudeAdapter, agyAdapter, hermesAdapter];
export { insideWorkspace, parseAgyHistoryFile, parseAgyTranscriptFile, parseSessionFile, stripProtectedNativeContent };
