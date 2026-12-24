import { createHash } from 'node:crypto';
import { basename } from 'node:path';
import { canonicalize, sha256, type EvidenceState } from '@dharma-ai-labs/agent-fabric-contracts';
import { assertPolicy, type OrganizationPolicy } from '@dharma-ai-labs/agent-fabric-policy';
import type { ProviderSession, SourceRecord } from '@dharma-ai-labs/agent-fabric-provider-adapters';

// `name` labels the redaction marker. `receiptClass` is the class the capsule's redaction receipt reports; HQ's
// trajectory validator accepts only its own list of classes, so a newer pattern reports an accepted class.
// `outboundOnly` rules run only when the caller sets `redactTokenCredentials`, so stored repository
// snapshots keep the classification they were made with. `keep` leaves a match that is not a secret.
// `groups` holds the pattern's named groups, if it has any. `redact` returns the replacement when
// part of the match, such as indentation or a key name, is kept around the marker.
type SecretGroups = Record<string, string | undefined> | undefined;

// The name of a likely credential in the colon and spaced forms below: a name ending in token,
// secret, password, passwd or api key, or the `.npmrc` `_auth` key. As in secret_assignment, the
// name is the whole run of letters, digits, `_`, `.` and `-`, however long, so keepCredentialValue
// judges the whole name. The name can start only where such a run starts, so each run is read
// once from its start and the scan stays linear in the length of the string.
const CREDENTIAL_NAME = String.raw`(?<![A-Za-z0-9_.-])(?:[A-Za-z0-9_.-]*(?:token|secret|password|passwd|api[_-]?key)|_auth)`;

const SECRET_PATTERNS: Array<{ name: string; receiptClass?: string; pattern: RegExp; outboundOnly?: boolean;
  keep?: (match: string, groups: SecretGroups) => boolean;
  redact?: (match: string, marker: string, groups: SecretGroups) => string }> = [
  { name: 'private_key', pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/g },
  { name: 'github_token', pattern: /\b(?:gh[opusr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g },
  { name: 'openai_key', pattern: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
  { name: 'aws_access_key', pattern: /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g },
  { name: 'jwt', pattern: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { name: 'connection_string', pattern: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?):\/\/[^\s"']+/gi },
  // Keep this value grammar at least as broad as HQ's SECRET_VALUE gate. The
  // client must redact labeled secrets before signing instead of relying on a
  // server rejection after the local capsule has been committed.
  { name: 'authorization', pattern: /\b(?:authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|aws[_-]?secret[_-]?access[_-]?key)\s*[:=]\s*[^\s,;]{8,}/gi },
  { name: 'google_api_key', receiptClass: 'authorization', pattern: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  { name: 'slack_token', receiptClass: 'authorization', pattern: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/g },
  { name: 'generic_secret', receiptClass: 'authorization', pattern: /\b(?:client[_-]?secret|refresh[_-]?token|aws[_-]?secret[_-]?access[_-]?key|auth[_-]?token|x[_-]?api[_-]?key)\s*[:=]\s*["']?[A-Za-z0-9_./+=-]{8,}["']?/gi },
  // An Authorization header with a scheme: `Authorization: token x`, `Authorization: Bearer x`.
  { name: 'authorization_header', receiptClass: 'authorization', outboundOnly: true,
    pattern: /(?<![A-Za-z0-9])(?:proxy[_-]?)?authorization\s*[:=]\s*["']?(?:token|bearer|basic|digest)\s+[^\s"',;]+/gi },
  // An environment or config assignment to a name ending in token, secret or password, whatever
  // the value looks like: `NPM_TOKEN=x`, `export GITHUB_TOKEN=x`, `.npmrc` `_authToken=x`,
  // `DB_PASSWORD=x`. The name goes with the value. `=` must touch both sides, as in a shell or
  // `.env` line, so ordinary code such as `token = next()` is left alone. Counts such as
  // `max_tokens=100` do not end in `token`, and pagination and tokenizer names are kept.
  // The name is the whole run of letters, digits, `_`, `.` and `-` before `=`, however long, and
  // `keep` judges that whole name. A match can start only where such a run starts, so every
  // other position fails the lookbehind at once and a long run (of `-`, of letters, or mixed)
  // is read only from its start: the scan is linear in the length of the string.
  { name: 'secret_assignment', receiptClass: 'authorization', outboundOnly: true,
    pattern: /(?<![A-Za-z0-9_.-])[A-Za-z0-9_.-]*(?:token|secret|password|passwd)=(?!=)(?:"[^"\r\n]*"|'[^'\r\n]*'|[^\s"'`;,&|<>()]+)/gi,
    keep: (match) => {
      const separator = match.indexOf('=');
      const name = match.slice(0, separator);
      return match.slice(separator + 1).startsWith('[REDACTED:') || (/token$/i.test(name) && !isTokenCredentialName(name));
    } },
  // A config line that gives a credential name a value with a colon or a spaced `=`: YAML, compose
  // and env maps (`NPM_TOKEN: x`, `password: x`), INI, `.pypirc` and `.properties` (`password = x`)
  // and `.npmrc` (`//registry.npmjs.org/:_authToken = x`, `_auth = x`). The name must start the
  // line, after indentation, a `- ` list marker or a line number from file output (`12\t`,
  // `12\u2192`, `12->`), and the value must be the rest of the line apart from a trailing `,`,
  // `;` or `#`/`//` comment, so prose such as `Token: see docs` is kept. keepCredentialValue
  // decides about the value. The line prefix is kept and the name and value are redacted.
  { name: 'secret_line', receiptClass: 'authorization', outboundOnly: true,
    pattern: new RegExp(String.raw`^(?<lead>[ \t]{0,256}(?:\d{1,9}(?:\t|\u2192|->)[ \t]{0,256})?(?:-[ \t]{1,16})?)`
      + String.raw`(?:\/\/[^\s=]{0,256}:)?(?<name>${CREDENTIAL_NAME})(?::[ \t]{1,16}|[ \t]{0,16}=(?!=)[ \t]{0,16})`
      + String.raw`(?<value>"[^"\r\n]{1,4096}"|'[^'\r\n]{1,4096}'|[^\s"'\x60]{1,4096})`
      + String.raw`[ \t]{0,16}[,;]?[ \t]{0,16}(?:(?:#|\/\/)[^\r\n]*)?$`, 'gim'),
    keep: (_match, groups) => keepCredentialValue(groups?.name, groups?.value),
    redact: (_match, marker, groups) => `${groups?.lead ?? ''}${marker}` },
  // A quoted key with a quoted value in text that is not parsed as JSON, such as line-numbered
  // file output (`1->{"password": "x"}`), a JSON fragment in a log line or a Python dict
  // (`{'password': 'x'}`). The key is kept and only the value inside its quotes is redacted.
  { name: 'secret_json_field', receiptClass: 'authorization', outboundOnly: true,
    pattern: new RegExp(String.raw`(?<q>["'])(?<name>${CREDENTIAL_NAME})\k<q>[ \t]{0,16}:[ \t]{0,16}`
      + String.raw`(?<value>"(?:[^"\\\r\n]|\\.){1,4096}"|'(?:[^'\\\r\n]|\\.){1,4096}')`, 'gi'),
    keep: (_match, groups) => keepCredentialValue(groups?.name, groups?.value),
    redact: (match, marker, groups) => {
      const value = groups?.value ?? '"';
      const quote = value.charAt(0);
      return `${match.slice(0, match.length - value.length)}${quote}${marker}${quote}`;
    } },
  // A `.netrc` password: `machine h login u password x` on one line, or `password x` on its own
  // line. netrc keywords are lowercase, so this rule is case-sensitive.
  { name: 'netrc_password', receiptClass: 'authorization', outboundOnly: true,
    pattern: /(?<lead>^[ \t]{0,256}|\blogin[ \t]{1,16}\S{1,256}[ \t]{1,16})password[ \t]{1,16}(?<value>\S{1,4096})(?=[ \t]*$|[ \t]+(?:account|macdef|machine|default)\b)/gm,
    keep: (_match, groups) => keepCredentialValue('password', groups?.value),
    redact: (_match, marker, groups) => `${groups?.lead ?? ''}${marker}` },
  { name: 'npm_token', receiptClass: 'authorization', outboundOnly: true, pattern: /\bnpm_[A-Za-z0-9]{36}\b/g },
];

// A value that is a type, a flag or a word of prose rather than a secret.
const NOT_A_SECRET_WORD = /^(?:yes|no|none|null|nil|true|false|required|optional|string|str|boolean|bool|integer|int|number|undefined|empty|hidden|masked|redacted|secret|password|passwd|token|n\/a)$/i;
// A value that refers to a secret instead of holding one: `${VAR}`, `$VAR`, `{{ template }}`,
// `<placeholder>`, or a marker left by an earlier reduction.
const SECRET_REFERENCE = /^(?:\$\{|\$[A-Za-z_]\w*$|\{\{|<[^<>]*>$|\[REDACTED:)/;
// An unquoted value that is YAML syntax (an alias, tag, anchor, block marker or flow collection)
// or code (a dotted name such as `settings.secret`, a call such as `get_token(session)`, or a
// type name of two or more capitalized words such as `SecretStr` in `password: SecretStr`).
const NOT_A_PLAIN_VALUE = /^(?:[*!&|>{[]|[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)+$|[A-Za-z_$][\w$.]*\(.*\)$|[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+$)/;

/**
 * Whether a colon-form or spaced credential is left alone. A name ending in `token` that is not a
 * credential name (pagination cursors, tokenizer special tokens) keeps its value, as in key
 * matching. Otherwise the value is redacted unless it is empty, a reference or placeholder, a type
 * or prose word, or, when unquoted, shorter than 3 characters, YAML syntax or code.
 */
function keepCredentialValue(name: string | undefined, rawValue: string | undefined): boolean {
  if (name && /token$/i.test(name) && !isTokenCredentialName(name)) return true;
  if (!rawValue) return true;
  const quoted = rawValue.length >= 2 && (rawValue[0] === '"' || rawValue[0] === "'");
  const value = quoted ? rawValue.slice(1, -1) : rawValue.replace(/[,;]$/, '');
  if (!value || SECRET_REFERENCE.test(value) || NOT_A_SECRET_WORD.test(value)) return true;
  return !quoted && (value.length < 3 || NOT_A_PLAIN_VALUE.test(value));
}

/** Every redaction class a secret pattern hit can report in a capsule's redaction receipt. */
export const SECRET_REDACTION_RECEIPT_CLASSES: readonly string[] = Object.freeze(
  [...new Set(SECRET_PATTERNS.map(rule => rule.receiptClass ?? rule.name))]);

export interface RedactionStats {
  classes: Set<string>;
  redactedValues: number;
  excludedPaths: number;
  inputBytes: number;
  outputBytes: number;
}

export interface AgentEvent {
  schema: 'dharma.agent-event/v1';
  eventId: string;
  organizationId: string;
  deviceId: string;
  workspaceId: string;
  provider: ProviderSession['provider'];
  sessionId: string;
  sequence: number;
  occurredAt: string;
  kind: string;
  coverage: EvidenceState;
  contentRefs: string[];
  payload: Record<string, unknown>;
  source: { nativeEventId: string | null; sourceKind: string; localLocatorId: string | null };
  skillBundleId: string | null;
  providerModel: string | null;
}

/**
 * One signed skill bundle the device verified as active when a session started.
 * Reported exposure only: it never makes a capsule candidate evidence for that bundle.
 */
export interface SessionSkillVersion {
  bundleId: string;
  version: string;
  hash: string;
  scope: 'organization' | 'project' | 'endpoint';
}

const MAXIMUM_SESSION_SKILL_VERSIONS = 16;
const SKILL_VERSION_KEYS = ['bundleId', 'hash', 'scope', 'version'];

/** Validates a device-written skill version list and returns it in bundle id order. */
export function sessionSkillVersions(value: unknown): SessionSkillVersion[] {
  const invalid = () => new Error('Session skill versions are invalid.');
  if (!Array.isArray(value) || value.length > MAXIMUM_SESSION_SKILL_VERSIONS) throw invalid();
  const entries = value.map((item) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)
      || Object.keys(item).sort().join(',') !== SKILL_VERSION_KEYS.join(',')) throw invalid();
    const { bundleId, version, hash, scope } = item as Record<string, unknown>;
    if (typeof bundleId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(bundleId)
      || typeof version !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/.test(version)
      || typeof hash !== 'string' || !/^(sha256|blake3):[A-Fa-f0-9]{32,128}$/.test(hash)
      || !['organization', 'project', 'endpoint'].includes(String(scope))) throw invalid();
    return { bundleId, version, hash, scope: scope as SessionSkillVersion['scope'] };
  });
  if (new Set(entries.map((entry) => entry.bundleId.toLowerCase())).size !== entries.length) throw invalid();
  return entries.sort((left, right) => (left.bundleId < right.bundleId ? -1 : left.bundleId > right.bundleId ? 1 : 0));
}

/**
 * Why a capsule's `skillVersions` is what it is, written only by a capture path that checks.
 * Only `observed` (a non-empty list) and `none_installed` (an empty list) carry a list.
 * `unverified`: the device could not verify the active bundle (failed check, expired, or read error). A capsule without the key comes from a path that did
 * not check (an older CLI or a non-checking path).
 */
export type SessionSkillVersionsState = 'observed' | 'none_installed' | 'activated_after_start' | 'unverified';

const SESSION_SKILL_VERSIONS_STATES: readonly SessionSkillVersionsState[] = [
  'observed', 'none_installed', 'activated_after_start', 'unverified',
];

/** Checks a state and its list belong together, and returns the capsule fields for them. */
export function sessionSkillVersionsRecord(state: unknown, versions: unknown): {
  skillVersionsState: SessionSkillVersionsState; skillVersions?: SessionSkillVersion[];
} {
  const invalid = () => new Error('Session skill versions are invalid.');
  if (!SESSION_SKILL_VERSIONS_STATES.includes(state as SessionSkillVersionsState)) throw invalid();
  const skillVersionsState = state as SessionSkillVersionsState;
  if (skillVersionsState === 'observed' || skillVersionsState === 'none_installed') {
    const skillVersions = sessionSkillVersions(versions);
    if ((skillVersionsState === 'observed') !== (skillVersions.length > 0)) throw invalid();
    return { skillVersionsState, skillVersions };
  }
  if (versions !== undefined && versions !== null) throw invalid();
  return { skillVersionsState };
}

export interface TrajectoryCapsule {
  schema: 'dharma.trajectory-capsule/v2' | 'dharma.trajectory-capsule/v3';
  trajectoryId: string;
  revision: number;
  previousRevisionHash: string | null;
  organizationId: string;
  deviceId: string;
  workspaceId: string;
  provider: string;
  sessionId: string;
  taskId: string | null;
  captureProvenance: {
    sourceClass: 'provider_discovery' | 'explicit_import' | 'signed_task_execution';
    collectedAt: string;
    taskReceiptHash: string | null;
  };
  timeRange: { start: string; end: string };
  status: 'completed' | 'partial';
  evidenceMode: OrganizationPolicy['evidence']['defaultMode'];
  automaticDisclosureMode: 'metadata_only' | 'local_analysis' | 'customer_authorized_content';
  coverage: { state: 'observed' | 'partial'; admittedSessions: number; excludedSessions: number; missingFields: string[] };
  repoState: Record<string, unknown>;
  skillState: Record<string, unknown>;
  /** Written only by a capture path that checks; absent means the path did not check. */
  skillVersionsState?: SessionSkillVersionsState;
  /** Present only when `skillVersionsState` is `observed` or `none_installed`. */
  skillVersions?: SessionSkillVersion[];
  events: AgentEvent[];
  contentIndex: Array<{ contentId: string; kind: string; bytes: number; uploaded: boolean; availableLocally: boolean; mimeType: string | null; normalizedPath: string | null }>;
  validationResults: unknown[];
  localAnalysis: {
    schema: 'dharma.local-trajectory-analysis/v1';
    analyzer: 'deterministic';
    recordCount: number;
    recordBytes: { total: number; maximum: number };
    eventKinds: Record<string, number>;
    toolDiscipline: { calls: number; results: number; unmatchedCalls: number; orphanResults: number };
    outcomeSignals: { errorRecords: number; incomplete: boolean; coverage: EvidenceState };
    durationMs: number;
    semanticReviewRecommended: boolean;
    reasonCodes: string[];
  } | null;
  redactionReceipt: {
    policyRevision: string;
    disclosureClass: 'automatic_capsule';
    disclosureMode: 'metadata_only' | 'local_analysis' | 'customer_authorized_content';
    consentReceiptId: string | null;
    disclosedClasses: string[];
    excludedClasses: string[];
    classes: string[];
    redactedValues: number;
    excludedPaths: number;
    inputBytes: number;
    outputBytes: number;
  };
  localEvidenceAvailable: Array<{ contentId: string; kind: string; bytes: number }>;
  capsuleHash: string;
  createdAt: string;
}

export function trajectoryCapsuleHash(capsule: Omit<TrajectoryCapsule, 'capsuleHash'> | TrajectoryCapsule): string {
  const { capsuleHash: ignoredHash, ...unsigned } = capsule as TrajectoryCapsule;
  void ignoredHash;
  if (unsigned.schema !== 'dharma.trajectory-capsule/v3') return sha256(canonicalize(unsigned));
  return sha256(canonicalize({
    ...unsigned,
    captureProvenance: { ...unsigned.captureProvenance, taskReceiptHash: null },
  }));
}

export const TRAJECTORY_SEGMENT_TOO_LARGE = 'trajectory_segment_exceeds_capsule_limit';
const MAXIMUM_SEGMENT_INDEX = 999_999;

function deterministicUuid(value: string): string {
  const bytes = createHash('sha256').update(value).digest().subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

type RedactionOptions = {
  pseudonymizeIdentity?: boolean;
  /**
   * Replace every key HQ treats as a secret field name, as a content capsule's
   * native payload needs. Off for callers that use reduction to detect secrets.
   */
  replaceSecretFieldNames?: boolean;
  /**
   * Set by every reduction whose output leaves the device or another session
   * reads (capsules, evidence responses, task exports, peer and setup text).
   * Redacts any value other than a number, boolean, null or empty string under
   * a token-named key (see isTokenCredentialName), and token, secret and
   * password assignments inside strings, in the `=`, colon, spaced, quoted
   * JSON key and `.netrc` forms. Off for repository package
   * classification, so snapshots stored by earlier versions still load.
   */
  redactTokenCredentials?: boolean;
};

function globPattern(pattern: string): RegExp {
  const normalized = pattern.replaceAll('\\', '/').replace(/^\.\//, '');
  const escaped = normalized.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replaceAll('**/', '\u0001').replaceAll('**', '\u0000').replaceAll('*', '[^/]*')
    .replaceAll('\u0001', '(?:.*/)?').replaceAll('\u0000', '.*');
  return new RegExp(`(?:^|/)${escaped}$`, 'i');
}

// `globPattern` gives the meaning of an exclude pattern; the matcher below gives
// the same answers in time linear in the candidate. As a regular expression, a
// `**/` pattern retries `(?:.*/)?` at every slash of a long candidate, so one
// long tool payload cost seconds to minutes. Here a candidate is split into
// segments once and every pattern steps through them.
type CandidateSegment = { folded: string; dotLine: boolean };
type CompiledExclude = (segments: CandidateSegment[], candidate: string) => boolean;

// The `i` flag compares the upper-case form of each character. Upper-casing both
// sides matches at least as much: it has no context rules, unlike lower-casing,
// which turns a sigma into a final sigma depending on the letters after it.
const foldCase = (value: string) => value.toUpperCase();
// `**` becomes `.*`, which crosses only text without a line terminator.
const DOT_LINE = /^.*$/;

// A segment glob has only `*`, which never crosses a slash. Pieces between the
// stars are found leftmost and in order, which is exact for such globs.
function segmentGlobMatches(pieces: string[], text: string): boolean {
  const first = pieces[0]!;
  if (pieces.length === 1) return text === first;
  const last = pieces.at(-1)!;
  if (text.length < first.length + last.length || !text.startsWith(first) || !text.endsWith(last)) return false;
  let position = first.length;
  const end = text.length - last.length;
  for (const piece of pieces.slice(1, -1)) {
    if (!piece) continue;
    const found = text.indexOf(piece, position);
    if (found < 0 || found + piece.length > end) return false;
    position = found + piece.length;
  }
  return true;
}

function compileExcludePattern(pattern: string): CompiledExclude {
  const normalized = pattern.replaceAll('\\', '/').replace(/^\.\//, '');
  const parts = normalized.split('/');
  // `?` stays a regular-expression quantifier, and `**` inside a segment crosses
  // slashes: both keep the expression. No configured pattern has either.
  if (normalized.includes('?') || parts.some((part) => part !== '**' && part.includes('**'))) {
    const expression = globPattern(pattern);
    return (_segments, candidate) => expression.test(candidate);
  }
  const compiled = parts.map((part) => (part === '**' ? null : foldCase(part).split('*')));
  const last = compiled.length - 1;
  // States are pattern positions. The match may start at any segment (`(?:^|/)`)
  // and must end at the last one (`$`). A `**` followed by more pattern skips
  // zero or more segments; a final `**` takes one or more.
  const close = (states: Uint8Array) => {
    for (let index = 0; index < last; index += 1) if (states[index] && compiled[index] === null) states[index + 1] = 1;
  };
  return (segments) => {
    let states = new Uint8Array(compiled.length + 1);
    for (const segment of segments) {
      states[0] = 1;
      close(states);
      const next = new Uint8Array(compiled.length + 1);
      for (let index = 0; index <= last; index += 1) {
        if (!states[index]) continue;
        const part = compiled[index]!;
        if (part === null) {
          if (!segment.dotLine) continue;
          next[index] = 1;
          if (index === last) next[index + 1] = 1;
        } else if (segmentGlobMatches(part, segment.folded)) next[index + 1] = 1;
      }
      states = next;
    }
    close(states);
    return states[compiled.length] === 1;
  };
}

/** Matches a path candidate against the exclude patterns; `glob` asks whether a shell glob could name an excluded path. */
export type ExcludeMatcher = ((candidate: string) => boolean) & { glob(candidate: string, dots?: boolean): boolean };

const excludeMatchers = new Map<string, ExcludeMatcher>();

// One character position of a glob segment, or a star. `wildcard` marks a shell wildcard, which
// cannot match a leading dot. `letters` are the characters worth trying for the position. An unknown
// text (`$'\x2e'`, `{m..o}`) is a star that can start with a dot. A variable or command substitution
// (`$X`, `$(...)`) is `opaque`: it may stand only where the pattern has a star, so `$f.bak` names no
// `.env.*` file while `${X}.e*` still names `.env`.
type GlobToken =
  | { kind: 'char'; test: (char: string) => boolean; chars: string; letters: string[]; wildcard: boolean; any?: true }
  | { kind: 'star'; wildcard: boolean; opaque?: true };

const STAR: GlobToken = { kind: 'star', wildcard: true };
const EXPANSION: GlobToken = { kind: 'star', wildcard: false };
const OPAQUE: GlobToken = { kind: 'star', wildcard: false, opaque: true };
const ANY: GlobToken = { kind: 'char', test: () => true, chars: '', letters: [], wildcard: true, any: true };
const PLAIN_LETTERS = ['x', '.'];

const lettersOf = (chars: string) => [...new Set([...chars].flatMap((char) => [char, char.toLowerCase(), char.toUpperCase()]))];
// Stands for a brace a shell expands to text not known here (`{m..o}`, or too many choices).
const UNKNOWN_TEXT = '\u0000';

const literalTokens = new Map<string, GlobToken>();

function literalToken(char: string): GlobToken {
  let token = literalTokens.get(char);
  if (!token) {
    const folded = foldCase(char);
    token = { kind: 'char', test: (other) => foldCase(other) === folded, chars: char, letters: lettersOf(char), wildcard: false };
    if (literalTokens.size < 4096) literalTokens.set(char, token);
  }
  return token;
}

// Command text is not always a valid glob: `rows[n-5:n+5]` holds a range that runs backwards, which
// `RegExp` refuses. Such a bracket is read as any one character.
function bracketToken(body: string): GlobToken {
  let expression = /^[^/]$/;
  try { expression = new RegExp(`^[${body.replace(/^[!^]/, '^')}]$`, 'i'); } catch {}
  return { kind: 'char', test: (char) => expression.test(char), chars: body, letters: lettersOf(body), wildcard: true };
}

// An exclude pattern segment: `*`, `?` and `[...]` match any character, a dot included.
function patternTokens(segment: string): GlobToken[] {
  const tokens: GlobToken[] = [];
  for (let index = 0; index < segment.length; index += 1) {
    const char = segment[index]!;
    const end = char === '[' ? segment.indexOf(']', index + 2) : -1;
    if (char === '*') tokens.push(STAR);
    else if (char === '?') tokens.push(ANY);
    else if (end > index) {
      tokens.push(bracketToken(segment.slice(index + 1, end)));
      index = end;
    } else tokens.push(literalToken(char));
  }
  return tokens;
}

// Whether a shell glob segment and an exclude pattern segment match a common name: 0 if not, 1 if
// so, 2 if so with at least one character that the pattern names exactly also named by the glob
// rather than by a glob star. `.e*` and `server.ke?` name `.env` and `*.key` that way, while `e*`
// reaches `e.key` only through its star. The search walks both at once; at each step a character is
// tried from those the two positions name, plus a plain letter and a dot. With `dots`, as in the file
// globs of find, rg and grep, a wildcard may also match a leading dot.
function segmentsIntersect(glob: GlobToken[], pattern: GlobToken[], budget: { states: number }, dots = false): 0 | 1 | 2 {
  // In a shell, a segment that starts with a wildcard never names a dot file, even when the wildcard is empty.
  const dotless = !dots && glob[0]?.wildcard === true;
  const first = pattern[0];
  const leadingDot = first?.kind === 'char' && first.test('.');
  const width = pattern.length + 1;
  const seen = new Set<number>();
  // [glob position, pattern position, flags]: 1 = a character was matched, 2 = one was named by both.
  const pending: Array<[number, number, number]> = [[0, 0, 0]];
  let found: 0 | 1 = 0;
  while (pending.length) {
    const [i, j, flags] = pending.pop()!;
    const key = (i * width + j) * 4 + flags;
    if (seen.has(key)) continue;
    seen.add(key);
    // Past its budget a hostile word counts as naming the file, so its read is withheld.
    if (--budget.states < 0) return 2;
    if (i === glob.length && j === pattern.length) {
      if (flags & 2) return 2;
      found = 1;
    }
    const a = glob[i];
    const b = pattern[j];
    if (a?.kind === 'star') pending.push([i + 1, j, flags]);
    if (b?.kind === 'star') pending.push([i, j + 1, flags]);
    if (!a || !b || (a.kind === 'star' && a.opaque && b.kind !== 'star')) continue;
    // As in a shell, a wildcard does not match a leading dot.
    const fitting = (char: string) => char !== '/' && (a.kind === 'star' || a.test(char)) && (b.kind === 'star' || b.test(char))
      && (flags & 1 || dots || !(a.wildcard || dotless) || char !== '.');
    const fits = (a.kind === 'char' && a.letters.some(fitting)) || (b.kind === 'char' && b.letters.some(fitting)) || PLAIN_LETTERS.some(fitting);
    // Where a leading wildcard may take the leading dot of a pattern such as `.env.*`, a later dot
    // (`*.ts` against `.env.*`) is matched only because the wildcard took the first one, so it names nothing.
    const named = a.kind === 'char' && !a.any && b.kind === 'char' && !b.wildcard
      && (!dots || j === 0 || !leadingDot || !b.test('.')) ? 2 : 0;
    if (fits) pending.push([a.kind === 'star' ? i : i + 1, b.kind === 'star' ? j : j + 1, flags | 1 | named]);
  }
  return found;
}

// Each exclude pattern as the segments a shell glob is tested against: `.env.*` anywhere,
// `**/*.key` as `*.key` anywhere, `private/**` as the directory `private`.
function excludeSegments(pattern: string) {
  const normalized = pattern.replaceAll('\\', '/').replace(/^\.\//, '');
  const anywhere = normalized.startsWith('**/') || !normalized.includes('/');
  const directory = /\/\*\*$/.test(normalized);
  const path = normalized.replace(/^(?:\*\*\/)+/, '').replace(/\/\*\*$/, '').replace(/\*\*/g, '*');
  return { segments: path.split('/').map(patternTokens), anywhere, directory };
}

// Where a double-quoted string that opens at `start` closes, or -1.
function doubleQuoteEnd(text: string, start: number): number {
  for (let index = start + 1; index < text.length; index += 1) {
    if (text[index] === '\\') index += 1;
    else if (text[index] === '"') return index;
  }
  return -1;
}

// Where a `$(...)`, `${...}` or `` `...` `` that opens at `start` closes, or -1.
function expansionEnd(text: string, start: number): number {
  const open = text[start] === '`' ? '`' : text.slice(start, start + 2);
  if (open === '`') {
    // Inside backticks a backslash escapes the next character, so `\`` does not end the span.
    for (let index = start + 1; index < text.length; index += 1) {
      if (text[index] === '\\') index += 1;
      else if (text[index] === '`') return index;
    }
    return -1;
  }
  const close = open === '$(' ? ')' : open === '${' ? '}' : '';
  if (!close) return -1;
  let depth = 0;
  for (let index = start + 1; index < text.length; index += 1) {
    const char = text[index]!;
    if (char === '\\') index += 1;
    else if (char === "'" && close === ')') { index = text.indexOf("'", index + 1); if (index < 0) return -1; }
    else if (char === '"') { index = doubleQuoteEnd(text, index); if (index < 0) return -1; }
    else if (char === open[1]) depth += 1;
    else if (char === close && --depth === 0) return index;
  }
  return -1;
}

// The outermost braces a shell expands in a word, left to right, found in one pass with quotes and
// `${...}` skipped. `cuts` holds the brace, its top-level commas and its end; a sequence such as
// `{m..o}` has none.
type BraceGroup = { start: number; end: number; cuts: number[] | null };

function braceGroups(word: string): BraceGroup[] {
  const groups: BraceGroup[] = [];
  const open: Array<{ start: number; cuts: number[] }> = [];
  let dots = -1;
  for (let index = 0; index < word.length; index += 1) {
    const char = word[index]!;
    let next = index;
    if (char === '\\') next = index + 1;
    else if (char === "'") next = word.indexOf("'", index + 1);
    else if (char === '"') next = doubleQuoteEnd(word, index);
    else if (char === '$' && word[index + 1] === '{') next = expansionEnd(word, index);
    else if (char === '.' && word[index + 1] === '.') dots = index;
    else if (char === '{') open.push({ start: index, cuts: [index] });
    else if (char === ',' && open.length) open.at(-1)!.cuts.push(index);
    else if (char === '}') {
      const group = open.pop();
      if (group && group.cuts.length > 1) groups.push({ start: group.start, end: index, cuts: [...group.cuts, index] });
      else if (group && dots > group.start) groups.push({ start: group.start, end: index, cuts: null });
    }
    if (next < 0) break;
    index = next;
  }
  groups.sort((first, second) => first.start - second.start);
  const outermost: BraceGroup[] = [];
  for (const group of groups) if (group.start > (outermost.at(-1)?.end ?? -1)) outermost.push(group);
  return outermost;
}

const braceChoices = (word: string, cuts: number[]) => cuts.slice(0, -1).map((cut, index) => word.slice(cut + 1, cuts[index + 1]));

// `${NAME:-word}` and its kin give either the variable or `word`. Up to four of them are read as both.
const PARAMETER_DEFAULT = /\$\{[A-Za-z_]\w*:?[-=+?]([^{}]*)\}/g;

function expandDefaults(word: string): string[] {
  const defaults = [...word.matchAll(PARAMETER_DEFAULT)].slice(0, 4);
  let words = [''];
  let from = 0;
  for (const match of defaults) {
    const between = word.slice(from, match.index);
    words = words.flatMap((prefix) => [`${prefix}${between}$X`, `${prefix}${between}${match[1] ?? ''}`]);
    from = match.index + match[0].length;
  }
  return words.map((prefix) => `${prefix}${word.slice(from)}`);
}

// The words a shell's brace expansion makes of one word. Past 16 words, each choice of each brace is
// taken on its own, the other braces standing for unknown text; past 256 such words, or 16 KB of
// them, every brace stands for unknown text.
function expandBraces(word: string): string[] {
  const words: string[] = [];
  const pending = [word];
  for (let steps = 0; pending.length && words.length + pending.length <= 16 && steps < 64; steps += 1) {
    const current = pending.pop()!;
    const [group] = braceGroups(current);
    if (!group) {
      words.push(current);
      continue;
    }
    const before = current.slice(0, group.start);
    const after = current.slice(group.end + 1);
    if (!group.cuts) pending.push(`${before}${UNKNOWN_TEXT}${after}`);
    else for (const choice of braceChoices(current, group.cuts)) pending.push(`${before}${choice}${after}`);
  }
  if (!pending.length) return words;
  const groups = braceGroups(word);
  if (!groups.length) return [word];
  const between = groups.map((group, index) => word.slice(index ? groups[index - 1]!.end + 1 : 0, group.start));
  const tail = word.slice(groups.at(-1)!.end + 1);
  const allUnknown = `${between.join(UNKNOWN_TEXT)}${UNKNOWN_TEXT}${tail}`;
  const total = groups.reduce((sum, group) => sum + (group.cuts ? group.cuts.length - 1 : 0), 0);
  // Each choice is written out with the text around its brace.
  const size = groups.reduce((sum, group) => sum + (group.cuts
    ? (group.cuts.length - 1) * (word.length - (group.end - group.start + 1)) + group.end - group.start : 0), 0);
  if (total > 256 || size > 16_384) return [allUnknown];
  const flattened: string[] = [];
  groups.forEach((group, index) => {
    if (!group.cuts) return;
    const before = between.slice(0, index + 1).join(UNKNOWN_TEXT);
    const after = [...between.slice(index + 1), tail].join(UNKNOWN_TEXT);
    for (const choice of braceChoices(word, group.cuts)) flattened.push(`${before}${choice}${after}`);
  });
  return flattened.length ? flattened : [allUnknown];
}

// One expanded shell word as glob segments: quotes removed, expansions as stars that may start with
// a dot. A bracket that holds anything but plain characters can be closed by a shell later than
// here, so it and the rest of its segment are read as `*`.
const PLAIN_BRACKET = /^[!^]?[A-Za-z0-9_.,:=+@%#~*?-]+$/;
const PARAMETER = /\$(?:[A-Za-z_]\w*|[0-9@*#?$!-])/y;
const ANSI_ESCAPE = /\\(?:x[0-9A-Fa-f]{1,2}|[0-7]{1,3}|u[0-9A-Fa-f]{1,4}|U[0-9A-Fa-f]{1,8}|c[\s\S]|[\s\S])/y;

const ANSI_NAMED: Record<string, string> = { a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };

// The character a `$'...'` escape stands for.
function ansiCharacter(escape: string): string {
  const body = escape.slice(1);
  const code = /^x/.test(body) ? Number.parseInt(body.slice(1), 16) : /^[0-7]/.test(body) ? Number.parseInt(body, 8)
    : /^[uU]/.test(body) ? Number.parseInt(body.slice(1), 16) : Number.NaN;
  if (Number.isFinite(code) && code <= 0x10ffff) return String.fromCodePoint(code);
  if (/^c./s.test(body)) return String.fromCharCode(body.charCodeAt(1) & 31);
  return ANSI_NAMED[body] ?? (body || '\\');
}

function shellWordSegments(word: string): GlobToken[][] {
  const segments: GlobToken[][] = [[]];
  // A run of stars matches what one star does.
  const push = (token: GlobToken) => {
    const segment = segments.at(-1)!;
    if (token.kind !== 'star' || segment.at(-1) !== token) segment.push(token);
  };
  const literal = (char: string) => (char === '/' ? segments.push([]) : push(literalToken(char)));
  // '' outside quotes; '"', "'", or '$' inside `$'...'`.
  let quote = '';
  let bracketEnd = -1;
  for (let index = 0; index < word.length; index += 1) {
    const char = word[index]!;
    if (char === UNKNOWN_TEXT) push(EXPANSION);
    else if (quote === "'") {
      if (char === "'") quote = '';
      else literal(char);
    } else if (quote === '$') {
      if (char === "'") quote = '';
      else if (char === '\\') {
        ANSI_ESCAPE.lastIndex = index;
        const escape = ANSI_ESCAPE.exec(word)?.[0] ?? char;
        literal(ansiCharacter(escape));
        index += escape.length - 1;
      } else literal(char);
    } else if (char === '\\') {
      const next = word[index + 1];
      if (next === undefined) literal(char);
      else if (quote === '"' && !'$`"\\'.includes(next)) literal(char);
      else {
        literal(next);
        index += 1;
      }
    } else if (char === '$' && !quote && word[index + 1] === "'") {
      quote = '$';
      index += 1;
    } else if (char === '$' && !quote && word[index + 1] === '"') {
      // `$"..."` is a double quote.
    } else if (char === '$' || char === '`') {
      PARAMETER.lastIndex = index;
      const name = PARAMETER.exec(word);
      if (name) {
        push(OPAQUE);
        index += name[0].length - 1;
      } else if (char === '`' || word[index + 1] === '(' || word[index + 1] === '{') {
        // An expansion that is not closed runs to the end of the word.
        const end = expansionEnd(word, index);
        push(OPAQUE);
        index = end < 0 ? word.length : end;
      } else literal(char);
    } else if (quote === '"') {
      if (char === '"') quote = '';
      else literal(char);
    } else if (char === '"' || char === "'") quote = char;
    else if (char === '*') push(STAR);
    else if (char === '?') push(ANY);
    else if (char === '[') {
      // The first `]` past `[x`, found once for all brackets of the word.
      if (bracketEnd < index + 2) {
        const found = word.indexOf(']', index + 2);
        bracketEnd = found < 0 ? Infinity : found;
      }
      if (bracketEnd === Infinity) {
        literal(char);
        continue;
      }
      const end = bracketEnd;
      const body = word.slice(index + 1, end);
      if (PLAIN_BRACKET.test(body)) {
        push(bracketToken(body));
        index = end;
        continue;
      }
      push(STAR);
      let inner = '';
      for (index += 1; index < word.length; index += 1) {
        const skipped = word[index]!;
        if (skipped === '\\') index += 1;
        else if (inner) {
          if (skipped === inner) inner = '';
        } else if (skipped === '"' || skipped === "'") inner = skipped;
        else if (skipped === '/') {
          index -= 1;
          break;
        }
      }
    } else literal(char);
  }
  // `./` names the current directory.
  return segments.filter((segment) => {
    const [first] = segment;
    return first !== undefined && !(segment.length === 1 && first.kind === 'char' && !first.wildcard && first.chars === '.');
  });
}

const wildcardsOnly = (segment: GlobToken[]) => segment.every((token) => token.kind === 'star' || token.any === true);

/** Whether one path candidate matches any exclude pattern, as the policy glob defines it. */
export function excludePathMatcher(excludePaths: readonly string[]): ExcludeMatcher {
  const key = JSON.stringify(excludePaths);
  const cached = excludeMatchers.get(key);
  if (cached) return cached;
  const compiled = excludePaths.map(compileExcludePattern);
  const representatives = excludePaths.map(excludeSegments);
  const matcher = Object.assign((candidate: string) => {
    if (!compiled.length) return false;
    const segments = candidate.split('/').map((raw) => ({ folded: foldCase(raw), dotLine: DOT_LINE.test(raw) }));
    return compiled.some((matches) => matches(segments, candidate));
  }, {
    glob(candidate: string, dots = false) {
      if (representatives.length === 0) return false;
      const budget = { states: 2_000_000 };
      // A Windows path separates with backslashes, which a POSIX shell reads as escapes.
      const variants = candidate.includes('\\') ? [candidate, candidate.replaceAll('\\', '/')] : [candidate];
      return variants.flatMap(expandDefaults).some((variant) => expandBraces(variant).some((word) => {
        const parts = shellWordSegments(word);
        if (parts.length === 0) return false;
        // A last segment of wildcards only (`*`, `dir/*`, `$X`) names every file, not an excluded one
        // in particular; it counts only inside an excluded directory.
        const unspecific = wildcardsOnly(parts.at(-1)!);
        return representatives.some(({ segments, anywhere, directory }) => {
          // The pattern from glob segment `from` on: every segment overlaps, and one names a character.
          const overlaps = (from: number) => {
            let named = false;
            for (let index = 0; index < segments.length; index += 1) {
              const overlap = segmentsIntersect(parts[from + index]!, segments[index]!, budget, dots);
              if (!overlap) return false;
              if (overlap === 2) named = true;
            }
            return named;
          };
          // As in the path check, a pattern may start at any segment. Inside an excluded directory
          // counts when the directory is named by more than wildcards (`*/x` is any directory).
          if (directory) {
            for (let from = 0; from + segments.length < parts.length; from += 1) {
              if (parts.slice(from, from + segments.length).every((part) => !wildcardsOnly(part)) && overlaps(from)) return true;
            }
            return false;
          }
          if (unspecific) return false;
          if (parts.length >= segments.length && overlaps(parts.length - segments.length)) return true;
          return anywhere && segments.length > 1 && segmentsIntersect(parts.at(-1)!, segments.at(-1)!, budget, dots) === 2;
        });
      }));
    },
  });
  if (excludeMatchers.size >= 64) excludeMatchers.clear();
  excludeMatchers.set(key, matcher);
  return matcher;
}

function normalizedFieldName(key: string) {
  return key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[-\s]+/g, '_').toLowerCase();
}

export function referencesExcludedPath(value: unknown, excludePaths: string[], key = '', depth = 0): boolean {
  return referencesExcludedCandidate(value, excludePathMatcher(excludePaths), key, depth);
}

// Options whose value is a file glob for the tool itself (find, grep, rg, fd), quoted or not.
const GLOB_OPTIONS = /^(?:-i?name|-i?path|-i?wholename|-g|--i?glob|--include)$/;

const QUOTED_WORD = /^(?:"(?:[^"\\]|\\.)*"|'[^']*')$/;

// A quoted word's text, as a shell reads it.
function unquote(word: string): string {
  if (!QUOTED_WORD.test(word)) return word;
  const text = word.slice(1, -1);
  return word.startsWith('"') ? text.replace(/\\([$`"\\])/g, '$1') : text;
}

// The scripts of the command substitutions in a word (`$(...)`, `` `...` ``), outside single quotes.
function commandSubstitutions(word: string): string[] {
  const scripts: string[] = [];
  let quote = '';
  for (let index = 0; index < word.length; index += 1) {
    const char = word[index]!;
    if (quote === "'") {
      if (char === "'") quote = '';
    } else if (char === '\\') index += 1;
    else if (char === '"') quote = quote ? '' : '"';
    else if (char === "'" && !quote) quote = "'";
    else if (char === '`' || (char === '$' && word[index + 1] === '(')) {
      const end = expansionEnd(word, index);
      const inner = word.slice(char === '`' ? index + 1 : index + 2, end < 0 ? word.length : end);
      // A backtick script is read with its `\``, `\$` and `\\` escapes removed, so a nested one runs.
      scripts.push(char === '`' ? inner.replace(/\\([`$\\])/g, '$1') : inner);
      if (end < 0) break;
      index = end;
    }
  }
  return scripts;
}

// `$(cat <<'EOF' ... EOF)` as an argument only passes text, such as a commit message: the delimiter
// is quoted, so nothing in the body runs. Any other script, including one whose output a shell runs,
// is searched.
function quotedCatHeredoc(script: string): boolean {
  const lines = script.split('\n');
  const head = /^\s*cat\s+<<(-?)\s*(['"])([A-Za-z_][\w.-]*)\2\s*$/.exec(lines[0] ?? '');
  if (!head) return false;
  const end = lines.findIndex((line, index) => index > 0 && (head[1] ? line.replace(/^\t+/, '') : line) === head[3]);
  return end > 0 && lines.slice(end + 1).every((line) => !line.trim());
}

// A quote in a whole-line comment or a heredoc body is text. Where such a line holds an unpaired
// quote, its quotes are blanked so that they cannot join later lines into one word.
const HEREDOC = /(?<!<)<<(?!<)(-?)\s*(['"]?)([A-Za-z_][\w.-]*)\2/;

const unpaired = (line: string) => (line.match(/'/g) ?? []).length % 2 === 1 || (line.match(/(?<!\\)"/g) ?? []).length % 2 === 1
  || (line.match(/`/g) ?? []).length % 2 === 1;
const blanked = (line: string) => (unpaired(line) ? line.replace(/['"`]/g, ' ') : line);

// The quote still open at the end of a line, given the quote open at its start; where a quote open at
// the start closed (0 when none was open, -1 when it stays open); and where a comment starts (`#`
// after a space or an operator, outside quotes and `${...}`), or -1. `$` stands for a `$'...'` quote;
// a backtick span counts as a quote, carried across lines like one.
function openQuoteAfter(line: string, open: string): { quote: string; closed: number; comment: number } {
  let quote = open;
  let closed = open ? -1 : 0;
  let braces = 0;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;
    if (quote === "'") {
      if (char === "'") quote = '';
    } else if (char === '\\') index += 1;
    else if (quote === '$') {
      if (char === "'") quote = '';
    } else if (quote === '"') {
      if (char === '"') quote = '';
    } else if (quote === '`') {
      if (char === '`') quote = '';
    } else if (char === '$' && line[index + 1] === "'") {
      quote = '$';
      index += 1;
    } else if (char === '`') quote = '`';
    else if (char === '$' && line[index + 1] === '{') {
      braces += 1;
      index += 1;
    } else if (char === '}' && braces) braces -= 1;
    else if (char === '"' || char === "'") quote = char;
    else if (char === '#' && !braces && (index === 0 || /[\s;|&(]/.test(line[index - 1]!))) return { quote, closed, comment: index };
    if (closed < 0 && !quote) closed = index + 1;
  }
  return { quote, closed, comment: -1 };
}

// Comment text never runs, so all its quotes are blanked.
const commentText = (text: string) => text.replace(/['"`]/g, ' ');
const withComment = (line: string, comment: number) => (comment < 0 ? line : `${line.slice(0, comment)}${commentText(line.slice(comment))}`);

// The heredoc a piece of code starts: the first `<<` outside quotes, or inside double quotes after a
// command substitution opens there.
const HEREDOCS = new RegExp(HEREDOC.source, 'g');

function heredocStart(code: string): { delimiter: string; tabs: boolean } | null {
  for (const heredoc of code.matchAll(HEREDOCS)) {
    const before = code.slice(0, heredoc.index);
    const quote = openQuoteAfter(before, '').quote;
    if (!quote || (quote === '"' && before.lastIndexOf('$(') > before.lastIndexOf('"'))) {
      return { delimiter: heredoc[3]!, tabs: heredoc[1] === '-' };
    }
  }
  return null;
}

function plainText(script: string): string {
  let delimiter = '';
  let tabs = false;
  let open = '';
  return script.split('\n').map((line) => {
    if (delimiter) {
      if ((tabs ? line.replace(/^\t+/, '') : line) === delimiter) delimiter = '';
      else return blanked(line);
      return line;
    }
    // A line that starts inside a string spanning lines is not a comment; after the string closes, its
    // code may still start a heredoc.
    if (!open && /^\s*#/.test(line)) return commentText(line);
    const after = openQuoteAfter(line, open);
    open = after.quote;
    if (after.closed >= 0) {
      const heredoc = heredocStart(line.slice(after.closed, after.comment < 0 ? undefined : after.comment));
      if (heredoc) ({ delimiter, tabs } = heredoc);
    }
    return withComment(line, after.comment);
  }).join('\n');
}

// A word's text with its quotes and escapes removed.
const shellText = (word: string) => word.replace(/"((?:[^"\\]|\\.)*)"|'([^']*)'|\\([\s\S])/g,
  (_match, double: string | undefined, single: string | undefined, escaped: string | undefined) =>
    double !== undefined ? double.replace(/\\([$`"\\])/g, '$1') : single ?? escaped ?? '');

// Shell words: quoted pieces, escapes, command substitutions (bounded, so an unclosed one costs
// little) and plain characters, up to a space or an operator.
const SHELL_WORD = /(?:"(?:[^"\\]|\\.)*"|\$'(?:[^'\\]|\\.)*'|'[^']*'|\\.|\$\((?:[^()\n]|\([^()\n]*\)){0,512}\)|`(?:[^`\\]|\\.)*`|[^\s;|&<>()"'\\`])+/g;

const ASSIGNMENT = /^(?:[A-Za-z_]\w*(?:\[[^\]]*\])?\+?|--?[\w-]+)=/;

// The words of a shell command that may name a file, with those of the scripts it runs: command
// substitutions; a script given to a shell (after a flag holding c, past its other options, on a
// here-string, or piped from echo or printf), to PowerShell (-Command, -EncodedCommand), to cmd (/C, /K)
// or to an interpreter (-e); a script held in a variable and run. `dots` marks a glob read by a program
// whose wildcards match a leading dot: the file globs of find, rg and grep, and PowerShell and cmd.
interface GlobWord { word: string; dots?: boolean; deep?: boolean }

const SHELLS = /^(?:ba|da|z|k|mk|a|fi|y|tc|c)?sh$/;
const POWERSHELLS = /^(?:powershell|pwsh)$/;
const INTERPRETERS = /^(?:node(?:js)?|deno|bun|tsx|ts-node|ruby|perl|php|python[\d.]*)$/;
// An interpreter flag that takes the script next, alone or last in a cluster (`-e`, `-pe`, `-le`).
const INTERPRETER_SCRIPT = /^(?:-[A-Za-z]*[eEpr]|--eval|--print)$/;
const REMOTE = /^(?:ssh|mosh)$/;
// ssh options that take a value, so the word after them is not the host.
const REMOTE_VALUE = /^-[bcDEeFIiJLlmOoPpQRSWw]$/;
// PowerShell switches that take no value, so a word after them may be the script.
const POWERSHELL_SWITCH = /^[-/](?:noprofile|nop|noninteractive|noni|nologo|noexit|sta|mta)$/i;
// PowerShell options that take a value; a word after that value may be the script.
const POWERSHELL_VALUE = /^[-/](?:executionpolicy|exec|ep|ex|windowstyle|win|w|outputformat|of|o|inputformat|if|i|workingdirectory|wd|version|v|configurationname|config|settingsfile)$/i;
// Options of a shell that take a value, so the word after them is not the script.
const SHELL_VALUE = /^(?:[-+][A-Za-z]*[oO]|--rcfile|--init-file)$/;
// The text of the quoted strings in a script, each a word: a name such as `'.env'` in `open('.env', 'r')`.
// One pass: a quote with no close on its line ends the scan of that line. A backslash escapes a
// double quote in a POSIX shell, but not in PowerShell or cmd (`"C:\dir\"` closes there).
function quotedStrings(text: string, backslashEscapes = true): string[] {
  const strings: string[] = [];
  for (let index = 0; index < text.length; index += 1) {
    const quote = text[index]!;
    if (quote !== "'" && quote !== '"') continue;
    let end = index + 1;
    for (; end < text.length && text[end] !== '\n' && text[end] !== quote; end += 1) {
      if (backslashEscapes && quote === '"' && text[end] === '\\') end += 1;
    }
    if (text[end] === quote) {
      if (end > index + 1) strings.push(text.slice(index + 1, end));
      index = end;
    } else {
      const line = text.indexOf('\n', index);
      if (line < 0) break;
      index = line;
    }
  }
  return strings;
}

// A Windows script is read both ways, since a backslash before a quote may or may not escape it there.
const windowsQuotedStrings = (text: string) => [...quotedStrings(text), ...quotedStrings(text, false)];
const DECLARATIONS = /^(?:export|declare|local|readonly|typeset)$/;
// -Command and its short forms, and -CommandWithArgs (pwsh 7.4), whose script takes the later words as $args.
const POWERSHELL_COMMAND = /^[-/](?:c|co|com|comm|comma|comman|command|commandwithargs|cwa)$/i;
const POWERSHELL_ENCODED = /^[-/]e(?:c|n|nc|nco|ncod|ncode|ncoded|ncodedc|ncodedco|ncodedcom|ncodedcomm|ncodedcomma|ncodedcomman|ncodedcommand)?$/i;
// A program's name: the last part of its path, quotes removed (a Windows path keeps its backslashes).
const commandName = (word: string) => (word.replace(/["']/g, '').split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.exe$/, '');
const programKind = (name: string) => (SHELLS.test(name) ? 'sh' : POWERSHELLS.test(name) ? 'ps' : name === 'cmd' ? 'cmd'
  : INTERPRETERS.test(name) ? 'interpreter' : REMOTE.test(name) ? 'remote' : '');
// PowerShell blocks are words of the script.
const windowsScript = (text: string) => text.replace(/[{}]/g, ' ');

// Text a command may produce from its variables and scripts, shared by all its nested scripts.
const expansionBudget = (command: string) => ({ bytes: Math.max(262_144, 4 * command.length) });

function shellGlobWords(command: string, depth = 0, dots = false, budget = expansionBudget(command)): GlobWord[] {
  const found: GlobWord[] = [];
  const add = (word: string, toolDots = false) => found.push(toolDots || dots ? { word, dots: true } : { word });
  // Past the reading limit, or past the text budget, a script is not read, so it counts as naming an
  // excluded file.
  const spend = (bytes: number) => (budget.bytes -= bytes) >= 0;
  const nest = (script: string, scriptDots = dots) => {
    if (depth >= 4 || !spend(script.length)) found.push({ word: script.slice(0, 64), deep: true });
    else for (const word of shellGlobWords(script, depth + 1, scriptDots, budget)) found.push(word);
  };
  // A backslash before a line break joins the lines.
  const script = plainText(command.replace(/\\\r?\n/g, ''));
  const matches = [...script.matchAll(SHELL_WORD)];
  // Values assigned in this command line, so that a later `$NAME` stands for its glob or script.
  const variables = new Map<string, string>();
  // An expansion past this size is not read; it counts as naming an excluded file.
  const expansionLimit = Math.max(65_536, 2 * command.length);
  const VARIABLE = /\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))/g;
  const expand = (text: string): string | undefined => {
    let size = text.length;
    for (const match of text.matchAll(VARIABLE)) {
      size += (variables.get(match[1] ?? match[2]!)?.length ?? match[0].length) - match[0].length;
      if (size > expansionLimit) return undefined;
    }
    return text.replace(VARIABLE, (whole, braced: string | undefined, plain: string | undefined) => variables.get(braced ?? plain!) ?? whole);
  };
  let name = '';
  let args: string[] = [];
  let atCommand = true;
  // The program a command runs, past wrappers such as env, sudo or timeout: the last shell,
  // PowerShell, cmd or interpreter named in it.
  let runner = '';
  // What echo or printf wrote into a pipe, until a shell in this command reads it.
  let piped: string | null = null;
  // A shell script flag was seen; the next word that is not an option is the script.
  let pending = false;
  // Past PowerShell's -Command or cmd's /C, every word is part of the script.
  let windows = false;
  // ssh: the host has been seen, so every later word is part of the remote command.
  let remoteHost = false;
  matches.forEach((match, index) => {
    const word = match[0];
    const before = matches[index - 1];
    const previous = before?.[0] ?? '';
    const gap = before ? script.slice(before.index + previous.length, match.index) : '';
    // The first word of a command, after an operator or a line break, runs what it holds.
    const commandWord = !before || /[;&|()\n]/.test(gap);
    if (commandWord) {
      // printf and echo -e turn `\n` and `\t` into whitespace.
      piped = before !== undefined && /(?:^|[^|])\|(?!\|)/.test(gap) && /^(?:echo|printf)$/.test(name)
        ? args.join(' ').replace(/\\[ntr]/g, ' ') : null;
      name = '';
      args = [];
      atCommand = true;
      runner = '';
      pending = false;
      windows = false;
      remoteHost = false;
    }
    const text = shellText(word);
    const assignment = /^([A-Za-z_]\w*)=([\s\S]*)$/.exec(word);
    const program = atCommand && !assignment;
    if (assignment && (atCommand || DECLARATIONS.test(name))) variables.set(assignment[1]!, shellText(assignment[2]!));
    else if (atCommand) {
      name = commandName(word);
      atCommand = false;
    } else args.push(text);
    const option = /^(--[\w-]+)=([\s\S]*)$/.exec(word);
    const runsOutput = commandWord || /^(?:-\w*c|eval|exec|source|\.)$/.test(previous);
    for (const inner of commandSubstitutions(word)) if (runsOutput || !quotedCatHeredoc(inner)) nest(inner);
    const variable = /^\$(?:\{([A-Za-z_]\w*)\}|([A-Za-z_]\w*))$/.exec(word);
    const held = variable ? variables.get(variable[1] ?? variable[2]!) : undefined;
    // cmd from Git Bash is called with `//c`, which the shell does not turn into a path.
    const cmdJoined = runner === 'cmd' ? /^\/\/?[ck](.+)$/i.exec(word) : null;
    const previousProgram = runner !== '' && before !== undefined && programKind(commandName(previous)) === runner;
    // null: a script too long to read, which counts as naming an excluded file.
    let scriptText: string | null | undefined;
    let scriptDots = dots;
    // pwsh also takes its parameters with two dashes (`--command`, `--c`).
    const psFlag = (flag: string) => flag.replace(/^--/, '-');
    if (windows) [scriptText, scriptDots] = [windowsScript(text), true];
    else if (runner === 'ps' && (POWERSHELL_COMMAND.test(psFlag(previous))
      // powershell.exe runs a first word that is not an option as -Command.
      || (!/^[-/]/.test(word) && (previousProgram || POWERSHELL_SWITCH.test(psFlag(previous))
        || (!/^[-/]/.test(previous) && POWERSHELL_VALUE.test(psFlag(matches[index - 2]?.[0] ?? ''))))))) {
      [scriptText, scriptDots, windows] = [windowsScript(text), true, true];
    } else if (runner === 'ps' && POWERSHELL_ENCODED.test(psFlag(previous))) {
      [scriptText, scriptDots] = [windowsScript(Buffer.from(text, 'base64').toString('utf16le')), true];
    } else if (runner === 'cmd' && /^\/\/?[ck]$/i.test(previous)) [scriptText, scriptDots, windows] = [windowsScript(text), true, true];
    else if (cmdJoined) [scriptText, scriptDots, windows] = [windowsScript(shellText(cmdJoined[1]!)), true, true];
    else if (option && /^--(?:command|eval|print)$/.test(option[1]!)) scriptText = shellText(option[2]!);
    else if (previous === '--command') scriptText = text;
    else if (pending && !/^[-+]/.test(word) && !SHELL_VALUE.test(previous) && !GLOB_OPTIONS.test(previous)) {
      scriptText = expand(text) ?? null;
      pending = false;
    } else if ((runner === 'sh' || runner === 'ps' || runner === 'interpreter') && /<<<\s*$/.test(gap)) {
      [scriptText, scriptDots] = [runner === 'ps' ? windowsScript(text) : expand(text) ?? null, runner === 'ps' || dots];
    } else if (runner === 'interpreter' && INTERPRETER_SCRIPT.test(previous)) scriptText = text;
    else if (previous === 'eval' || (program && held !== undefined)) scriptText = expand(held ?? text) ?? null;
    if ((runner === 'sh' && /^-[A-Za-z]*c[A-Za-z]*$/.test(word)) || /^-\w*c$/.test(word)) pending = true;
    // ssh's host is its first word that is not an option or an option's value.
    if (runner === 'remote' && !remoteHost && !/^-/.test(word) && !REMOTE_VALUE.test(previous)) {
      remoteHost = true;
      // The words after the host form one command line, run by the remote shell.
      const rest: string[] = [];
      for (let next = index + 1; next < matches.length; next += 1) {
        const prior = matches[next - 1]!;
        if (/[;&|()\n]/.test(script.slice(prior.index + prior[0].length, matches[next]!.index))) break;
        rest.push(shellText(matches[next]![0]));
      }
      // Some wrappers (gh codespace ssh, minikube ssh) name the host themselves, so the word taken as
      // the host may be the command: it is read as a script of its own, apart from the rest.
      nest(text);
      if (rest.length) nest(rest.join(' '));
    }
    // A script given to a program is read as a command line, with the text of each quoted string in it
    // as a word; the word itself is still a word.
    if (scriptText === null) found.push({ word, deep: true });
    else if (scriptText !== undefined) {
      nest(scriptText, scriptDots);
      const quotedTexts = scriptDots ? windowsQuotedStrings(scriptText) : quotedStrings(scriptText);
      for (const quoted of quotedTexts) add(quoted, scriptDots);
      if (!ASSIGNMENT.test(word)) add(word, scriptDots);
    }
    else if (GLOB_OPTIONS.test(previous)) add(unquote(word), true);
    else if (option && GLOB_OPTIONS.test(option[1]!)) add(unquote(option[2]!), true);
    // An unquoted variable holding an assigned glob expands to it.
    else if (held !== undefined) {
      if (!spend(held.length)) found.push({ word, deep: true });
      // Unquoted, the value splits into words.
      else for (const part of held.split(/\s+/)) if (part) add(part);
    }
    // An assignment or an option value is not expanded as a glob.
    else if (!ASSIGNMENT.test(word)) add(word);
    const kind = programKind(commandName(word));
    if (kind) runner = kind;
    // A shell, PowerShell, cmd or an interpreter in this command reads what echo or printf piped into it.
    if (runner !== '' && runner !== 'remote' && piped !== null) {
      const windowsReader = runner === 'ps' || runner === 'cmd';
      nest(windowsReader ? windowsScript(piped) : piped, windowsReader || dots);
      for (const quoted of windowsReader ? windowsQuotedStrings(piped) : quotedStrings(piped)) add(quoted, windowsReader);
      piped = null;
    }
  });
  return found;
}

// Whether a command line could name an excluded path. A script too long or too deep to read counts
// before any glob work. `dots`: the command is PowerShell, whose wildcards match a leading dot.
function commandNamesExcluded(command: string, excluded: ExcludeMatcher, dots = false): boolean {
  const words = shellGlobWords(command, 0, dots);
  return words.some(({ deep }) => deep) || words.some(({ word, dots: wordDots }) => excluded.glob(word, wordDots));
}

function referencesExcludedCandidate(value: unknown, excluded: ExcludeMatcher, key: string, depth: number): boolean {
  if (depth > 64) return true;
  if (typeof value === 'string') {
    // A shell command, or a tool's file glob, that could name an excluded path counts as naming it.
    const field = normalizedFieldName(key);
    if (/(?:^|_)(?:command|cmd|chars)(?:$|_)/.test(field) && commandNamesExcluded(value, excluded)) return true;
    if (/^(?:glob|include)$/.test(field) && /[*?[{]/.test(value) && excluded.glob(value.replace(/^\.\//, ''), true)) return true;
    if (/^[\[{]/.test(value.trim())) {
      let parsed: unknown;
      try { parsed = JSON.parse(value); } catch {}
      if (parsed !== undefined && referencesExcludedCandidate(parsed, excluded, 'arguments', depth + 1)) return true;
    }
    const normalizedKey = normalizedFieldName(key);
    const pathBearingKey = /(?:^|_)(?:path|file|filename|source|cwd)(?:$|_)/i.test(normalizedKey);
    const serializedPayloadKey = /(?:^|_)(?:arguments?|args|command|cmd|chars|input|payload|body|data|message|content)(?:$|_)/i.test(normalizedKey);
    if (pathBearingKey || serializedPayloadKey) {
      const normalized = value.replaceAll('\\', '/');
      const candidates = [
        ...(pathBearingKey ? [normalized.trim()] : []),
        ...[...normalized.matchAll(/"([^"]+)"|'([^']+)'|`([^`]+)`|([^\s=,:;()[\]{}]+)/g)]
          .map((match) => match[1] || match[2] || match[3] || match[4])
          .filter((candidate): candidate is string => Boolean(candidate)),
      ];
      if (candidates.some((candidate) => excluded(candidate.replace(/^\.\//, '')))) {
        return true;
      }
    }
  }
  if (Array.isArray(value)) return value.some((item) => referencesExcludedCandidate(item, excluded, key, depth + 1));
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const input = record.input as Record<string, unknown> | undefined;
    // The PowerShell tool runs its command in PowerShell, which expands wildcards inside quotes too.
    if (typeof record.name === 'string' && /^powershell$/i.test(record.name) && input && typeof input === 'object'
      && typeof input.command === 'string') {
      const script = windowsScript(input.command);
      if (commandNamesExcluded(script, excluded, true) || windowsQuotedStrings(script).some((text) => excluded.glob(text, true))) return true;
    }
    return Object.entries(record)
      .some(([childKey, child]) => {
        const normalizedChildKey = childKey.replaceAll('\\', '/').replace(/^\.?\/+/, '');
        return excluded(normalizedChildKey) || referencesExcludedCandidate(child, excluded, childKey, depth + 1);
      });
  }
  return false;
}

// Provider records link a tool call to its result only through a call id. A result rarely names
// the file it came from (`cat .env` output carries no path), so exclusion has to follow the link,
// and through a background job's handle to later reads of that job's output.
const TOOL_LINK_KEYS = new Set(['callid', 'tooluseid', 'toolcallid', 'parenttooluseid', 'sourcetooluseid']);
// Keys that report a background job a record started, and the job tools that read one by handle.
const JOB_START_KEYS = new Set(['backgroundtaskid', 'bashid', 'shellid', 'agentid']);
const JOB_READ_KEYS = new Set(['bashid', 'shellid', 'taskid']);
const JOB_READ_TOOLS = new Set(['BashOutput', 'KillShell', 'KillBash', 'TaskOutput', 'TaskStop', 'write_stdin']);
const TOOL_CALL_TYPES = /^(?:tool_use|server_tool_use|mcp_tool_use|function_call|custom_tool_call|local_shell_call|tool_call|function)$|_begin$/;
const TOOL_OUTPUT_TYPES = /^(?:tool_result|function_call_output|custom_tool_call_output|local_shell_call_output|exec_command_output_delta|progress|bash_progress)$|_end$/;
// Fields with which a result states the invocation it came from; such a result is judged on its own.
const SELF_DESCRIBING_KEYS = new Set(['command', 'cmd', 'arguments', 'input']);
// Codex reports a running command's session in its output and polls it with write_stdin.
const CODEX_EXEC_SESSION = /\bsession ID:? (\d+)/gi;
const CLAUDE_BACKGROUND_ID = /\bbackground with ID:? ([A-Za-z0-9_-]+)/gi;

interface ToolLinks {
  ids: Set<string>;
  /** Background job handles this record starts or reports (a result naming the job it launched). */
  handles: Set<string>;
  /** Background job handles a call reads by (BashOutput, KillShell, TaskOutput, write_stdin). */
  reads: Set<string>;
  calls: Set<string>;
  /** Ids of this record's calls that read a job; their results echo the handle without starting it. */
  readCalls: Set<string>;
  output: boolean;
  selfDescribing: boolean;
}

function toolLinks(native: unknown, kind: string | undefined): ToolLinks {
  const links: ToolLinks = {
    ids: new Set(), handles: new Set(), reads: new Set(), calls: new Set(), readCalls: new Set(),
    output: kind === 'tool_result', selfDescribing: false,
  };
  type Scope = 'call' | 'read' | 'output' | null;
  const pending: Array<{ value: unknown; depth: number; scope: Scope }> = [{ value: native, depth: 0, scope: null }];
  // Only tool output reports the job a command started; the same words elsewhere are conversation.
  const scanOutput = (text: string) => {
    for (const match of text.matchAll(CODEX_EXEC_SESSION)) links.handles.add(`exec:${match[1]}`);
    for (const match of text.matchAll(CLAUDE_BACKGROUND_ID)) links.handles.add(`job:${match[1]}`);
  };
  while (pending.length > 0) {
    const { value, depth, scope: parentScope } = pending.pop()!;
    if (depth > 64) continue;
    if (typeof value === 'string') {
      if (parentScope === 'output') scanOutput(value);
      continue;
    }
    if (!value || typeof value !== 'object') continue;
    if (Array.isArray(value)) {
      for (const item of value) pending.push({ value: item, depth: depth + 1, scope: parentScope });
      continue;
    }
    const node = value as Record<string, unknown>;
    const type = typeof node.type === 'string' ? node.type.toLowerCase() : '';
    const output = TOOL_OUTPUT_TYPES.test(type) || node.role === 'tool';
    const call = !output && TOOL_CALL_TYPES.test(type);
    const readsJob = call && typeof node.name === 'string' && JOB_READ_TOOLS.has(node.name);
    const scope: Scope = output ? 'output' : readsJob ? 'read' : call ? 'call' : parentScope;
    if (output) {
      links.output = true;
      if (Object.keys(node).some((key) => SELF_DESCRIBING_KEYS.has(key.toLowerCase()))) links.selfDescribing = true;
    }
    if (call && node.name === 'write_stdin' && typeof node.arguments === 'string') {
      try {
        const parsed = JSON.parse(node.arguments) as { session_id?: unknown };
        if (typeof parsed.session_id === 'number' || typeof parsed.session_id === 'string') links.reads.add(`exec:${parsed.session_id}`);
      } catch {}
    }
    for (const [key, child] of Object.entries(node)) {
      const linkKey = key.toLowerCase().replace(/[_-]/g, '');
      const scalar = typeof child === 'string' || typeof child === 'number' ? String(child) : '';
      if (scalar && (TOOL_LINK_KEYS.has(linkKey) || ((call || output) && linkKey === 'id'))) {
        links.ids.add(scalar);
        if (call) links.calls.add(scalar);
        if (readsJob) links.readCalls.add(scalar);
      } else if (scalar && scope === 'read' && JOB_READ_KEYS.has(linkKey)) {
        links.reads.add(`job:${scalar}`);
      } else if (scalar && scope !== 'call' && scope !== 'read' && JOB_START_KEYS.has(linkKey)) {
        links.handles.add(`job:${scalar}`);
      } else if (child && typeof child === 'object') {
        pending.push({ value: child, depth: depth + 1, scope });
      } else if (typeof child === 'string' && scope === 'output') {
        scanOutput(child);
      }
    }
  }
  return links;
}

export type ToolRecordOmission = 'configured_excluded_path' | 'unqualified_tool_result';

/**
 * Which records must be omitted because of configured excluded paths, judged across the records
 * together rather than one at a time. A record that names an excluded path is omitted, and so is
 * every record linked to an omitted one by a tool call id or a background job handle (repeated
 * until nothing new is linked). When any path is excluded, a tool result that neither states its
 * own invocation nor has its call among these records cannot be qualified and is omitted as
 * `unqualified_tool_result`. Returns one entry per record: the reason, or null to keep it.
 */
export function excludedToolRecords(
  records: ReadonlyArray<{ native: unknown; kind?: string }>,
  excludePaths: string[],
): Array<ToolRecordOmission | null> {
  return correlateToolRecords(records, excludePaths).result;
}

function correlateToolRecords(
  records: ReadonlyArray<{ native: unknown; kind?: string }>,
  excludePaths: string[],
): { result: Array<ToolRecordOmission | null>; links: ToolLinks[] | null } {
  const matcher = excludePathMatcher(excludePaths);
  const result: Array<ToolRecordOmission | null> = records.map((record) => (
    referencesExcludedCandidate(record.native, matcher, '', 0) ? 'configured_excluded_path' : null));
  // With nothing excluded there is no source to protect; only the direct check (depth bound) applies.
  if (excludePaths.length === 0) return { result, links: null };
  const links = records.map((record) => toolLinks(record.native, record.kind));
  const keysOf = (link: ToolLinks) => [
    ...[...link.ids].map((id) => `id:${id}`),
    ...[...link.handles, ...link.reads].map((handle) => `handle:${handle}`),
  ];
  const byKey = new Map<string, number[]>();
  links.forEach((link, index) => {
    for (const key of keysOf(link)) {
      const indexes = byKey.get(key);
      if (indexes) indexes.push(index);
      else byKey.set(key, [index]);
    }
  });
  // Marks every record linked to the seeds, by tool call id (and by job handle when `handles`).
  const spread = (reason: ToolRecordOmission, seeds: number[], handles: boolean) => {
    const queue = [...seeds];
    const spent = new Set<string>();
    while (queue.length > 0) {
      for (const key of keysOf(links[queue.pop()!]!)) {
        if (spent.has(key) || (!handles && !key.startsWith('id:'))) continue;
        spent.add(key);
        for (const linked of byKey.get(key) ?? []) {
          if (result[linked]) continue;
          result[linked] = reason;
          queue.push(linked);
        }
      }
    }
  };
  spread('configured_excluded_path', result.flatMap((reason, index) => reason ? [index] : []), true);
  const knownCalls = new Set(links.flatMap((link) => [...link.calls]));
  // A job read's own result repeats the handle it read; only other records can show the job started.
  const readCalls = new Set(links.flatMap((link) => [...link.readCalls]));
  const startedHandles = new Set(links.flatMap((link) => (
    [...link.ids].some((id) => readCalls.has(id)) ? [] : [...link.handles])));
  // A result without its call, or a read of a background job that was not started among these
  // records, cannot be qualified; the read call's own results go with it.
  const unqualified = links.flatMap((link, index) => !result[index]
    && ((link.output && !link.selfDescribing && ![...link.ids].some((id) => knownCalls.has(id)))
      || [...link.reads].some((handle) => !startedHandles.has(handle))) ? [index] : []);
  for (const index of unqualified) result[index] = 'unqualified_tool_result';
  spread('unqualified_tool_result', unqualified, false);
  return { result, links };
}

// Values read from an excluded path can come back in other records of the session: an agent
// repeating them, or a summary of the conversation. The values in the output of every read omitted
// for an excluded path are kept as digests, and any other record that contains one has it redacted.
// Only values are kept: the right side of a `NAME=value` or `name: value` line, or a long token,
// and only if it holds a character other than a letter, so ordinary words are never matched.
const STRUCTURAL_VALUE_KEYS = new Set(['type', 'role', 'id', 'name', 'kind', 'status', 'timestamp', 'uuid', 'parentuuid',
  'sessionid', 'cwd', 'version', 'gitbranch', 'model', 'callid', 'tooluseid', 'toolcallid', 'turnid']);
// A token stops at whitespace, quotes, separators and at an escape sequence (`\n`, `\"`) of text
// that is itself JSON-encoded, as Codex arguments and outputs often are.
const VALUE_TOKEN = /(?:[^\s"'`,;(){}[\]<>=|\\]|\\(?![nrt"\\/u]))+/g;
const ASSIGNED_VALUE = /[A-Za-z_][\w.-]*["']?[ \t]*(?:=|:[ \t]?)[ \t]*["']?((?:[^\s"'`,;\\]|\\(?![nrt"\\/u]))+)/g;
// A whole value as it is repeated: split only at whitespace, quotes and escape sequences, so a value
// with separators in it (`a>b(c`, base64 padding) is matched whole.
const WIDE_TOKEN = /(?:[^\s"'`\\]|\\(?![nrt"\\/u]))+/g;
const EDGE_PUNCTUATION = /^[.,:;!?*()[\]{}<>]+|[.,:;!?*()[\]{}<>]+$/g;
const ECHO_MARKER = '[REDACTED:configured_excluded_path]';

function excludedValue(token: string, assigned: boolean): boolean {
  if (token.length >= 16) return assigned || /[^A-Za-z]/.test(token);
  return assigned && token.length >= 8 && /[^A-Za-z]/.test(token);
}

function excludedValueDigest(workspaceId: string, token: string): string {
  return createHash('sha256').update(`dharma.excluded-value/v1\0${workspaceId}\0${token}`).digest('hex');
}

// Fields that hold what a tool returned, as opposed to metadata about it.
const OUTPUT_CONTENT_KEYS = new Set(['content', 'output', 'stdout', 'stderr', 'text', 'result', 'aggregatedoutput', 'formattedoutput']);

// Visits the content strings of a record. `keyed` marks a single value of a key inside returned
// content (as in `{"password": "..."}` read from a file), which is itself a value.
function contentStrings(value: unknown, visit: (text: string, keyed: boolean, inContent: boolean) => void, depth = 0, keyed = false, inContent = false) {
  if (depth > 64) return;
  if (typeof value === 'string') {
    if (/^[\[{]/.test(value.trim())) {
      try { contentStrings(JSON.parse(value), visit, depth + 1, false, inContent); return; } catch {}
    }
    visit(value, keyed, inContent);
    return;
  }
  if (Array.isArray(value)) { for (const item of value) contentStrings(item, visit, depth + 1, false, inContent); return; }
  if (!value || typeof value !== 'object') return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    const field = key.toLowerCase().replace(/[_-]/g, '');
    if (typeof child === 'string' && STRUCTURAL_VALUE_KEYS.has(field)) continue;
    const content = inContent || OUTPUT_CONTENT_KEYS.has(field);
    contentStrings(child, visit, depth + 1, inContent, content);
  }
}

function digestsOfOmittedOutput(
  records: ReadonlyArray<{ native: unknown; kind?: string }>,
  correlated: ReturnType<typeof correlateToolRecords>, workspaceId: string,
): string[] {
  const digests = new Set<string>();
  records.forEach((record, index) => {
    // Only what an excluded read returned: tool output omitted for an excluded path.
    if (correlated.result[index] !== 'configured_excluded_path' || !correlated.links?.[index]?.output) return;
    contentStrings(record.native, (text, keyed, inContent) => {
      // Only what the tool returned holds values, not metadata about the call.
      if (!inContent) return;
      const whole = text.trim().replace(EDGE_PUNCTUATION, '');
      if (keyed && !/\s/.test(whole) && excludedValue(whole, true)) digests.add(excludedValueDigest(workspaceId, whole));
      for (const match of text.matchAll(ASSIGNED_VALUE)) {
        const token = match[1]!.replace(EDGE_PUNCTUATION, '');
        if (excludedValue(token, true)) digests.add(excludedValueDigest(workspaceId, token));
      }
      for (const raw of text.match(VALUE_TOKEN) ?? []) {
        const token = raw.replace(EDGE_PUNCTUATION, '');
        if (excludedValue(token, false)) digests.add(excludedValueDigest(workspaceId, token));
      }
    });
  });
  return [...digests].sort();
}

/**
 * Digests of the values in tool output omitted for an excluded path. A caller that builds a session
 * in several capsules passes the digests of earlier capsules to later ones.
 */
export function excludedValueDigests(
  records: ReadonlyArray<{ native: unknown; kind?: string }>, excludePaths: string[], workspaceId: string,
): string[] {
  if (excludePaths.length === 0) return [];
  return digestsOfOmittedOutput(records, correlateToolRecords(records, excludePaths), workspaceId);
}

function redactExcludedValues(value: unknown, digests: ReadonlySet<string>, workspaceId: string, stats: RedactionStats, depth = 0): unknown {
  if (depth > 64) return value;
  if (typeof value === 'string') {
    const known = (token: string) => excludedValue(token, true) && digests.has(excludedValueDigest(workspaceId, token));
    const redact = (raw: string, token: string) => {
      stats.redactedValues += 1;
      stats.classes.add('configured_excluded_path');
      return raw.replaceAll(token, ECHO_MARKER);
    };
    // First whole values (and the value of a `NAME=value` word), then the narrower tokens inside them.
    const wide = value.replace(WIDE_TOKEN, (raw) => {
      // The word, the part after `=` or a `:` (assignments, URL credentials), and the pieces between
      // `@` and `&` (URL user info and query parameters).
      const candidates = new Set<string>();
      for (const base of [raw, raw.slice(raw.indexOf('=') + 1), raw.slice(raw.indexOf(':') + 1), raw.slice(raw.lastIndexOf(':') + 1)]) {
        candidates.add(base);
        for (const piece of base.split(/[@&]/)) {
          candidates.add(piece);
          candidates.add(piece.slice(piece.indexOf('=') + 1));
        }
      }
      // Every piece between URL separators, for a value that sits among them (user info before a port).
      for (const piece of raw.split(/[:/?#@&=]/)) candidates.add(piece);
      let result = raw;
      // Longest first, so a whole value is replaced before any shorter value inside it.
      for (const candidate of [...candidates].sort((left, right) => right.length - left.length)) {
        const token = candidate.replace(EDGE_PUNCTUATION, '');
        if (token && result.includes(token) && known(token)) result = redact(result, token);
      }
      return result;
    });
    return wide.replace(VALUE_TOKEN, (raw) => {
      const token = raw.replace(EDGE_PUNCTUATION, '');
      return known(token) ? redact(raw, token) : raw;
    });
  }
  if (Array.isArray(value)) return value.map((item) => redactExcludedValues(item, digests, workspaceId, stats, depth + 1));
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, child]) => [key,
    typeof child === 'string' && STRUCTURAL_VALUE_KEYS.has(key.toLowerCase().replace(/[_-]/g, ''))
      ? child : redactExcludedValues(child, digests, workspaceId, stats, depth + 1)]));
}

/** Redacts, in records about to be sent, values that came from an excluded path elsewhere in the session. */
export function redactEchoedExcludedValues(value: unknown, digests: Iterable<string>, workspaceId: string, stats: RedactionStats): unknown {
  const set = digests instanceof Set ? digests as ReadonlySet<string> : new Set(digests);
  return set.size === 0 ? value : redactExcludedValues(value, set, workspaceId, stats);
}

const LOCAL_PATH_PATTERNS = [
  /\bfile:\/{2,3}(?:[^\s"'<>|,}\]]*[A-Za-z0-9_~@%+=/-])?/gi,
  /(?<![A-Za-z0-9_:/])\/(?:home|users|root|usr|srv|tmp|var|etc|opt|boot|dev|proc|sys|workspace|repo|mnt\/[a-z])(?:[\\/][^\s"'<>|,}\]]*|$)/gi,
  /(?<![A-Za-z0-9_:/])\/(?!api(?:\/|\b)|help(?:\b|\/))[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._~@%+=:,-]*[A-Za-z0-9_~@%+=-])+/g,
  /\b[A-Za-z]:[\\/]+[^\s"'<>|,}\]]*/g,
  /\\{2,}(?:wsl(?:\.localhost)?\\{1,})?[^\s"'<>|,}\]]+/gi,
];

// Keep detection aligned with the API's trajectoryInput local-path guard. A
// queued capsule is immutable, so detection is used only to retire an unsent
// rejected upload; new capsules are redacted before their hash is calculated.
const FORBIDDEN_LOCAL_PATH = /(?:file:\/{2,3}|(?:^|[\s"'=(])(?:[A-Za-z]:[\\/]|\\\\[^\s\\/"'<>]+[\\/][^\s\\/"'<>]+|\/(?:home|users|root|usr|srv|tmp|var|etc|opt|boot|dev|proc|sys|mnt\/[a-z]|workspace|repo)(?:[\\/]|$)))/i;

export function containsDisallowedLocalPath(value: unknown, depth = 0): boolean {
  if (depth > 64) throw new Error('Trajectory capsule path inspection exceeded its depth limit.');
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^[\[{]/.test(trimmed)) {
      let parsed: unknown;
      try { parsed = JSON.parse(trimmed); } catch {}
      if (parsed !== undefined && containsDisallowedLocalPath(parsed, depth + 1)) return true;
    }
    return FORBIDDEN_LOCAL_PATH.test(value);
  }
  if (Array.isArray(value)) return value.some((item) => containsDisallowedLocalPath(item, depth + 1));
  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>)
      .some((item) => containsDisallowedLocalPath(item, depth + 1));
  }
  return false;
}

function redactString(value: string, stats: RedactionStats, options: RedactionOptions): string {
  stats.inputBytes += Buffer.byteLength(value);
  let output = value.replaceAll('\u0000', () => {
    stats.classes.add('invalid_unicode_nul');
    stats.redactedValues += 1;
    return '[REMOVED:nul]';
  });
  for (const rule of SECRET_PATTERNS) {
    if (rule.outboundOnly && !options.redactTokenCredentials) continue;
    output = output.replace(rule.pattern, (match: string, ...rest: unknown[]) => {
      const last = rest.at(-1);
      const groups = last && typeof last === 'object' ? last as Record<string, string | undefined> : undefined;
      if (rule.keep?.(match, groups)) return match;
      stats.classes.add(rule.receiptClass ?? rule.name);
      stats.redactedValues += 1;
      const marker = `[REDACTED:${rule.name}]`;
      return rule.redact ? rule.redact(match, marker, groups) : marker;
    });
  }
  for (const pattern of LOCAL_PATH_PATTERNS) {
    output = output.replace(pattern, () => {
      stats.classes.add('local_path');
      stats.redactedValues += 1;
      return '[REDACTED:local_path]';
    });
  }
  stats.outputBytes += Buffer.byteLength(output);
  return output;
}

// HQ refuses a content capsule whose nativeProviderPayload has any key whose
// normalized name holds one of these segments, whatever its value. Keep this
// list equal to SECRET_FIELD in HQ's trajectory capsule input check.
const HQ_SECRET_FIELD = /(?:^|_)(?:authorization|proxy_authorization|cookie|set_cookie|password|passwd|secret|client_secret|api_key|access_token|refresh_token|auth_token|private_key|credential|aws_secret_access_key)(?:$|_)/i;

/**
 * The name a secret field is kept under. It is derived from the original name,
 * so it is stable and two fields of one object never share it, and it holds
 * no secret segment (the hash is hexadecimal).
 */
function secretFieldPlaceholder(key: string): string {
  return `redacted_field_${sha256(key).slice(7, 23)}`;
}

// A key whose name, with every character other than a letter or digit removed
// and lowercased, ends in `token` or `bearer` names a likely credential:
// github_token, npm_token, id_token, csrfToken, NPMToken, GHToken, authtoken,
// identitytoken, registrytoken, npm.token, bearer. HQ accepts these names, so
// they are kept and only the value goes. Names ending in `tokens` (max_tokens,
// input_tokens) or holding `token` elsewhere (token_type, token_count,
// tokenizer, totalTokenCount) do not match. Pagination cursors (page_token,
// nextPageToken, continuation_token, sync_token, next_token) and tokenizer
// special tokens (eos_token, bos_token, pad_token, ...) are not credentials and
// are kept, so analysis can still tell one page from the next.
const TOKEN_CREDENTIAL_NAME = /(?:token|bearer)$/;
const NOT_A_CREDENTIAL_TOKEN = /(?:pagetoken|continuationtoken|synctoken|^(?:next|prev|previous|resume)token|^(?:eos|bos|pad|unk|sep|cls|mask)token)$/;

function isTokenCredentialName(key: string): boolean {
  const compact = key.replace(/[^A-Za-z0-9]/g, '').toLowerCase();
  return TOKEN_CREDENTIAL_NAME.test(compact) && !NOT_A_CREDENTIAL_TOKEN.test(compact);
}

function redactValue(value: unknown, stats: RedactionStats, key = '', options: RedactionOptions = {}, depth = 0): unknown {
  if (depth > 64) {
    stats.classes.add('maximum_redaction_depth');
    stats.redactedValues += 1;
    return '[REDACTED:maximum_depth]';
  }
  const normalizedKey = normalizedFieldName(key);
  if (/^(authorization|authorization_header|proxy_authorization|proxy_authorization_header|cookie|set_cookie|password|passwd|credential|credentials|private_key|secret|token|api_key|x_api_key|client_secret|refresh_token|auth_token|access_token|aws_secret_access_key)$/i.test(normalizedKey)) {
    if (value !== null && value !== undefined) {
      stats.classes.add('sensitive_field');
      stats.redactedValues += 1;
    }
    return '[REDACTED:sensitive_field]';
  }
  if (options.redactTokenCredentials && isTokenCredentialName(key) && value !== null && value !== undefined
    && value !== '' && typeof value !== 'number' && typeof value !== 'boolean') {
    stats.inputBytes += Buffer.byteLength(typeof value === 'string' ? value : JSON.stringify(value) ?? '');
    stats.outputBytes += Buffer.byteLength('[REDACTED:sensitive_field]');
    stats.classes.add('sensitive_field');
    stats.redactedValues += 1;
    return '[REDACTED:sensitive_field]';
  }
  if (/^(cwd|source_path|workspace_path|local_path)$/i.test(normalizedKey) && typeof value === 'string') {
    stats.inputBytes += Buffer.byteLength(value);
    stats.outputBytes += Buffer.byteLength('[REDACTED:local_path]');
    stats.classes.add('local_path');
    stats.redactedValues += 1;
    return '[REDACTED:local_path]';
  }
  if (typeof value === 'string') {
    // The upload guard inspects JSON objects/arrays in every string field.
    // Decode before redaction so escaped newlines cannot conceal local paths.
    if (/^[\[{]/.test(value.trim())) {
      let parsed: unknown;
      try { parsed = JSON.parse(value); } catch {}
      if (parsed !== undefined) return JSON.stringify(redactValue(parsed, stats, normalizedKey, options, depth + 1));
    }
    return redactString(value, stats, options);
  }
  if (Array.isArray(value)) return value.map((item) => redactValue(item, stats, '', options, depth + 1));
  if (value && typeof value === 'object') {
    const output: Record<string, unknown> = {};
    for (const [childKey, child] of Object.entries(value as Record<string, unknown>)) {
      if (options.replaceSecretFieldNames && HQ_SECRET_FIELD.test(normalizedFieldName(childKey))) {
        // Both the name and the value go: HQ refuses the name itself.
        if (child !== null && child !== undefined) {
          stats.classes.add('sensitive_field');
          stats.redactedValues += 1;
        }
        output[secretFieldPlaceholder(childKey)] = '[REDACTED:sensitive_field]';
        continue;
      }
      const redactedKey = redactString(childKey, stats, options);
      const safeKey = redactedKey === childKey
        ? childKey
        : `redacted_key_${sha256(childKey).slice(7, 23)}`;
      output[safeKey] = redactValue(child, stats, childKey, options, depth + 1);
    }
    return output;
  }
  return value;
}

const AUTOMATIC_DISCLOSED_CLASSES = [
  'tenant_identifier',
  'device_identifier',
  'workspace_identifier',
  'pseudonymous_session_identifier',
  'provider_name',
  'event_kind',
  'event_timestamp',
  'event_coverage',
  'source_kind',
  'record_size',
  'local_evidence_descriptor',
] as const;

const AUTOMATIC_CONTENT_CLASSES = [
  'encrypted_reasoning',
  'execution_configuration',
  'instruction_text',
  'local_path',
  'native_provider_payload',
  'prompt_text',
  'rate_limit_metadata',
  'response_text',
  'token_metadata',
  'tool_schema',
  'tool_input',
  'tool_output',
] as const;

function disclosureMode(policy: OrganizationPolicy): TrajectoryCapsule['automaticDisclosureMode'] {
  return policy.evidence.automaticDisclosure?.mode ?? 'local_analysis';
}

function isErrorRecord(record: SourceRecord): boolean {
  if (/(error|failed|failure|exception|timeout|cancelled)/i.test(record.kind)) return true;
  const nativeType = String(record.native.type ?? record.native.kind ?? '');
  const status = String(record.native.status ?? record.native.outcome ?? '');
  const subtype = String(record.native.subtype ?? record.native.stop_reason ?? '');
  return record.native.is_error === true
    || /(error|failed|failure|exception|timeout|cancelled|max_turns)/i.test(`${nativeType} ${status} ${subtype}`);
}

const REDUCED_EVENT_KINDS = new Set([
  'user_message', 'agent_message', 'tool_call', 'tool_result', 'command', 'file_read', 'file_write',
  'git', 'validation', 'permission', 'subagent', 'error', 'retry', 'session_state', 'metadata', 'collapsed_output',
]);

function normalizedReducedEventKind(value: unknown): string {
  const kind = safeKind(value);
  if (REDUCED_EVENT_KINDS.has(kind)) return kind;
  if (/(?:error|fail|exception|timeout|cancel)/i.test(kind)) return 'error';
  if (/retry/i.test(kind)) return 'retry';
  return 'metadata';
}

/**
 * A Codex notice that an MCP or dynamic tool has finished. For a call made inside an exec cell it is
 * the only record of that call, so it counts as a call that already has its result.
 */
export function isFinishedToolNotice(record: Pick<SourceRecord, 'kind' | 'native'>): boolean {
  if (record.kind !== 'tool_call') return false;
  const payload = objectValue(record.native.payload);
  return payload?.type === 'item_completed' && /ToolCall$/.test(String(objectValue(payload?.item)?.type));
}

function buildLocalAnalysis(session: ProviderSession): NonNullable<TrajectoryCapsule['localAnalysis']> {
  const eventKinds: Record<string, number> = {};
  let totalBytes = 0;
  let maximumBytes = 0;
  let calls = 0;
  let results = 0;
  let errorRecords = 0;
  for (const record of session.records) {
    const kind = normalizedReducedEventKind(record.kind);
    eventKinds[kind] = (eventKinds[kind] ?? 0) + 1;
    const bytes = nativeRecordBytes(record);
    totalBytes += bytes;
    maximumBytes = Math.max(maximumBytes, bytes);
    if (record.kind === 'tool_call' || /tool.*call/i.test(kind)) calls += 1;
    if (record.kind === 'tool_result' || /tool.*(result|output)/i.test(kind) || isFinishedToolNotice(record)) results += 1;
    if (isErrorRecord(record)) errorRecords += 1;
  }
  const unmatchedCalls = Math.max(0, calls - results);
  const orphanResults = Math.max(0, results - calls);
  const incomplete = session.coverage !== 'observed';
  const reasonCodes = [
    ...(errorRecords > 0 ? ['runtime_failure_signal'] : []),
    ...(unmatchedCalls > 0 ? ['tool_call_without_result'] : []),
    ...(orphanResults > 0 ? ['tool_result_without_call'] : []),
    ...(incomplete ? ['partial_evidence'] : []),
  ];
  return {
    schema: 'dharma.local-trajectory-analysis/v1',
    analyzer: 'deterministic',
    recordCount: session.records.length,
    recordBytes: { total: totalBytes, maximum: maximumBytes },
    eventKinds,
    toolDiscipline: { calls, results, unmatchedCalls, orphanResults },
    outcomeSignals: { errorRecords, incomplete, coverage: session.coverage },
    durationMs: Math.max(0, Date.parse(session.endedAt) - Date.parse(session.startedAt)),
    semanticReviewRecommended: reasonCodes.length > 0,
    reasonCodes,
  };
}

function safeKind(value: unknown): string {
  const candidate = String(value ?? 'unknown');
  if (!/^[A-Za-z0-9_.:-]{1,80}$/.test(candidate)) return 'unknown';
  const stats: RedactionStats = {
    classes: new Set(), redactedValues: 0, excludedPaths: 0, inputBytes: 0, outputBytes: 0,
  };
  return redactString(candidate, stats, { pseudonymizeIdentity: true }) === candidate ? candidate : 'unknown';
}

function safeSourceKind(record: SourceRecord): string {
  return safeKind(record.native.type ?? record.native.kind);
}

function nativeRecordBytes(record: SourceRecord): number {
  type PendingValue = { kind: 'value'; value: unknown; arrayMember: boolean } | { kind: 'exit'; value: object };
  const ancestors = new WeakSet<object>();
  const pending: PendingValue[] = [{ kind: 'value', value: record.native, arrayMember: false }];
  let bytes = 0;
  while (pending.length > 0) {
    const item = pending.pop()!;
    if (item.kind === 'exit') {
      ancestors.delete(item.value);
      continue;
    }
    const { value, arrayMember } = item;
    if (value === null) {
      bytes += 4;
      continue;
    }
    if (typeof value === 'string') {
      bytes += Buffer.byteLength(JSON.stringify(value));
      continue;
    }
    if (typeof value === 'boolean') {
      bytes += value ? 4 : 5;
      continue;
    }
    if (typeof value === 'number') {
      bytes += Buffer.byteLength(Number.isFinite(value) ? String(value) : 'null');
      continue;
    }
    if (typeof value === 'undefined' || typeof value === 'function' || typeof value === 'symbol') {
      if (arrayMember) bytes += 4;
      continue;
    }
    if (typeof value === 'bigint') throw new TypeError('Provider records must be JSON-compatible');
    if (ancestors.has(value)) throw new TypeError('Provider records must not contain circular references');
    ancestors.add(value);
    pending.push({ kind: 'exit', value });
    if (Array.isArray(value)) {
      bytes += 2 + Math.max(0, value.length - 1);
      for (let index = value.length - 1; index >= 0; index -= 1) {
        pending.push({ kind: 'value', value: value[index], arrayMember: true });
      }
      continue;
    }
    const entries = Object.entries(value).filter(([, child]) => (
      typeof child !== 'undefined' && typeof child !== 'function' && typeof child !== 'symbol'
    ));
    bytes += 2 + Math.max(0, entries.length - 1);
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const [key, child] = entries[index]!;
      bytes += Buffer.byteLength(JSON.stringify(key)) + 1;
      pending.push({ kind: 'value', value: child, arrayMember: false });
    }
  }
  return bytes;
}

function excludedContentClasses(record: SourceRecord): string[] {
  const classes = new Set<string>(['native_provider_payload']);
  if (record.kind === 'user_message') classes.add('prompt_text');
  if (record.kind === 'agent_message') classes.add('response_text');
  if (record.kind === 'tool_call') classes.add('tool_input');
  if (record.kind === 'tool_result') classes.add('tool_output');
  const pending: Array<{ value: unknown; key: string; depth: number }> = [
    { value: record.native, key: '', depth: 0 },
  ];
  while (pending.length > 0) {
    const { value, key, depth } = pending.pop()!;
    if (depth > 64) continue;
    const normalized = key.toLowerCase().replaceAll('-', '_');
    if (/(instruction|system_prompt|developer_message)/.test(normalized)) classes.add('instruction_text');
    if (/(tool.*schema|input_schema)/.test(normalized)) classes.add('tool_schema');
    if (/(tool.*input|arguments|params)/.test(normalized)) classes.add('tool_input');
    if (/(tool.*result|tool.*output)/.test(normalized)) classes.add('tool_output');
    if (/(token_usage|tokens|usage_metadata)/.test(normalized)) classes.add('token_metadata');
    if (/(rate_limit|ratelimit)/.test(normalized)) classes.add('rate_limit_metadata');
    if (/(encrypted_content|reasoning)/.test(normalized)) classes.add('encrypted_reasoning');
    if (/(cwd|path|workspace_root)/.test(normalized)) classes.add('local_path');
    if (/(model|approval_policy|sandbox|collaboration|configuration|config)/.test(normalized)) {
      classes.add('execution_configuration');
    }
    if (Array.isArray(value)) value.forEach((item) => pending.push({ value: item, key: '', depth: depth + 1 }));
    else if (value && typeof value === 'object') {
      Object.entries(value as Record<string, unknown>)
        .forEach(([childKey, child]) => pending.push({ value: child, key: childKey, depth: depth + 1 }));
    }
  }
  return [...classes];
}

/**
 * What a capsule keeps of each record when content disclosure is on. `full` (the
 * default) keeps the redacted native record; `prompts_and_responses` keeps only
 * the typed prompts and the assistant's text and leaves out tool and MCP content.
 */
export type CaptureContent = 'full' | 'prompts_and_responses';
export const CAPTURE_CONTENT_MODES: readonly CaptureContent[] = ['full', 'prompts_and_responses'];

export function isCaptureContent(value: unknown): value is CaptureContent {
  return CAPTURE_CONTENT_MODES.includes(value as CaptureContent);
}

/**
 * The capture content a policy applies: `evidence.captureContent`, narrowed by
 * HQ's signed value. HQ's `prompts_and_responses` cannot be loosened in the
 * workspace file, and a workspace may narrow capture on its own.
 */
export function policyCaptureContent(policy: OrganizationPolicy): CaptureContent {
  const local = (policy.evidence as unknown as { captureContent?: unknown }).captureContent;
  const signedEvidence = policy.serverAuthorization?.policy?.evidence as unknown as { captureContent?: unknown } | undefined;
  const signed = signedEvidence?.captureContent;
  for (const value of [local, signed]) {
    if (value !== undefined && !isCaptureContent(value)) {
      throw new Error('captureContent must be full or prompts_and_responses.');
    }
  }
  return local === 'prompts_and_responses' || signed === 'prompts_and_responses' ? 'prompts_and_responses' : 'full';
}

const SAFE_TOOL_NAME = /^[A-Za-z0-9_.:-]{1,80}$/;
// Output of a shell command run from the prompt (`!` in Claude Code) or of a local slash command.
const LOCAL_COMMAND_OUTPUT = /^\s*<(?:bash-stdout|bash-stderr|local-command-stdout|local-command-stderr)>/;
// Context Codex adds as user text: the repository's AGENTS.md and the local environment.
const PROVIDER_CONTEXT_TEXT = /^\s*(?:<environment_context>|<user_instructions>|<INSTRUCTIONS>|# AGENTS\.md instructions)/;

function objectValue(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function textBlocks(content: unknown): string[] {
  if (typeof content === 'string') return [content];
  if (!Array.isArray(content)) return [];
  return content.map(objectValue)
    .filter((block) => block && ['text', 'input_text', 'output_text'].includes(String(block.type)) && typeof block.text === 'string')
    .map((block) => block!.text as string);
}

/**
 * The part of one provider record that `prompts_and_responses` capture keeps: a
 * typed prompt or the assistant's text, and the names of the tool calls it made.
 * Tool inputs and results (MCP included), reasoning, compaction summaries and
 * every other field are left out.
 */
function promptAndResponseContent(native: Record<string, unknown>): Record<string, unknown> {
  let role: unknown = null;
  let text: string[] = [];
  const toolNames: string[] = [];
  const message = objectValue(native.message);
  const payload = objectValue(native.payload);
  if (message && (native.type === 'user' || native.type === 'assistant')) {
    // Claude Code: tool results arrive as user records; their blocks are not text blocks.
    role = message.role ?? native.type;
    if (native.isCompactSummary !== true && native.isMeta !== true) text = textBlocks(message.content);
    if (Array.isArray(message.content)) {
      for (const block of message.content.map(objectValue)) {
        if (block && /tool_use$/.test(String(block.type))) toolNames.push(String(block.name));
      }
    }
  } else if (payload && native.type === 'response_item') {
    // Codex: messages and tool calls are response items.
    if (payload.type === 'message') {
      role = payload.role;
      text = textBlocks(payload.content);
    }
    if (payload.type === 'function_call' || payload.type === 'custom_tool_call') toolNames.push(String(payload.name));
    if (payload.type === 'local_shell_call') toolNames.push('local_shell');
    if (payload.type === 'web_search_call') toolNames.push('web_search');
  } else if (payload && native.type === 'event_msg' && typeof payload.message === 'string') {
    role = payload.type === 'user_message' ? 'user' : payload.type === 'agent_message' ? 'assistant' : null;
    text = [payload.message];
  }
  text = text.filter((item) => item.trim() && !LOCAL_COMMAND_OUTPUT.test(item) && !PROVIDER_CONTEXT_TEXT.test(item));
  const kept: Record<string, unknown> = { captureContent: 'prompts_and_responses' };
  if ((role === 'user' || role === 'assistant') && text.length) {
    kept.role = role;
    kept.text = text.join('\n');
  } else {
    kept.contentOmitted = true;
    kept.omissionReason = 'automatic_content_omission';
  }
  if (toolNames.length) {
    const counts: Record<string, number> = {};
    for (const name of toolNames) {
      const safe = SAFE_TOOL_NAME.test(name) ? name : 'unknown';
      counts[safe] = (counts[safe] ?? 0) + 1;
    }
    kept.omittedToolCalls = counts;
  }
  return kept;
}

/**
 * One provider record as `captureContent` lets it leave the device, before
 * redaction: whole under `full`, reduced to its prompt or reply under
 * `prompts_and_responses`. Capsules and evidence responses both use it.
 */
export function captureContentRecord(native: unknown, captureContent: CaptureContent): unknown {
  return captureContent === 'prompts_and_responses' ? promptAndResponseContent(objectValue(native) ?? {}) : native;
}

export function buildTrajectoryCapsule(input: {
  organizationId: string;
  deviceId: string;
  workspaceId: string;
  session: ProviderSession;
  policy: OrganizationPolicy;
  rawContentId: string;
  rawBytes: number;
  rawKind?: 'raw-provider-session' | 'raw-provider-turn';
  createdAt?: string;
  revision?: number;
  previousRevisionHash?: string | null;
  activeSkillBundleId?: string | null;
  activeSkillBundleActivatedAt?: string | null;
  activeSkillBundleExpiresAt?: string | null;
  activeSkillBundleVerifiedAt?: string | null;
  taskId?: string | null;
  captureProvenance?: TrajectoryCapsule['captureProvenance'];
  segment?: { index: number };
  /** Digests (from `excludedValueDigests`) of values omitted from earlier capsules of the same session. */
  excludedValueDigests?: Iterable<string>;
  /** What a checking path found about the skill bundles at session start. Omit when the path does not check: no skill keys are written. */
  skillVersionsState?: SessionSkillVersionsState;
  /** The signed bundles the device verified as active at session start, for `observed` (and [] for `none_installed`). */
  skillVersions?: readonly SessionSkillVersion[] | null;
}): TrajectoryCapsule {
  assertPolicy(input.policy);
  if (input.skillVersionsState === undefined && input.skillVersions != null) throw new Error('Session skill versions are invalid.');
  const skill = input.skillVersionsState === undefined ? {} : sessionSkillVersionsRecord(input.skillVersionsState,
    input.skillVersionsState === 'none_installed' && input.skillVersions == null ? [] : input.skillVersions);
  const captureProvenance = input.captureProvenance ?? {
    sourceClass: 'provider_discovery' as const,
    collectedAt: input.createdAt ?? input.session.endedAt,
    taskReceiptHash: null,
  };
  if (!Number.isFinite(Date.parse(captureProvenance.collectedAt))) {
    throw new Error('Capture provenance requires a valid collection timestamp.');
  }
  const signedTaskCapture = captureProvenance.sourceClass === 'signed_task_execution';
  if (signedTaskCapture !== Boolean(input.taskId)
    || (signedTaskCapture && !/^[0-9a-f-]{36}$/i.test(input.taskId || ''))
    || (signedTaskCapture && !/^sha256:[a-f0-9]{64}$/i.test(captureProvenance.taskReceiptHash || ''))
    || (!signedTaskCapture && captureProvenance.taskReceiptHash !== null)) {
    throw new Error('Signed task provenance requires one task ID and server task receipt hash.');
  }
  if (input.activeSkillBundleId != null && !signedTaskCapture) {
    throw new Error('Skill attribution is allowed only for a signed task execution capsule.');
  }
  if (input.activeSkillBundleId != null
    && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.activeSkillBundleId)) {
    throw new Error('Active skill bundle ID must be a UUID.');
  }
  const activatedAt = input.activeSkillBundleActivatedAt == null ? null : Date.parse(input.activeSkillBundleActivatedAt);
  const expiresAt = input.activeSkillBundleExpiresAt == null ? null : Date.parse(input.activeSkillBundleExpiresAt);
  const verifiedAt = input.activeSkillBundleVerifiedAt == null ? null : Date.parse(input.activeSkillBundleVerifiedAt);
  if (input.activeSkillBundleId != null && (!Number.isFinite(activatedAt) || (expiresAt != null && !Number.isFinite(expiresAt)))) {
    throw new Error('Active skill bundle requires a valid activation window.');
  }
  if (input.activeSkillBundleId != null && (!Number.isFinite(verifiedAt)
    || verifiedAt! < activatedAt! || (expiresAt != null && verifiedAt! >= expiresAt))) {
    throw new Error('Active skill bundle must be verified inside its authorization window before task execution.');
  }
  const segment = input.segment;
  if (segment && (!Number.isSafeInteger(segment.index) || segment.index < 0 || segment.index > MAXIMUM_SEGMENT_INDEX)) {
    throw new Error(`Trajectory segment index must be an integer from 0 to ${MAXIMUM_SEGMENT_INDEX}.`);
  }
  const stats: RedactionStats = {
    classes: new Set(), redactedValues: 0, excludedPaths: 0, inputBytes: 0, outputBytes: 0,
  };
  const sessionIdentity = `${input.organizationId}:${input.deviceId}:${input.workspaceId}:${input.session.provider}:${input.session.sessionId}`;
  const trajectoryId = deterministicUuid(segment ? `${sessionIdentity}:segment:${segment.index}` : sessionIdentity);
  const sessionPseudonym = sha256(`${input.organizationId}:${input.workspaceId}:${input.session.provider}:${input.session.sessionId}`);
  // HQ keeps one trajectory per pseudonymous session, so each segment carries the
  // session pseudonym plus its index: the prefix relates the segments to one another.
  const pseudonymousSessionId = segment
    ? `${sessionPseudonym}:segment:${String(segment.index).padStart(6, '0')}` : sessionPseudonym;
  const seen = new Set<string>();
  const events: AgentEvent[] = [];
  const excludedClasses = new Set<string>();
  const mode = disclosureMode(input.policy);
  const captureContent = policyCaptureContent(input.policy);
  if (captureContent === 'prompts_and_responses') stats.classes.add('automatic_content_omission');
  let automaticInputBytes = 0;
  let automaticOutputBytes = 0;
  let eventPayloadBytes = 0;
  const correlated = correlateToolRecords(input.session.records, input.policy.evidence.excludePaths);
  const excludedRecords = correlated.result;
  const echoDigests = new Set([
    ...(input.excludedValueDigests ?? []),
    ...digestsOfOmittedOutput(input.session.records, correlated, input.workspaceId),
  ]);
  for (const [index, record] of input.session.records.entries()) {
    const recordKind = normalizedReducedEventKind(record.kind);
    const omission = excludedRecords[index] ?? null;
    if (omission === 'configured_excluded_path') {
      stats.classes.add('configured_excluded_path');
      stats.excludedPaths += 1;
    } else if (omission) {
      stats.classes.add('automatic_content_omission');
    }
    const redactedNative = omission
      ? { contentOmitted: true, omissionReason: omission }
      : redactEchoedExcludedValues(redactValue(captureContentRecord(record.native, captureContent), stats, '', {
        pseudonymizeIdentity: input.policy.evidence.pseudonymizeIdentity,
        replaceSecretFieldNames: true,
        redactTokenCredentials: true,
      }), echoDigests, input.workspaceId, stats);
    const payload: Record<string, unknown> & { recordBytes: number } = {
      nativeKind: mode === 'customer_authorized_content' ? safeSourceKind(record) : recordKind,
      recordBytes: nativeRecordBytes(record),
      contentOmitted: mode !== 'customer_authorized_content',
    };
    if (mode === 'customer_authorized_content') {
      const serializedNative = canonicalize(redactedNative);
      payload.nativeProviderPayload = Buffer.byteLength(serializedNative) > Math.floor(input.policy.evidence.maximumCapsuleBytes / 2)
        ? {
          contentOmitted: true,
          omissionReason: 'record_exceeds_capsule_limit',
          redactedPayloadHash: sha256(serializedNative),
        }
        : redactedNative;
    }
    automaticInputBytes += payload.recordBytes;
    const payloadBytes = Buffer.byteLength(canonicalize(payload));
    automaticOutputBytes += payloadBytes;
    excludedContentClasses(record).forEach((value) => excludedClasses.add(value));
    const fingerprint = sha256(canonicalize({ kind: record.kind, payload }));
    if (seen.has(fingerprint)) continue;
    seen.add(fingerprint);
    // A segment's capsule holds every event payload, so once the payloads alone pass
    // the limit the caller needs a smaller range: stop before reducing the rest.
    eventPayloadBytes += payloadBytes;
    if (segment && eventPayloadBytes > input.policy.evidence.maximumCapsuleBytes) throw new Error(TRAJECTORY_SEGMENT_TOO_LARGE);
    const occurredAt = record.timestamp ? new Date(record.timestamp).toISOString() : input.session.startedAt;
    const bundleWasActive = signedTaskCapture
      && input.activeSkillBundleId != null
      && verifiedAt != null;
    events.push({
      schema: 'dharma.agent-event/v1',
      eventId: deterministicUuid(`${trajectoryId}:${index}:${fingerprint}`),
      organizationId: input.organizationId,
      deviceId: input.deviceId,
      workspaceId: input.workspaceId,
      provider: input.session.provider,
      sessionId: pseudonymousSessionId,
      sequence: events.length,
      occurredAt,
      kind: recordKind,
      coverage: input.session.coverage,
      contentRefs: [],
      payload,
      source: {
        nativeEventId: null,
        sourceKind: mode === 'customer_authorized_content' ? safeSourceKind(record) : recordKind,
        localLocatorId: mode === 'customer_authorized_content'
          ? sha256(`${basename(record.sourcePath)}:${record.line}`)
          : null,
      },
      skillBundleId: bundleWasActive ? input.activeSkillBundleId! : null,
      providerModel: null,
    });
  }

  const createdAt = input.createdAt ?? input.session.endedAt;
  const revision = input.revision ?? 1;
  if (!Number.isSafeInteger(revision) || revision < 1) throw new Error('Trajectory capsule revision must be a positive integer.');
  if (revision === 1 && input.previousRevisionHash) throw new Error('The first trajectory capsule revision cannot reference a previous revision.');
  if (revision > 1 && !/^sha256:[a-f0-9]{64}$/.test(input.previousRevisionHash || '')) {
    throw new Error('A later trajectory capsule revision requires the previous capsule hash.');
  }
  const base = {
    schema: signedTaskCapture ? 'dharma.trajectory-capsule/v3' as const : 'dharma.trajectory-capsule/v2' as const,
    trajectoryId,
    revision,
    previousRevisionHash: input.previousRevisionHash ?? null,
    organizationId: input.organizationId,
    deviceId: input.deviceId,
    workspaceId: input.workspaceId,
    provider: input.session.provider,
    sessionId: pseudonymousSessionId,
    taskId: input.taskId ?? null,
    captureProvenance,
    timeRange: { start: input.session.startedAt, end: input.session.endedAt },
    status: input.session.coverage === 'observed' ? 'completed' as const : 'partial' as const,
    evidenceMode: input.policy.evidence.defaultMode,
    automaticDisclosureMode: mode,
    coverage: {
      state: input.session.coverage === 'observed' ? 'observed' as const : 'partial' as const,
      admittedSessions: 1,
      excludedSessions: 0,
      missingFields: input.session.coverage === 'observed' ? [] : ['workspace_on_some_events'],
    },
    repoState: {},
    skillState: {},
    ...skill,
    events,
    contentIndex: [{
      contentId: input.rawContentId,
      kind: input.rawKind || 'raw-provider-session',
      bytes: input.rawBytes,
      uploaded: false,
      availableLocally: true,
      mimeType: 'application/x-ndjson',
      normalizedPath: null,
    }],
    validationResults: [],
    localAnalysis: mode === 'metadata_only' ? null : buildLocalAnalysis(input.session),
    redactionReceipt: {
      policyRevision: input.policy.revision,
      disclosureClass: 'automatic_capsule' as const,
      disclosureMode: mode,
      consentReceiptId: input.policy.evidence.automaticDisclosure?.consentReceiptId ?? null,
      disclosedClasses: [
        ...AUTOMATIC_DISCLOSED_CLASSES,
        ...(mode === 'metadata_only' ? [] : ['local_deterministic_analysis'] as const),
        ...(mode === 'customer_authorized_content' ? ['native_provider_payload'] as const : []),
      ].sort(),
      excludedClasses: mode === 'customer_authorized_content'
        ? ['detected_secret_values', 'configured_excluded_paths']
        : [...new Set([...AUTOMATIC_CONTENT_CLASSES, ...excludedClasses])].sort(),
      classes: [...new Set([
        ...stats.classes,
        ...(mode === 'customer_authorized_content' ? ['customer_authorized_content'] : ['automatic_content_omission']),
      ])].sort(),
      redactedValues: stats.redactedValues,
      excludedPaths: stats.excludedPaths,
      inputBytes: automaticInputBytes,
      outputBytes: automaticOutputBytes,
    },
    localEvidenceAvailable: [{ contentId: input.rawContentId, kind: input.rawKind || 'raw-provider-session', bytes: input.rawBytes }],
    createdAt,
  };

  const serializedBytes = () => Buffer.byteLength(canonicalize({
    ...base, capsuleHash: `sha256:${'0'.repeat(64)}`,
  }));
  // A segment is a complete record range or nothing: the caller chooses a
  // smaller range instead of receiving a collapsed partial capsule.
  if (segment && serializedBytes() > input.policy.evidence.maximumCapsuleBytes) {
    throw new Error(TRAJECTORY_SEGMENT_TOO_LARGE);
  }
  while (serializedBytes() > input.policy.evidence.maximumCapsuleBytes && base.events.length > 1) {
    base.events.shift();
    base.events.forEach((event, index) => { event.sequence = index; });
    base.coverage.state = 'partial';
    base.status = 'partial';
    if (!base.coverage.missingFields.includes('events_collapsed_for_size')) {
      base.coverage.missingFields.push('events_collapsed_for_size');
    }
  }
  if (serializedBytes() > input.policy.evidence.maximumCapsuleBytes && base.events.length === 1) {
    base.events[0]!.payload = {
      nativeKind: base.events[0]!.payload.nativeKind,
      recordBytes: base.events[0]!.payload.recordBytes,
      contentOmitted: true,
      omissionReason: 'capsule_size_limit',
    };
    base.coverage.state = 'partial';
    base.status = 'partial';
    base.coverage.missingFields.push('native_payload_collapsed_for_size');
  }
  if (serializedBytes() > input.policy.evidence.maximumCapsuleBytes) {
    throw new Error('Trajectory capsule metadata cannot fit the organization maximumCapsuleBytes policy.');
  }
  return { ...base, capsuleHash: trajectoryCapsuleHash(base as Omit<TrajectoryCapsule, 'capsuleHash'>) };
}

/** Reads the session pseudonym and segment index back from a segment capsule's sessionId. */
export function trajectorySegmentSessionLink(sessionId: string): { sessionId: string; index: number } | null {
  const match = /^(sha256:[a-f0-9]{64}):segment:(\d{6})$/.exec(sessionId);
  return match ? { sessionId: match[1]!, index: Number(match[2]) } : null;
}

export { redactValue };
