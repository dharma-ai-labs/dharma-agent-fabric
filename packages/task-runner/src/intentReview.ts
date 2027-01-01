import { createPublicKey, type KeyObject } from 'node:crypto';
import { lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { canonicalize, sha256, verifyCanonicalObject } from '@dharma-ai-labs/agent-fabric-contracts';
import type { TaskEnvelope } from './index.js';

type Classification = 'refinement' | 'extension' | 'divergence' | 'substitution';
export interface IntentPolicy {
  schema: 'dharma.intent-policy/v1';
  organizationId: string;
  workspaceId: string;
  originalGoal: string;
  expression: string;
  reviewerKey: string;
  ownerKey: string;
}

export interface IntentDecision {
  schema: 'dharma.intent-review/v1';
  subject: string;
  interpretation: string;
  goal: string;
  classification: Classification;
  comparison: Record<'meaning' | 'mechanism' | 'variable' | 'outcome', 'preserved' | 'extended' | 'changed'>;
  reason: string;
}

export type IntentRefusalReason = 'review_missing' | 'review_invalid' | 'policy_invalid';

/** `reason` is safe to send: it names no source text, key, reviewer text or local path. */
export class IntentReviewRefusedError extends Error {
  readonly code = 'intent_review_required';

  constructor(readonly reason: IntentRefusalReason) {
    super('Intent review required. Check the original request, independent assessment and authority.');
    this.name = 'IntentReviewRefusedError';
  }
}

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('Intent review check failed.');
}

function fields(value: unknown, names: string): asserts value is Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === names.split(' ').length
    && names.split(' ').every(name => Object.hasOwn(value, name)));
}

function text(value: unknown): asserts value is string {
  check(typeof value === 'string' && value.trim());
}

function id(value: unknown): asserts value is string {
  text(value);
  check(/^[a-zA-Z0-9][a-zA-Z0-9_.:@-]{0,139}$/.test(value));
}

type Scope = Pick<TaskEnvelope, 'organizationId' | 'workspaceId'>;

function validatePolicy(value: unknown, task: Scope): asserts value is IntentPolicy {
  fields(value, 'schema organizationId workspaceId originalGoal expression reviewerKey ownerKey');
  check(value.schema === 'dharma.intent-policy/v1' && value.organizationId === task.organizationId
    && value.workspaceId === task.workspaceId);
  id(value.originalGoal);
  text(value.expression);
  text(value.reviewerKey);
  text(value.ownerKey);
}

function key(value: unknown): KeyObject {
  text(value);
  check(value.startsWith('-----BEGIN PUBLIC KEY-----'));
  const result = createPublicKey(value);
  check(result.asymmetricKeyType === 'ed25519');
  return result;
}

export function intentSubject(task: TaskEnvelope, policy: IntentPolicy): string {
  return sha256(canonicalize({ task, policy }));
}

export function intentDirectory(root: string, task: Scope): string {
  return resolve(root, 'intent-' + sha256(canonicalize([task.organizationId, task.workspaceId])).slice(7));
}

async function readRecord(path: string, maxBytes = 65536): Promise<unknown> {
  const stat = await lstat(path);
  check(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size <= maxBytes);
  return JSON.parse(await readFile(path, 'utf8'));
}

async function hasDirectory(path: string): Promise<boolean> {
  const stat = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!stat) return false;
  check(stat.isDirectory() && !stat.isSymbolicLink());
  return true;
}

async function writePrivate(directory: string, name: string, value: unknown) {
  await writeFile(resolve(directory, name), JSON.stringify(value), { mode: 0o600, flag: 'wx' });
}

// Publish only complete directories. A reader cannot see a partially written request or policy.
async function publishDirectory(parent: string, target: string, populate: (stage: string) => Promise<void>) {
  const stage = await mkdtemp(resolve(parent, '.staging-'));
  try {
    await populate(stage);
    await rename(stage, target);
  } catch (error) {
    await rm(stage, { recursive: true, force: true });
    throw error;
  }
}

export async function setupIntentReview(input: Scope & {
  root: string; policyFile: string; signers: KeyObject[]; dryRun: boolean;
}) {
  const directory = intentDirectory(input.root, input);
  const requests = resolve(directory, 'requests');
  try {
    text(input.organizationId);
    text(input.workspaceId);
    const policy = await readRecord(input.policyFile);
    validatePolicy(policy, input);
    const reviewer = key(policy.reviewerKey);
    const owner = key(policy.ownerKey);
    check(!reviewer.equals(owner) && input.signers.length > 0
      && input.signers.every(signer => !reviewer.equals(signer) && !owner.equals(signer)));
    // Reject PEM files with appended material before copying them to the reviewer's request.
    for (const pem of [policy.reviewerKey, policy.ownerKey]) {
      check(/^-----BEGIN PUBLIC KEY-----\s+[A-Za-z0-9+/=\s]+-----END PUBLIC KEY-----\s*$/.test(pem));
    }
    check(Buffer.byteLength(JSON.stringify(policy)) <= 65536);
    const exists = await hasDirectory(input.root) && await hasDirectory(directory);
    if (exists) {
      // Never replace an active policy, even temporarily. Manual installs can opt into requests.
      check(canonicalize(await readRecord(resolve(directory, 'policy.json'))) === canonicalize(policy));
    }
    const ready = exists && await hasDirectory(requests);
    if (!input.dryRun && !ready) {
      if (exists) {
        await mkdir(requests, { mode: 0o700 });
      } else {
        await mkdir(input.root, { recursive: true, mode: 0o700 });
        await publishDirectory(input.root, directory, async stage => {
          await writePrivate(stage, 'policy.json', policy);
          await mkdir(resolve(stage, 'requests'), { mode: 0o700 });
        });
      }
    }
    return { directory, dryRun: input.dryRun, alreadyConfigured: ready, changed: !input.dryRun && !ready };
  } catch {
    throw new IntentReviewRefusedError('policy_invalid');
  }
}

// A trusted operator passes just this snapshot to the authorized reviewer. No server event carries it.
async function stageRequest(directory: string, subject: string, task: TaskEnvelope, policy: IntentPolicy) {
  const requests = resolve(directory, 'requests');
  if (!await hasDirectory(requests)) return; // Existing manual policies retain their storage behavior.
  const target = resolve(requests, subject.slice(7));
  if (!await hasDirectory(target)) {
    try {
      await publishDirectory(requests, target, async stage => {
        await writePrivate(stage, 'task.json', task);
        await writePrivate(stage, 'policy.json', policy);
      });
      return;
    } catch (error) {
      // A concurrent delivery may have won the rename.
      if (!await hasDirectory(target)) throw error;
    }
  }
  // Never replace a different or damaged request. Only the signed answer can authorize execution.
  const saved = await readRecord(resolve(target, 'task.json'), Buffer.byteLength(JSON.stringify(task)));
  const source = await readRecord(resolve(target, 'policy.json'));
  check(canonicalize(saved) === canonicalize(task) && canonicalize(source) === canonicalize(policy));
}

// Only the local relay operator provisions this directory. Task content cannot supply trust roots.
// Without it the workspace asks for no review, whatever the task's own fields say.
export async function checkIntent(root: string, task: TaskEnvelope, signer: KeyObject): Promise<Classification | undefined> {
  const directory = intentDirectory(root, task);
  let policy: IntentPolicy;
  let reviewer: KeyObject;
  let owner: KeyObject;
  try {
    if (!await hasDirectory(directory)) return undefined;
    const value = await readRecord(resolve(directory, 'policy.json'));
    validatePolicy(value, task);
    policy = value;
    reviewer = key(policy.reviewerKey);
    owner = key(policy.ownerKey);
    check(!reviewer.equals(owner) && !reviewer.equals(signer) && !owner.equals(signer));
  } catch {
    throw new IntentReviewRefusedError('policy_invalid');
  }
  const subject = intentSubject(task, policy);
  let record: unknown;
  try {
    record = await readRecord(resolve(directory, subject.slice(7) + '.json'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new IntentReviewRefusedError('review_invalid');
    try {
      check(await hasDirectory(root));
      await stageRequest(directory, subject, task, policy);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (!code || !['ENOSPC', 'EDQUOT', 'EBUSY', 'EMFILE', 'ENFILE', 'EIO'].includes(code)) {
        throw new IntentReviewRefusedError('policy_invalid');
      }
    }
    throw new IntentReviewRefusedError('review_missing');
  }
  try {
    fields(record, 'decision signature approval');
    const { decision, signature, approval } = record;
    fields(decision, 'schema subject interpretation goal classification comparison reason');
    text(signature);
    check(decision.schema === 'dharma.intent-review/v1' && decision.subject === subject
      && verifyCanonicalObject(decision, signature, reviewer));
    text(decision.interpretation);
    text(decision.reason);
    id(decision.goal);
    const known = task.stateEnvelope?.known_state;
    if (known && (Object.hasOwn(known, 'direction') || Object.hasOwn(known, 'origin'))) {
      const goal = (known.direction as Record<string, unknown> | null | undefined)?.goal;
      // The review binds the complete task, so it also decides when an origin comes without a goal.
      check(goal === decision.goal || (goal === undefined && Object.hasOwn(known, 'origin')));
    }
    const axes = decision.comparison;
    fields(axes, 'meaning mechanism variable outcome');
    const values = Object.values(axes);
    check(values.every(v => v === 'preserved' || v === 'extended' || v === 'changed'));
    const label = decision.classification;
    if (values.includes('changed')) {
      check(decision.goal !== policy.originalGoal && (label === 'divergence' || label === 'substitution'));
      if (label === 'substitution') {
        text(approval);
        check(verifyCanonicalObject({ approveSubstitution: decision }, approval, owner));
        return label;
      }
      check(approval === null);
      return label;
    }
    check(approval === null && decision.goal === policy.originalGoal);
    const expected = values.includes('extended') ? 'extension' : 'refinement';
    check(label === expected);
    return expected;
  } catch {
    // Never send the source, keys, reviewer text or local paths to the task provider or the sender.
    throw new IntentReviewRefusedError('review_invalid');
  }
}
