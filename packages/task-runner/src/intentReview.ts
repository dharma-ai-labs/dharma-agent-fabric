import { createPublicKey, type KeyObject } from 'node:crypto';
import { lstat, readFile } from 'node:fs/promises';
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

function validatePolicy(value: unknown, task: TaskEnvelope): asserts value is IntentPolicy {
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

export function intentDirectory(root: string, task: TaskEnvelope): string {
  return resolve(root, 'intent-' + sha256(canonicalize([task.organizationId, task.workspaceId])).slice(7));
}

async function readRecord(directory: string, name: string): Promise<unknown> {
  const path = resolve(directory, name);
  const stat = await lstat(path);
  check(stat.isFile() && !stat.isSymbolicLink() && stat.nlink === 1 && stat.size <= 65536);
  return JSON.parse(await readFile(path, 'utf8'));
}

// Only the local relay operator provisions this directory. Task content cannot supply trust roots.
// Without it the workspace asks for no review, whatever the task's own fields say.
export async function checkIntent(root: string, task: TaskEnvelope, signer: KeyObject): Promise<Classification | undefined> {
  const directory = intentDirectory(root, task);
  let policy: IntentPolicy;
  let reviewer: KeyObject;
  let owner: KeyObject;
  try {
    const stat = await lstat(directory).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (!stat) return undefined;
    check(stat.isDirectory() && !stat.isSymbolicLink());
    const value = await readRecord(directory, 'policy.json');
    validatePolicy(value, task);
    policy = value;
    reviewer = key(policy.reviewerKey);
    owner = key(policy.ownerKey);
    check(!reviewer.equals(owner) && !reviewer.equals(signer) && !owner.equals(signer));
  } catch {
    throw new IntentReviewRefusedError('policy_invalid');
  }
  try {
    const subject = intentSubject(task, policy);
    const record = await readRecord(directory, subject.slice(7) + '.json');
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
  } catch (error) {
    // Never send the source, keys, reviewer text or local paths to the task provider or the sender.
    throw new IntentReviewRefusedError((error as NodeJS.ErrnoException).code === 'ENOENT' ? 'review_missing' : 'review_invalid');
  }
}
