import { randomUUID, type KeyObject } from 'node:crypto';
import { cp, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import type { ProviderId } from '@dharma-ai-labs/agent-fabric-contracts';
import type { OrganizationPolicy } from '@dharma-ai-labs/agent-fabric-policy';
import { getInstalledSkillBundleIdForRecovery, installSkillBundle, rollbackUnconfirmedSkillBundle, type InstallReceipt, type SkillBundle } from '@dharma-ai-labs/agent-fabric-skill-manager';
import { deleteActiveSkillAuthorizationAnchor, isDefinitiveAgentFabricRejection, loadActiveSkillAuthorizationAnchor,
  saveActiveSkillAuthorizationAnchor, type DeviceConfig, type SecureSecretStore } from '@dharma-ai-labs/agent-fabric-relay-client';
import { LESSON_MARKER } from './repositoryPackage.js';
import { requireActiveSkillInstall } from './skillActivationResult.js';
import { reanchorFirstInstallReceipt } from './skillEndpointAncestor.js';

// An installed release replaces everything that the earlier release installed in the same root. A lesson therefore gets
// a root of its own in the Dharma home, and its skills are then shown in the provider's folder beside the package.

/** The signed receipt carries this check, so the server can tell a lesson beside the package from the package. */
export const LESSON_PLACE_CHECK = 'provider:lesson-slot:activation';
const PACKAGE_MARKER = '.dharma-agent-fabric.json';

type Marker = { bundleId: string; skillId: string; workspaceId: string };

export function lessonPlaceDirectory(home: string, workspaceId: string, provider: ProviderId): string {
  return resolve(home, 'lessons', provider, workspaceId);
}

const unlessMissing = (error: unknown) => {
  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  return null;
};

async function markedFolders(directory: string, markerName: string): Promise<Map<string, Marker>> {
  const folders = new Map<string, Marker>();
  for (const entry of await readdir(directory, { withFileTypes: true }).catch(unlessMissing) ?? []) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const marker = await readFile(resolve(directory, entry.name, markerName), 'utf8').catch(unlessMissing);
    if (!marker) continue;
    const owner = JSON.parse(marker) as Marker;
    // The user's copy of a lesson carries the marker too, but under another name.
    if (owner.skillId === entry.name) folders.set(entry.name, owner);
  }
  return folders;
}

/** Refuses a folder that this workspace may not replace: the user's own, the package's, or another workspace's lesson. */
async function assertFoldersFree(input: { directory: string; workspaceId: string; skills: ReadonlyMap<string, { bundleId: string }> }) {
  const shown = await markedFolders(input.directory, LESSON_MARKER);
  // Another workspace without a package can hold the same lesson in the place of the package.
  const packaged = await markedFolders(input.directory, PACKAGE_MARKER);
  for (const [skillId, { bundleId }] of input.skills) {
    if (!await lstat(resolve(input.directory, skillId)).catch(unlessMissing)) continue;
    if (shown.get(skillId)?.workspaceId === input.workspaceId) continue;
    if ((shown.get(skillId) ?? packaged.get(skillId))?.bundleId === bundleId) continue;
    throw new Error(`The provider already holds a skill folder with the name of this lesson: ${skillId}`);
  }
  return { shown, packaged };
}

/**
 * Makes the provider's folder show exactly the skills that the lesson place of this workspace holds. It also runs without a
 * new lesson, because another workspace that showed the same lesson can take it away, and a stop can leave it half done.
 */
export async function showLessons(input: { place: string; directory: string; workspaceId: string }): Promise<void> {
  const held = new Map([...await markedFolders(input.place, PACKAGE_MARKER)].filter(([, marker]) => marker.workspaceId === input.workspaceId));
  const { shown, packaged } = await assertFoldersFree({ ...input, skills: held });
  const add = [...held].filter(([skillId, marker]) => (shown.get(skillId) ?? packaged.get(skillId))?.bundleId !== marker.bundleId);
  const remove = [...shown].filter(([skillId, marker]) => marker.workspaceId === input.workspaceId && !held.has(skillId)).map(([skillId]) => skillId);
  if (!add.length && !remove.length) return;
  await mkdir(input.directory, { recursive: true, mode: 0o700 });
  const transaction = resolve(input.directory, `.dharma-activation-${randomUUID()}`);
  await mkdir(resolve(transaction, 'old'), { recursive: true, mode: 0o700 });
  try {
    for (const [skillId, marker] of add) {
      const staged = resolve(transaction, skillId);
      await cp(resolve(input.place, skillId), staged, { recursive: true, errorOnExist: true, force: false,
        filter: source => basename(source) !== PACKAGE_MARKER });
      await writeFile(resolve(staged, LESSON_MARKER),
        `${JSON.stringify({ bundleId: marker.bundleId, skillId, workspaceId: input.workspaceId })}\n`, { mode: 0o600 });
    }
    for (const skillId of remove) await rename(resolve(input.directory, skillId), resolve(transaction, 'old', skillId));
    for (const [skillId] of add) {
      const target = resolve(input.directory, skillId), old = resolve(transaction, 'old', skillId);
      if (shown.has(skillId)) await rename(target, old);
      try { await rename(resolve(transaction, skillId), target); }
      catch (error) {
        if (shown.has(skillId)) await rename(old, target);
        throw error;
      }
    }
  } finally {
    await rm(transaction, { recursive: true, force: true });
  }
}

type Scope = Omit<Parameters<typeof deleteActiveSkillAuthorizationAnchor>[0], 'hostScope'> & { organizationAgentId: string };
type Recorded = { bundleId: string; receiptHash: string; activatedAt: string; expiresAt: string | null };

async function record(scope: Scope, lesson: Recorded | null) {
  if (!lesson) return void await deleteActiveSkillAuthorizationAnchor(scope);
  const { bundleId, receiptHash, activatedAt, expiresAt } = lesson;
  await saveActiveSkillAuthorizationAnchor({ ...scope, bundleId, receiptHash, activatedAt, expiresAt });
}

/**
 * Exists from before a lesson is installed until the server has accepted its report. Without it, the lesson in the place is
 * one that the server knows. `back` is the release that the place held before, `earlier` the protected record of that time.
 */
type Unconfirmed = { bundleId: string; back: string | null; earlier: Recorded | null;
  report: { rolloutId: string; receipt: InstallReceipt; expiresAt: string | null } | null };
type Place = { place: string; directory: string; workspaceId: string; provider: ProviderId; organizationAgentId: string;
  config: DeviceConfig; store?: SecureSecretStore; postReceipt: (rolloutId: string, receipt: InstallReceipt) => Promise<unknown> };

export const unconfirmedLessonPath = (place: string) => resolve(place, 'UNCONFIRMED.json');

async function writeUnconfirmed(place: string, note: Unconfirmed) {
  const path = unconfirmedLessonPath(place), temporary = `${path}.${randomUUID()}.tmp`;
  await mkdir(place, { recursive: true, mode: 0o700 });
  try {
    await writeFile(temporary, `${JSON.stringify(note)}\n`, { mode: 0o600, flag: 'wx' });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

const scopeOf = ({ config, workspaceId, organizationAgentId, provider, store }: Place): Scope =>
  ({ config, workspaceId, organizationAgentId, provider, store, skillSlot: 'lesson' });
const installedLesson = ({ place, workspaceId }: Place) => getInstalledSkillBundleIdForRecovery({ nativeSkillDirectory: place, workspaceId });
const recordOf = ({ receipt, expiresAt }: NonNullable<Unconfirmed['report']>): Recorded =>
  ({ bundleId: receipt.bundleId, receiptHash: receipt.receiptHash, activatedAt: receipt.completedAt, expiresAt });

/**
 * The installer moves the files first and names the installed release last, so a stop in between leaves the files of a
 * release that the place does not name. This makes the files those of the earlier release again.
 */
async function restoreFiles({ place, workspaceId }: Place, back: string | null) {
  const marked = await markedFolders(place, PACKAGE_MARKER);
  // The place holds nothing but lessons. A folder without a marker is left over from a deletion that stopped half-way.
  for (const entry of await readdir(place, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || (back && marked.get(entry.name)?.bundleId === back)) continue;
    await rm(resolve(place, entry.name), { recursive: true, force: true });
  }
  if (!back) return;
  const release = resolve(place, '.dharma-managed', 'workspaces', workspaceId, 'releases', back);
  for (const entry of await readdir(release, { withFileTypes: true }).catch(unlessMissing) ?? []) {
    const target = resolve(place, entry.name);
    if (!entry.isDirectory() || await lstat(target).catch(unlessMissing)) continue;
    const staged = resolve(place, `.dharma-activation-${randomUUID()}`);
    try {
      await cp(resolve(release, entry.name), staged, { recursive: true, errorOnExist: true, force: false });
      await writeFile(resolve(staged, PACKAGE_MARKER), `${JSON.stringify({ bundleId: back, skillId: entry.name, workspaceId })}\n`, { mode: 0o600 });
      await rename(staged, target);
    } finally {
      await rm(staged, { recursive: true, force: true });
    }
  }
}

/** Brings back what the place held before. The note goes last, so a step that failed is done again before the next question. */
async function takeBack(input: Place, { bundleId, back, earlier }: Unconfirmed) {
  if (back !== bundleId && await installedLesson(input) === bundleId) {
    await rollbackUnconfirmedSkillBundle({ nativeSkillDirectory: input.place, workspaceId: input.workspaceId,
      receipt: { status: 'active', bundleId, previousBundleId: back } as InstallReceipt });
  }
  await restoreFiles(input, back);
  await record(scopeOf(input), earlier);
  await rm(unconfirmedLessonPath(input.place), { force: true });
  await showLessons(input);
}

/**
 * Finishes a lesson whose report may not have arrived, before the server is asked again: it sends the same report again,
 * which the server accepts twice, and takes the lesson back when the server refuses it. Returns a release that is now confirmed.
 */
export async function settleLesson(input: Place): Promise<string | null> {
  const text = await readFile(unconfirmedLessonPath(input.place), 'utf8').catch(unlessMissing);
  if (!text) return null;
  const note = JSON.parse(text) as Unconfirmed;
  // The installer moves the earlier release away before it copies the new one. Without either, it cannot start again.
  const managed = resolve(input.place, '.dharma-managed', 'workspaces', input.workspaceId);
  if (!await lstat(resolve(managed, 'active')).catch(unlessMissing)) {
    await rename(resolve(managed, 'rollback'), resolve(managed, 'active')).catch(unlessMissing);
  }
  if (note.report && await installedLesson(input) === note.bundleId) {
    let refused = false;
    try { await input.postReceipt(note.report.rolloutId, note.report.receipt); }
    catch (error) {
      if (!isDefinitiveAgentFabricRejection(error)) throw error;
      refused = true;
    }
    if (!refused) {
      await record(scopeOf(input), recordOf(note.report));
      await rm(unconfirmedLessonPath(input.place), { force: true });
      return note.bundleId;
    }
  }
  await takeBack(input, note);
  return null;
}

/** Installs a prepared lesson in its place, shows it to the provider and reports it with a signed receipt. */
export async function installLesson(input: Place & {
  bundle: SkillBundle;
  rolloutId: string;
  sourceDirectory: string;
  policy: OrganizationPolicy;
  organizationApprovalId?: string;
  serverPublicKey: KeyObject;
  devicePrivateKey: KeyObject;
}): Promise<void> {
  const { bundle, rolloutId, place, directory, workspaceId, provider, organizationAgentId, devicePrivateKey } = input;
  // Before the installer, because its receipt would report a taken folder as a failure of the lesson itself.
  await assertFoldersFree({ directory, workspaceId, skills: new Map(bundle.skills.map(skill => [skill.skillId, bundle] as const)) });
  const earlier = await loadActiveSkillAuthorizationAnchor({ ...scopeOf(input), fresh: true });
  const note: Unconfirmed = { bundleId: bundle.bundleId, back: await installedLesson(input), earlier, report: null };
  await writeUnconfirmed(place, note);
  const undo = async (error: unknown): Promise<never> => {
    try { await takeBack(input, note); }
    catch (failure) { throw new AggregateError([error, failure], 'Lesson installation failed and local recovery was incomplete.'); }
    throw error;
  };
  let report: NonNullable<Unconfirmed['report']>;
  try {
    let notShown: unknown;
    const receipt = await installSkillBundle({ bundle, sourceDirectory: input.sourceDirectory, nativeSkillDirectory: place,
      policy: input.policy, serverPublicKey: input.serverPublicKey, devicePrivateKey, deviceId: input.config.deviceId,
      organizationAgentId, workspaceId, provider, organizationApprovalId: input.organizationApprovalId,
      providerActivationCheck: async () => {
        try { await showLessons(input); }
        catch (error) { notShown = error; }
        return { name: LESSON_PLACE_CHECK, status: notShown ? 'fail' : 'pass', details: null };
      } });
    // The installer has put the earlier lesson back. Nothing is reported, as when it cannot place the files of a package:
    // the next question offers the lesson again.
    if (notShown) throw notShown;
    requireActiveSkillInstall(receipt.status);
    const signed = await reanchorFirstInstallReceipt({ receipt, endpointPreviousBundleId: earlier?.bundleId ?? null,
      nativeSkillDirectory: place, workspaceId, devicePrivateKey });
    report = { rolloutId, receipt: signed, expiresAt: bundle.expiresAt ?? null };
    await writeUnconfirmed(place, { ...note, report });
    await record(scopeOf(input), recordOf(report));
  } catch (error) {
    return undo(error);
  }
  try {
    await input.postReceipt(rolloutId, report.receipt);
  } catch (error) {
    if (isDefinitiveAgentFabricRejection(error)) await undo(error);
    throw error;
  }
  await rm(unconfirmedLessonPath(place), { force: true });
}
