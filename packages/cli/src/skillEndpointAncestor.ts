import { randomUUID, type KeyObject } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { canonicalize, sha256, signCanonicalObject } from '@dharma-ai-labs/agent-fabric-contracts';
import type { InstallReceipt } from '@dharma-ai-labs/agent-fabric-skill-manager';

// The skill manager names only its own install root's active pointer as a receipt's previous bundle.
// A first install into a root with no pointer, such as a project skill root, therefore signs no
// ancestor, while the server checks the ancestor against the bundle it last accepted for the endpoint.
// This re-signs that active receipt with the endpoint's anchored bundle and replaces the receipt files
// the skill manager wrote. Local restore keeps using the original receipt, so a rejected first install
// still leaves this root with no active bundle.
export async function reanchorFirstInstallReceipt(input: {
  receipt: InstallReceipt;
  endpointPreviousBundleId: string | null;
  nativeSkillDirectory: string;
  workspaceId: string;
  devicePrivateKey: KeyObject;
}): Promise<InstallReceipt> {
  const { receipt, endpointPreviousBundleId } = input;
  if (receipt.status !== 'active' || receipt.previousBundleId !== null || endpointPreviousBundleId === null) return receipt;
  if (!/^[0-9a-f-]{36}$/i.test(endpointPreviousBundleId) || endpointPreviousBundleId === receipt.bundleId) {
    throw new Error('The endpoint previous bundle identifier is invalid.');
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(input.workspaceId) || !/^[0-9a-f-]{36}$/i.test(receipt.bundleId)) {
    throw new Error('Installed receipt scope is invalid.');
  }
  const managed = resolve(input.nativeSkillDirectory, '.dharma-managed', 'workspaces', input.workspaceId);
  const paths = [resolve(managed, 'releases', receipt.bundleId, 'INSTALL_RECEIPT.json'), resolve(managed, 'active', 'INSTALL_RECEIPT.json')];
  for (const path of paths) {
    if (canonicalize(JSON.parse(await readFile(path, 'utf8'))) !== canonicalize(receipt)) {
      throw new Error('The installed receipt changed before its endpoint ancestor was recorded.');
    }
  }
  const { receiptHash: _receiptHash, signature: _signature, ...base } = receipt;
  const anchoredBase = { ...base, previousBundleId: endpointPreviousBundleId };
  const receiptHash = sha256(canonicalize(anchoredBase));
  const anchored: InstallReceipt = { ...anchoredBase, receiptHash,
    signature: signCanonicalObject({ ...anchoredBase, receiptHash }, input.devicePrivateKey) };
  for (const path of paths) {
    const temporary = `${path}.${randomUUID()}.tmp`;
    try {
      await writeFile(temporary, `${JSON.stringify(anchored)}\n`, { mode: 0o600, flag: 'wx' });
      await rename(temporary, path);
    } finally {
      await rm(temporary, { force: true });
    }
  }
  return anchored;
}
