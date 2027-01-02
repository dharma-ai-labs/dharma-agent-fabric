import { randomUUID, type KeyObject } from 'node:crypto';
import { cp, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, resolve } from 'node:path';
import type { ProviderId } from '@dharma-ai-labs/agent-fabric-contracts';
import type { OrganizationPolicy } from '@dharma-ai-labs/agent-fabric-policy';
import { installSkillBundle, rollbackUnconfirmedSkillBundle, type InstallReceipt, type SkillBundle } from '@dharma-ai-labs/agent-fabric-skill-manager';
import { deleteActiveSkillAuthorizationAnchor, isDefinitiveAgentFabricRejection, loadActiveSkillAuthorizationAnchor,
  saveActiveSkillAuthorizationAnchor, type DeviceConfig, type SecureSecretStore } from '@dharma-ai-labs/agent-fabric-relay-client';
import { requireActiveSkillInstall } from './skillActivationResult.js';
import { reanchorFirstInstallReceipt } from './skillEndpointAncestor.js';

// An installed release replaces everything that the earlier release installed in the same root. A lesson therefore gets
// a root of its own in the Dharma home, and its skills are then shown in the provider's folder beside the package.

/** The signed receipt carries this check, so the server can tell a lesson beside the package from the package. */
export const LESSON_PLACE_CHECK = 'provider:lesson-slot:activation';
/** Not the marker of the package path, which takes every folder with its own marker for a part of the package. */
export const LESSON_MARKER = '.dharma-agent-fabric-lesson.json';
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
    if (marker) folders.set(entry.name, JSON.parse(marker) as Marker);
  }
  return folders;
}

/** Refuses a folder that this workspace may not replace: the user's own, the package's, or another workspace's lesson. */
async function assertFoldersFree(input: { directory: string; workspaceId: string; skills: ReadonlyMap<string, { bundleId: string }> }) {
  const shown = await markedFolders(input.directory, LESSON_MARKER);
  for (const [skillId, { bundleId }] of input.skills) {
    if (!await lstat(resolve(input.directory, skillId)).catch(unlessMissing)) continue;
    const marker = shown.get(skillId);
    if (marker && (marker.workspaceId === input.workspaceId || marker.bundleId === bundleId)) continue;
    throw new Error(`The provider already holds a skill folder with the name of this lesson: ${skillId}`);
  }
  return shown;
}

/** Makes the provider's folder show exactly the skills that the lesson place of this workspace holds. */
export async function showLessons(input: { place: string; directory: string; workspaceId: string }): Promise<void> {
  const held = new Map([...await markedFolders(input.place, PACKAGE_MARKER)].filter(([, marker]) => marker.workspaceId === input.workspaceId));
  const shown = await assertFoldersFree({ ...input, skills: held });
  const add = [...held].filter(([skillId, marker]) => shown.get(skillId)?.bundleId !== marker.bundleId);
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

/** Installs a prepared lesson in its place, shows it to the provider and reports it with a signed receipt. */
export async function installLesson(input: {
  bundle: SkillBundle;
  sourceDirectory: string;
  place: string;
  directory: string;
  policy: OrganizationPolicy;
  config: DeviceConfig;
  organizationAgentId: string;
  workspaceId: string;
  provider: ProviderId;
  organizationApprovalId?: string;
  serverPublicKey: KeyObject;
  devicePrivateKey: KeyObject;
  store?: SecureSecretStore;
  postReceipt: (receipt: InstallReceipt) => Promise<unknown>;
}): Promise<void> {
  const { bundle, place, directory, workspaceId, provider, organizationAgentId, devicePrivateKey } = input;
  const scope = { config: input.config, workspaceId, organizationAgentId, provider, store: input.store, skillSlot: 'lesson' as const };
  const show = () => showLessons({ place, directory, workspaceId });
  // Before the installer, because its receipt would report a taken folder as a failure of the lesson itself.
  await assertFoldersFree({ directory, workspaceId, skills: new Map(bundle.skills.map(skill => [skill.skillId, bundle] as const)) });
  const previous = await loadActiveSkillAuthorizationAnchor({ ...scope, fresh: true });
  let receipt: InstallReceipt;
  let notShown: unknown;
  try {
    receipt = await installSkillBundle({ bundle, sourceDirectory: input.sourceDirectory, nativeSkillDirectory: place,
      policy: input.policy, serverPublicKey: input.serverPublicKey, devicePrivateKey, deviceId: input.config.deviceId,
      organizationAgentId, workspaceId, provider, organizationApprovalId: input.organizationApprovalId,
      providerActivationCheck: async () => {
        try { await show(); }
        catch (error) { notShown = error; }
        return { name: LESSON_PLACE_CHECK, status: notShown ? 'fail' : 'pass', details: null };
      } });
  } catch (error) {
    await show().catch(() => undefined);
    throw error;
  }
  if (receipt.status !== 'active') {
    // The installer has put the earlier lesson back. Nothing is reported, as when it cannot place the files of a package:
    // the next question offers the lesson again.
    await show();
    if (notShown) throw notShown;
    requireActiveSkillInstall(receipt.status);
  }
  const restore = async () => {
    await rollbackUnconfirmedSkillBundle({ nativeSkillDirectory: place, workspaceId, receipt });
    await show();
    if (previous) await saveActiveSkillAuthorizationAnchor({ ...scope, bundleId: previous.bundleId, receiptHash: previous.receiptHash,
      activatedAt: previous.activatedAt, expiresAt: previous.expiresAt });
    else await deleteActiveSkillAuthorizationAnchor(scope);
  };
  const recover = async (error: unknown): Promise<never> => {
    try { await restore(); }
    catch (recoveryError) { throw new AggregateError([error, recoveryError], 'Lesson installation failed and local recovery was incomplete.'); }
    throw error;
  };
  let signed = receipt;
  try {
    signed = await reanchorFirstInstallReceipt({ receipt, endpointPreviousBundleId: previous?.bundleId ?? null,
      nativeSkillDirectory: place, workspaceId, devicePrivateKey });
    await saveActiveSkillAuthorizationAnchor({ ...scope, bundleId: signed.bundleId, receiptHash: signed.receiptHash,
      activatedAt: signed.completedAt, expiresAt: bundle.expiresAt ?? null });
  } catch (error) {
    await recover(error);
  }
  try {
    await input.postReceipt(signed);
  } catch (error) {
    if (isDefinitiveAgentFabricRejection(error)) await recover(error);
    throw error;
  }
}
