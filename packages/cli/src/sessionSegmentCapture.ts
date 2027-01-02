import type { Stats } from 'node:fs';
import { mkdir, open, readFile, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import { canonicalize, sha256 } from '@dharma-ai-labs/agent-fabric-contracts';
import {
  TRAJECTORY_SEGMENT_TOO_LARGE,
  buildTrajectoryCapsule,
  excludedValueDigests,
  isFinishedToolNotice,
  sessionSkillVersionsRecord,
  type SessionSkillVersion,
  type SessionSkillVersionsState,
  type TrajectoryCapsule,
} from '@dharma-ai-labs/agent-fabric-evidence-reduction';
import type { OrganizationPolicy } from '@dharma-ai-labs/agent-fabric-policy';
import {
  providerSessionId,
  readSessionTurns,
  type SessionTurn,
  type SourceRecord,
} from '@dharma-ai-labs/agent-fabric-provider-adapters';
import { AgentFabricRequestError, isDefinitiveAgentFabricRejection } from '@dharma-ai-labs/agent-fabric-relay-client';
import { calculateBundleHash, type SkillBundle } from '@dharma-ai-labs/agent-fabric-skill-manager';

export interface SessionSegmentStore {
  /** Keeps the raw segment and its capsule in the local encrypted vault. */
  commit(input: {
    capsule: TrajectoryCapsule; raw: Buffer; rawContentId: string;
    localSessionId: string; sourcePath: string; observedAt: string;
  }): Promise<void>;
  /** The head HQ has accepted for this trajectory, if any. */
  head(capsule: TrajectoryCapsule): Promise<{ revision: number; capsuleHash: string } | null>;
  /**
   * Queues, reserves and uploads one committed capsule. A failure leaves it
   * queued, except a definitive secret-disclosure refusal: the store retires
   * that capsule before it throws, and capture goes on.
   */
  sync(capsule: TrajectoryCapsule): Promise<void>;
}

export interface SessionSegmentCaptureInput {
  organizationId: string;
  deviceId: string;
  workspaceId: string;
  workspacePath: string;
  provider: 'claude' | 'codex';
  sources: string[];
  policy: OrganizationPolicy;
  ledgerRoot: string;
  sourceClass?: 'provider_discovery' | 'explicit_import';
  idleMinutes?: number;
  maximumUploadBytes?: number;
  maximumRecordBytes?: number;
  /**
   * Epoch ms. Once the run has written a segment or finished a session, it stops
   * at the first session, segment or sizing step at or after it, even inside one
   * long turn; the next run continues from the ledger. So every run makes
   * progress, and the work before its first stop is bounded by one segment.
   */
  deadline?: number;
  now?: () => Date;
  /** Absent: plan only. Nothing is written, uploaded or recorded in the ledger. */
  store?: SessionSegmentStore;
  /**
   * The signed skill bundles the device verifies as active for a session that started at `startedAt`.
   * Asked once per session, at its first segment; every segment of the session then carries the answer.
   * Null, or a failure: the device cannot say, and the session's segments carry no versions.
   */
  sessionSkillVersions?: (session: { startedAt: string }) => Promise<SessionSkillState>;
  validate?: (capsule: TrajectoryCapsule) => Promise<void>;
}

export interface SessionSegmentCaptureReport {
  ok: true;
  provider: 'claude' | 'codex';
  mode: 'plan' | 'sync';
  uploadedBytes: number;
  budgetExhausted: boolean;
  stoppedReason: string | null;
  sessions: Array<{
    sessionId: string; segmentsCommitted: number; segmentsSkipped: number; segmentsPlanned: number;
    held: boolean; stoppedReason: string | null; failure: string | null;
    /** Present only when HQ answered the failed request. */
    httpStatus?: number;
  }>;
  segments: Array<{
    sessionId: string; trajectoryId: string; index: number; capsuleHash: string; status: string;
    coverage: string; bytes: number; recordCount: number; timeRange: { start: string; end: string };
    outcome: 'planned' | 'synced' | 'already_on_server' | 'queued' | 'retired';
  }>;
}

interface SegmentLedger {
  schema: 'dharma.session-segment-ledger/v1';
  workspaceId: string;
  provider: 'claude' | 'codex';
  sessionId: string;
  nextIndex: number;
  nextOffset: number;
  insideTurn: boolean;
  /** Present when `nextOffset` is inside a turn: how to read on from there as an uncut run would. */
  resume?: UnitResume | null;
  previousEnd: string | null;
  anchor: string | null;
  segments: Array<{ index: number; trajectoryId: string; capsuleHash: string; startOffset: number; endOffset: number }>;
  /**
   * Digests of values read from excluded paths in committed segments, so later segments redact
   * them where they are repeated. Local only; the session file itself holds the values.
   */
  excludedValueDigests?: string[];
  /** Set when values were collected for an older ledger, until the first segment after it is checked. */
  acceptEarlierHead?: boolean;
  /**
   * When the session's skill bundles are tracked: its start, set at the first segment a store
   * records. Absent: not tracked (a ledger an older CLI started is never stamped later).
   */
  skillSessionStartedAt?: string;
  /** Set once a segment found the active bundle activated after the session start; the rest say so too. */
  skillActivatedAfterStart?: true;
}

/** What the device found about the skill bundles a session started with. */
export interface SessionSkillState {
  state: Exclude<SessionSkillVersionsState, 'unverified'>;
  versions?: SessionSkillVersion[];
}

// A session of 300 to 400 MB reads about 20,000 of them. The ledger holds at most about 7 MB.
const MAXIMUM_EXCLUDED_VALUE_DIGESTS = 100_000;

/**
 * The state after a unit that ends inside a turn: the part it is in, its Codex
 * turn id, and the end of a tool exchange being captured record by record. A
 * run resumed there yields the same units as one that went on.
 */
interface UnitResume {
  partStartOffset: number;
  turnId: string | null;
  singlesUntil?: number;
}

interface Unit {
  records: SourceRecord[];
  coverage: SessionTurn['coverage'];
  startOffset: number;
  endOffset: number;
  /** Null when the unit ends at the end of a turn. */
  after: UnitResume | null;
}

interface Sized extends Unit {
  overhead: number;
  eventBytes: number;
  eventCount: number;
}

class StopSession extends Error {
  constructor(readonly reason: string, readonly run = false) { super(reason); }
}

const ANCHOR_BYTES = 4_096;
/**
 * One unit is sized, and one segment built, from at most about this much session
 * source (a single record may be larger). Records larger than half a capsule
 * become small hash stubs, so the capsule size alone does not bound the work.
 */
const MAXIMUM_SEGMENT_SOURCE_BYTES = 4 * 1_048_576;
const ESTIMATE_SLACK_BYTES = 4_096;
const DAILY_LIMIT_MESSAGE = 'Organization daily content upload limit would be exceeded.';

function ledgerPath(root: string, workspaceId: string, provider: string, sessionId: string) {
  return resolve(root, `${sha256(`${workspaceId}:${provider}:${sessionId}`).slice(7, 39)}.json`);
}

async function readLedger(path: string, expected: Pick<SegmentLedger, 'workspaceId' | 'provider' | 'sessionId'>): Promise<SegmentLedger> {
  let value: SegmentLedger;
  try {
    value = JSON.parse(await readFile(path, 'utf8')) as SegmentLedger;
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error('session_segment_ledger_invalid');
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return { schema: 'dharma.session-segment-ledger/v1', ...expected, nextIndex: 0, nextOffset: 0, insideTurn: false,
      previousEnd: null, anchor: null, segments: [], excludedValueDigests: [] };
  }
  if (value?.schema !== 'dharma.session-segment-ledger/v1' || value.workspaceId !== expected.workspaceId
    || value.provider !== expected.provider || value.sessionId !== expected.sessionId
    || !Number.isSafeInteger(value.nextIndex) || value.nextIndex < 0
    || !Number.isSafeInteger(value.nextOffset) || value.nextOffset < 0 || !Array.isArray(value.segments)
    || !validResume(value.resume, value.nextOffset)
    || (value.excludedValueDigests !== undefined && (!Array.isArray(value.excludedValueDigests)
      || value.excludedValueDigests.length > MAXIMUM_EXCLUDED_VALUE_DIGESTS
      || value.excludedValueDigests.some((digest) => typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest))))
    || (value.acceptEarlierHead !== undefined && value.acceptEarlierHead !== true)
    || (value.skillSessionStartedAt !== undefined && (typeof value.skillSessionStartedAt !== 'string'
      || !Number.isFinite(Date.parse(value.skillSessionStartedAt))))
    || (value.skillActivatedAfterStart !== undefined && value.skillActivatedAfterStart !== true)) {
    throw new Error('session_segment_ledger_invalid');
  }
  return value;
}

/**
 * The scope a signed release targets: `endpoint` when it names devices or workspaces,
 * `project` when it names repository agents only, otherwise the whole `organization`.
 */
export function skillBundleScope(selectors: {
  organizationAgentIds: readonly string[]; deviceIds: readonly string[]; workspaceIds: readonly string[];
  providers?: readonly string[];
}): SessionSkillVersion['scope'] {
  if (selectors.deviceIds.length || selectors.workspaceIds.length) return 'endpoint';
  return selectors.organizationAgentIds.length ? 'project' : 'organization';
}

/**
 * The release version and scope of the active bundle the device has just verified. They are read from its
 * signed authorization file and bound to that bundle by recomputing the bundle hash, which covers both.
 */
export async function verifiedActiveSkillVersion(
  nativeSkillDirectory: string, workspaceId: string, active: { bundleId: string; bundleHash: string },
): Promise<{ version: string; scope: SessionSkillVersion['scope'] }> {
  const path = resolve(nativeSkillDirectory, '.dharma-managed', 'workspaces', workspaceId, 'active', 'AUTHORIZATION.json');
  const bundle = JSON.parse(await readFile(path, 'utf8')) as SkillBundle;
  const { signature: _signature, bundleHash: _bundleHash, ...unsigned } = bundle;
  if (bundle.bundleId !== active.bundleId || bundle.bundleHash !== active.bundleHash
    || calculateBundleHash(unsigned) !== active.bundleHash || typeof bundle.version !== 'string'
    || !bundle.targetSelectors || typeof bundle.targetSelectors !== 'object') {
    throw new Error('active_skill_version_unverified');
  }
  return { version: bundle.version, scope: skillBundleScope(bundle.targetSelectors) };
}

/**
 * What a session that started at `startedAt` ran with, from the device's verified active bundle:
 * `none_installed` when no bundle is active, and `activated_after_start` when the active bundle was
 * activated after the session started, since the session may have loaded an earlier one.
 * Throws when a date cannot be read, so the caller records `unverified`.
 */
export function sessionSkillVersionsAtStart(
  active: { bundleId: string; bundleHash: string; version: string; scope: SessionSkillVersion['scope']; activatedAt: string } | null,
  startedAt: string,
): SessionSkillState {
  if (!active) return { state: 'none_installed', versions: [] };
  const activated = Date.parse(active.activatedAt);
  const started = Date.parse(startedAt);
  if (!Number.isFinite(activated) || !Number.isFinite(started)) throw new Error('active_skill_version_unverified');
  if (activated > started) return { state: 'activated_after_start' };
  return { state: 'observed', versions: [{ bundleId: active.bundleId, version: active.version, hash: active.bundleHash, scope: active.scope }] };
}

function validResume(resume: unknown, nextOffset: number): boolean {
  if (resume === undefined || resume === null) return true;
  const value = resume as Partial<UnitResume>;
  return typeof value === 'object' && Number.isSafeInteger(value.partStartOffset) && value.partStartOffset! >= 0
    && value.partStartOffset! <= nextOffset && (value.turnId === null || typeof value.turnId === 'string')
    && (value.singlesUntil === undefined || (Number.isSafeInteger(value.singlesUntil) && value.singlesUntil > nextOffset));
}

async function writeLedger(path: string, ledger: SegmentLedger) {
  await mkdir(resolve(path, '..'), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(ledger)}\n`, { mode: 0o600 });
  await rename(temporary, path);
}

async function anchorAt(path: string, offset: number): Promise<string | null> {
  if (offset === 0) return null;
  const start = Math.max(0, offset - ANCHOR_BYTES);
  const handle = await open(path, 'r');
  try {
    const buffer = Buffer.alloc(offset - start);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
    return bytesRead === buffer.length ? sha256(buffer) : null;
  } finally {
    await handle.close();
  }
}

// One session file has one segment identity however its path is spelled: dot
// segments, links, slashes, or letter case on Windows.
async function canonicalSessionPath(path: string): Promise<string> {
  const real = await realpath(path);
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

function recordTimeRange(records: SourceRecord[], previousEnd: string | null, fallback: Date) {
  let earliest = Number.POSITIVE_INFINITY;
  let latest = Number.NEGATIVE_INFINITY;
  for (const record of records) {
    const parsed = record.timestamp ? Date.parse(record.timestamp) : Number.NaN;
    if (!Number.isFinite(parsed)) continue;
    earliest = Math.min(earliest, parsed);
    latest = Math.max(latest, parsed);
  }
  const floor = previousEnd ? Date.parse(previousEnd) : Number.NEGATIVE_INFINITY;
  if (!Number.isFinite(earliest)) earliest = latest = Number.isFinite(floor) ? floor : fallback.getTime();
  // Claude writes some records a millisecond before the record they belong to,
  // so a boundary can overlap slightly. Segment ranges are kept in order.
  const start = Math.max(earliest, floor);
  return { startedAt: new Date(start).toISOString(), endedAt: new Date(Math.max(latest, start)).toISOString() };
}

// A step ends where no tool call is waiting for its result, so a split turn
// never separates a call from its result.
function pendingAfter(pending: number, record: SourceRecord): number {
  const blocks = (type: string) => {
    const message = record.native.message as { content?: unknown } | undefined;
    const content = Array.isArray(message?.content) ? message.content : [];
    const count = content.filter((block) => (block as { type?: unknown } | null)?.type === type).length;
    return count || 1;
  };
  if (isFinishedToolNotice(record)) return pending;
  if (record.kind === 'tool_call') return pending + blocks('tool_use');
  if (record.kind === 'tool_result') return Math.max(0, pending - blocks('tool_result'));
  return pending;
}

/** Tool calls in these records that are still waiting for their result. */
function pendingToolCalls(records: SourceRecord[]): number {
  return records.reduce(pendingAfter, 0);
}

// Steps and records inside a part end inside its turn; the last one ends where the part does.
function toolExchangeSteps(unit: Unit, inside: UnitResume): Unit[] {
  const steps: Unit[] = [];
  let current: SourceRecord[] = [];
  let pending = 0;
  const push = (records: SourceRecord[]) => steps.push({
    records, coverage: unit.coverage, startOffset: records[0]!.line, endOffset: 0, after: inside,
  });
  for (const record of unit.records) {
    current.push(record);
    pending = pendingAfter(pending, record);
    if (pending === 0) {
      push(current);
      current = [];
    }
  }
  if (current.length) push(current);
  steps.forEach((step, index) => { step.endOffset = steps[index + 1]?.startOffset ?? unit.endOffset; });
  if (steps.length) {
    steps[0]!.startOffset = unit.startOffset;
    steps.at(-1)!.after = unit.after;
  }
  return steps;
}

// The records of one step that cannot be sized whole. A run cut between them
// resumes record by record until the step's end: regrouped, the rest of the
// step would be sized differently and could end its pieces elsewhere.
function singleRecords(unit: Unit, inside: UnitResume): Unit[] {
  const records = unit.records.map((record, index): Unit => ({
    records: [record], coverage: unit.coverage, startOffset: index === 0 ? unit.startOffset : record.line, endOffset: 0,
    after: { ...inside, singlesUntil: unit.endOffset },
  }));
  records.forEach((step, index) => { step.endOffset = records[index + 1]?.startOffset ?? unit.endOffset; });
  if (records.length) records.at(-1)!.after = unit.after;
  return records;
}

function turnUnit(turn: SessionTurn): Unit {
  return {
    records: turn.records, coverage: turn.coverage, startOffset: turn.startOffset, endOffset: turn.endOffset,
    after: turn.continues ? { partStartOffset: turn.endOffset, turnId: turn.turnId } : null,
  };
}

const sourceSpan = (units: Unit[]) => units.at(-1)!.endOffset - units[0]!.startOffset;

/** The transcript file's own id: its name without `.jsonl`, or null. */
function transcriptFileId(path: string): string | null {
  const name = basename(path);
  return name.endsWith('.jsonl') ? name.slice(0, -'.jsonl'.length) : null;
}

/**
 * Whether a session file may be on a capture allowlist: by the id `dharma evidence preview` shows
 * (`<provider>-<hash of the path>`) or by the transcript file's own id. A cheap first filter;
 * `allowlistedSessionFiles` makes the final choice.
 */
export function sessionIdAllowed(provider: 'claude' | 'codex', path: string, allowed: ReadonlySet<string>): boolean {
  if (allowed.has(providerSessionId(provider, path))) return true;
  const id = transcriptFileId(path);
  return id !== null && allowed.has(id);
}

/**
 * The listed files the allowlist selects. A derived id selects its file. A transcript file id
 * selects a file only when no other listed file has the same name, because the same name in two
 * folders does not say which one the person listed.
 */
export function allowlistedSessionFiles<T extends { path: string }>(provider: 'claude' | 'codex', files: T[],
  allowed: ReadonlySet<string>): T[] {
  const named = new Map<string, number>();
  for (const file of files) {
    const id = transcriptFileId(file.path);
    if (id !== null && allowed.has(id)) named.set(id, (named.get(id) ?? 0) + 1);
  }
  return files.filter((file) => {
    if (allowed.has(providerSessionId(provider, file.path))) return true;
    const id = transcriptFileId(file.path);
    return id !== null && named.get(id) === 1;
  });
}

export async function captureSessionSegments(input: SessionSegmentCaptureInput): Promise<SessionSegmentCaptureReport> {
  const now = input.now ?? (() => new Date());
  const idleMs = Math.max(0, input.idleMinutes ?? 30) * 60_000;
  const dailyLimit = input.policy.evidence.maximumDailyUploadBytes;
  const budget = Math.min(input.maximumUploadBytes ?? dailyLimit, dailyLimit);
  const maximumBytes = input.policy.evidence.maximumCapsuleBytes;
  const report: SessionSegmentCaptureReport = {
    ok: true, provider: input.provider, mode: input.store ? 'sync' : 'plan', uploadedBytes: 0,
    budgetExhausted: false, stoppedReason: null, sessions: [], segments: [],
  };

  let sessionsFinished = 0;
  const pastDeadline = () => input.deadline !== undefined && (report.segments.length > 0 || sessionsFinished > 0)
    && now().getTime() >= input.deadline;
  for (const sourcePath of input.sources) {
    if (report.stoppedReason) break;
    if (pastDeadline()) {
      report.stoppedReason = 'time_budget_exhausted';
      break;
    }
    if (report.sessions.length) sessionsFinished += 1;
    // A missing file keeps its given spelling here and is reported by the stat below.
    const localSessionId = providerSessionId(input.provider, await canonicalSessionPath(sourcePath).catch(() => sourcePath));
    const path = ledgerPath(input.ledgerRoot, input.workspaceId, input.provider, localSessionId);
    const summary: SessionSegmentCaptureReport['sessions'][number] = { sessionId: localSessionId, segmentsCommitted: 0,
      segmentsSkipped: 0, segmentsPlanned: 0, held: false, stoppedReason: null, failure: null };
    const recordFailure = (error: unknown) => {
      const { failure, httpStatus } = sessionFailureDetail(error);
      summary.failure = failure;
      if (httpStatus !== undefined) summary.httpStatus = httpStatus;
    };
    report.sessions.push(summary);
    // A failure stops this session only; later sessions are still captured.
    const fail = (error: unknown) => {
      summary.stoppedReason = 'session_capture_failed';
      recordFailure(error);
    };
    let ledger: SegmentLedger;
    let source: Stats;
    try {
      ledger = await readLedger(path, { workspaceId: input.workspaceId, provider: input.provider, sessionId: localSessionId });
      summary.segmentsSkipped = ledger.segments.length;
      source = await stat(sourcePath);
      if (source.size < ledger.nextOffset || await anchorAt(sourcePath, ledger.nextOffset) !== ledger.anchor) {
        summary.stoppedReason = 'session_source_changed';
        continue;
      }
    } catch (error) {
      fail(error);
      continue;
    }
    const idle = now().getTime() - source.mtimeMs >= idleMs;
    // A ledger from before excluded values were kept. Its next segment may already be on the server as
    // that version built it (a run that stopped after sending it, before writing the ledger): the
    // first segment of this run accepts that copy instead of stopping on a conflict.
    let acceptEarlierSegment = (ledger.excludedValueDigests === undefined && ledger.nextOffset > 0) || ledger.acceptEarlierHead === true;
    // Collect the values once from what the ledger already covers.
    if (ledger.nextOffset > 0 && ledger.excludedValueDigests === undefined) {
      try {
        const digests = new Set<string>();
        for await (const turn of readSessionTurns({ provider: input.provider, path: sourcePath, workspace: input.workspacePath,
          maximumRecordBytes: input.maximumRecordBytes })) {
          if (turn.startOffset >= ledger.nextOffset) break;
          for (const digest of excludedValueDigests(turn.records, input.policy.evidence.excludePaths, input.workspaceId)) digests.add(digest);
        }
        if (digests.size > MAXIMUM_EXCLUDED_VALUE_DIGESTS) throw new Error('excluded_value_digest_limit');
        ledger.excludedValueDigests = [...digests];
        // The acceptance is kept with them, in case this run stops before its first segment.
        ledger.acceptEarlierHead = true;
        // Kept at once, so a session that does not grow is not read again on every run.
        if (input.store) await writeLedger(path, ledger);
      } catch (error) {
        fail(error);
        continue;
      }
    }

    // Sizing builds capsules too; it uses the state of the last segment, and the slack covers the difference.
    // Null: this run does not check, and the capsule carries no skill keys.
    let skill: ReturnType<typeof sessionSkillVersionsRecord> | null = null;
    const build = (units: Unit[], index: number) => {
      const records = units.flatMap((unit) => unit.records);
      const coverage = units.every((unit) => unit.coverage === 'observed') ? 'observed' as const : 'partial' as const;
      const range = recordTimeRange(records, ledger.previousEnd, source.mtime);
      const raw = Buffer.from(`${records.map((record) => JSON.stringify(record.native)).join('\n')}\n`);
      const rawContentId = sha256(raw);
      try {
        const capsule = buildTrajectoryCapsule({
          organizationId: input.organizationId, deviceId: input.deviceId, workspaceId: input.workspaceId,
          session: {
            provider: input.provider, sessionId: localSessionId, sourcePath, workspace: input.workspacePath,
            records, coverage, startedAt: range.startedAt, endedAt: range.endedAt,
          },
          policy: input.policy, rawContentId, rawBytes: raw.byteLength, rawKind: 'raw-provider-turn',
          excludedValueDigests: ledger.excludedValueDigests ?? [],
          captureProvenance: { sourceClass: input.sourceClass ?? 'provider_discovery', collectedAt: range.endedAt, taskReceiptHash: null },
          segment: { index },
          ...(skill ? { skillVersionsState: skill.skillVersionsState, skillVersions: skill.skillVersions ?? null } : {}),
        });
        return { capsule, raw, rawContentId, bytes: Buffer.byteLength(canonicalize(capsule)) };
      } catch (error) {
        if ((error as Error).message === TRAJECTORY_SEGMENT_TOO_LARGE) return null;
        throw error;
      }
    };
    const sizedNow = (unit: Unit): Sized | null => {
      const built = build([unit], 0);
      if (!built) return null;
      const eventBytes = Buffer.byteLength(canonicalize(built.capsule.events));
      return { ...unit, overhead: built.bytes - eventBytes, eventBytes, eventCount: built.capsule.events.length };
    };
    // Sizing is the CPU work of a pass. Before each unit the pass yields to the
    // event loop, and once it has a whole segment it stops at the deadline. Units
    // sized after the last segment are sized again by the next run, which reads
    // on from the ledger as this run would have (see `UnitResume`).
    const sized = async (unit: Unit): Promise<Sized | null> => {
      await new Promise<void>((resume) => setImmediate(resume));
      if (pastDeadline()) throw new StopSession('time_budget_exhausted', true);
      return sizedNow(unit);
    };
    // A conservative, deterministic size bound for several units in one capsule.
    const estimate = (units: Sized[]) => Math.max(...units.map((unit) => unit.overhead))
      + units.reduce((total, unit) => total + unit.eventBytes + 8 * unit.eventCount + 1, 0) + ESTIMATE_SLACK_BYTES;

    // A unit is sized whole only if its source span is within the limit, and a
    // segment takes another unit only while its span stays within it.
    const sizedWithin = async (unit: Unit) => (sourceSpan([unit]) > MAXIMUM_SEGMENT_SOURCE_BYTES ? null : sized(unit));
    const overflows = (units: Sized[], next: Sized) => estimate([...units, next]) > maximumBytes
      || next.endOffset - units[0]!.startOffset > MAXIMUM_SEGMENT_SOURCE_BYTES;

    // Each segment reads the active bundle again, for the session start. Only a run that records
    // segments reads it: plan mode never does, and a session an older CLI started stays untracked.
    const segmentSkill = async (units: Unit[]): Promise<ReturnType<typeof sessionSkillVersionsRecord> | null> => {
      if (!input.store || !input.sessionSkillVersions) return null;
      if (ledger.skillSessionStartedAt === undefined) {
        if (ledger.nextIndex !== 0) return null;
        ledger.skillSessionStartedAt = recordTimeRange(units.flatMap((unit) => unit.records), ledger.previousEnd, source.mtime).startedAt;
      }
      if (ledger.skillActivatedAfterStart) return { skillVersionsState: 'activated_after_start' };
      try {
        const found = await input.sessionSkillVersions({ startedAt: ledger.skillSessionStartedAt });
        const record = sessionSkillVersionsRecord(found.state, found.versions);
        if (record.skillVersionsState === 'activated_after_start') ledger.skillActivatedAfterStart = true;
        return record;
      } catch {
        // The device could not verify the active bundle (failed check, expired, or read error).
        // That marks this segment only, and is never a reason to stop capture.
        return { skillVersionsState: 'unverified' };
      }
    };
    const emit = async (units: Unit[]): Promise<void> => {
      skill = await segmentSkill(units);
      let built = build(units, ledger.nextIndex);
      while (!built && units.length > 1) {
        // The estimate is conservative; this only guards against a wrong bound.
        const last = units.pop()!;
        await emit(units);
        units = [last];
        skill = await segmentSkill(units);
        built = build(units, ledger.nextIndex);
      }
      if (!built) throw new StopSession('record_exceeds_capsule_limit');
      const { capsule, raw, rawContentId, bytes } = built;
      const segment = {
        sessionId: capsule.sessionId, trajectoryId: capsule.trajectoryId, index: ledger.nextIndex,
        capsuleHash: capsule.capsuleHash, status: capsule.status, coverage: capsule.coverage.state, bytes,
        recordCount: units.reduce((total, unit) => total + unit.records.length, 0), timeRange: capsule.timeRange,
        outcome: 'planned' as SessionSegmentCaptureReport['segments'][number]['outcome'],
      };
      await input.validate?.(capsule);
      const head = input.store ? await input.store.head(capsule) : null;
      const earlier = acceptEarlierSegment && head !== null && head.capsuleHash !== capsule.capsuleHash;
      acceptEarlierSegment = false;
      delete ledger.acceptEarlierHead;
      if (head && head.capsuleHash !== capsule.capsuleHash && !earlier) throw new StopSession('segment_conflict');
      if (!head) {
        if (report.uploadedBytes + bytes > budget) {
          report.budgetExhausted = true;
          throw new StopSession('upload_budget_exhausted', true);
        }
        report.uploadedBytes += bytes;
      }
      const endOffset = units.at(-1)!.endOffset;
      // Values read in this segment join those later segments redact. A session that has read more
      // than the ledger holds stops here, before anything is sent, rather than forget some of them.
      const excludedValues = [...new Set([...(ledger.excludedValueDigests ?? []),
        ...excludedValueDigests(units.flatMap((unit) => unit.records), input.policy.evidence.excludePaths, input.workspaceId)])];
      if (excludedValues.length > MAXIMUM_EXCLUDED_VALUE_DIGESTS) throw new Error('excluded_value_digest_limit');
      if (input.store && !earlier) {
        await input.store.commit({ capsule, raw, rawContentId, localSessionId: `${localSessionId}:segment:${ledger.nextIndex}`,
          sourcePath, observedAt: capsule.timeRange.end });
      }
      ledger.segments.push({ index: ledger.nextIndex, trajectoryId: capsule.trajectoryId,
        capsuleHash: earlier ? head!.capsuleHash : capsule.capsuleHash, startOffset: units[0]!.startOffset, endOffset });
      ledger.excludedValueDigests = excludedValues;
      const after = units.at(-1)!.after;
      ledger.nextIndex += 1;
      ledger.nextOffset = endOffset;
      ledger.insideTurn = after !== null;
      ledger.resume = after;
      ledger.previousEnd = capsule.timeRange.end;
      report.segments.push(segment);
      summary.segmentsPlanned += 1;
      if (input.store) {
        ledger.anchor = await anchorAt(sourcePath, endOffset);
        await writeLedger(path, ledger);
        summary.segmentsCommitted += 1;
        if (head) segment.outcome = 'already_on_server';
        else {
          segment.outcome = 'queued';
          try {
            await input.store.sync(capsule);
            segment.outcome = 'synced';
          } catch (error) {
            if ((error as Error).message === DAILY_LIMIT_MESSAGE) throw new StopSession('daily_upload_limit', true);
            // HQ's answer says why it refused the segment; a failure with no answer has nothing more to report.
            if (error instanceof AgentFabricRequestError) recordFailure(error);
            // HQ would refuse a secret-disclosure segment on every retry. The store has
            // retired it and the ledger is past it, so the next segment and later sessions go on.
            if (!isDefinitiveSecretDisclosureRejection(error)) throw new StopSession('sync_failed', true);
            segment.outcome = 'retired';
          }
        }
      }
      if (input.deadline !== undefined && now().getTime() >= input.deadline) throw new StopSession('time_budget_exhausted', true);
    };

    // Splits one turn (or part of a turn) that cannot be one unit. Every piece
    // is closed; the last piece of a turn still being written waits like any
    // open tail. Steps are sized one at a time and a piece is emitted as soon as
    // the next step would not fit, so a very long turn makes progress within one
    // run. `singlesUntil` resumes a step that was being captured record by record.
    const emitPieces = async (turn: SessionTurn, atEndOfFile: boolean, singlesUntil?: number): Promise<boolean> => {
      const inside: UnitResume = { partStartOffset: turn.partStartOffset, turnId: turn.turnId };
      const unit = turnUnit(turn);
      let piece: Sized[] = [];
      const add = async (step: Sized) => {
        if (piece.length && overflows(piece, step)) {
          await emit(piece);
          piece = [];
        }
        piece.push(step);
      };
      const addRecords = async (step: Unit) => {
        for (const record of singleRecords(step, inside)) {
          const single = await sized(record);
          if (!single) throw new StopSession('record_exceeds_capsule_limit');
          await add(single);
        }
      };
      let rest = unit;
      if (singlesUntil !== undefined) {
        const head = unit.records.filter((record) => record.line < singlesUntil);
        rest = { ...unit, records: unit.records.slice(head.length), startOffset: singlesUntil };
        if (head.length) {
          await addRecords({ records: head, coverage: unit.coverage, startOffset: unit.startOffset, endOffset: singlesUntil,
            after: rest.records.length ? inside : unit.after });
        }
      }
      for (const step of rest.records.length ? toolExchangeSteps(rest, inside) : []) {
        const fitted = await sizedWithin(step);
        if (fitted) await add(fitted);
        else await addRecords(step);
      }
      if (!piece.length) return false;
      // A call still waiting for its result keeps the piece open, even in an idle file.
      if (atEndOfFile && (!idle || pendingToolCalls(piece.flatMap((step) => step.records)) > 0)) return true;
      await emit(piece);
      return false;
    };

    let current: Sized[] = [];
    let first = true;
    // Inside a turn the reader resumes the part the ledger names, so its parts
    // and its next turn start are those of an uncut run. A ledger written before
    // `resume` existed resumes as it did then, so a segment replayed after an
    // upgrade is the one the earlier version wrote.
    const resume = ledger.insideTurn && ledger.resume
      ? { partStartOffset: ledger.resume.partStartOffset, turnId: ledger.resume.turnId } : undefined;
    try {
      for await (const turn of readSessionTurns({
        provider: input.provider, path: sourcePath, workspace: input.workspacePath,
        startOffset: ledger.nextOffset, maximumRecordBytes: input.maximumRecordBytes, resume,
      })) {
        // Resumed inside a part: an uncut run was splitting it into pieces.
        const resumedInsidePart = first && ledger.insideTurn && (!ledger.resume || ledger.resume.partStartOffset < ledger.nextOffset);
        first = false;
        if (turn.records.length === 0) {
          // Its bytes join the previous unit, and so does the fact that records were left out.
          // Without a previous unit the bytes stay unread and join the next turn.
          const previous = current.at(-1);
          if (previous) {
            previous.endOffset = turn.endOffset;
            previous.after = turnUnit(turn).after;
            if (turn.coverage === 'partial') previous.coverage = 'partial';
          }
          continue;
        }
        const unit = resumedInsidePart ? null : await sizedWithin(turnUnit(turn));
        if (!unit) {
          if (current.length) await emit(current);
          current = [];
          if (await emitPieces(turn, turn.atEndOfFile, resumedInsidePart ? ledger.resume?.singlesUntil : undefined)) summary.held = true;
          continue;
        }
        if (current.length && overflows(current, unit)) {
          await emit(current);
          current = [];
        }
        current.push(unit);
      }
      if (current.length) {
        if (!idle) summary.held = true;
        else if (pendingToolCalls(current.at(-1)!.records) > 0) {
          // A call still waiting for its result keeps its turn open, even in an idle file.
          if (current.length > 1) await emit(current.slice(0, -1));
          summary.held = true;
        } else await emit(current);
      }
    } catch (error) {
      if (!(error instanceof StopSession)) {
        fail(error);
        continue;
      }
      summary.stoppedReason = error.reason;
      if (error.run) report.stoppedReason = error.reason;
    }
  }
  return report;
}

// HQ answers with the code itself; older servers put it after a policy_boundary code.
export function isDefinitiveSecretDisclosureRejection(error: unknown): boolean {
  if (!isDefinitiveAgentFabricRejection(error)) return false;
  return (error as { serverCode?: unknown }).serverCode === 'secret_disclosure_forbidden'
    || /^policy_boundary:\s*secret_disclosure_forbidden(?:\s|\.|$)/.test(String((error as Error).message));
}

/** A stable code for a session failure. Messages are not reported: they can carry paths or content. */
export function sessionFailureCode(error: unknown): string {
  return sessionFailureDetail(error).failure;
}

/**
 * The code, and for an HQ answer its HTTP status and server code. The server
 * message is never read: it can name the field or value HQ refused.
 */
export function sessionFailureDetail(error: unknown): { failure: string; httpStatus?: number; errorCode?: string } {
  if (error instanceof AgentFabricRequestError) {
    return error.serverCode
      ? { failure: error.serverCode, httpStatus: error.status, errorCode: error.serverCode }
      : { failure: `http_${error.status}`, httpStatus: error.status };
  }
  return { failure: localFailureCode(error) };
}

function localFailureCode(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (message === 'session_segment_ledger_invalid' || message === 'excluded_value_digest_limit'
    || message.startsWith('session_capture_requires_')) return message;
  if (message.startsWith('session_segment_upload_unavailable:')) return 'session_segment_upload_unavailable';
  if (message.includes('revision hash conflict')) return 'vault_revision_conflict';
  if (message.startsWith('Trajectory capsule failed schema validation')) return 'capsule_schema_invalid';
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,40}$/.test(code)) return code;
  // This device's own count of the daily limit has the same code as HQ's answer.
  if (code === 'content_daily_limit_exceeded') return code;
  // A built-in error class holds no path or content, and tells a defect apart from a plain failure.
  if (error instanceof SyntaxError) return 'capture_syntax_error';
  if (error instanceof RangeError) return 'capture_range_error';
  if (error instanceof TypeError) return 'capture_type_error';
  return 'unexpected';
}

/**
 * HQ opens an automatic organization-wide analysis window (with paid semantic
 * review) once enough observed trajectories wait. An HQ that counts a segmented
 * session once answers `serverCapabilities.sessionSegmentUpload: 'available'` in
 * workspace registration. `available` is that answer from the refresh in the
 * same run; anything else refuses `capture-segments --sync` and the relay tick.
 */
export function assertSessionSegmentUploadAvailable(available: boolean) {
  if (!available) {
    throw new Error('session_segment_upload_unavailable: HQ does not report that it counts a segmented session once '
      + 'for its automatic analysis window. Run capture-segments without --sync to plan segments locally.');
  }
}

/** One relay capture tick runs for about this long; the next loop pass continues it. */
export const RELAY_SESSION_CAPTURE_TICK_MS = 30_000;
/**
 * A pass that ends later than this after its deadline, not counting time spent
 * waiting for the work lock, is logged as an overrun.
 */
export const RELAY_SESSION_CAPTURE_OVERRUN_GRACE_MS = 5_000;

export interface RelaySessionCaptureTickInput {
  workspaceId: string;
  providers: Array<'claude' | 'codex'>;
  /** The relay's process-wide work lock; every workspace's task poll takes it too. */
  exclusive: <T>(operation: () => Promise<T>) => Promise<T>;
  /** Sends segments an earlier tick left queued. */
  syncPending: () => Promise<unknown>;
  /** One provider's pass. `storeLock` wraps each vault and HQ store operation. */
  capture: (provider: 'claude' | 'codex', deadline: number,
    storeLock: <T>(operation: () => Promise<T>) => Promise<T>) => Promise<SessionSegmentCaptureReport>;
  stopping: () => boolean;
  /** One JSON log line for stderr. */
  log: (line: Record<string, unknown>) => void;
  now?: () => number;
}

export interface RelaySessionCaptureTickResult {
  segmentsSynced: number;
  failures: number;
  /** Provider passes that ended more than the grace period after the deadline. */
  overruns: number;
  /** The pass ran out of time; the next loop pass continues it. */
  continueNow: boolean;
}

/** One relay capture tick for one workspace: queued segments first, then each provider. */
export async function runRelaySessionCaptureTick(input: RelaySessionCaptureTickInput): Promise<RelaySessionCaptureTickResult> {
  const now = input.now ?? Date.now;
  const result: RelaySessionCaptureTickResult = { segmentsSynced: 0, failures: 0, overruns: 0, continueNow: false };
  const started = now();
  const cpuStarted = process.cpuUsage();
  const deadline = started + RELAY_SESSION_CAPTURE_TICK_MS;
  // Time spent waiting for the lock while other workspaces' work holds it is
  // their time, not this pass's: it is reported, but not counted as overrun.
  let lockWaitMs = 0;
  const exclusive = <T>(operation: () => Promise<T>): Promise<T> => {
    const asked = now();
    return input.exclusive(() => {
      lockWaitMs += Math.max(0, now() - asked);
      return operation();
    });
  };
  await exclusive(() => input.syncPending());
  // Reading and sizing sessions runs outside the work lock, which is taken only
  // for each vault and HQ store operation. Task polls of every workspace on the
  // device go between segments. A tick that runs out continues on the next loop
  // pass, after this workspace's own task poll.
  for (const provider of input.providers) {
    if (input.stopping()) break;
    const report = await input.capture(provider, deadline, exclusive);
    const ended = now();
    const overrunMs = ended - lockWaitMs - deadline;
    if (overrunMs > RELAY_SESSION_CAPTURE_OVERRUN_GRACE_MS) {
      result.overruns += 1;
      const cpu = process.cpuUsage(cpuStarted);
      input.log({ event: 'relay_session_capture_overrun', workspaceId: input.workspaceId, provider,
        budgetMs: RELAY_SESSION_CAPTURE_TICK_MS, elapsedMs: ended - started, lockWaitMs,
        captureMs: ended - started - lockWaitMs, cpuMs: Math.round((cpu.user + cpu.system) / 1_000), overrunMs,
        segments: report.segments.length, stoppedReason: report.stoppedReason });
    }
    result.segmentsSynced += report.segments.filter((segment) => segment.outcome === 'synced').length;
    const failed = report.sessions.filter((session) => session.failure)
      .map(({ sessionId, failure, httpStatus }) => ({ sessionId, failure, ...(httpStatus ? { httpStatus } : {}) }));
    result.failures += failed.length;
    if (failed.length || (report.stoppedReason && report.stoppedReason !== 'time_budget_exhausted')) {
      input.log({ event: 'relay_session_capture', workspaceId: input.workspaceId,
        provider, stoppedReason: report.stoppedReason, failed });
    }
    if (report.stoppedReason === 'time_budget_exhausted') result.continueNow = true;
    if (report.stoppedReason) break;
  }
  return result;
}

export type RelaySessionCaptureSettings = { enabled: false } | {
  enabled: true; intervalMs: number; lookbackHours: number; idleMinutes: number; providers: Array<'claude' | 'codex'>;
  sessionIdsFile: string | null;
};

function boundedSetting(flags: Map<string, string | boolean>, key: string, fallback: number, minimum: number, maximum: number) {
  const raw = flags.get(key);
  if (raw === undefined) return fallback;
  const value = typeof raw === 'string' && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new Error('relay_session_capture_setting_invalid');
  return value;
}

/**
 * With content consent active, the unattended timer sends native payloads, so it
 * captures only the sessions a person listed in `--capture-session-ids-file`
 * after `dharma evidence preview`. The file is read again on every tick.
 */
export function relaySessionCaptureBlocked(settings: RelaySessionCaptureSettings, policy: OrganizationPolicy): string | null {
  if (!settings.enabled) return null;
  if (policy.evidence.automaticDisclosure?.mode === 'customer_authorized_content' && !settings.sessionIdsFile) {
    return 'session_capture_requires_session_allowlist';
  }
  return null;
}

/**
 * Relay session capture is opt-in: `--capture-sessions` turns on its timer.
 * Whether segments may be sent is HQ's answer, checked on every tick.
 */
export function relaySessionCaptureSettings(flags: Map<string, string | boolean>): RelaySessionCaptureSettings {
  const keys = ['capture-interval-minutes', 'capture-lookback-hours', 'capture-idle-minutes', 'capture-session-ids-file'];
  if (!flags.has('capture-sessions')) {
    if (keys.some((key) => flags.has(key))) throw new Error('relay_session_capture_setting_invalid');
    return { enabled: false };
  }
  if (flags.get('capture-sessions') !== true) throw new Error('relay_session_capture_setting_invalid');
  const sessionIdsFile = flags.get('capture-session-ids-file');
  if (sessionIdsFile !== undefined && (typeof sessionIdsFile !== 'string' || !sessionIdsFile)) {
    throw new Error('relay_session_capture_setting_invalid');
  }
  return {
    enabled: true,
    intervalMs: boundedSetting(flags, 'capture-interval-minutes', 15, 5, 1_440) * 60_000,
    lookbackHours: boundedSetting(flags, 'capture-lookback-hours', 24, 1, 720),
    idleMinutes: boundedSetting(flags, 'capture-idle-minutes', 30, 5, 1_440),
    providers: ['claude', 'codex'],
    sessionIdsFile: sessionIdsFile === undefined ? null : resolve(sessionIdsFile),
  };
}
