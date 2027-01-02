/**
 * Fabric GA step 4: the CLI side of the local approval guard.
 *
 * `dharma approvals check` and `dharma approvals consume` ask the organization's approval ledger whether one exact
 * action is approved, and spend one use of an approval. Each call is signed with the device's existing Ed25519
 * identity, in a protocol session of its own that keeps no outbox, so a hook never replays or waits on another
 * command's kept request.
 *
 * Fail closed: only a verified "allowed" from Fabric is "allowed". When Fabric cannot answer (no network, a server
 * error, no answer in time) the answer is "not allowed" with reason fabric_unreachable and one repair command.
 * There is no offline cache: the ledger does not sign its check answers, so a cached entry could not be told apart
 * from one the agent wrote itself.
 */
import {AgentFabricClient, AgentFabricRequestError} from '@dharma-ai-labs/agent-fabric-relay-client';
import type {SecureSecretStore} from '@dharma-ai-labs/agent-fabric-secure-store';
import {admitSignedRequests} from './signedRequestAdmission.js';

export const APPROVAL_GUARD_DECISION_SCHEMA = 'dharma.approval-guard-decision/v1';

export const APPROVAL_ACTION_CLASSES = [
  'git.push', 'git.push_protected', 'merge', 'release', 'deploy', 'message', 'prod_write', 'secret',
  'cloud_resource', 'delete_outside_workspace', 'force_push', 'access_change', 'local_system',
] as const;
/** Never approved through the ledger: always a fresh human ask (opaque) or a human by hand (guard_change). */
export const NEVER_APPROVABLE_CLASSES = ['opaque', 'guard_change'] as const;

const UNREACHABLE_REPAIR = 'dharma relay probe';
const NOT_ENROLLED_REPAIR = 'dharma login';
const DEFAULT_TIMEOUT_MS = 20_000;
const TARGET_LIMIT_BYTES = 8_192;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const COMMIT = /^[0-9a-f]{40}$/i;

export interface ApprovalTransport {
  openSession(relayVersion: string): Promise<unknown>;
  signedPost(route: string, body: unknown): Promise<Record<string, unknown>>;
}

export interface ApprovalCommandDeps {
  openClient(): Promise<ApprovalTransport>;
  relayVersion: string;
  timeoutMs?: number;
  now?: () => number;
}

export type ParsedApprovalCommand = {
  operation: 'check' | 'consume';
  actionClass: string;
  target: Record<string, string | number>;
  approvalId: string | null;
};

export interface ApprovalGuardDecision {
  schema: typeof APPROVAL_GUARD_DECISION_SCHEMA;
  operation: 'check' | 'consume';
  actionClass: string;
  allowed: boolean;
  reason: string;
  approvalId?: string;
  usesLeft?: number;
  expiresAt?: string | null;
  boundCommit?: string;
  baseRef?: string;
  replay?: boolean;
  askLine?: string;
  repair?: string;
}

function invalid(detail: string): never {
  throw new Error(`approvals_options_invalid: ${detail}`);
}

function isApprovable(value: string) {
  return (APPROVAL_ACTION_CLASSES as readonly string[]).includes(value);
}

function isNeverApprovable(value: string) {
  return (NEVER_APPROVABLE_CLASSES as readonly string[]).includes(value);
}

function parseTarget(raw: string): Record<string, string | number> {
  if (Buffer.byteLength(raw, 'utf8') > TARGET_LIMIT_BYTES) invalid('the target is larger than 8 KiB.');
  let value: unknown;
  try { value = JSON.parse(raw); } catch { invalid('the target must be JSON.'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('the target must be a JSON object.');
  for (const field of Object.values(value as Record<string, unknown>)) {
    if (typeof field !== 'string' && !(typeof field === 'number' && Number.isFinite(field))) {
      invalid('each target field must be a string or a number.');
    }
  }
  return value as Record<string, string | number>;
}

/**
 * `approvals check --class <c> (--target-json <json> | --target-stdin)` or
 * `approvals consume <approvalId> --class <c> (--target-json <json> | --target-stdin)`. Nothing else is accepted.
 */
export function parseApprovalCommand(positional: string[], flags: Map<string, string | boolean>,
  repeated: Map<string, Array<string | boolean>>, stdin?: string): ParsedApprovalCommand {
  const operation = positional[1];
  if (operation !== 'check' && operation !== 'consume') invalid('use approvals check or approvals consume.');
  if (positional.length !== (operation === 'check' ? 2 : 3)) invalid('unexpected or missing words.');
  if ([...flags.keys()].some(key => !['class', 'target-json', 'target-stdin'].includes(key))
    || [...repeated.values()].some(values => values.length !== 1)) invalid('only --class and one target source are accepted, once each.');
  const actionClass = flags.get('class');
  if (typeof actionClass !== 'string') invalid('--class <action-class> is required.');
  if (!isApprovable(actionClass) && !(operation === 'check' && isNeverApprovable(actionClass))) {
    invalid('--class is not an action class the ledger knows.');
  }
  const json = flags.get('target-json'), fromStdin = flags.get('target-stdin');
  if ((json === undefined) === (fromStdin === undefined)) invalid('give exactly one of --target-json <json> or --target-stdin.');
  if (fromStdin !== undefined && fromStdin !== true) invalid('--target-stdin takes no value.');
  if (json !== undefined && typeof json !== 'string') invalid('--target-json needs a JSON object.');
  const raw = typeof json === 'string' ? json : String(stdin ?? '').trim();
  if (!raw) invalid('the target is empty.');
  const target = parseTarget(raw);
  let approvalId: string | null = null;
  if (operation === 'consume') {
    if (!UUID.test(positional[2] ?? '')) invalid('approvals consume needs the approval ID from approvals check.');
    approvalId = positional[2]!.toLowerCase();
  }
  return {operation, actionClass, target, approvalId};
}

function decision(parsed: ParsedApprovalCommand, fields: Omit<ApprovalGuardDecision, 'schema' | 'operation' | 'actionClass'>): ApprovalGuardDecision {
  return {schema: APPROVAL_GUARD_DECISION_SCHEMA, operation: parsed.operation, actionClass: parsed.actionClass, ...fields};
}

function refused(parsed: ParsedApprovalCommand, reason: string, askLine: string, repair?: string): ApprovalGuardDecision {
  return decision(parsed, {allowed: false, reason, askLine, ...(repair ? {repair} : {})});
}

function fallbackAskLine(parsed: ParsedApprovalCommand) {
  return `Approve this ${parsed.actionClass} action for its exact target in the Fabric portal, then try again.`;
}

function unreachable(parsed: ParsedApprovalCommand) {
  return refused(parsed, 'fabric_unreachable',
    `Fabric cannot be reached, so this ${parsed.actionClass} action cannot be checked. Run ${UNREACHABLE_REPAIR}, then try again.`,
    UNREACHABLE_REPAIR);
}

class ApprovalTimeout extends Error {}

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new ApprovalTimeout()), ms); });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

function askLineOf(response: Record<string, unknown>) {
  const value = response.askLine;
  return typeof value === 'string' && value.length > 0 && value.length <= 2_000 ? value : null;
}

function expiryOf(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return undefined;
  return value;
}

/** For a merge, the head commit and base Fabric bound the approval to; null when missing or malformed. */
function mergeBinding(parsed: ParsedApprovalCommand, response: Record<string, unknown>) {
  if (parsed.actionClass !== 'merge') return {};
  const {boundCommit, baseRef} = response;
  if (typeof boundCommit !== 'string' || !COMMIT.test(boundCommit)
    || typeof baseRef !== 'string' || !baseRef || baseRef.length > 255) return null;
  return {boundCommit: boundCommit.toLowerCase(), baseRef};
}

function verifyCheck(parsed: ParsedApprovalCommand, response: Record<string, unknown>, now: number): ApprovalGuardDecision {
  const invalidResponse = () => refused(parsed, 'fabric_response_invalid', fallbackAskLine(parsed));
  if (!response || response.ok !== true || typeof response.allowed !== 'boolean') return invalidResponse();
  if (response.allowed === false) return refused(parsed, 'not_approved', askLineOf(response) ?? fallbackAskLine(parsed));
  const {approvalId, usesLeft} = response;
  const expiresAt = expiryOf(response.expiresAt);
  const binding = mergeBinding(parsed, response);
  if (typeof approvalId !== 'string' || !UUID.test(approvalId) || !Number.isSafeInteger(usesLeft) || (usesLeft as number) < 1
    || expiresAt === undefined || binding === null) return invalidResponse();
  if (expiresAt !== null && Date.parse(expiresAt) <= now) {
    return refused(parsed, 'approval_expired', askLineOf(response) ?? fallbackAskLine(parsed));
  }
  return decision(parsed, {allowed: true, reason: 'approved', approvalId: approvalId.toLowerCase(), usesLeft: usesLeft as number,
    expiresAt, ...binding});
}

function verifyConsume(parsed: ParsedApprovalCommand, response: Record<string, unknown>): ApprovalGuardDecision {
  const invalidResponse = () => refused(parsed, 'fabric_response_invalid', fallbackAskLine(parsed));
  if (!response || response.ok !== true) return invalidResponse();
  const {approvalId, usesLeft} = response;
  const expiresAt = expiryOf(response.expiresAt);
  const binding = mergeBinding(parsed, response);
  if (typeof approvalId !== 'string' || approvalId.toLowerCase() !== parsed.approvalId || !Number.isSafeInteger(usesLeft)
    || (usesLeft as number) < 0 || typeof response.spendId !== 'string' || expiresAt === undefined || binding === null) {
    return invalidResponse();
  }
  return decision(parsed, {allowed: true, reason: 'spent', approvalId: parsed.approvalId!, usesLeft: usesLeft as number, expiresAt,
    ...binding, replay: response.replay === true});
}

function isNotEnrolled(error: unknown) {
  return !!error && typeof error === 'object' && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

/** Runs one check or spend. Never throws: every failure is a "not allowed" decision. */
export async function runApprovalCommand(parsed: ParsedApprovalCommand, deps: ApprovalCommandDeps): Promise<ApprovalGuardDecision> {
  if (isNeverApprovable(parsed.actionClass)) {
    return refused(parsed, 'never_approvable', `This ${parsed.actionClass} action cannot be approved in advance. `
      + 'Ask the person in chat; an opaque command must first be rewritten so its exact target can be read.');
  }
  const body = {actionClass: parsed.actionClass, target: parsed.target};
  const route = parsed.operation === 'check' ? '/agent-fabric/approvals/check'
    : `/agent-fabric/approvals/${encodeURIComponent(parsed.approvalId!)}/consume`;
  let opened = false as boolean;
  let response: Record<string, unknown>;
  try {
    // One time limit for opening the client and asking: the hook that waits for this answer has its own.
    response = await withTimeout((async () => {
      const client = await deps.openClient();
      opened = true;
      await client.openSession(deps.relayVersion);
      return client.signedPost(route, body);
    })(), deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  } catch (error) {
    if (!opened && isNotEnrolled(error)) {
      return refused(parsed, 'device_not_enrolled',
        `This device is not enrolled in Fabric, so this ${parsed.actionClass} action cannot be checked. Run ${NOT_ENROLLED_REPAIR}.`,
        NOT_ENROLLED_REPAIR);
    }
    if (opened && error instanceof AgentFabricRequestError && error.definitive) {
      // Only the server's stable code is kept; its free-text message is never printed.
      return refused(parsed, error.serverCode ?? 'fabric_refused', fallbackAskLine(parsed));
    }
    return unreachable(parsed);
  }
  return parsed.operation === 'check' ? verifyCheck(parsed, response, (deps.now ?? Date.now)()) : verifyConsume(parsed, response);
}

/** 0 only for a verified allowed check or a verified spend; 1 for every other answer. */
export function approvalCommandExitCode(value: unknown): number {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 1;
  const result = value as Record<string, unknown>;
  return result.schema === APPROVAL_GUARD_DECISION_SCHEMA && result.allowed === true ? 0 : 1;
}

/**
 * The device client for approval calls: the enrolled identity, a protocol session of its own and no outbox (an
 * isolated session), behind the same signing-control admission as the CLI's other signed calls.
 *
 * It asks HQ directly. The enrollment anchor protects the HQ address but not the relay address, so an agent that edits
 * the relay address in the device file could otherwise answer its own question.
 */
export async function openDeviceApprovalClient(input: {configPath: string; statePath: string; store?: SecureSecretStore;
  fetcher?: typeof fetch}): Promise<ApprovalTransport> {
  const instance = await AgentFabricClient.open({configPath: input.configPath, statePath: input.statePath, isolatedSession: true,
    fetcher: input.fetcher ?? fetch, ...(input.store ? {store: input.store} : {})});
  return admitSignedRequests(instance);
}
