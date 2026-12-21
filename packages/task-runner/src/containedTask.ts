import type { OrganizationPolicy } from '@dharma-ai-labs/agent-fabric-policy';
import type { RegisteredCommandSandbox } from './registeredCommandSandbox.js';

/**
 * Contained tasks. The server dispatches a contained task without an action decision because every
 * effect it can have stays in its own task copy: writes inside the task worktree, network `deny`,
 * Git no further than the local task branch and only registered commands. The runner holds it to
 * that: it runs only on a Linux host with a usable command sandbox, and is refused otherwise
 * before any worktree, provider process or command starts.
 */

export const CONTAINED_TASK_CAPABILITY = 'contained_task_linux_v1' as const;
export const CONTAINED_TASK_REFUSED = 'contained_task_refused' as const;
export const CONTAINED_TASK_PROTOCOL = 'contained_tasks_v1' as const;

/** How long an advertised contained-task runner capability stays fresh. */
const CAPABILITY_FRESH_MS = 60 * 60_000;
/**
 * Providers held inside the task copy: Codex runs workspace-write with network off and no host hooks. Claude is not
 * contained yet: it loads host ~/.claude settings, MCP servers and hooks, which can push or write outside the copy.
 */
const CONTAINED_PROVIDERS = new Set(['codex']);
const COMMAND_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export type ContainedTaskRefusalReason =
  | 'class_capability_mismatch'
  | 'action_decision_present'
  | 'provider_not_contained'
  | 'linux_sandbox_unavailable'
  | 'network_not_denied'
  | 'git_beyond_task_branch'
  | 'write_outside_task_copy';

export class ContainedTaskRefusedError extends Error {
  readonly code = CONTAINED_TASK_REFUSED;

  constructor(readonly reason: ContainedTaskRefusalReason) {
    super(`Contained task refused (${reason}): a contained task runs only for Codex on a Linux host with a usable command `
      + 'sandbox, network denied, the local task branch and writes inside its own task copy.');
    this.name = 'ContainedTaskRefusedError';
  }
}

interface ContainedTaskShape {
  taskClass?: string;
  requiredCapabilities?: ReadonlyArray<string>;
  actionDecision?: unknown;
  target: { provider: string };
  authority: { writePaths: string[]; network: string; git: string; allowlistedDomains?: string[] };
}

/** True when the envelope carries either half of the contained marking. */
export function isContainedTaskEnvelope(task: Pick<ContainedTaskShape, 'taskClass' | 'requiredCapabilities'>): boolean {
  return task.taskClass === 'contained' || (task.requiredCapabilities?.includes(CONTAINED_TASK_CAPABILITY) ?? false);
}

function writeStaysInTaskCopy(path: string) {
  const segments = path.split(/[\\/]/);
  return !path.startsWith('/') && !/^[A-Za-z]:/.test(path)
    && !segments.includes('..') && !segments.some(segment => segment.toLowerCase() === '.git');
}

/** Refuses a contained task that cannot be held inside its task copy on this host. Pure. */
export function assertContainedTaskAdmission(task: ContainedTaskShape, sandbox: RegisteredCommandSandbox | undefined) {
  if (!isContainedTaskEnvelope(task)) return;
  if (task.taskClass !== 'contained' || !task.requiredCapabilities?.includes(CONTAINED_TASK_CAPABILITY)) {
    throw new ContainedTaskRefusedError('class_capability_mismatch');
  }
  if (task.actionDecision !== undefined) throw new ContainedTaskRefusedError('action_decision_present');
  if (!CONTAINED_PROVIDERS.has(task.target.provider)) throw new ContainedTaskRefusedError('provider_not_contained');
  if (!sandbox?.usable || sandbox.host !== 'linux') {
    throw new ContainedTaskRefusedError('linux_sandbox_unavailable');
  }
  if (task.authority.network !== 'deny' || (task.authority.allowlistedDomains?.length ?? 0) > 0) {
    throw new ContainedTaskRefusedError('network_not_denied');
  }
  if (task.authority.git !== 'task_branch') throw new ContainedTaskRefusedError('git_beyond_task_branch');
  if (!task.authority.writePaths.every(writeStaysInTaskCopy)) throw new ContainedTaskRefusedError('write_outside_task_copy');
}

/**
 * The contained-task runner capability a relay reports for one provider at workspace registration,
 * or null when it must not offer contained tasks: another provider, or no usable Linux sandbox.
 */
export function containedTaskRunnerCapability(input: {
  provider: string;
  sandbox: RegisteredCommandSandbox | undefined;
  policy: Pick<OrganizationPolicy, 'tasks'>;
  now?: Date;
}) {
  const now = input.now ?? new Date();
  if (!CONTAINED_PROVIDERS.has(input.provider) || !input.sandbox?.usable || input.sandbox.host !== 'linux') return null;
  return {
    protocol: CONTAINED_TASK_PROTOCOL,
    protocolVersion: 1 as const,
    state: 'available' as const,
    host: 'linux' as const,
    commandSandbox: 'bubblewrap' as const,
    // Only IDs the server accepts; a task naming any other command is not contained there.
    registeredCommandIds: Object.keys(input.policy.tasks.allowedCommands).filter(id => COMMAND_ID.test(id)).sort().slice(0, 50),
    selfTestedAt: now.toISOString(),
    freshUntil: new Date(now.getTime() + CAPABILITY_FRESH_MS).toISOString(),
  };
}
