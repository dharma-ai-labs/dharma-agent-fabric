#!/usr/bin/env node
import { execFile, spawn } from 'node:child_process';
import { createHash, createPrivateKey, createPublicKey, randomUUID } from 'node:crypto';
import { constants as fsConstants, realpathSync } from 'node:fs';
import { access, chmod, cp, link, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rename, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, posix, relative, resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { stableRepositoryLauncherContents as repositoryLauncherContents, verifyRecordedRepositoryLaunchers, verifyRollbackRepositoryLaunchers, resolveRepositoryNpmCli, resolveRepositoryProviderDirectory, providerDirectoriesInPathOrder, protectedSetUpProviderDirectories, recordSetUpProviderDirectories } from './repositoryLaunchers.js';
import {
  canonicalize, createActionDecisionPublicKeyResolver, sha256, validateContract,
  validateTrustedServerSigningKeysetContract, verifyCanonicalObject, verifyInitialServerSigningKeyset,
  type ProviderCapability, type ProviderId, type TrustedServerSigningKeyset,
} from '@dharma-ai-labs/agent-fabric-contracts';
import { buildTrajectoryCapsule, captureContentRecord, containsDisallowedLocalPath, isCaptureContent, policyCaptureContent, redactValue, excludedToolRecords, excludedValueDigests, trajectoryCapsuleHash, trajectorySegmentSessionLink, type RedactionStats, type TrajectoryCapsule } from '@dharma-ai-labs/agent-fabric-evidence-reduction';
import { assertPolicy, loadOrganizationPolicy, verifyServerAuthorizedPolicy, type OrganizationPolicy } from '@dharma-ai-labs/agent-fabric-policy';
import { agyAdapter, claudeAdapter, codexAdapter, hermesAdapter, listProviderSessionFiles, providerAdapters, providerExecutionRecords, providerLaunch, providerProcessEnvironment, sessionWorkspaceQualified, type ProviderSession } from '@dharma-ai-labs/agent-fabric-provider-adapters';
import { assertSessionSegmentUploadAvailable, captureSessionSegments, relaySessionCaptureBlocked, relaySessionCaptureSettings, runRelaySessionCaptureTick, isDefinitiveSecretDisclosureRejection, sessionFailureDetail, sessionIdAllowed, sessionSkillVersionsAtStart, verifiedActiveSkillVersion, allowlistedSessionFiles, type SessionSegmentCaptureReport, type SessionSegmentStore } from './sessionSegmentCapture.js';
import {
  AgentFabricClient, beginEnrollment, loadDeviceIdentity, loadOrCreateDeviceIdentity, normalizeHqUrl, pollEnrollment,
  assertDeviceEnrollmentAnchorAbsent, deleteActiveSkillAuthorizationAnchor, loadActiveSkillAuthorizationAnchor, loadDeviceEnrollmentAnchor, saveActiveSkillAuthorizationAnchor,
  isDefinitiveAgentFabricRejection, recoverDeviceEnrollmentConsistency,
  loadOrganizationApiToken, redeemBootstrapGrant, claimSetupReference, setupClaimSourceRegistration, setupClaimFailureMessage, saveDeviceConfig, saveDeviceEnrollmentAnchor,
  saveOrganizationApiToken, saveDeviceConnectionPreference, type DeviceConfig, type DeviceTelemetryOptions, type SecureSecretStore,
  reclaimStoppedRelayLockMarkers,
} from '@dharma-ai-labs/agent-fabric-relay-client';
import {
  AgentFabricClient as AgentFabricApiClient,
  type AgentFabricManagedEvaluationCampaignInput,
  type AgentFabricManagedEvaluationContract,
  type AgentFabricManagedEvaluationTaskPackage,
} from '@dharma-ai-labs/agent-fabric-sdk';
import { reanchorFirstInstallReceipt } from './skillEndpointAncestor.js';
import { installLesson, lessonPlaceDirectory, settleLesson, showLessons, unconfirmedLessonPath } from './lessonPlace.js';
import { organizationApprovalIdFor } from './skillBundleApproval.js';
import { contentHash, getActiveSkillBundleAuthorization, getExpiredSkillBundleAuthorizationForReplacement, getLegacySkillBundleIdForUpgrade, installSkillBundle, readVerifiedRepositoryKnowledge, rollbackUnconfirmedSkillBundle, verifySkillBundle, type InstallReceipt, type SkillBundle } from '@dharma-ai-labs/agent-fabric-skill-manager';
import {
  assertContainedTaskAdmission,
  ContainedTaskRefusedError,
  containedTaskRunnerCapability,
  executeTask,
  FileActionExecutionJournal,
  FileTaskReceiptStore,
  isContainedTaskEnvelope,
  providerInstructionsForTask,
  REGISTERED_COMMANDS_REFUSED,
  detectRegisteredCommandSandbox,
  registeredCommandAdmission,
  registeredCommandSandboxLogLine,
  snapshotRegisteredCommandPolicy,
  taskNamesRegisteredCommands,
  type RegisteredCommandSandbox,
  type TaskEnvelope,
  type TaskReceipt,
} from '@dharma-ai-labs/agent-fabric-task-runner';
import { CLI_USAGE } from './usage.js';
import { renameDemoStateFile, type DemoStateRenameDependencies } from './demoStateRename.js';
import {
  assertRelaySandboxStatusOptions,
  formatRelaySandboxStatus,
  readRelaySandboxStatus,
  relaySandboxStatusExitCode,
} from './relaySandboxStatus.js';
import { claudeSignInPreflight } from './claudeSignInPreflight.js';
import {runDeviceSigningMaintenanceController} from './deviceSigningMaintenanceController.js';
import {withLegacySigningMaintenanceBoundary,type LegacySigningMaintenanceBoundary} from './legacySigningMaintenanceBoundary.js';
import { superviseRelay } from './relaySupervisor.js';
import { watchOwnedChild } from './ownedChildLifecycle.js';
import { hostRelay, RELAY_HOSTED_RESTART_EXIT, RELAY_UPDATE_READY_EXIT } from './relayHost.js';
import { checkForCliUpdate, installCliUpdate, prepareCliRelease, runCliUpdateChecks, type CliUpdateRecord } from './cliAutoUpdate.js';
import { currentRelayChildFailure, relayChildExitReceipt, relayStartFailureReceipt } from './relayChildFailure.js';
import { currentRepositoryRelayFailure, repositoryRelayObservationReady, runRegisteredRepositoryRelays,
  selectRepositoryRelayRegistrations, serializeRelayWork, waitForRelayRefresh,
  repositoryRelayFailureReceipt, repositoryRelayTimestampMs, retrySigningControlBusy, withRepositoryRelayStage,
  appendRepositoryRelayFailureHistory, currentRepositoryRelayFailureHistory, recentRepositoryRelayFailure,
  isolateRelayEvidenceStage, REPOSITORY_RELAY_FAILURE_CODES, repositoryRelayFailureRemedy, relayCredentialEpoch, wakeRepositoryRelays,
  type RepositoryRelayFailureHistory, type RepositoryRelayObservation } from './repositoryRelaySupervisor.js';
import { relayOpenFailureRemedy, relayOpenFailureRemedyForHost, setupRelayIdentityStoreCause, setupRelayIdentityStoreFixForHost } from './relayOpenFailure.js';
import { assertRelayStartupOwnership,assertRelayAutostartPaused, disableRelayAutostart, discardUnfinishedRelayStartup, enableRelayAutostart, inspectOwnedRelayAutostart, recordRelayAutostartVersion, relayAutostartStatus, relayAutostartTelemetry, relayStartupCommand, relayUpgradeSetupFix, startRelayAutostart, startupPreflightCodes, startupPreflightFailure, stopRelayAutostart, systemdUserBusSecureStoreUnavailable, systemdUserManagerUnavailable, type RelayAutostartState } from './relayAutostart.js';
import { runOwnedContainerEntrypoint, inspectOwnedContainerStartup, readContainerProcessIdentity } from './containerRelayLifecycle.js';
import { readCurrentWorkspaceAuthorization } from './workspaceAuthorizationRead.js';
import { readWorkspaceRegistry } from './workspaceRegistry.js';
import { appendRecoveredWorkspace, applyRegistryRecoveryFile, inspectRegistryRecoveryFile,
  resolveRegistryRecoveryProjection } from './workspaceRegistryRecovery.js';
import { relayRuntimeObservationReady, upgradeRelayRuntime } from './relayRuntimeUpgrade.js';
import {reconcileStoppedNamedSessionLock} from './namedSessionStoppedLock.js';
import {upgradeRelayForSigningMaintenance} from './relaySigningMaintenanceUpgrade.js';
import {activateMaintenanceRestart, maintainNamedSession, recoverStoppedNamedSession} from './namedSessionMaintenance.js';
import {assertNamedSessionStartupRegistration} from './namedSessionAdmission.js';
import { recoverableContainerJournal } from './containerRelayRecovery.js';
import { assertStudyExactPoll, studyTaskIdFromFlags } from './studyExactTaskSelector.js';
import { initializeRepositoryKnowledge, readRepositoryKnowledgeSource } from './repositoryKnowledge.js';
import { inventoryRepositoryPackage, readRepositoryPackageSnapshot, readRepositorySourceBaselineSnapshot, serializeRepositoryPackageSnapshot, writeRepositoryPackageSnapshot } from './repositoryPackage.js';
import { validateRepositorySourceAuthorization, type RepositorySourceAuthorization } from './repositorySourceAuthorization.js';
import { createNamedPeerContentAuthorization } from './namedPeerContentAuthorization.js';
import { advanceRepositorySourceBaseline, BlockedRepositorySourceRetry, fetchRepositorySourceAuthorization, recoverPublishedLocalSourceBaseline, repositorySourceComparisonBaseline, repositorySourcePollInvalidatesWatcher, RepositorySourceWatcher,
  repositorySourceScanFailure, scanRepositorySourceChanges, seedRepositorySourceWatcher } from './repositorySourceSync.js';
import { captureRepositoryInstallerInput, prepareRepositoryInstallerWorkspace, writeRepositoryInstallerFile,
  type RepositoryInstallerInput } from './repositoryInstallerFiles.js';
import { installRepositoryJoinConnection } from './repositoryJoinConnection.js';
import { recoverLegacyRepositoryInstaller, selectLegacyInstallerRecoveryWorkspace } from './legacyInstallerRecovery.js';
import { onboardingResumeCommand, selectDeviceWorkspace, workspaceIdForDevice } from './onboardingWorkspace.js';
import { bootstrapGrantMode, readPrivateBootstrapGrant } from './privateGrantInput.js';
import {assertConnectionScope, assertInstallationContinuity, assertUnenrolledHome, assertReauthenticationSigningTrust, automaticBootstrapResume,
  connectionPreference, readExistingDeviceConfig, resumeDeviceConnection} from './deviceConnection.js';
import {isIsolatedDeviceSession, runInIsolatedDeviceSession} from './connectionSessionScope.js';
import {admitSignedRequests, withClientSigningControl} from './signedRequestAdmission.js';
import { resolveBootstrapRepositoryWorkspace } from './bootstrapRepositorySelection.js';
import { receiveRepositoryPackageDelivery } from './repositoryPackageDelivery.js';
import { activeBundleOperationFor, nextSkillActivationResult, readRelaySkillActivationState, relaySkillActivationPath, repositoryReadinessPendingCode,
  requireActiveSkillInstall, SkillActivationError, skillActivationErrorCode, type SkillActivationResult, type SkillActivationStage } from './skillActivationResult.js';
import { selectInstalledRepositoryKnowledge } from './repositoryInstalledKnowledge.js';
import { collectRepositorySourceRestoration } from './repositorySourceRestoration.js';
import { planRepositorySourceResolution, reconcileRepositorySourceSnapshot } from './repositorySourceReconciliation.js';
import { fetchPublishedRepositorySource } from './repositorySourceInventoryClient.js';
import { activateRepositorySourceResolution, readActiveRepositorySourceResolution,
  readRepositorySourceResolutionPlan, saveRepositorySourceResolutionPlan } from './repositorySourceResolutionStore.js';
import { prepareProvidersIndependently, startSkillPreparationPump } from './skillPreparationPump.js';
import { serializeSkillPreparationRecord } from './skillPreparationRecord.js';
import { skillPreparationScopeRoot, withSkillPreparationTransaction } from './skillPreparationTransaction.js';
import { setupSkillActivationAdvance, withoutActiveSkillUpdate } from './setupSkillActivation.js';
import { publishSkillPreparationCache, takeSkillPreparationCache } from './skillPreparationCache.js';
import { adoptRepositoryCandidate, checkpointRepositoryRestorationCandidate, checkpointRepositoryRestorationFence, checkpointRepositoryRestorationRegistry,
  fenceRepositoryRestorationUpload, readRepositoryRestorationAttempt, pollRepositoryCandidate, recoverRepositoryRestorationCandidate, synchronizeRepositoryCandidate,
  type RepositoryCandidateReceipt } from './repositoryCandidateSync.js';
import { registerRepositoryRoleMetadata, discoverRepositoryRoleMetadata, type RepositoryRoleScope } from './repositoryRoleMetadata.js';
import { askRepositoryRoleQuestion, readRepositoryRoleReply } from './repositoryRoleQuestion.js';
import { deriveRepositoryRole } from './repositoryRoleDerivation.js';
import { withOnboardingStage, type OnboardingStage } from './onboardingStage.js';
import {classifyCodexSetupFailure, reportCodexSetupFailure, type CodexSetupFailureDiagnostic, type CodexSetupFailureObserver} from './codexSetupDiagnostic.js';
import { waitForRepositoryReadiness, type RepositoryReadinessResult } from './repositoryReadinessWait.js';
import { openWithFirstAvailableOpener } from './verificationOpener.js';
import { PROVIDER_UNSAFE_PATH, relayProviderCapability, relayProviderUnsafePath, relayProviderUnsafePathRemedy } from './relayProviderGuard.js';
import { connectDemoDevice, verifyDemoDevice } from './demoEnrollment.js';
import { performDemoPeerAction, withDemoDeviceLock, type DemoPeerAction } from './demoPeer.js';
import { demoRepositoryPackage } from './demoPackage.js';
import { demoDeviceAndPackageStatus } from './demoStatus.js';
import { prepareDemoSigningUpgradeProof, readDemoSigningUpgradeContext } from './demoSigningUpgradeProof.js';
import { submitDemoSigningUpgradeProof } from './demoSigningUpgradeSubmission.js';
import { createDemoDeviceTransport } from './demoDeviceTransport.js';
import { runDemoWatch } from './demoWatch.js';
import { runDemoSupervisor } from './demoSupervisor.js';
import { demoWatchRegistrationKey, listDemoWatchRegistrations, type DemoWatchRegistration } from './demoWatchRegistry.js';
import { createDemoWatchHealthRecorder } from './demoWatchHealth.js';
import { demoWatchStatus, disableDemoWatch, enableDemoWatch, inspectDemoWatchSupervisor,
  type DemoWatchControlDependencies } from './demoWatchControl.js';
import { namedSessionPaths, namedSessionRequest, readNamedSession, readNamedSessionStartFailure, recordNamedSessionStartFailure, saveNamedSession,
  namedSessionWriteRoots, parseNamedSessionWriteAccess, runNamedSessionService, type NamedSessionRegistration } from './namedSessionService.js';
import {NamedSessionTransportFailure, namedSessionReadinessDiagnostic,
  namedSessionReadinessDiagnosticRequested} from './namedSessionTransportDiagnostic.js';
import { queueNamedSessionEvidence } from './namedSessionEvidence.js';
import { fileExcludedValueStore } from './excludedValueStore.js';
import {waitForNamedSessionStartup} from './namedSessionStartup.js';
import {isNamedSessionStartupFailure, observeNamedSessionStartupChild, type NamedSessionStartupFailure} from './namedSessionStartupChild.js';
import {namedSessionStartupPhaseError, type NamedSessionStartupPhase} from './namedSessionStartupDiagnostic.js';
import {verifiedCliProcessArguments} from './cliProcessIdentity.js';
import { retainNamedSessionRepositoryState } from './namedSessionRepositoryState.js';
import { codexTaskExportUpload, syncNamedSessionTaskExports } from './namedSessionTaskExportSync.js';
import type { RepositoryPackageSnapshot } from './repositoryPackage.js';
import { readNamedSessionPackageContent, readNamedSessionRepositoryContext, verifyNamedSessionVisibleSkill } from './namedSessionPackageGate.js';
import { listSessionAttachments, readSessionDirectory, sessionNamesCommand, type SessionMessagingHost } from './sessionNames.js';
import { readSessionMessageStdin, sessionMessageCommand } from './sessionMessageCommands.js';
import { sessionWatchCommand } from './sessionWatch.js';
import { codexQueueWatcherView, writeSessionWatchRecord } from './sessionWatchState.js';
import { codexQueueWatchPlan, relayVerifiedCodexPath, startCodexQueueWatcherProcess, superviseCodexQueueWatchers,
  type CodexQueueWatchPlan } from './codexQueueWatchers.js';
import { claudeHookCommand, readHookStdin } from './claudeSessionHook.js';
import { approvalCommandExitCode, openDeviceApprovalClient, parseApprovalCommand, runApprovalCommand } from './approvalGuardCheck.js';
import { openCodexAppServerTransport } from '@dharma-ai-labs/agent-fabric-provider-adapters/experimental/codex-transport';
import { readCodexPublicContext } from '@dharma-ai-labs/agent-fabric-provider-adapters/experimental/codex-session';
import { createNamedSessionTrust, isNamedSessionOwnerReceipt, isNamedSessionReconnectReceipt, renewNamedSessionLifetime } from './namedSessionTrust.js';
import { startNamedCodexThread } from './namedCodexThread.js';
import {observeNamedCodexSkill, parseNamedCodexSkillObservation} from './namedCodexSkillDiscovery.js';
import { openCodexWithoutUserMcpServers } from './codexUserMcpServers.js';
import { namedCodexEnvironment } from './namedCodexEnvironment.js';
import { namedCodexNodeOutputArguments } from './namedCodexNodeOutput.js';
import { namedCodexFilesystem } from './namedCodexFilesystem.js';
import {createNamedSessionChildOwner, currentNamedSessionChildOwner} from './namedSessionChildOwner.js';
import {assertCodexSetupSessionPostCommitAcknowledged, awaitCodexSetupSession,
  clearCodexSetupSessionPostCommitAcknowledgment, codexSetupSessionPolicyHash, consumeCodexSetupSessions,
  currentAcceptedSetupSessionScope, originalCodexSetupSessionSender,
  withCodexSetupSessionSender} from './codexSetupSessionHandoff.js';
import type {CodexSetupCheckConnection} from './codexSetupCheckConnection.js';
import type {StartupEffect} from './checkedStartupSequence.js';
import {receiveCodexSetupChildStart, runCodexSetupChildStartup, sendCodexSetupChildStart,
  type CodexSetupChildMessage, type CodexSetupChildScope} from './codexSetupChildStartup.js';
import {assertBootstrapHostSource, captureBootstrapHostChild, currentBootstrapHostScope, inspectCodexBootstrapHostPreparation, prepareCodexBootstrapHost, runCodexBootstrapHost, runCodexBootstrapHostScope, type BootstrapHostScope, type CodexBootstrapHostInput} from './bootstrapHostScope.js';
// Trusted runtime composition only; these exports do not enable effectful setup.
import {startCodexSetupNativeHost} from './codexSetupNativeHost.js';
import {openCodexSetupOwnedConnection} from './codexSetupOwnedConnection.js';
import {captureCodexSetupUserPrompt, captureCodexSetupPromptBinding, type CodexSetupPromptBinding} from './codexSetupUserPrompt.js';
import {requestCodexSetupHostPreparation} from './codexSetupPortalPreparation.js';
import {preflightCodexSetupSecureStore} from './codexSetupSecureStore.js';
import {codexSetupSandboxFix} from './codexSetupSandbox.js';
import {readCodexSetupPublicStdin} from './codexSetupPublicStdin.js';
import {reserveCodexSetupLaunch} from './codexSetupLaunchReservation.js';
export {startCodexSetupNativeHost} from './codexSetupNativeHost.js';
export {attachCodexSigningRecoveryNativeHost,type CodexSigningRecoveryNativeInput} from './codexSigningRecoveryNativeHost.js';
export {openCodexSigningRecoveryOwner,type CodexBoundSigningRecoveryInput} from './codexBoundSession.js';
export {openCodexSetupVaultJournal} from './codexSetupVaultJournal.js';
import {createCodexSetupReadinessOwner} from './codexSetupReadiness.js';
export {createCodexSetupReadinessOwner} from './codexSetupReadiness.js';
import {assertCodexSetupExecutionLease, type CodexSetupExecutionLease, type CodexSetupIntent} from './codexSetupAdmission.js';
import {parseLocalCodexSetupReadiness, type LocalCodexSetupReadiness} from '@dharma-ai-labs/agent-fabric-local-vault/setup-readiness';
import type {LocalVault, LocalCodexSetupSessionRequest, ScopedLocalVault} from '@dharma-ai-labs/agent-fabric-local-vault';
import {writeBootstrapHostJson, writeBootstrapHostText} from './bootstrapHostFiles.js';

export { openCooperativeInboxSession, type CooperativeSessionContext } from './cooperativeInboxSession.js';
export type {CodexBootstrapHostInput} from './bootstrapHostScope.js';
import {inspectNamedCodexRecoveryToolDeclaration} from './codexSigningRecoveryTool.js';
import {captureCredentialEnvironment, credentialVariable, relayChildEnvironment} from './credentialEnvironment.js';
import {smokeCommandPolicy} from './smokeCommandEnvironment.js';

const VERSION = '0.2.271';
const USAGE = CLI_USAGE;
const execFileAsync = promisify(execFile);
const LOCAL_PROVIDER_IDS = ['codex', 'claude', 'agy', 'hermes'] as const;
type Output = unknown;

const AGENT_FABRIC_ONBOARDING_URL = new URL('../AGENT_FABRIC_ONBOARDING.md', import.meta.url);

export async function loadAgentFabricOnboardingContract() {
  const markdown = await readFile(AGENT_FABRIC_ONBOARDING_URL, 'utf8');
  const normalized = markdown.replace(/\r\n/g, '\n').trimEnd();
  return {
    markdown: normalized,
    sha256: createHash('sha256').update(normalized).digest('hex'),
  };
}

function isLocalProviderId(value: string): value is ProviderId {
  return (LOCAL_PROVIDER_IDS as readonly string[]).includes(value);
}

interface WorkspaceRecord {
  workspaceId: string;
  organizationId: string;
  name: string;
  path: string;
  routeHash: string;
  repositoryRemoteHash: string | null;
  repositoryIdentityVersion?: 'normalized-v1' | 'legacy-v0';
  repositoryAgentId?: string | null;
  repositoryBindingId?: string | null;
  endpointId?: string | null;
  repositoryPackage?: {
    state: 'absent' | 'accepted' | 'processing' | 'published' | 'blocked';
    candidateId: string | null;
    operationId: string | null;
    snapshotHash: string | null;
    sourceManifestHash: string | null;
    releaseId: string | null;
    generation: number;
    consolidationMode: 'initial_repository' | 'repository_update' | null;
    sourcePolicyGenerationId?: string | null;
    localBaselineSnapshotHash?: string | null;
    publishedLocalSnapshotHash?: string | null;
    pendingLocalSnapshotHash?: string | null;
    pendingLocalOperationId?: string | null;
    candidateRefusal?: { candidateId: string; errorCode: string };
  };
  repositoryRole?: { revision: number; profileHash: string } | null;
  repositoryAgentKey?: string | null;
  controlBranch?: string | null;
  defaultBranch: string | null;
  status: 'active';
  accessMode?: 'source' | 'knowledge_only';
}

export function parseCliOptions(args: string[]): {
  positional: string[];
  flags: Map<string, string | boolean>;
  repeated: Map<string, Array<string | boolean>>;
} {
  const positional: string[] = [];
  const flags = new Map<string, string | boolean>();
  const repeated = new Map<string, Array<string | boolean>>();
  for (let index = 0; index < args.length; index += 1) {
    const value = args[index]!;
    if (!value.startsWith('--')) { positional.push(value); continue; }
    const rawOption = value.slice(2);
    const separator = rawOption.indexOf('=');
    const rawKey = separator < 0 ? rawOption : rawOption.slice(0, separator);
    const inline = separator < 0 ? undefined : rawOption.slice(separator + 1);
    if (inline !== undefined) {
      flags.set(rawKey!, inline);
      repeated.set(rawKey!, [...(repeated.get(rawKey!) || []), inline]);
      continue;
    }
    const next = args[index + 1];
    const parsed = next && !next.startsWith('--') ? next : true;
    flags.set(rawKey!, parsed);
    repeated.set(rawKey!, [...(repeated.get(rawKey!) || []), parsed]);
    if (parsed !== true) index += 1;
  }
  return { positional, flags, repeated };
}

function required(flags: Map<string, string | boolean>, name: string): string {
  const value = flags.get(name);
  if (typeof value !== 'string' || value.length === 0) throw new Error(`Missing required option --${name}.`);
  return value;
}

export function portalUrl(flags: Map<string, string | boolean>, fallback = 'https://www.dharma-ai.io'): string {
  return String(flags.get('portal-url') || flags.get('hq-url') || fallback);
}

function print(value: Output): void {
  process.stdout.write(formatCommandOutput(value));
}

export function formatCommandOutput(value:unknown):string{
  if(value==='')return '';
  if(typeof value==='string')return value+'\n';
  const streaming=value&&typeof value==='object'&&!Array.isArray(value)
    &&(value as Record<string,unknown>).schema==='dharma.device-signing-maintenance-controller-progress/v1';
  return JSON.stringify(value,null,streaming?undefined:2)+'\n';
}

export function commandExitCode(argv: string[], value: Output): number {
  const { positional, flags } = parseCliOptions(argv);
  // An approval answer: 0 only for a verified allowed check or a verified spend, 1 for every refusal.
  if (positional[0] === 'approvals' && !flags.has('help') && !flags.has('version')) return approvalCommandExitCode(value);
  // A refused command sandbox is an answer, not an error: exit 1 with the typed reason printed.
  if (positional[0] === 'relay' && positional[1] === 'sandbox' && positional[2] === 'status') return relaySandboxStatusExitCode(value);
  if(positional[0]==='relay'&&positional[1]==='upgrade'
    &&(flags.has('stage-signing-maintenance')||flags.has('finish-signing-maintenance'))){
    if(!value||typeof value!=='object'||Array.isArray(value))return 2;
    const receipt=value as Record<string,unknown>;
    if(receipt.schema!=='dharma.local-signing-maintenance-upgrade/v1'||receipt.ready!==false
      ||receipt.nativeContinuationAuthorized!==false)return 2;
    return flags.get('apply')!==true?receipt.state==='planned'?0:2
      :flags.has('finish-signing-maintenance')?receipt.state==='completed'&&receipt.upgradeComplete===true?0:2
        :receipt.state==='staged'&&receipt.upgradeComplete===false?0:2;
  }
  if (positional[0] === 'relay' && (positional[1] === 'start' || positional[1] === 'supervise')) {
    const receipt = value as { updateReady?: unknown; exitCode?: unknown } | null;
    return receipt?.updateReady === true ? RELAY_UPDATE_READY_EXIT : typeof receipt?.exitCode === 'number' ? receipt.exitCode : 0;
  }
  if (positional[0] === 'relay' && positional[1] === 'upgrade' && !flags.has('help')) {
    const receipt = value as { ok?: unknown; state?: unknown } | null;
    return receipt?.ok === true || (flags.has('rollback') && receipt?.state === 'rolled_back') ? 0 : 1;
  }
  if(positional[0]==='signing-recovery'){
    if(!value||typeof value!=='object'||Array.isArray(value))return 2;
    const receipt=value as Record<string,unknown>,progress=receipt.progress as Record<string,unknown>|undefined;
    return receipt.schema==='dharma.device-signing-maintenance-controller-progress/v1'&&receipt.ok===true
      &&receipt.nativeContinuationAuthorized===false&&receipt.ready===false
      &&(flags.get('apply')===true?progress?.state==='trust_installed'&&progress.clientTrustInstalled===true:receipt.planned===true)?0:2;
  }
  if (positional[0] === 'sessions' && positional[1] === 'readiness' && flags.get('diagnostic') === true) {
    const diagnosticResult = value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string,unknown> : null;
    return diagnosticResult?.ok === true && diagnosticResult.schema === 'dharma.named-session-readiness/v1' ? 0 : 2;
  }
  const setupIngress = positional[0] === 'setup' && positional[1] === 'codex';
  if ((!setupIngress && positional[0] !== 'bootstrap') || flags.has('help') || flags.has('version')) return 0;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return 1;
  const receipt = value as Record<string, unknown>;
  if (receipt.ok !== true) return 1;
  if (setupIngress) return flags.has('dry-run') && receipt.stage === 'setup_host_plan' && receipt.effects === false
    ? 0 : receipt.stage === 'complete' && receipt.sharedRepositoryReady === true ? 0 : 1;
  if (flags.has('setup-reference') && flags.has('dry-run') && receipt.stage === 'plan' && receipt.effects === false) return 0;
  return flags.has('complete') && (receipt.stage !== 'complete' || receipt.sharedRepositoryReady !== true) ? 1 : 0;
}

async function loadVaultModule() {
  const original = process.emitWarning;
  process.emitWarning = ((warning: string | Error, ...args: unknown[]) => {
    const warningName = warning instanceof Error ? warning.name : args.find((value) => value === 'ExperimentalWarning');
    if (warningName === 'ExperimentalWarning') return;
    return (original as (...values: unknown[]) => void).call(process, warning, ...args);
  }) as typeof process.emitWarning;
  try {
    return await import('@dharma-ai-labs/agent-fabric-local-vault');
  } finally {
    process.emitWarning = original;
  }
}

async function openBootstrapVault(options: {root: string; rawLocalDays?: number}): Promise<
  import('@dharma-ai-labs/agent-fabric-local-vault').LocalVault
  | import('@dharma-ai-labs/agent-fabric-local-vault').ScopedLocalVault> {
  const scope = currentBootstrapHostScope(), snapshot = {root: options.root, rawLocalDays: options.rawLocalDays};
  let key: Buffer | undefined;
  let vault: import('@dharma-ai-labs/agent-fabric-local-vault').LocalVault
    | import('@dharma-ai-labs/agent-fabric-local-vault').ScopedLocalVault | undefined;
  try {
    await scope?.assert();
    const {LocalVault, loadExplicitTestKey, loadOrCreateVaultMasterKey} = scope
      ? await scope.step(() => loadVaultModule()) : await loadVaultModule();
    // The explicit key pair is read from memory: start-up capture removed it from process.env.
    key = !scope && credentialVariable('DHARMA_ALLOW_ENV_KEY') === '1'
      ? loadExplicitTestKey({DHARMA_ALLOW_ENV_KEY: '1', DHARMA_VAULT_KEY: credentialVariable('DHARMA_VAULT_KEY')})
      : await loadOrCreateVaultMasterKey(undefined, scope);
    await scope?.assert();
    vault = scope ? await LocalVault.open({...snapshot, masterKey: key}, scope)
      : await LocalVault.open({...snapshot, masterKey: key});
    await scope?.assert();
    return vault;
  } catch (error) {
    if (vault) {
      try {await vault.close();} catch {throw new Error('vault_cleanup_unconfirmed');}
    }
    throw error;
  } finally {key?.fill(0);}
}

export function isDirectExecution(argvPath: string | undefined, moduleUrl: string): boolean {
  if (!argvPath) return false;
  try {
    return realpathSync(argvPath) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return false;
  }
}

function dharmaHome(): string { return resolve(process.env.DHARMA_HOME || resolve(homedir(), '.dharma')); }
function configPath() { return resolve(dharmaHome(), 'device.json'); }
function installationIdentityPath() { return resolve(dharmaHome(), 'installation.json'); }
function pendingEnrollmentPath() { return resolve(dharmaHome(), 'pending-enrollment.json'); }
function protocolStatePath() { return resolve(dharmaHome(), 'relay', 'protocol-state.json'); }
function workspaceRegistryPath() { return resolve(dharmaHome(), 'registry', 'workspaces.json'); }
function evidenceUploadLedgerPath() { return resolve(dharmaHome(), 'relay', 'evidence-upload-ledger.json'); }
function evidenceRequestReceiptPath(requestId: string) { return resolve(dharmaHome(), 'relay', 'evidence-requests', `${requestId}.json`); }

export async function loadOrCreateInstallationId(path = installationIdentityPath()): Promise<string> {
  const scope = currentBootstrapHostScope();
  const step = <T>(operation: () => Promise<T>): Promise<T> => scope ? scope.step(operation) : operation();
  const readExisting = async (): Promise<string> => {
    const value = JSON.parse(await step(() => readFile(path, 'utf8'))) as Record<string, unknown>;
    if (value.schema !== 'dharma.installation-identity/v1'
      || typeof value.installationId !== 'string'
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.installationId)) {
      throw new Error('Installation identity is invalid. Preserve the file and re-enroll this installation.');
    }
    await scope?.assert();
    return value.installationId;
  };
  try {
    try {
      return await readExisting();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    await step(() => mkdir(dirname(path), { recursive: true, mode: 0o700 }));
    const installationId = randomUUID();
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      // Capture ownership before the post-acquisition fence can refuse continuation.
      await step(async () => {handle = await open(path, 'wx', 0o600);});
      await step(() => handle!.writeFile(`${JSON.stringify({
        schema: 'dharma.installation-identity/v1',
        installationId,
        createdAt: new Date().toISOString(),
      }, null, 2)}\n`));
      await step(() => handle!.sync());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      return await readExisting();
    } finally {
      await handle?.close();
    }
    await scope?.assert();
    return installationId;
  } catch (error) {
    if (!scope) throw error;
    await scope.assert();
    throw new Error('codex_setup_host_installation_failed');
  }
}

type EvidenceUploadLedger = {
  schema: 'dharma.evidence-upload-ledger/v2';
  day: string;
  totalBytes: number;
  capsuleHashes: string[];
  capsuleBytes: Record<string, number>;
};

function newEvidenceUploadLedger(day: string): EvidenceUploadLedger {
  return { schema: 'dharma.evidence-upload-ledger/v2', day, totalBytes: 0, capsuleHashes: [], capsuleBytes: {} };
}

function assertEvidenceLedger(ledger: EvidenceUploadLedger, day: string) {
  if (ledger.schema !== 'dharma.evidence-upload-ledger/v2' || ledger.day !== day
    || !Number.isSafeInteger(ledger.totalBytes) || ledger.totalBytes < 0
    || !Array.isArray(ledger.capsuleHashes) || new Set(ledger.capsuleHashes).size !== ledger.capsuleHashes.length
    || ledger.capsuleHashes.some((hash) => !/^sha256:[a-f0-9]{64}$/.test(hash))
    || !ledger.capsuleBytes || typeof ledger.capsuleBytes !== 'object'
    || ledger.capsuleHashes.some((hash) => !Number.isSafeInteger(ledger.capsuleBytes[hash]) || ledger.capsuleBytes[hash]! < 0)
    || Object.keys(ledger.capsuleBytes).some((hash) => !ledger.capsuleHashes.includes(hash))
    || ledger.capsuleHashes.reduce((sum, hash) => sum + ledger.capsuleBytes[hash]!, 0) !== ledger.totalBytes) {
    throw new Error('Evidence upload ledger is invalid.');
  }
}

function evidenceLedgerForPolicyActivation(value: unknown, day: string): EvidenceUploadLedger {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Evidence upload ledger is invalid.');
  }
  const ledger = value as Partial<EvidenceUploadLedger>;
  if (typeof ledger.day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(ledger.day)) {
    throw new Error('Evidence upload ledger is invalid.');
  }
  if (ledger.day !== day) {
    if (ledger.day > day) throw new Error('Evidence upload ledger is invalid.');
    return newEvidenceUploadLedger(day);
  }
  if (ledger.schema === 'dharma.evidence-upload-ledger/v2') {
    assertEvidenceLedger(ledger as EvidenceUploadLedger, day);
    return ledger as EvidenceUploadLedger;
  }
  const legacyEmpty = ledger.schema === undefined
    && ledger.totalBytes === 0
    && Array.isArray(ledger.capsuleHashes)
    && ledger.capsuleHashes.length === 0
    && (ledger.capsuleBytes === undefined
      || (typeof ledger.capsuleBytes === 'object' && Object.keys(ledger.capsuleBytes).length === 0));
  if (!legacyEmpty) throw new Error('Evidence upload ledger is invalid.');
  return newEvidenceUploadLedger(day);
}

export async function pathExistsOrThrow(
  path: string,
  check: (path: string) => Promise<unknown> = access,
) {
  try {
    await check(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export async function canonicalFilesystemPath(path: string) {
  return realpath(path);
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

async function pathExists(path: string) {
  try { await access(path); return true; } catch { return false; }
}

async function readSessionAllowlist(flags: Map<string, string | boolean>): Promise<string[] | null> {
  const path = flags.get('session-ids-file');
  if (typeof path !== 'string') return null;
  const values = JSON.parse(await readFile(resolve(path), 'utf8')) as unknown;
  if (!Array.isArray(values) || values.length === 0 || values.length > 1_000
    || values.some((value) => typeof value !== 'string' || value.length > 160)) {
    throw new Error('Session ID allowlist must be a non-empty JSON string array with at most 1,000 entries.');
  }
  return [...new Set(values as string[])];
}

function boundedInteger(value: string | boolean | undefined, fallback: number, minimum: number, maximum: number, name: string) {
  const parsed = value === undefined ? fallback : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum || parsed > maximum) {
    throw new Error(`${name} must be an integer between ${minimum} and ${maximum}.`);
  }
  return parsed;
}

export function rawLocalRetentionDays(policy: Pick<OrganizationPolicy, 'retention'>): number {
  const value = policy.retention.rawLocalDays ?? 30;
  if (!Number.isSafeInteger(value) || Number(value) < 1 || Number(value) > 3_650) {
    throw new Error('Organization rawLocalDays retention must be an integer between 1 and 3650.');
  }
  return Number(value);
}

// Earlier CLIs (through 0.2.212) could queue a Claude capsule whose start came from
// the file birthtime and whose end came from an earlier record. The server always
// rejects such a capsule, so it must be retired instead of re-sent on every resume.
function capsuleTimeRangeInverted(capsule: Record<string, unknown>): boolean {
  const range = capsule.timeRange && typeof capsule.timeRange === 'object'
    ? capsule.timeRange as Record<string, unknown>
    : {};
  const start = typeof range.start === 'string' ? Date.parse(range.start) : Number.NaN;
  const end = typeof range.end === 'string' ? Date.parse(range.end) : Number.NaN;
  return Number.isFinite(start) && Number.isFinite(end) && end < start;
}

export async function syncPendingRetentionCapsules(
  vault: {
    listPendingCapsuleSyncs<T>(limit?: number, offset?: number): Promise<Array<{ trajectoryId: string; revision: number; capsule: T }>>;
    markCapsuleSynced(trajectoryId: string, revision: number): void | Promise<void>;
    discardPendingCapsuleSync(trajectoryId: string, revision: number, reason?: string): void | Promise<void>;
  },
  fabric: AgentFabricClient,
  policy: OrganizationPolicy,
  workspaceId: string,
  // Only segment capture passes this, with HQ's answer from its own refresh.
  options: { sessionSegmentUpload?: 'available' } = {},
): Promise<number> {
  // The caller must obtain this policy from an authoritative control-plane
  // refresh. An expired policy pauses the queue instead of mutating it.
  assertPolicy(policy);
  let synced = 0;
  let offset = 0;
  let warnedPreviousDevice = false;
  for (;;) {
    const pending = await vault.listPendingCapsuleSyncs<Record<string, unknown>>(1_000, offset);
    if (pending.length === 0) return synced;
    let matched = 0;
    for (const item of pending) {
      if (String(item.capsule.workspaceId || '') !== workspaceId) continue;
      // A queued session segment waits, unchanged, for a drain that holds the
      // segment upload answer. It is not counted, so the listing still advances.
      if (options.sessionSegmentUpload !== 'available'
        && trajectorySegmentSessionLink(String(item.capsule.sessionId || ''))) continue;
      matched += 1;
      if (item.capsule.trajectoryId !== item.trajectoryId || item.capsule.revision !== item.revision) {
        throw new Error('Pending trajectory capsule identity does not match its vault record.');
      }
      try {
        assertCapsuleIntegrity(item.capsule);
      } catch {
        await vault.discardPendingCapsuleSync(item.trajectoryId, item.revision, 'capsule_integrity_failed');
        continue;
      }
      if (item.capsule.organizationId === fabric.config.organizationId
        && item.capsule.deviceId !== fabric.config.deviceId) {
        await vault.discardPendingCapsuleSync(item.trajectoryId, item.revision, 'device_binding_changed');
        if (!warnedPreviousDevice) {
          process.stderr.write('Queued trajectory capsules from a previous device were preserved locally and excluded from upload. Recapture eligible provider sessions under the current device.\n');
          warnedPreviousDevice = true;
        }
        continue;
      }
      // Policy expiry and signature failure pause the queue. Only a capsule
      // mismatch under a still-current policy is an authoritative discard.
      assertPolicy(policy);
      try {
        assertCapsuleAuthorizedByCurrentPolicy(item.capsule, policy);
      } catch {
        assertPolicy(policy);
        // A successfully refreshed policy is authoritative. Retire only the
        // superseded capsule so it cannot permanently block later valid work.
        await vault.discardPendingCapsuleSync(item.trajectoryId, item.revision, 'authorization_superseded');
        continue;
      }
      const oversized = Buffer.byteLength(canonicalize(item.capsule)) > policy.evidence.maximumCapsuleBytes;
      const containsLocalPath = containsDisallowedLocalPath(item.capsule);
      const timeRangeInverted = capsuleTimeRangeInverted(item.capsule);
      // A revision HQ will not accept is retired only when the accepted head shows it was never stored and
      // nothing newer was: a head that holds it marks it synced, and a conflicting head keeps it and fails.
      const acceptedOrRetirable = async (): Promise<'accepted' | 'retirable'> => {
        const serverHead = acceptedTrajectoryHead(await fabric.getTrajectoryHead({
          trajectoryId: item.trajectoryId, workspaceId,
        }), item.trajectoryId);
        if (serverHead && serverHead.revision === item.revision
          && serverHead.capsuleHash === item.capsule.capsuleHash) return 'accepted';
        if (serverHead ? serverHead.revision !== item.revision - 1
          || serverHead.capsuleHash !== item.capsule.previousRevisionHash
          : item.revision !== 1 || item.capsule.previousRevisionHash !== null) {
          throw new Error('Rejected pending trajectory revision conflicts with the accepted server head.');
        }
        return 'retirable';
      };
      if (oversized || containsLocalPath || timeRangeInverted) {
        if (await acceptedOrRetirable() === 'accepted') {
          await vault.markCapsuleSynced(item.trajectoryId, item.revision);
          synced += 1;
          continue;
        }
        await vault.discardPendingCapsuleSync(item.trajectoryId, item.revision,
          containsLocalPath ? 'local_path_disclosure_superseded'
            : oversized ? 'capsule_size_limit_superseded' : 'time_range_inverted_superseded');
        process.stderr.write(containsLocalPath
          ? 'An unsent trajectory capsule containing a local path was retired from the upload queue. Encrypted raw evidence remains local and eligible sessions can be recaptured under the current policy.\n'
          : oversized
            ? 'An unsent oversized trajectory capsule was retired from the upload queue. Encrypted raw evidence remains local and eligible sessions can be recaptured under the current policy.\n'
            : 'An unsent trajectory capsule whose time range ends before it starts was retired from the upload queue. Encrypted raw evidence remains local and eligible sessions can be recaptured.\n');
        continue;
      }
      try {
        await reserveDailyContentUpload(item.capsule, policy);
        await fabric.syncTrajectory(item.capsule);
      } catch (error) {
        if (isDefinitiveSecretDisclosureRejection(error)) {
          await vault.discardPendingCapsuleSync(item.trajectoryId, item.revision, 'secret_disclosure_forbidden');
          continue;
        }
        // HQ will refuse this exact capsule on every retry, and it is first in the queue, so re-throwing
        // would block every later capsule. Retire it with its server code; the raw evidence stays local.
        const contractCode = definitiveCapsuleContractRejection(error);
        if (!contractCode) throw error;
        if (await acceptedOrRetirable() === 'retirable') {
          await vault.discardPendingCapsuleSync(item.trajectoryId, item.revision, `server_contract_rejected:${contractCode}`);
          process.stderr.write(`An unsent trajectory capsule rejected by HQ (${contractCode}) was retired from the upload queue. Encrypted raw evidence remains local and eligible sessions can be recaptured.\n`);
          continue;
        }
      }
      await vault.markCapsuleSynced(item.trajectoryId, item.revision);
      synced += 1;
    }
    if (matched === 0) {
      if (pending.length < 1_000) return synced;
      offset += pending.length;
    } else {
      offset = 0;
    }
  }
}

async function refreshVerifiedWorkspacePolicyForTransmission(
  policyPath: string,
  workspaceId: string,
  fabric: AgentFabricClient,
) {
  return (await refreshVerifiedWorkspacePolicyWithServerCapabilities(policyPath, workspaceId, fabric)).policy;
}

// Segment upload is HQ's answer in the registration of this same refresh. It is
// never remembered: a rollback of the server change turns it back to unavailable.
async function refreshWorkspacePolicyForSessionSegmentUpload(
  policyPath: string,
  workspaceId: string,
  fabric: AgentFabricClient,
) {
  const { policy, serverCapabilities } = await refreshVerifiedWorkspacePolicyWithServerCapabilities(policyPath, workspaceId, fabric);
  assertSessionSegmentUploadAvailable(serverCapabilities?.sessionSegmentUpload === 'available');
  return policy;
}

async function refreshVerifiedWorkspacePolicyWithServerCapabilities(
  policyPath: string,
  workspaceId: string,
  fabric: AgentFabricClient,
  renewalOf?: NonNullable<OrganizationPolicy['serverAuthorization']>,
) {
  const providers = await providerCapabilitiesForWorkspacePolicy(await connectedProviderScope(workspaceId), workspaceId);
  const telemetry = await relayAutostartReport();
  return withWorkspacePolicySyncOrder(fabric, workspaceId, async () => {
    const item = (await registry()).find((candidate) => candidate.workspaceId === workspaceId);
    if (!item) throw new Error('Content transmission workspace is not registered locally.');
    const canonicalPolicyPath = resolve(item.path, '.dharma', 'approved-policy.json');
    const [providedIdentity, registeredIdentity] = await Promise.all([
      canonicalFilesystemPath(resolve(policyPath)),
      canonicalFilesystemPath(canonicalPolicyPath),
    ]);
    if (providedIdentity !== registeredIdentity) {
      throw new Error('Content transmission requires the canonical registered workspace policy path.');
    }
    const current = await loadOrganizationPolicy(policyPath);
    if (current.organizationId !== item.organizationId) {
      throw new Error('Workspace policy organization does not match registration.');
    }
    const response: Record<string, unknown> = await syncWorkspacePolicyHoldingRefreshLock(
      fabric, item, current.revision, true, providers, telemetry, renewalOf);
    const serverCapabilities = response.serverCapabilities && typeof response.serverCapabilities === 'object'
      ? response.serverCapabilities as { sessionSegmentUpload?: unknown } : null;
    return { policy: await loadVerifiedWorkspacePolicy(policyPath, workspaceId), serverCapabilities };
  });
}

export function assertCapsuleIntegrity(capsule: Record<string, unknown>) {
  const capsuleHash = String(capsule.capsuleHash || '');
  if (!/^sha256:[a-f0-9]{64}$/.test(capsuleHash) || trajectoryCapsuleHash(capsule as unknown as TrajectoryCapsule) !== capsuleHash) {
    throw new Error('Trajectory capsule integrity check failed.');
  }
}

function trajectoryCapsuleSchemaId(capsule: unknown) {
  const schema = capsule && typeof capsule === 'object' && !Array.isArray(capsule)
    ? (capsule as { schema?: unknown }).schema : null;
  if (schema === 'dharma.trajectory-capsule/v1') return 'https://schemas.dharma-ai.io/trajectory-capsule/v1';
  if (schema === 'dharma.trajectory-capsule/v2') return 'https://schemas.dharma-ai.io/trajectory-capsule/v2';
  if (schema === 'dharma.trajectory-capsule/v3') return 'https://schemas.dharma-ai.io/trajectory-capsule/v3';
  throw new Error('Trajectory capsule schema is unsupported.');
}

export function assertCapsuleAuthorizedByCurrentPolicy(capsule: Record<string, unknown>, policy: OrganizationPolicy) {
  assertPolicy(policy);
  const mode = capsule.automaticDisclosureMode;
  const receipt = capsule.redactionReceipt && typeof capsule.redactionReceipt === 'object' && !Array.isArray(capsule.redactionReceipt)
    ? capsule.redactionReceipt as Record<string, unknown> : {};
  if (!['metadata_only', 'local_analysis', 'customer_authorized_content'].includes(String(mode))
    || receipt.disclosureMode !== mode
    || mode !== (policy.evidence.automaticDisclosure?.mode || 'local_analysis')
    || capsule.organizationId !== policy.organizationId
    || (policy.serverAuthorization && capsule.workspaceId !== policy.serverAuthorization.workspaceId)) {
    throw new Error('Trajectory capsule disclosure mode is invalid or inconsistent.');
  }
  const events = Array.isArray(capsule.events) ? capsule.events : [];
  if (mode !== 'customer_authorized_content') {
    const provider = String(capsule.provider || '');
    const capsuleSchema = String(capsule.schema || '');
    const captureProvenance = capsule.captureProvenance && typeof capsule.captureProvenance === 'object'
      && !Array.isArray(capsule.captureProvenance)
      ? capsule.captureProvenance as Record<string, unknown> : {};
    const fixedEventKinds = new Set([
      'user_message', 'agent_message', 'tool_call', 'tool_result', 'command', 'file_read', 'file_write',
      'git', 'validation', 'permission', 'subagent', 'error', 'retry', 'session_state', 'metadata', 'collapsed_output',
    ]);
    const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
    const digest = /^sha256:[a-f0-9]{64}$/;
    const allowedMissingFields = new Set([
      'workspace_on_some_events', 'events_collapsed_for_size', 'native_payload_collapsed_for_size',
      'turn_notifications_only', 'executed_model_unreported', 'applied_skill_unverified',
      'unscoped_notification', 'invalid_notification', 'capture_limit', 'credential_excluded',
      'turn_unconfirmed', 'terminal_unconfirmed', 'conflicting_turn_identity',
    ]);
    const allowedDisclosedClasses = new Set([
      'tenant_identifier', 'device_identifier', 'workspace_identifier', 'pseudonymous_session_identifier',
      'provider_name', 'event_kind', 'event_timestamp', 'event_coverage', 'source_kind', 'record_size',
      'local_evidence_descriptor', 'local_deterministic_analysis',
    ]);
    const allowedExcludedClasses = new Set([
      'encrypted_reasoning', 'execution_configuration', 'instruction_text', 'local_path', 'native_provider_payload',
      'prompt_text', 'rate_limit_metadata', 'response_text', 'token_metadata', 'tool_schema', 'tool_input', 'tool_output',
    ]);
    const allowedRedactionClasses = new Set([
      'automatic_content_omission', 'configured_excluded_path', 'invalid_unicode_nul', 'local_path',
      'private_key', 'github_token', 'openai_key', 'aws_access_key', 'jwt', 'connection_string', 'authorization',
      'google_api_key', 'slack_token', 'generic_secret', 'sensitive_field',
    ]);
    const coverage = capsule.coverage && typeof capsule.coverage === 'object' && !Array.isArray(capsule.coverage)
      ? capsule.coverage as Record<string, unknown> : {};
    const missingFields = Array.isArray(coverage.missingFields) ? coverage.missingFields : null;
    const signedTaskCapture = capsuleSchema === 'dharma.trajectory-capsule/v3'
      && captureProvenance.sourceClass === 'signed_task_execution';
    const signedTaskBundleIds = [...new Set(events.map((event) => (
      event && typeof event === 'object' && !Array.isArray(event)
        ? String((event as Record<string, unknown>).skillBundleId || '') : ''
    )).filter(Boolean))];
    const sessionId = String(capsule.sessionId || '');
    if (!isLocalProviderId(provider)
      // A session segment carries the session pseudonym plus its index.
      || !(digest.test(sessionId) || trajectorySegmentSessionLink(sessionId))
      || (signedTaskCapture
        ? !uuid.test(String(capsule.taskId || ''))
          || !digest.test(String(captureProvenance.taskReceiptHash || ''))
          || !Number.isFinite(Date.parse(String(captureProvenance.collectedAt || '')))
          || signedTaskBundleIds.length !== 1
          || !uuid.test(signedTaskBundleIds[0] || '')
        : capsule.taskId !== null || capsuleSchema === 'dharma.trajectory-capsule/v3')
      || !uuid.test(String(capsule.deviceId || ''))
      || capsule.redactionReceipt === null
      || receipt.policyRevision !== policy.revision
      || capsule.evidenceMode !== policy.evidence.defaultMode
      || !['completed', 'partial'].includes(String(capsule.status || ''))
      || !['observed', 'partial'].includes(String(coverage.state || ''))
      || !Number.isSafeInteger(coverage.admittedSessions) || Number(coverage.admittedSessions) < 0
      || !Number.isSafeInteger(coverage.excludedSessions) || Number(coverage.excludedSessions) < 0
      || !missingFields || missingFields.some((value) => typeof value !== 'string' || !allowedMissingFields.has(value))) {
      throw new Error('Reduced trajectory capsule contains unauthorized identity or policy metadata.');
    }
    const emptyRecord = (value: unknown) => value && typeof value === 'object' && !Array.isArray(value)
      && Object.keys(value as Record<string, unknown>).length === 0;
    if (!emptyRecord(capsule.repoState) || !emptyRecord(capsule.skillState)
      || !Array.isArray(capsule.validationResults) || capsule.validationResults.length !== 0) {
      throw new Error('Reduced trajectory capsule contains unauthorized auxiliary content.');
    }
    const contentIndex = Array.isArray(capsule.contentIndex) ? capsule.contentIndex : [];
    if (contentIndex.some((entry) => !entry || typeof entry !== 'object' || Array.isArray(entry)
      || !digest.test(String((entry as Record<string, unknown>).contentId || ''))
      || (entry as Record<string, unknown>).uploaded !== false
      || (entry as Record<string, unknown>).availableLocally !== true
      || !Number.isSafeInteger((entry as Record<string, unknown>).bytes)
      || Number((entry as Record<string, unknown>).bytes) < 0
      || (entry as Record<string, unknown>).normalizedPath !== null
      || !['raw-provider-session', 'raw-provider-turn'].includes(String((entry as Record<string, unknown>).kind || ''))
      || (entry as Record<string, unknown>).mimeType !== 'application/x-ndjson')) {
      throw new Error('Reduced trajectory capsule contains an unauthorized content descriptor.');
    }
    const localEvidenceAvailable = Array.isArray(capsule.localEvidenceAvailable) ? capsule.localEvidenceAvailable : [];
    if (localEvidenceAvailable.some((entry) => !entry || typeof entry !== 'object' || Array.isArray(entry)
      || !digest.test(String((entry as Record<string, unknown>).contentId || ''))
      || !['raw-provider-session', 'raw-provider-turn'].includes(String((entry as Record<string, unknown>).kind || ''))
      || !Number.isSafeInteger((entry as Record<string, unknown>).bytes)
      || Number((entry as Record<string, unknown>).bytes) < 0)) {
      throw new Error('Reduced trajectory capsule contains an unauthorized local evidence descriptor.');
    }
    for (const event of events) {
      const payload = event && typeof event === 'object' && !Array.isArray(event)
        ? (event as Record<string, unknown>).payload : null;
      if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        throw new Error('Reduced trajectory event payload is invalid.');
      }
      const record = payload as Record<string, unknown>;
      const allowedKeys = new Set(['nativeKind', 'recordBytes', 'contentOmitted']);
      if (Object.keys(record).some((key) => !allowedKeys.has(key)) || record.contentOmitted !== true
        || !/^[A-Za-z0-9_.:-]{1,80}$/.test(String(record.nativeKind || ''))
        || !Number.isSafeInteger(record.recordBytes) || Number(record.recordBytes) < 0) {
        throw new Error('Reduced trajectory capsule contains unauthorized provider content.');
      }
      const eventRecord = event as Record<string, unknown>;
      const allowedEventKeys = new Set([
        'schema', 'eventId', 'organizationId', 'deviceId', 'workspaceId', 'provider', 'sessionId', 'sequence',
        'occurredAt', 'kind', 'coverage', 'contentRefs', 'payload', 'source', 'skillBundleId', 'providerModel',
      ]);
      const source = eventRecord.source && typeof eventRecord.source === 'object' && !Array.isArray(eventRecord.source)
        ? eventRecord.source as Record<string, unknown> : {};
      const eventKind = String(eventRecord.kind || '');
      if (Object.keys(eventRecord).some((key) => !allowedEventKeys.has(key))
        || eventRecord.schema !== 'dharma.agent-event/v1'
        || !uuid.test(String(eventRecord.eventId || ''))
        || eventRecord.organizationId !== capsule.organizationId
        || eventRecord.deviceId !== capsule.deviceId
        || eventRecord.workspaceId !== capsule.workspaceId
        || eventRecord.provider !== provider
        || eventRecord.sessionId !== capsule.sessionId
        || !Number.isSafeInteger(eventRecord.sequence) || Number(eventRecord.sequence) < 0
        || !Number.isFinite(Date.parse(String(eventRecord.occurredAt || '')))
        || !fixedEventKinds.has(eventKind)
        || !['observed', 'partial', 'unavailable', 'excluded', 'redacted', 'out_of_window', 'not_supported'].includes(String(eventRecord.coverage || ''))
        || !Array.isArray(eventRecord.contentRefs) || eventRecord.contentRefs.length !== 0
        || source.nativeEventId !== null || source.localLocatorId !== null || source.sourceKind !== eventKind
        || record.nativeKind !== eventKind
        || eventRecord.skillBundleId !== (signedTaskCapture ? signedTaskBundleIds[0] : null)
        || eventRecord.providerModel !== null) {
        throw new Error('Reduced trajectory capsule contains unauthorized event descriptors.');
      }
    }
    if (receipt.consentReceiptId !== null && receipt.consentReceiptId !== undefined) {
      throw new Error('Reduced trajectory capsule cannot claim a content consent receipt.');
    }
    const localAnalysis = capsule.localAnalysis;
    if (mode === 'metadata_only' && localAnalysis !== null) {
      throw new Error('Metadata-only trajectory capsule cannot contain local analysis.');
    }
    if (mode === 'local_analysis') {
      if (!localAnalysis || typeof localAnalysis !== 'object' || Array.isArray(localAnalysis)) {
        throw new Error('Local-analysis trajectory capsule is missing deterministic analysis.');
      }
      const analysis = localAnalysis as Record<string, unknown>;
      const eventKinds = analysis.eventKinds && typeof analysis.eventKinds === 'object' && !Array.isArray(analysis.eventKinds)
        ? analysis.eventKinds as Record<string, unknown> : null;
      const reasonCodes = Array.isArray(analysis.reasonCodes) ? analysis.reasonCodes : null;
      const allowedReasons = new Set(['runtime_failure_signal', 'tool_call_without_result', 'tool_result_without_call', 'partial_evidence']);
      if (analysis.schema !== 'dharma.local-trajectory-analysis/v1' || analysis.analyzer !== 'deterministic'
        || !eventKinds || Object.entries(eventKinds).some(([key, value]) => !(fixedEventKinds.has(key)
          || (signedTaskCapture && key === 'unknown'))
          || !Number.isSafeInteger(value) || Number(value) < 0)
        || !reasonCodes || reasonCodes.some((value) => typeof value !== 'string' || !allowedReasons.has(value))) {
        throw new Error('Local-analysis trajectory capsule contains invalid free-form analysis data.');
      }
    }
    const validReceiptValues = (key: string, allowed: Set<string>) => Array.isArray(receipt[key])
      && (receipt[key] as unknown[]).every((value) => typeof value === 'string' && allowed.has(value));
    if (!validReceiptValues('disclosedClasses', allowedDisclosedClasses)
      || !validReceiptValues('excludedClasses', allowedExcludedClasses)
      || !validReceiptValues('classes', allowedRedactionClasses)) {
      throw new Error('Reduced trajectory capsule contains invalid redaction receipt classes.');
    }
    return;
  }
  const disclosure = policy.evidence.automaticDisclosure;
  if (disclosure?.mode !== 'customer_authorized_content'
    || receipt.policyRevision !== policy.revision
    || receipt.consentReceiptId !== disclosure.consentReceiptId
    || !policy.serverAuthorization) {
    throw new Error('Queued content capsule is no longer authorized by the current signed policy.');
  }
}

async function acquirePidLock(lockPath: string, timeoutMs: number, timeoutMessage: string): Promise<() => Promise<void>> {
  const scope = currentBootstrapHostScope();
  const step = <T>(operation: () => Promise<T>): Promise<T> => scope ? scope.step(operation) : operation();
  type OwnedPath = {dev: bigint; ino: bigint; directory: boolean};
  const owned = new Map<string, OwnedPath | null>();
  const recordOwned = async (path: string) => {
    if (!scope) return;
    owned.set(path, null);
    // Metadata for cooperative cleanup is captured even if creation withdrew authority.
    const metadata = await lstat(path, {bigint: true});
    if (metadata.isSymbolicLink() || !metadata.isFile() && !metadata.isDirectory()) {
      throw new Error('codex_setup_host_lock_cleanup_unconfirmed');
    }
    owned.set(path, {dev: metadata.dev, ino: metadata.ino, directory: metadata.isDirectory()});
  };
  const cleanupOwned = async (path: string, directory = false) => {
    if (!scope) {
      if (directory) await rm(path, {recursive: true, force: true});
      else await unlink(path).catch(() => undefined);
      return;
    }
    if (!owned.has(path)) return;
    try {
      const expected = owned.get(path);
      if (!expected) throw new Error();
      const metadata = await lstat(path, {bigint: true}).catch(error => {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error;
      });
      if (metadata) {
        if (metadata.isSymbolicLink() || metadata.dev !== expected.dev || metadata.ino !== expected.ino
          || metadata.isDirectory() !== expected.directory || !expected.directory && !metadata.isFile()) throw new Error();
        if (expected.directory) await rm(path, {recursive: true, force: true});
        else await unlink(path);
      }
      owned.delete(path);
    } catch {throw new Error('codex_setup_host_lock_cleanup_unconfirmed');}
  };
  try {
    await step(() => mkdir(dirname(lockPath), { recursive: true, mode: 0o700 }));
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const candidate = `${lockPath}.${process.pid}.${randomUUID()}.candidate`;
      try {
        await step(async () => {
          await writeFile(candidate, `${process.pid}\n`, { mode: 0o600, flag: 'wx' });
          await recordOwned(candidate);
        });
        await step(async () => {
          await link(candidate, lockPath);
          if (scope) owned.set(lockPath, owned.get(candidate)!);
        });
        await step(() => cleanupOwned(candidate));
      let release: Promise<void> | undefined;
      return () => release ??= cleanupOwned(lockPath);
      } catch (error) {
        await cleanupOwned(candidate);
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const recoveryPath = `${lockPath}.recovery`;
        const recoveryCandidate = `${recoveryPath}.${process.pid}.${randomUUID()}.candidate`;
        let windowsRecoveryOwner: number | undefined;
        try {
          await step(async () => {await mkdir(recoveryCandidate); await recordOwned(recoveryCandidate);});
          await step(() => writeFile(resolve(recoveryCandidate, 'owner'), `${process.pid}\n`, { mode: 0o600 }));
          for (;;) {
            try {
              await step(async () => {
                await rename(recoveryCandidate, recoveryPath);
                if (scope) {owned.set(recoveryPath, owned.get(recoveryCandidate)!); owned.delete(recoveryCandidate);}
              });
              break;
            }
            catch (renameError) {
              if (process.platform !== 'win32' || (renameError as NodeJS.ErrnoException).code !== 'EPERM') throw renameError;
              // Windows uses EPERM for an existing destination. Its owner can
              // finish during inspection; retry publication, never ignore denial.
              try {
                const directory = await step(() => lstat(recoveryPath));
                const ownerPath = resolve(recoveryPath, 'owner');
                const ownerFile = await step(() => lstat(ownerPath));
                const ownerText = (await step(() => readFile(ownerPath, 'utf8'))).trim();
                const owner = Number(ownerText);
                if (!directory.isDirectory() || directory.isSymbolicLink()
                  || !ownerFile.isFile() || ownerFile.isSymbolicLink()
                  || !/^[1-9][0-9]*$/.test(ownerText) || !Number.isSafeInteger(owner)) throw renameError;
                windowsRecoveryOwner = owner;
              } catch (inspectionError) {
                let disappeared = (inspectionError as NodeJS.ErrnoException).code === 'ENOENT';
                // Invalid owner metadata rethrows renameError and remains an immediate denial.
                if (!disappeared && inspectionError !== renameError
                  && (inspectionError as NodeJS.ErrnoException).code === 'EPERM') {
                  // Windows can deny owner reads while its directory is being
                  // deleted. Observe only; never republish until absence is verified.
                  while (Date.now() < deadline) {
                    try { await step(() => lstat(recoveryPath)); }
                    catch (readbackError) {
                      if ((readbackError as NodeJS.ErrnoException).code !== 'ENOENT') throw renameError;
                      disappeared = true; break;
                    }
                    await step(() => new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 25)));
                  }
                }
                if (disappeared && Date.now() < deadline) {
                  await step(() => new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 25)));
                  continue;
                }
                throw renameError;
              }
              throw renameError;
            }
          }
          try {
            let ownerPid = 0;
            try { ownerPid = Number((await step(() => readFile(lockPath, 'utf8'))).trim()); }
            catch (readError) {
              if ((readError as NodeJS.ErrnoException).code === 'ENOENT') continue;
            }
            let ownerAlive = Number.isSafeInteger(ownerPid) && ownerPid > 0;
            if (ownerAlive) {
              try { await step(async () => {process.kill(ownerPid, 0);}); }
              catch (killError) { ownerAlive = (killError as NodeJS.ErrnoException).code === 'EPERM'; }
            }
            if (!ownerAlive) {
              const quarantine = `${lockPath}.dead.${randomUUID()}`;
              try {
                await step(() => rename(lockPath, quarantine));
                await step(() => unlink(quarantine));
                continue;
              } catch (renameError) {
                if ((renameError as NodeJS.ErrnoException).code !== 'ENOENT') throw renameError;
              }
            }
          } finally {
            await cleanupOwned(recoveryPath, true);
          }
        } catch (recoveryError) {
          await cleanupOwned(recoveryCandidate, true);
          const recoveryCode = (recoveryError as NodeJS.ErrnoException).code || '';
          let recoveryOwner = 0;
          if (process.platform === 'win32' && recoveryCode === 'EPERM') {
            if (windowsRecoveryOwner === undefined) throw recoveryError;
            recoveryOwner = windowsRecoveryOwner;
          } else {
            if (!['EEXIST', 'ENOTEMPTY'].includes(recoveryCode)) throw recoveryError;
            try { recoveryOwner = Number((await step(() => readFile(resolve(recoveryPath, 'owner'), 'utf8'))).trim()); } catch {}
          }
          let recoveryOwnerAlive = Number.isSafeInteger(recoveryOwner) && recoveryOwner > 0;
          if (recoveryOwnerAlive) {
            try { await step(async () => {process.kill(recoveryOwner, 0);}); }
            catch (killError) { recoveryOwnerAlive = (killError as NodeJS.ErrnoException).code === 'EPERM'; }
          }
          if (!recoveryOwnerAlive) {
            const quarantine = `${recoveryPath}.dead.${randomUUID()}`;
            try {
              await step(() => rename(recoveryPath, quarantine));
              await step(() => rm(quarantine, { recursive: true, force: true }));
            }
            catch (renameError) { if ((renameError as NodeJS.ErrnoException).code !== 'ENOENT') throw renameError; }
          }
        }
        if (Date.now() >= deadline) throw new Error(scope ? 'codex_setup_host_lock_timeout' : timeoutMessage);
        await step(() => new Promise<void>((resolvePromise) => setTimeout(resolvePromise, 25)));
      }
    }
  } catch (error) {
    let cleanupFailed = false;
    for (const path of owned.keys()) try {await cleanupOwned(path);} catch {cleanupFailed = true;}
    if (cleanupFailed) throw new Error('codex_setup_host_lock_cleanup_unconfirmed');
    if (!scope) throw error;
    await scope.assert();
    if (error instanceof Error && error.message === 'codex_setup_host_lock_timeout') throw error;
    throw new Error('codex_setup_host_lock_failed');
  }
}

async function withEvidenceLedgerLock<T>(operation: () => Promise<T>): Promise<T> {
  const scope = currentBootstrapHostScope();
  const step = <R>(effect: () => Promise<R>): Promise<R> => scope ? scope.step(effect) : effect();
  let release: (() => Promise<void>) | undefined;
  try {
    await step(async () => {release = await acquirePidLock(
      `${evidenceUploadLedgerPath()}.lock`, 5_000, 'Timed out waiting for the evidence upload ledger lock.');});
    return await step(operation);
  } finally { await release?.(); }
}

async function writeJsonAtomic(path: string, value: unknown) {
  const hostScope = currentBootstrapHostScope();
  if (hostScope) return writeBootstrapHostJson(path, value, hostScope);
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  // A hard reset can keep the rename but lose unflushed data, which leaves NUL bytes.
  const handle = await open(temporary, 'wx', 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(value, null, 2)}\n`);
    await handle.sync();
  } finally { await handle.close(); }
  await rename(temporary, path);
  try {
    const directory = await open(dirname(path), 'r');
    try { await directory.sync(); } finally { await directory.close(); }
  } catch {
    // Windows and some mounted filesystems cannot flush a directory.
  }
}

async function reserveDailyEvidenceBytes(key: string, bytes: number, policy: OrganizationPolicy, _store?: SecureSecretStore) {
  if (!/^sha256:[a-f0-9]{64}$/.test(key) || !Number.isSafeInteger(bytes) || bytes < 0) {
    throw new Error('Evidence upload reservation is invalid.');
  }
  const day = new Date().toISOString().slice(0, 10);
  await withEvidenceLedgerLock(async () => {
    let ledger: EvidenceUploadLedger;
    try {
      ledger = JSON.parse(await readFile(evidenceUploadLedgerPath(), 'utf8')) as EvidenceUploadLedger;
      if (ledger.day !== day) {
        ledger = newEvidenceUploadLedger(day);
      } else {
        assertEvidenceLedger(ledger, day);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        ledger = newEvidenceUploadLedger(day);
      } else {
        throw error;
      }
    }
    if (ledger.capsuleHashes.includes(key)) return;
    if (ledger.totalBytes + bytes > policy.evidence.maximumDailyUploadBytes) {
      throw Object.assign(new Error('Organization daily content upload limit would be exceeded.'),
        { code: DAILY_CONTENT_LIMIT_CODE });
    }
    ledger.totalBytes += bytes;
    ledger.capsuleHashes.push(key);
    ledger.capsuleBytes[key] = bytes;
    await writeJsonAtomic(evidenceUploadLedgerPath(), ledger);
  });
}

export async function reserveDailyContentUpload(
  capsule: Record<string, unknown>, policy: OrganizationPolicy, store?: SecureSecretStore,
) {
  if (capsule.automaticDisclosureMode !== 'customer_authorized_content') return;
  const capsuleHash = String(capsule.capsuleHash || '');
  assertCapsuleIntegrity(capsule);
  const bytes = Buffer.byteLength(canonicalize(capsule));
  await reserveDailyEvidenceBytes(capsuleHash, bytes, policy, store);
}

export async function releaseDailyContentUpload(
  capsule: Record<string, unknown>, policy: OrganizationPolicy, _store?: SecureSecretStore,
) {
  if (capsule.automaticDisclosureMode !== 'customer_authorized_content') return;
  const capsuleHash = String(capsule.capsuleHash || '');
  if (!/^sha256:[a-f0-9]{64}$/.test(capsuleHash)) return;
  await withEvidenceLedgerLock(async () => {
    try {
      const ledger = JSON.parse(await readFile(evidenceUploadLedgerPath(), 'utf8')) as EvidenceUploadLedger;
      assertEvidenceLedger(ledger, new Date().toISOString().slice(0, 10));
      if (!ledger.capsuleHashes.includes(capsuleHash)) return;
      const reservedBytes = Number(ledger.capsuleBytes[capsuleHash] ?? Buffer.byteLength(canonicalize(capsule)));
      ledger.capsuleHashes = ledger.capsuleHashes.filter((hash) => hash !== capsuleHash);
      ledger.totalBytes = Math.max(0, ledger.totalBytes - (Number.isSafeInteger(reservedBytes) ? reservedBytes : 0));
      delete ledger.capsuleBytes[capsuleHash];
      await writeJsonAtomic(evidenceUploadLedgerPath(), ledger);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  });
}

async function pidProcessState(pidPath: string): Promise<'running' | 'stopped' | 'unknown'> {
  let pid: number;
  try {
    pid = Number((await readFile(pidPath, 'utf8')).trim());
    if (!Number.isSafeInteger(pid) || pid < 1) return 'unknown';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'stopped' : 'unknown';
  }
  try {
    process.kill(pid, 0);
    return 'running';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return 'stopped';
    return 'unknown';
  }
}

export async function relayProcessState(home = dharmaHome()): Promise<'running' | 'stopped' | 'unknown'> {
  return pidProcessState(resolve(home, 'relay', 'relay.pid'));
}

export async function relaySupervisorProcessState(home = dharmaHome()): Promise<'running' | 'stopped' | 'unknown'> {
  return pidProcessState(resolve(home, 'relay', 'supervisor.pid'));
}

/** Only a supervisor of standard repositories runs the loop that starts named sessions. Its receiver, a relay started in
 * the foreground and a demo supervisor never do. */
export async function relayStartsNamedSessions(home = dharmaHome()): Promise<boolean> {
  if (await relaySupervisorProcessState(home) !== 'running') return false;
  const read = (file: string) => readFile(resolve(home, 'relay', file), 'utf8');
  const [pid, binding] = await Promise.all([read('supervisor.pid').then(value => Number(value.trim())),
    read('supervisor-workspace.json').then(value => JSON.parse(value) as {pid?: unknown; standardRepositories?: unknown} | null)])
    .catch(() => [null, null] as const);
  return pid !== null && binding?.pid === pid && binding.standardRepositories === true;
}

/** A legacy runtime may not participate in the new signing mutex. Require all
 * registrations belonging to this device disabled and their known owned PID
 * locks stopped, plus its relay/supervisor, before any maintenance store read.
 * This check never stops a process or changes startup/registration state. */
export async function deviceTrustMaintenanceProcessState(home:string,name:string):Promise<'running'|'stopped'|'unknown'>{
  const selected=await readNamedSession(home,name);
  if(!selected)return 'unknown';
  const states=await Promise.all([relayProcessState(home),relaySupervisorProcessState(home)]);
  let entries:string[];
  try{entries=await readdir(resolve(home,'sessions'));}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')return 'unknown';entries=[];}
  for(const entry of entries){
    if(!/^[a-z][a-z0-9-]{0,47}$/.test(String(entry)))continue;
    let registration:Awaited<ReturnType<typeof readNamedSession>>;
    try{registration=await readNamedSession(home,String(entry));}catch{return 'unknown';}
    if(!registration)return 'unknown';
    if(registration.identity.deviceId!==selected.identity.deviceId||registration.identity.organizationId!==selected.identity.organizationId)continue;
    states.push(registration.enabled?'unknown':await pidProcessState(resolve(namedSessionPaths(home,String(entry)).root,'service.lock')));
  }
  return states.includes('running')?'running':states.includes('unknown')?'unknown':'stopped';
}

export async function acquireRelayProcessLease(home = dharmaHome()): Promise<() => Promise<void>> {
  const pidPath = resolve(home, 'relay', 'relay.pid');
  const releaseLock = await acquirePidLock(
    `${pidPath}.lock`, 250, 'Another relay process is already running for this device.',
  );
  try {
    const state = await relayProcessState(home);
    if (state !== 'stopped') throw new Error(`Cannot start a second relay while process state is ${state}.`);
    await writeFile(pidPath, `${process.pid}\n`, { mode: 0o600 });
  } catch (error) {
    await releaseLock();
    throw error;
  }
  return async () => {
    try {
      if ((await readFile(pidPath, 'utf8').catch(() => '')).trim() === String(process.pid)) {
        await rm(pidPath, { force: true });
      }
    } finally { await releaseLock(); }
  };
}

export async function acquireRelaySupervisorLease(home = dharmaHome()): Promise<() => Promise<void>> {
  const pidPath = resolve(home, 'relay', 'supervisor.pid');
  const releaseLock = await acquirePidLock(
    `${pidPath}.lock`, 250, 'Another relay supervisor is already running for this device.',
  );
  try {
    const state = await relaySupervisorProcessState(home);
    if (state !== 'stopped') throw new Error(`Cannot start a second relay supervisor while process state is ${state}.`);
    await writeFile(pidPath, `${process.pid}\n`, { mode: 0o600 });
  } catch (error) {
    await releaseLock();
    throw error;
  }
  return async () => {
    try {
      if ((await readFile(pidPath, 'utf8').catch(() => '')).trim() === String(process.pid)) {
        await rm(pidPath, { force: true });
      }
    } finally { await releaseLock(); }
  };
}

export async function materializeWorkspacePolicy(input: {
  workspace: string;
  organizationId: string;
  revision: string;
  serverPolicyAuthorization?: unknown;
  serverPublicKeyEd25519?: string;
  workspaceId?: string;
  dryRun?: boolean;
  secureStore?: SecureSecretStore;
  // The verified authorization this sync renews. The new one must sign the same scope, or nothing is written.
  renewalOf?: NonNullable<OrganizationPolicy['serverAuthorization']>;
}) {
  const scope = currentBootstrapHostScope();
  const step = <T>(effect: () => Promise<T>): Promise<T> => scope ? scope.step(effect) : effect();
  const exists = (path: string) => step(() => scope ? pathExistsOrThrow(path) : pathExists(path));
  try {
    if (scope) input = {...input, serverPolicyAuthorization: structuredClone(input.serverPolicyAuthorization)};
    await scope?.assert();
    const allowedCommands: OrganizationPolicy['tasks']['allowedCommands'] = {};
    try {
      const packageJson = JSON.parse(await step(() => readFile(resolve(input.workspace, 'package.json'), 'utf8'))) as {
        scripts?: Record<string, unknown>;
      };
      const scripts = packageJson.scripts || {};
      for (const [script, commandId, timeoutSeconds] of [
        ['test', 'repo.test', 1_200],
        ['lint', 'repo.lint', 600],
        ['typecheck', 'repo.typecheck', 600],
        ['type-check', 'repo.typecheck', 600],
        ['build', 'repo.build', 1_200],
      ] as const) {
        if (typeof scripts[script] === 'string' && !allowedCommands[commandId]) {
          allowedCommands[commandId] = { argv: ['npm', 'run', script], timeoutSeconds };
        }
      }
    } catch { await scope?.assert(); }

    const writePaths: string[] = [];
    for (const candidate of ['src', 'app', 'apps', 'lib', 'packages', 'test', 'tests', 'docs']) {
      if (await exists(resolve(input.workspace, candidate))) writePaths.push(`${candidate}/**`);
    }
    let policy: OrganizationPolicy = {
      schema: 'dharma.organization-policy/v2',
      organizationId: input.organizationId,
      revision: input.revision,
      evidence: {
        defaultMode: 'deep',
        automaticDisclosure: { mode: 'local_analysis' },
        registeredWorkspaceOnly: true,
        excludePaths: ['.env', '.env.*', '.git/**', 'node_modules/**', 'dist/**', 'build/**', '**/*.pem', '**/*.key'],
        maximumCapsuleBytes: 1_000_000,
        maximumDailyUploadBytes: 50_000_000,
        maximumExpansionBytes: 65_536,
        pseudonymizeIdentity: true,
      },
      tasks: {
        defaultNetwork: 'deny',
        defaultGit: 'task_branch',
        allowedCommands,
        writePaths,
        // Reserved and not enforced in 0.2.x: no code reads it, so it lists nothing.
        requireLocalConfirmationFor: [],
      },
      skills: { automaticInstall: true, automaticPromotionMaxRisk: 'R2', canaryPercent: 10 },
      retention: { rawLocalDays: 30, capsuleServerDays: 90 },
      budgets: { dailyAnalysisCents: 1_000 },
    };
    const existingPath = resolve(input.workspace, '.dharma', 'approved-policy.json');
    if (await exists(existingPath)) {
      const existing = await step(() => loadOrganizationPolicy(existingPath));
      if (existing.organizationId === input.organizationId) policy = existing;
    }
    if (input.serverPolicyAuthorization !== undefined && input.serverPolicyAuthorization !== null) {
      const workspaceId = input.workspaceId;
      if (!input.serverPublicKeyEd25519 || !workspaceId) {
        throw new Error('Server policy authorization requires the enrolled server key and workspace ID.');
      }
      policy = applyServerEvidencePolicy(
        policy,
        input.serverPolicyAuthorization,
        input.serverPublicKeyEd25519,
        input.organizationId,
        workspaceId,
      );
      if (input.renewalOf) assertWorkspacePolicyRenewalScope(input.renewalOf, policy.serverAuthorization!);
      if (!input.dryRun) {
        await step(() => applyWorkspaceAuthorizationAtomically({
          workspaceId,
          authorization: policy.serverAuthorization!,
          policyPath: existingPath,
          policy,
          secureStore: input.secureStore,
        }));
      } else {
        await step(() => assertWorkspaceAuthorizationCurrent(workspaceId, policy.serverAuthorization!, false));
      }
    }
    assertPolicy(policy);
    const relativePath = '.dharma/approved-policy.json';
    if (!input.dryRun && !policy.serverAuthorization) {
      await step(() => mkdir(resolve(input.workspace, '.dharma'), { recursive: true, mode: 0o700 }));
      await step(() => writeJsonAtomic(resolve(input.workspace, relativePath), policy));
    }
    await scope?.assert();
    return { relativePath, policy, applied: !input.dryRun };
  } catch (error) {
    if (!scope) throw error;
    await scope.assert();
    throw new Error('workspace_policy_materialization_failed');
  }
}

function workspaceAuthorizationStatePath(workspaceId: string) {
  return resolve(dharmaHome(), 'registry', 'workspace-authorizations', `${workspaceId}.json`);
}

async function withFileLock<T>(
  lockPath: string,
  operation: () => Promise<T>,
  timeoutMessage = 'Timed out waiting for the workspace authorization lock.',
): Promise<T> {
  const scope = currentBootstrapHostScope();
  const step = <R>(effect: () => Promise<R>): Promise<R> => scope ? scope.step(effect) : effect();
  let release: (() => Promise<void>) | undefined;
  try {
    await step(async () => {release = await acquirePidLock(lockPath, 10_000, timeoutMessage);});
    return await step(operation);
  } finally { await release?.(); }
}

export async function withRelayStartupMutation<T>(operation: () => Promise<T>, home = dharmaHome()): Promise<T> {
  const scope = currentBootstrapHostScope();
  const step = <R>(effect: () => Promise<R>): Promise<R> => scope ? scope.step(effect) : effect();
  let release: (() => Promise<void>) | undefined;
  try {
    await step(async () => {release = await acquirePidLock(resolve(home, 'autostart-mutation.lock'), 30_000,
      'demo_watch_startup_busy: another startup operation is still running.');});
    return await step(operation);
  } finally { await release?.(); }
}

/** The relay supervisor holds this lock for up to a few seconds on every session check, so a start waits for it. */
export async function acquireNamedSessionStartupAdmission(home = dharmaHome(), timeoutMs = 10_000): Promise<() => Promise<void>> {
  return acquirePidLock(resolve(home, 'autostart-mutation.lock'), timeoutMs, 'named_session_startup_busy');
}

async function assertSigningMaintenanceManagedCohort(home: string, workspace: string): Promise<string> {
  const startup = await inspectOwnedRelayAutostart({home});
  const bin = resolve(workspace, '.dharma', 'bin');
  if (startup.version !== VERSION || startup.workspace !== workspace
    || startup.launcher !== resolve(bin, process.platform === 'win32' ? 'dharma.cmd' : 'dharma')
    || startup.policy !== resolve(workspace, '.dharma', 'approved-policy.json')) {
    throw Error('device_signing_maintenance_managed_cohort_upgrade_required');
  }
  const readLauncher = async (name: string) => {
    const path = resolve(bin, name), before = await lstat(path);
    if (!before.isFile() || before.isSymbolicLink() || before.size > 65536 || await realpath(path) !== path) {
      throw Error('device_signing_maintenance_managed_cohort_upgrade_required');
    }
    const contents = await readFile(path, 'utf8'), after = await lstat(path);
    if (after.ino !== before.ino || after.dev !== before.dev || after.size !== before.size
      || after.mtimeMs !== before.mtimeMs || after.ctimeMs !== before.ctimeMs || after.isSymbolicLink()) {
      throw Error('device_signing_maintenance_managed_cohort_upgrade_required');
    }
    return contents;
  };
  const launchers = {shell: await readLauncher('dharma'), windows: await readLauncher('dharma.cmd')};
  if (!await verifyRecordedRepositoryLaunchers(VERSION, launchers)) {
    throw Error('device_signing_maintenance_managed_cohort_upgrade_required');
  }
  return sha256(JSON.stringify({schema:'dharma.managed-signing-maintenance-cohort/v1', startup, launchers}));
}

export async function withWorkspacePolicyRefreshLock<T>(workspaceId: string, operation: () => Promise<T>): Promise<T> {
  if (!workspaceId) throw new Error('Content transmission requires a registered workspace ID.');
  return withFileLock(
    `${workspaceAuthorizationStatePath(workspaceId)}.refresh.lock`,
    operation,
    'Timed out waiting for the workspace policy refresh lock.',
  );
}

export async function withWorkspaceSkillActivationLock<T>(
  workspaceId: string,
  provider: ProviderId,
  operation: () => Promise<T>,
): Promise<T> {
  if (!workspaceId || !isLocalProviderId(provider)) {
    throw new Error('Skill activation lock requires a registered workspace and supported provider.');
  }
  const key = createHash('sha256').update(`${workspaceId}:${provider}`).digest('hex');
  return withFileLock(
    resolve(dharmaHome(), 'registry', 'skill-activation-locks', `${key}.lock`),
    operation,
    'Timed out waiting for the workspace skill activation lock.',
  );
}

/** The named session activation boundary: the workspace skill activation lock around a turn's local activation work.
 * It takes no hold of signing control. Each signed call in a turn (the lifetime check, the policy sync, the source
 * policy, the work authorization and the channel calls) takes a hold of its own, the policy sync perSend and every
 * other call through the admission line, so each hold makes at most one network send, and a kept call or a full file
 * is sent in a hold of its own instead of failing a call in the turn. The activation lock comes before signing
 * control here, as on every other path that takes it. */
export function withNamedSessionActivationBoundary<T>(workspaceId: string, operation: () => Promise<T>): Promise<T> {
  return withWorkspaceSkillActivationLock(workspaceId, 'codex', operation);
}

async function assertWorkspaceAuthorizationCurrent(
  workspaceId: string,
  authorization: NonNullable<OrganizationPolicy['serverAuthorization']>,
  requireExisting = true,
) {
  const scope = currentBootstrapHostScope();
  const step = <T>(effect: () => Promise<T>): Promise<T> => scope ? scope.step(effect) : effect();
  try {
    if (scope) authorization = structuredClone(authorization);
    await scope?.assert();
    const statePath = workspaceAuthorizationStatePath(workspaceId);
    type AuthorizationState = { issuedAt: string; signature: string };
    let previous: AuthorizationState | null = null;
    try {
      const parsed: unknown = JSON.parse(await step(() => readFile(statePath, 'utf8')));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)
        || typeof (parsed as AuthorizationState).issuedAt !== 'string'
        || !Number.isFinite(Date.parse((parsed as AuthorizationState).issuedAt))
        || typeof (parsed as AuthorizationState).signature !== 'string'
        || !(parsed as AuthorizationState).signature) {
        throw new Error('Workspace authorization replay state is missing or invalid; apply a fresh server policy.');
      }
      previous = parsed as AuthorizationState;
    }
    catch (error) {
      await scope?.assert();
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !requireExisting) return;
      throw new Error(scope ? 'workspace_authorization_replay_state_invalid'
        : 'Workspace authorization replay state is missing or invalid; apply a fresh server policy.');
    }
    if (previous) {
      const incomingTime = Date.parse(authorization.issuedAt);
      const previousTime = Date.parse(previous.issuedAt);
      if (!Number.isFinite(previousTime)
        || incomingTime < previousTime
        || (incomingTime === previousTime && authorization.signature !== previous.signature)) {
        throw new Error(scope ? 'workspace_authorization_replay_superseded'
          : 'Server workspace policy authorization is older than the last accepted authorization.');
      }
    }
    await scope?.assert();
  } catch (error) {
    if (!scope) throw error;
    await scope.assert();
    if (error instanceof Error && ['workspace_authorization_replay_state_invalid',
      'workspace_authorization_replay_superseded'].includes(error.message)) throw error;
    throw new Error('workspace_authorization_replay_failed');
  }
}

async function applyWorkspaceAuthorizationAtomically(input: {
  workspaceId: string;
  authorization: NonNullable<OrganizationPolicy['serverAuthorization']>;
  policyPath: string;
  policy: OrganizationPolicy;
  secureStore?: SecureSecretStore;
}) {
  const scope = currentBootstrapHostScope();
  const step = <T>(effect: () => Promise<T>): Promise<T> => scope ? scope.step(effect) : effect();
  try {
    if (scope) input = {...input, authorization: structuredClone(input.authorization), policy: structuredClone(input.policy)};
    await scope?.assert();
    const statePath = workspaceAuthorizationStatePath(input.workspaceId);
    await step(() => withFileLock(`${statePath}.lock`, async () => {
      await step(() => assertWorkspaceAuthorizationCurrent(input.workspaceId, input.authorization, false));
      let previous: { contentLedgerInitialized?: boolean } | null = null;
      try { previous = JSON.parse(await step(() => readFile(statePath, 'utf8'))) as { contentLedgerInitialized?: boolean }; }
      catch (error) {
        await scope?.assert();
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new Error('Workspace authorization replay state is missing or invalid; apply a fresh server policy.');
        }
      }
      const contentAuthorized = input.policy.evidence.automaticDisclosure?.mode === 'customer_authorized_content';
      const ledgerExists = await step(() => scope ? pathExistsOrThrow(evidenceUploadLedgerPath()) : pathExists(evidenceUploadLedgerPath()));
      if (contentAuthorized && ledgerExists) {
        const current = JSON.parse(await step(() => readFile(evidenceUploadLedgerPath(), 'utf8'))) as unknown;
        const ledger = evidenceLedgerForPolicyActivation(current, new Date().toISOString().slice(0, 10));
        if (JSON.stringify(current) !== JSON.stringify(ledger)) {
          await step(() => writeJsonAtomic(evidenceUploadLedgerPath(), ledger));
        }
      }
      if (contentAuthorized && !ledgerExists) {
        const ledger = newEvidenceUploadLedger(new Date().toISOString().slice(0, 10));
        await step(() => writeJsonAtomic(evidenceUploadLedgerPath(), ledger));
      }
      await step(() => writeJsonAtomic(statePath, {
        issuedAt: input.authorization.issuedAt,
        signature: input.authorization.signature,
        contentLedgerInitialized: previous?.contentLedgerInitialized === true || contentAuthorized,
      }));
      try {
        await step(() => writeJsonAtomic(input.policyPath, input.policy));
      } catch (error) {
        // Windows denies this rename while any reader has the policy file open, so
        // the replay record returns to the last accepted authorization. The same
        // denial can hit this restore. The next sync or relay start then repairs the
        // pair, and the write failure stays the reported error.
        try {
          await step(() => previous ? writeJsonAtomic(statePath, previous) : unlink(statePath));
        } catch (restoreError) {
          process.stderr.write(`${JSON.stringify({ event: 'workspace_policy_replay_restore_failed',
            workspaceId: input.workspaceId, code: (restoreError as NodeJS.ErrnoException).code ?? null })}\n`);
        }
        throw error;
      }
    }));
    await scope?.assert();
  } catch (error) {
    if (!scope) throw error;
    await scope.assert();
    throw new Error('workspace_policy_activation_failed');
  }
}

export function applyServerEvidencePolicy(
  base: OrganizationPolicy,
  value: unknown,
  serverPublicKeyEd25519: string,
  organizationId: string,
  workspaceId: string,
  now = new Date(),
): OrganizationPolicy {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Server workspace policy authorization must be an object.');
  }
  const envelope = value as Record<string, unknown>;
  const { signature, ...unsigned } = envelope;
  if (envelope.schema !== 'dharma.workspace-policy-authorization/v1'
    || envelope.organizationId !== organizationId
    || envelope.workspaceId !== workspaceId
    || typeof signature !== 'string'
    || !Number.isFinite(Date.parse(String(envelope.issuedAt || '')))
    || Date.parse(String(envelope.expiresAt || '')) <= now.getTime()) {
    throw new Error('Server workspace policy authorization is invalid or expired.');
  }
  const serverPublicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: serverPublicKeyEd25519 }, format: 'jwk' });
  if (!verifyCanonicalObject(unsigned, signature, serverPublicKey)) {
    throw new Error('Server workspace policy authorization signature is invalid.');
  }
  const fragment = envelope.policy;
  if (!fragment || typeof fragment !== 'object' || Array.isArray(fragment)) {
    throw new Error('Server workspace policy authorization has no policy.');
  }
  const policyFragment = fragment as Record<string, unknown>;
  const evidence = policyFragment.evidence;
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) {
    throw new Error('Server workspace policy evidence must be an object.');
  }
  const grant = evidence as Record<string, unknown>;
  const disclosure = grant.automaticDisclosure;
  if (!disclosure || typeof disclosure !== 'object' || Array.isArray(disclosure)) {
    throw new Error('Server workspace policy disclosure grant is required.');
  }
  const automaticDisclosure = disclosure as Record<string, unknown>;
  const noContent = ['metadata_only', 'local_analysis'].includes(String(automaticDisclosure.mode))
    && automaticDisclosure.consentReceiptId === undefined
    && automaticDisclosure.allowedContentClasses === undefined;
  const authorizedContent = automaticDisclosure.mode === 'customer_authorized_content'
    && typeof automaticDisclosure.consentReceiptId === 'string'
    && Array.isArray(automaticDisclosure.allowedContentClasses)
    && automaticDisclosure.allowedContentClasses.length === 1
    && automaticDisclosure.allowedContentClasses[0] === 'native_provider_payload';
  if (!noContent && !authorizedContent) {
    throw new Error('Server workspace policy contains an invalid content disclosure grant.');
  }
  const revision = policyFragment.revision;
  const maximumCapsuleBytes = Number(grant.maximumCapsuleBytes);
  const maximumDailyUploadBytes = Number(grant.maximumDailyUploadBytes);
  const maximumExpansionBytes = Number(grant.maximumExpansionBytes);
  const excludePaths = Array.isArray(grant.excludePaths) ? grant.excludePaths.map(String) : [];
  if (typeof revision !== 'string' || !revision.trim()
    || !Number.isSafeInteger(maximumCapsuleBytes)
    || !Number.isSafeInteger(maximumDailyUploadBytes)
    || !Number.isSafeInteger(maximumExpansionBytes)
    || maximumExpansionBytes < 1 || maximumExpansionBytes > 262_144
    || grant.pseudonymizeIdentity !== true
    || excludePaths.length < 1 || excludePaths.some((item) => !item || item.length > 200)) {
    throw new Error('Server workspace policy limits or revision are invalid.');
  }
  if (grant.captureContent !== undefined && !isCaptureContent(grant.captureContent)) {
    throw new Error('Server workspace policy captureContent is invalid.');
  }
  const policy: OrganizationPolicy = {
    ...structuredClone(base),
    schema: 'dharma.organization-policy/v2',
    revision,
    evidence: {
      ...structuredClone(base.evidence),
      automaticDisclosure: authorizedContent ? {
        mode: 'customer_authorized_content',
        consentReceiptId: String(automaticDisclosure.consentReceiptId),
        allowedContentClasses: ['native_provider_payload'],
      } : { mode: automaticDisclosure.mode as 'metadata_only' | 'local_analysis' },
      maximumCapsuleBytes,
      maximumDailyUploadBytes,
      maximumExpansionBytes,
      excludePaths,
      pseudonymizeIdentity: true,
      // HQ's narrower setting replaces a local one; a narrower workspace setting is kept.
      ...(grant.captureContent === 'prompts_and_responses' ? { captureContent: 'prompts_and_responses' as const } : {}),
    },
    serverAuthorization: envelope as OrganizationPolicy['serverAuthorization'],
  };
  verifyServerAuthorizedPolicy({
    policy,
    publicKeyEd25519: serverPublicKeyEd25519,
    organizationId,
    workspaceId,
    now,
  });
  assertPolicy(policy);
  return policy;
}

function providerAdapter(provider: string) {
  if (provider === 'codex') return codexAdapter;
  if (provider === 'claude') return claudeAdapter;
  if (provider === 'agy') return agyAdapter;
  if (provider === 'hermes') return hermesAdapter;
  return null;
}

export function normalizeGitRemoteIdentity(value: string): string {
  const raw = value.trim();
  if (!raw || /[\u0000-\u001f\u007f]/.test(raw)) throw new Error('Git remote is empty or invalid.');
  let host: string;
  let repositoryPath: string;
  const scp = raw.match(/^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/);
  if (!raw.includes('://') && scp && !/^[A-Za-z]:[\\/]/.test(raw)) {
    host = scp[1]!.toLowerCase();
    repositoryPath = scp[2]!;
  } else {
    let remote: URL;
    try { remote = new URL(raw); }
    catch { throw new Error('Git remote must be a hosted URL or use --repository-key.'); }
    if (!['https:', 'http:', 'ssh:', 'git:'].includes(remote.protocol) || !remote.hostname) {
      throw new Error('Local and file Git remotes require an explicit stable --repository-key.');
    }
    host = remote.hostname.toLowerCase();
    const port = remote.port && !((remote.protocol === 'https:' && remote.port === '443') || (remote.protocol === 'http:' && remote.port === '80'))
      ? `:${remote.port}` : '';
    host += port;
    repositoryPath = remote.pathname;
  }
  repositoryPath = repositoryPath.replace(/^\/+|\/+$/g, '').replace(/\.git$/i, '');
  if (!repositoryPath || repositoryPath.includes('..') || /\s/.test(repositoryPath)) {
    throw new Error('Git remote repository path is invalid.');
  }
  if (host === 'github.com' || host === 'gitlab.com') repositoryPath = repositoryPath.toLowerCase();
  return `${host}/${repositoryPath}`;
}

export function sourceRepositoryFingerprint(remote: string | null, explicitKey?: string | null): {
  fingerprint: string;
  source: 'remote' | 'explicit_key';
} {
  const key = explicitKey?.trim();
  let identity: string;
  let source: 'remote' | 'explicit_key';
  if (key) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/.test(key) || key.includes('..')) {
      throw new Error('--repository-key must be a stable 1-160 character identifier without secrets or path traversal.');
    }
    identity = `key:${key}`;
    source = 'explicit_key';
  } else if (remote) {
    identity = `remote:${normalizeGitRemoteIdentity(remote)}`;
    source = 'remote';
  } else {
    throw new Error('Repository has no hosted Git remote. Supply a stable --repository-key for this repository.');
  }
  return { fingerprint: `sha256:${createHash('sha256').update(identity).digest('hex')}`, source };
}

export async function preflightBootstrapWorkspaceIdentity(
  workspace: string,
  explicitKey?: string | null,
): Promise<ReturnType<typeof sourceRepositoryFingerprint>> {
  const gitRoot = await gitValue(workspace, ['rev-parse', '--show-toplevel']);
  if (!gitRoot) throw new Error('Bootstrap workspace must be a Git repository.');
  const remote = await gitValue(workspace, ['config', '--get', 'remote.origin.url']);
  return sourceRepositoryFingerprint(remote, explicitKey);
}

/** The setup fence may share a source read for less than a second. The upload needs its own, so files of a repository
 * swapped in during that second never leave the device. */
async function assertSetupUploadSource(workspace: string, fingerprint: string, repositoryKey?: string | null) {
  if (currentBootstrapHostScope()
    && (await preflightBootstrapWorkspaceIdentity(workspace, repositoryKey)).fingerprint !== fingerprint) {
    throw new Error('codex_setup_host_source_mismatch');
  }
}

// Requalification is itself the scope fence. Calling gitValue here would
// re-enter that fence before dispatching either read-only metadata command.
async function readBootstrapSourceIdentityForRequalification(workspace: string, signal: AbortSignal) {
  const options = {timeout: 10_000, maxBuffer: 65_536, windowsHide: true, signal,
    env: providerProcessEnvironment(process.env)};
  signal.throwIfAborted();
  const root = await execFileAsync('git', ['-C', workspace, 'rev-parse', '--show-toplevel'], { ...options, windowsHide: true });
  signal.throwIfAborted();
  if (!root.stdout.trim()) throw new Error('Bootstrap workspace must be a Git repository.');
  const remote = await execFileAsync('git', ['-C', workspace, 'config', '--get', 'remote.origin.url'], { ...options, windowsHide: true });
  signal.throwIfAborted();
  return sourceRepositoryFingerprint(remote.stdout.trim() || null);
}

/** Setup checks its authority around every step, thousands of times. The two git commands are shared for less
 * than one second; a failed read is never kept. */
function recentBootstrapSourceIdentity(workspace: string) {
  let latest: {readAt: number; identity: ReturnType<typeof sourceRepositoryFingerprint>} | undefined;
  return async (signal: AbortSignal) => {
    signal.throwIfAborted();
    const readAt = performance.now();
    if (latest && readAt - latest.readAt < 1_000) return latest.identity;
    latest = undefined;
    const identity = await readBootstrapSourceIdentityForRequalification(workspace, signal);
    latest = {readAt, identity};
    return identity;
  };
}

export function responseTextFromEvent(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const event = value as Record<string, unknown>;
  const item = event.item && typeof event.item === 'object' && !Array.isArray(event.item)
    ? event.item as Record<string, unknown>
    : {};
  if (item.type === 'agent_message' && typeof item.text === 'string') return item.text;
  if (event.type === 'result' && typeof event.result === 'string') return event.result;
  if (event.status === 'SUCCESS' && typeof event.response === 'string') return event.response;
  const message = event.message && typeof event.message === 'object' && !Array.isArray(event.message)
    ? event.message as Record<string, unknown>
    : {};
  const content = Array.isArray(message.content) ? message.content : [];
  const parts = content.flatMap((part) => {
    if (!part || typeof part !== 'object' || Array.isArray(part)) return [];
    const text = (part as Record<string, unknown>).text;
    return typeof text === 'string' ? [text] : [];
  });
  return parts.length ? parts.join('\n') : null;
}

export function taskResponsePreview(receipt: TaskReceipt) {
  const provider = receipt.commandResults.find((result) => result.commandId.startsWith('provider.'));
  if (!provider?.stdout) return null;
  const candidates: string[] = [];
  for (const line of provider.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const response = responseTextFromEvent(JSON.parse(line));
      if (response?.trim()) candidates.push(response.trim());
    } catch {}
  }
  const selected = candidates.at(-1);
  if (!selected) return null;
  const stats: RedactionStats = { classes: new Set(), redactedValues: 0, excludedPaths: 0, inputBytes: 0, outputBytes: 0 };
  const redacted = String(redactValue(selected, stats, '', { redactTokenCredentials: true }));
  return {
    text: redacted.slice(0, 8_000),
    truncated: redacted.length > 8_000,
    redactionClasses: [...stats.classes].sort(),
    redactedValues: stats.redactedValues,
  };
}

export function assertTaskSkillPin(
  pinned: TaskEnvelope['skillBundle'],
  active: { bundleId: string; bundleHash: string } | null,
): void {
  if (pinned === undefined) throw new Error('Task is missing its signed skill bundle pin.');
  if ((pinned?.bundleId || null) !== (active?.bundleId || null)) {
    throw new Error(
      `Task skill bundle does not match the active local bundle (task=${pinned?.bundleId || 'none'}, local=${active?.bundleId || 'none'}).`,
    );
  }
  if (pinned && !/^sha256:[a-f0-9]{64}$/.test(pinned.bundleHash)) {
    throw new Error('Task skill bundle hash is invalid.');
  }
  if (pinned && pinned.bundleHash !== active?.bundleHash) {
    throw new Error('Task skill bundle hash does not match the active local bundle.');
  }
}

export function taskSkillPinFailureCode(error: unknown): string {
  const message = error instanceof Error ? error.message : '';
  if (message.includes('missing its signed skill bundle pin')) return 'skill_bundle_pin_missing';
  if (message.includes('does not match the active local bundle')) return 'skill_bundle_mismatch';
  if (message.includes('bundle hash is invalid')) return 'skill_bundle_hash_invalid';
  return 'skill_bundle_preflight_failed';
}

async function platform(): Promise<DeviceConfig['platform']> {
  if (process.platform === 'win32') return 'windows';
  if (process.platform === 'darwin') return 'macos';
  if (process.platform === 'linux') {
    try { if (/microsoft|wsl/i.test(await readFile('/proc/version', 'utf8'))) return 'wsl'; } catch {}
    return 'linux';
  }
  throw new Error(`Unsupported device platform: ${process.platform}`);
}

async function registry(): Promise<WorkspaceRecord[]> {
  return (await readWorkspaceRegistry<WorkspaceRecord>(workspaceRegistryPath())).records;
}

async function saveRegistry(items: WorkspaceRecord[]): Promise<void> {
  const scope = currentBootstrapHostScope();
  try {
    await scope?.assert();
    const snapshot = scope ? structuredClone(items) : items;
    const directory = resolve(dharmaHome(), 'registry');
    if (scope) await scope.step(() => mkdir(directory, {recursive: true, mode: 0o700}));
    else await mkdir(directory, {recursive: true, mode: 0o700});
    await writeJsonAtomic(workspaceRegistryPath(), snapshot);
  } catch (error) {
    if (!scope) throw error;
    await scope.assert();
    throw new Error('workspace_registry_write_failed');
  }
}

async function saveWorkspaceRecord(entry: WorkspaceRecord, guard?: {
  expected: WorkspaceRecord; beforeSave?: () => Promise<void>;
  preparePackage?: () => Promise<WorkspaceRecord['repositoryPackage']>;
  afterSave?: (saved: WorkspaceRecord) => Promise<void>;
}): Promise<void> {
  const scope = currentBootstrapHostScope();
  const step = <T>(operation: () => Promise<T>): Promise<T> => scope ? scope.step(operation) : operation();
  let release: (() => Promise<void>) | undefined;
  try {
    await scope?.assert();
    let snapshot = structuredClone(entry);
    const expected = guard ? structuredClone(guard.expected) : undefined;
    await step(async () => {release = await acquirePidLock(`${workspaceRegistryPath()}.mutation.lock`, 10_000,
      'Workspace registry is busy; preserve it for recovery.');});
    const value = await step(() => readFile(workspaceRegistryPath(), 'utf8')).catch(error => {
      if (error.code === 'ENOENT') return '[]'; throw error;
    });
    const items = JSON.parse(value) as WorkspaceRecord[];
    if (!Array.isArray(items)) throw new Error('Workspace registry is invalid; preserve it for recovery.');
    if (expected && canonicalize(items.find(item => item.workspaceId === snapshot.workspaceId) ?? null) !== canonicalize(expected)) {
      throw new Error('workspace_registry_compare_and_swap_failed');
    }
    if (guard?.beforeSave) await step(guard.beforeSave);
    if (guard?.preparePackage) snapshot = { ...snapshot, repositoryPackage: await step(guard.preparePackage) };
    await saveRegistry([...items.filter(item => item.workspaceId !== snapshot.workspaceId), snapshot]);
    if (guard?.afterSave) await step(() => guard.afterSave!(snapshot));
  } catch (error) {
    if (!scope) throw error;
    if (error instanceof Error && error.message === 'codex_setup_host_lock_cleanup_unconfirmed') throw error;
    await scope.assert();
    if (error instanceof Error && error.message === 'Workspace registry is invalid; preserve it for recovery.') {
      throw new Error('workspace_registry_invalid');
    }
    throw new Error('workspace_registry_write_failed');
  } finally { await release?.(); }
}

async function gitValue(workspace: string, argv: string[]) {
  const scope = currentBootstrapHostScope(), args = ['-C', workspace, ...argv];
  const operation = () => execFileAsync('git', args, scope ? {
    timeout: 10_000, maxBuffer: 65_536, windowsHide: true, signal: scope.signal,
    env: providerProcessEnvironment(process.env),
  } : {timeout: 10_000, windowsHide: true});
  try {
    const result = scope ? await scope.step(operation) : await operation();
    return result.stdout.trim() || null;
  } catch {
    // An optional Git value may be absent; withdrawn setup authority may not.
    await scope?.assert();
    return null;
  }
}

/** ownerKey names a stable outbox entry, such as the one of a relay workspace loop, so a restarted loop replays its
 * own kept request; other callers get an entry of their own. */
async function client(telemetry: DeviceTelemetryOptions = {}, ownerKey?: string) {
  const hostScope = currentBootstrapHostScope();
  const instance = admitSignedRequests(await AgentFabricClient.open({ configPath: configPath(), statePath: protocolStatePath(),
    hostScope, isolatedSession: isIsolatedDeviceSession(), ...(ownerKey === undefined ? {} : { ownerKey }) }), hostScope);
  await instance.openSession(VERSION, telemetry);
  return instance;
}

let relayAutostartReportCache: { home: string; at: number; report: DeviceTelemetryOptions } | undefined;

/**
 * C8: the owned relay autostart state for signed session open and workspace.register; omitted when unreadable.
 * Reading it can start a process (PowerShell, systemctl, launchctl), so a periodic policy sync reuses it for
 * ten minutes; the server alerts on a 48-hour threshold.
 */
async function relayAutostartReport(): Promise<DeviceTelemetryOptions> {
  const home = dharmaHome(), now = Date.now();
  if (relayAutostartReportCache?.home === home && now - relayAutostartReportCache.at < 600_000) {
    return relayAutostartReportCache.report;
  }
  const enabled = await relayAutostartTelemetry({ home });
  const report = enabled === undefined ? {} : { relayAutostartEnabled: enabled };
  relayAutostartReportCache = { home, at: now, report };
  return report;
}

type RelayProbeClient = Pick<AgentFabricClient, 'config' | 'openSession'>;

export async function probeRelayConnection(
  openClient: () => Promise<RelayProbeClient> = async () => AgentFabricClient.open({
    configPath: configPath(),
    statePath: protocolStatePath(),
    hostScope: currentBootstrapHostScope(),
  }),
) {
  const instance = await openClient();
  const acknowledgement = await instance.openSession(VERSION) as Record<string, unknown>;
  if (acknowledgement.ok !== true) throw new Error('Relay session acknowledgement was not successful.');
  return {
    ok: true,
    connected: true,
    organizationId: instance.config.organizationId,
    deviceId: instance.config.deviceId,
    relayVersion: VERSION,
  };
}

async function organizationApi(flags: Map<string, string | boolean>) {
  const hostScope = currentBootstrapHostScope();
  await hostScope?.assert();
  let enrolled: DeviceConfig | null = null;
  try { enrolled = JSON.parse(await readFile(configPath(), 'utf8')) as DeviceConfig; } catch {}
  const organizationId = String(flags.get('organization-id') || enrolled?.organizationId || '').trim();
  if (!organizationId) throw new Error('Organization command requires --organization-id or an enrolled device.');
  const token = (hostScope ? '' : String(credentialVariable('DHARMA_ORG_API_TOKEN') || '').trim())
    || await loadOrganizationApiToken({
      hqUrl: enrolled?.hqUrl || portalUrl(flags),
      organizationId,
      installationId: enrolled?.installationId,
      hostScope,
    }) || '';
  if (!token) throw new Error('Organization command requires a token in the OS credential store or DHARMA_ORG_API_TOKEN. Tokens are not accepted on the command line.');
  return new AgentFabricApiClient({
    organizationId,
    token,
    baseUrl: portalUrl(flags, enrolled?.hqUrl || 'https://www.dharma-ai.io'),
  });
}

const BOOTSTRAP_ONBOARD_RETRY_DELAYS_MS = [250, 750, 1_500, 3_000] as const;

export function isTransientBootstrapError(error: unknown): boolean {
  const candidate = error as { code?: unknown; message?: unknown; cause?: unknown } | null;
  const code = String(candidate?.code || (candidate?.cause as { code?: unknown } | null)?.code || '').toUpperCase();
  if (['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) return true;
  const message = String(candidate?.message || error || '');
  return /(?:ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|socket hang up|fetch failed|network error|relay request was rejected|\b50[234]\b)/i.test(message);
}

export async function retryBootstrapOnboarding<T>(
  operation: () => Promise<T>,
  options: {
    delaysMs?: readonly number[];
    wait?: (delayMs: number) => Promise<void>;
  } = {},
): Promise<T> {
  const delaysMs = options.delaysMs || BOOTSTRAP_ONBOARD_RETRY_DELAYS_MS;
  const wait = options.wait || ((delayMs: number) => new Promise<void>((resolveWait) => setTimeout(resolveWait, delayMs)));
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      const delayMs = delaysMs[attempt];
      if (!isTransientBootstrapError(error) || delayMs === undefined) throw error;
      await wait(delayMs);
    }
  }
}

type BootstrapEvidenceSynchronization = {
  state: 'synchronized' | 'deferred' | 'deferred_daily_limit' | 'denied_disclosure';
  captured: number | null;
  synced: number | null;
  reason?: 'policy_boundary' | 'capture_unavailable' | 'retention_not_ready' | 'daily_limit';
  errorCode?: string;
  detail?: string;
};

const DAILY_CONTENT_LIMIT_CODE = 'content_daily_limit_exceeded';

/** The organization's upload allowance for this UTC day is used up, by the server's answer or this device's own count. */
export function isDailyContentLimit(error: unknown): boolean {
  const value = error as { serverCode?: unknown; code?: unknown } | null;
  return value?.serverCode === DAILY_CONTENT_LIMIT_CODE || value?.code === DAILY_CONTENT_LIMIT_CODE;
}

function bootstrapEvidenceErrorCode(error: unknown): string {
  if (isDefinitiveSecretDisclosureRejection(error)) return 'secret_disclosure_forbidden';
  const message = String((error as { message?: unknown } | null)?.message || error || '');
  const candidate = message.match(/(?:^|\n)([a-z][a-z0-9_]{2,80})(?=:)/)?.[1];
  if (candidate) return candidate;
  // A message that is only a code, or the error's own code. Anything else stays private.
  const code = (error as { code?: unknown } | null)?.code;
  return [message, code].find((value): value is string => typeof value === 'string' && value.length <= 80
    && /^[a-z][a-z0-9]*(?:_[a-z0-9]+)+$/.test(value)) || 'evidence_capture_failed';
}

// A definitive answer with one of these codes means HQ will never accept this exact capsule. HQ checks the skill of a
// task session against the installation at upload time, so a session that waited is refused once its skill changed.
const CAPSULE_CONTRACT_REJECTION_CODES: ReadonlySet<string> = new Set([
  'invalid_trajectory_capsule', 'automatic_capsule_content_forbidden', 'skill_attribution_invalid',
]);

function definitiveCapsuleContractRejection(error: unknown): string | null {
  if (!isDefinitiveAgentFabricRejection(error)) return null;
  const code = (error as { serverCode?: unknown }).serverCode;
  return typeof code === 'string' && CAPSULE_CONTRACT_REJECTION_CODES.has(code) ? code : null;
}

export function publishedPackageCanDeferSecretEvidence(
  evidence: BootstrapEvidenceSynchronization,
  repositoryPackage: NonNullable<WorkspaceRecord['repositoryPackage']>,
  sourcePolicyGenerationId: string,
): boolean {
  return evidence.state === 'deferred' && evidence.errorCode === 'secret_disclosure_forbidden'
    && repositoryPackage.state === 'published' && Boolean(repositoryPackage.releaseId)
    && repositoryPackage.sourcePolicyGenerationId === sourcePolicyGenerationId;
}

export function initialBootstrapEvidenceDisposition(
  discovered: number,
  disclosureReady: boolean,
): BootstrapEvidenceSynchronization {
  if (!Number.isSafeInteger(discovered) || discovered < 0) {
    throw new Error('Evidence preview returned an invalid trajectory count.');
  }
  return discovered > 0 && !disclosureReady
    ? { state: 'denied_disclosure', captured: 0, synced: 0,
      reason: 'policy_boundary', errorCode: 'automatic_disclosure_not_ready' }
    : { state: 'synchronized', captured: 0, synced: 0 };
}

export async function synchronizeBootstrapEvidence(
  operation: () => Promise<{ captured: number; synced: number }>,
): Promise<BootstrapEvidenceSynchronization> {
  try {
    const result = await operation();
    return { state: 'synchronized', ...result };
  } catch (error) {
    // Another device can use up the organization's allowance. The capture has queued its sessions, so setup goes on.
    if (isDailyContentLimit(error)) {
      return { state: 'deferred_daily_limit', captured: null, synced: null, reason: 'daily_limit',
        errorCode: DAILY_CONTENT_LIMIT_CODE,
        detail: 'The organization used its upload allowance for today. The queued sessions are sent by the relay after 00:00 UTC.' };
    }
    const errorCode = bootstrapEvidenceErrorCode(error);
    const policyBoundary = /(?:forbidden|redaction|disclosure|policy)/.test(errorCode);
    const retentionNotReady = errorCode === 'agent_fabric_retention_not_ready';
    return {
      state: 'deferred',
      captured: null,
      synced: null,
      reason: retentionNotReady ? 'retention_not_ready' : policyBoundary ? 'policy_boundary' : 'capture_unavailable',
      errorCode,
    };
  }
}

export async function deferUnavailableRelayRetention<T>(
  operation: () => Promise<T>,
): Promise<{ state: 'completed'; value: T } | { state: 'deferred'; reason: 'retention_not_ready' }> {
  try {
    return { state: 'completed', value: await operation() };
  } catch (error) {
    const message = String((error as { message?: unknown } | null)?.message || error || '');
    if (/^agent_fabric_retention_not_ready:/.test(message)) {
      return { state: 'deferred', reason: 'retention_not_ready' };
    }
    throw error;
  }
}

export function requireCompletedBootstrapEvidence(
  result: BootstrapEvidenceSynchronization,
  discovered: number,
): void {
  if (discovered <= 0 || result.state === 'synchronized' || result.state === 'deferred_daily_limit'
    || (result.reason === 'retention_not_ready' && result.errorCode === 'agent_fabric_retention_not_ready')) return;
  const detail = [result.reason, result.errorCode].filter(Boolean).join(':');
  throw new Error(
    `Bootstrap evidence synchronization did not complete${detail ? ` (${detail})` : ''}. `
    + 'Enrollment and repository setup were preserved; rerun bounded evidence synchronization after the service is available.',
    result.errorCode ? { cause: new Error(result.errorCode) } : undefined,
  );
}

async function archiveEnrollmentForAuthorizedRebind(existing: DeviceConfig) {
  return withRelayStartupMutation(async () => {
    if ((await listDemoWatchRegistrations(dharmaHome())).length) {
      throw new Error('demo_watch_standard_rebind_conflict: preserve Demo scopes; standard rebind needs a scoped recovery path.');
    }
    const pidPath = resolve(dharmaHome(), 'relay', 'relay.pid');
    let relayPid = 0;
    try { relayPid = Number((await readFile(pidPath, 'utf8')).trim()); } catch {}
    if (Number.isSafeInteger(relayPid) && relayPid > 0) {
      try { process.kill(relayPid, 'SIGTERM'); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
      for (let attempt = 0; attempt < 20; attempt += 1) {
        try { process.kill(relayPid, 0); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code === 'ESRCH') break;
        }
        await new Promise((resolveWait) => setTimeout(resolveWait, 100));
      }
      try {
        process.kill(relayPid, 0);
        throw new Error('The previous organization relay did not stop; enrollment was not changed.');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    }

    const backupId = `${new Date().toISOString().replace(/[:.]/g, '-')}-${createHash('sha256')
      .update(`${existing.hqUrl}\0${existing.organizationId}`)
      .digest('hex').slice(0, 12)}`;
    const backupRoot = resolve(dirname(dharmaHome()), '.dharma-rebind-backups', backupId);
    await disableRelayAutostart({ home: dharmaHome() });
    await mkdir(backupRoot, { recursive: true, mode: 0o700 });
    for (const relativePath of ['device.json', 'pending-enrollment.json', 'registry', 'relay', 'vault']) {
      const source = resolve(dharmaHome(), relativePath);
      if (!await pathExists(source)) continue;
      await rename(source, resolve(backupRoot, relativePath));
    }
    await writeJsonAtomic(resolve(backupRoot, 'RECEIPT.json'), {
      schema: 'dharma.local-enrollment-rebind-backup/v1',
      previousOrganizationId: existing.organizationId,
      previousPortalOrigin: existing.hqUrl,
      createdAt: new Date().toISOString(),
    });
    return { changed: true, backupId, previousOrganizationId: existing.organizationId };
  });
}

export function stableRepositoryLauncherContents(version = VERSION,
  runtime?: { platform: NodeJS.Platform; nodeDirectory: string; npmCliPath?: string; providerDirectory?: string | readonly string[] }) {
  return repositoryLauncherContents(version, runtime);
}

/**
 * The protected provider directories this device recorded on the workspace's launcher. With no record yet, as on a
 * 0.2.223 device, the protected codex first on `searchPath`, which 0.2.223 always carried; left off when absent or
 * unsafe. Never read from the launcher in the working tree, which the repository can commit (CLI 0.2.224 review K1).
 */
async function currentLauncherProviders(workspace: string, searchPath: string | undefined) {
  return protectedSetUpProviderDirectories({home: dharmaHome(), workspace, searchPath});
}

async function installStableRepositoryLauncher(workspace: string, providers: readonly ProviderId[]) {
  const scope = currentBootstrapHostScope();
  const launcherRoot = resolve(workspace, '.dharma', 'bin');
  const shellPath = resolve(launcherRoot, 'dharma');
  const cmdPath = resolve(launcherRoot, 'dharma.cmd');
  await scope?.assert();
  const npmCliPath = process.platform === 'linux' ? await (scope
    ? scope.step(() => resolveRepositoryNpmCli()) : resolveRepositoryNpmCli()) : undefined;
  // The relay service starts with the user manager PATH, not this shell's. Carry the bin directory of the
  // provider set up in this checkout, so the relay probes and installs for it as setup did. The relay serves every
  // adapter, so, as relay upgrade does, keep each protected provider already holding the registered workspace's
  // installed bundle; setting up a second agent never drops the first one's directory (PR #424 review F1).
  const config = await readDeviceConfig();
  const record = config ? selectDeviceWorkspace(await (scope ? scope.step(() => registry()) : registry()),
    {organizationId: config.organizationId, deviceId: config.deviceId, path: workspace}) : null;
  const holders = record ? await (scope ? scope.step(() => protectedBundleHolders(record)) : protectedBundleHolders(record)) : [];
  const searchPath = providerProcessEnvironment(process.env).PATH;
  const resolved: (string | undefined)[] = [];
  for (const provider of [...new Set([...holders, ...providers])]) {
    resolved.push(await (scope ? scope.step(() => resolveRepositoryProviderDirectory({provider, searchPath}))
      : resolveRepositoryProviderDirectory({provider, searchPath})));
  }
  // Keep each protected provider directory the launcher being replaced carries, so setting up another agent never
  // drops one whose shared package is still pending (CLI 0.2.224 review R1).
  const kept = await (scope ? scope.step(() => currentLauncherProviders(workspace, searchPath))
    : currentLauncherProviders(workspace, searchPath));
  const providerDirectory = await providerDirectoriesInPathOrder([...resolved, ...kept.map(item => item.directory)], searchPath);
  const contents = stableRepositoryLauncherContents(VERSION,
    { platform: process.platform, nodeDirectory: dirname(process.execPath), ...(npmCliPath === undefined ? {} : {npmCliPath}),
      ...(providerDirectory.length ? {providerDirectory} : {}) });
  if (scope) {
    await scope.assert();
    if (await scope.step(() => realpath(workspace)) !== workspace) throw new Error('codex_setup_host_launcher_path_invalid');
    for (const directory of [resolve(workspace, '.dharma'), launcherRoot]) {
      await scope.step(async () => {
        try {await mkdir(directory, {mode: 0o700});}
        catch (error) {if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;}
      });
      const entry = await scope.step(() => lstat(directory));
      if (!entry.isDirectory() || entry.isSymbolicLink() || await scope.step(() => realpath(directory)) !== directory
        || process.platform !== 'win32' && (entry.uid !== process.getuid!() || (entry.mode & 0o022))) {
        throw new Error('codex_setup_host_launcher_path_invalid');
      }
    }
    await writeBootstrapHostText(shellPath, contents.shell, scope, 0o700);
    await writeBootstrapHostText(cmdPath, contents.windows, scope, 0o600);
  } else {
    await mkdir(launcherRoot, { recursive: true, mode: 0o700 });
    await writeFile(shellPath, contents.shell, { mode: 0o700 });
    await chmod(shellPath, 0o700);
    await writeFile(cmdPath, contents.windows, { mode: 0o600 });
  }
  // The next setup or relay upgrade keeps these directories from this record, not from the working tree (K1).
  const recordProviders = () => recordSetUpProviderDirectories({home: dharmaHome(), workspace, providerDirectory});
  await (scope ? scope.step(recordProviders) : recordProviders());
  return { shell: '.dharma/bin/dharma', windows: '.dharma/bin/dharma.cmd' };
}

async function relayUpgrade(flags: Map<string, string | boolean>): Promise<Output> {
  const stageMaintenance=flags.has('stage-signing-maintenance'),finishMaintenance=flags.has('finish-signing-maintenance');
  const maintenance=stageMaintenance||finishMaintenance;
  if(maintenance&&process.platform!=='linux')throw new Error('relay_signing_maintenance_linux_required');
  if(stageMaintenance&&finishMaintenance||maintenance&&flags.has('rollback')
    ||['stage-signing-maintenance','finish-signing-maintenance'].some(key=>flags.has(key)&&flags.get(key)!==true)
    ||maintenance&&['apply','dry-run'].some(key=>flags.has(key)&&flags.get(key)!==true)
    ||flags.has('previous-upgrade-sha256')&&!stageMaintenance)throw new Error('relay_signing_maintenance_options_invalid');
  // The running supervisor starts this for an automatic update. It hosts the next release, so the service manager,
  // which would end the supervisor and this process, is never called.
  const supervised = flags.has('supervised');
  if (supervised && (maintenance || flags.has('rollback') || flags.get('supervised') !== true || flags.get('apply') !== true)) {
    throw new Error('relay_upgrade_supervised_options_invalid');
  }
  const config = await readDeviceConfig();
  if (!config) throw new Error('relay_upgrade_enrollment_required');
  if (flags.has('dry-run') && flags.has('apply')) throw new Error('relay_upgrade_flags_conflict');
  // With expired signing trust no version can connect, so the upgrade would only stop the relay and fail.
  if (!maintenance && !flags.has('rollback')
    && Date.parse(config.serverSigningKeyset?.expiresAt ?? '') <= Date.now()) {
    throw new Error('relay_upgrade_signing_trust_expired: run dharma login --reauthenticate and approve this device in the browser.'
      + ' Then upgrade again.');
  }
  const workspace = await realpath(String(flags.get('workspace') || '.'));
  const selected = selectDeviceWorkspace(await registry(), {
    organizationId: config.organizationId, deviceId: config.deviceId, path: workspace,
  });
  if (!selected) throw new Error('relay_upgrade_workspace_unregistered');
  const home = dharmaHome();
  const startupOptions = { home, pinnedControllerRollback: flags.has('rollback') };
  const startup = await inspectOwnedRelayAutostart(startupOptions);
  const expectedLauncher = resolve(workspace, '.dharma', 'bin', process.platform === 'win32' ? 'dharma.cmd' : 'dharma');
  if (startup.workspace !== workspace || startup.launcher !== expectedLauncher
    || startup.policy !== resolve(workspace, '.dharma', 'approved-policy.json')) {
    throw new Error('relay_upgrade_workspace_conflict');
  }
  const assertSessionsStopped = async () => {
    const entries = await readdir(resolve(home, 'sessions'), { withFileTypes: true }).catch(error => {
      if (error.code === 'ENOENT') return []; throw error;
    });
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[a-z][a-z0-9-]{0,47}$/.test(entry.name)) continue;
      if (await pidProcessState(resolve(home, 'sessions', entry.name, 'service.lock')) !== 'stopped') {
        throw new Error('relay_upgrade_session_busy: finish and stop the named session before upgrading.');
      }
    }
  };
  const assertStopped = async () => {
    if (await relaySupervisorProcessState(home) !== 'stopped' || await relayProcessState(home) !== 'stopped') {
      throw new Error('relay_upgrade_runtime_busy: finish current work, then stop the owned relay before upgrading.');
    }
    await assertSessionsStopped();
  };
  // Ends the release this command started for its proof, after a skill installation that it may have begun.
  let proof: Promise<void> | undefined;
  const stopSupervised = async () => {
    const locks = resolve(home, 'registry', 'skill-activation-locks');
    for (let attempt = 0; attempt < 60; attempt++) {
      const names = await readdir(locks).catch(() => [] as string[]);
      const states = await Promise.all(names.filter(name => name.endsWith('.lock')).map(name => pidProcessState(resolve(locks, name))));
      if (!states.includes('running')) break;
      await new Promise(resolveWait => setTimeout(resolveWait, 1000));
    }
    const stopped = await relayStop() as Record<string, unknown>;
    if (stopped.ok !== true) throw new Error('relay_upgrade_stop_unconfirmed');
    await proof;
  };
  return withRelayStartupMutation(async () => {
    const npmCliPath = process.platform === 'linux' && !flags.has('rollback') ? await resolveRepositoryNpmCli() : undefined;
    // The relay serves every adapter, so the launcher keeps each protected provider already holding the installed
    // bundle, and adds the provider this upgrade is for: --provider, else the calling agent, else codex as before.
    // A holder never displaces the calling agent (PR #425 review round 5).
    const requested = parseSelectedProviderIds(typeof flags.get('provider') === 'string' ? [String(flags.get('provider'))] : [])?.[0];
    const provider = requested ?? providerHintFromEnvironment() ?? 'codex';
    const holders = await protectedBundleHolders(selected);
    let launcherProviders: ProviderId[] = [...new Set([...holders, provider])];
    // The launcher carries the bin directory of each of these providers, and keeps each protected one the current
    // launcher carries, so an agent whose shared package is still pending stays on the relay PATH (CLI 0.2.224 R1).
    const searchPath = providerProcessEnvironment(process.env).PATH;
    const resolved: (string | undefined)[] = [];
    if (!flags.has('rollback')) {
      for (const item of launcherProviders) {
        // A provider only guessed from the environment that fails the check is left off; it never fails the upgrade
        // (CLI 0.2.224 review R2). A --provider the user named still does.
        const guessed = item === provider && requested === undefined && !holders.includes(item);
        try {resolved.push(await resolveRepositoryProviderDirectory({provider: item, searchPath}));}
        catch (error) {
          if (!guessed) throw error;
          launcherProviders = launcherProviders.filter(entry => entry !== item);
        }
      }
      const kept = await currentLauncherProviders(workspace, searchPath);
      resolved.push(...kept.map(item => item.directory));
      launcherProviders = [...new Set([...launcherProviders, ...kept.map(item => item.provider)])];
    }
    const providerDirectory = await providerDirectoriesInPathOrder(resolved, searchPath);
    const upgrade=maintenance?upgradeRelayForSigningMaintenance:upgradeRelayRuntime;
    const receipt = await upgrade({ home, workspace, version: VERSION,
      organizationId: config.organizationId, deviceId: config.deviceId, workspaceId: selected.workspaceId,
      dryRun: !flags.has('apply'), rollback: flags.has('rollback'),
      trustGeneration:config.serverSigningKeyset?.generation??0,finish:finishMaintenance,
      ...(flags.has('previous-upgrade-sha256')?{previousUpgradeSha256:String(flags.get('previous-upgrade-sha256'))}:{}) }, {
      assertStopped,
      assertStartupPaused:()=>assertRelayAutostartPaused(startupOptions),
      stageStartup:(version:string,restore:{codexHome:string|null})=>enableRelayAutostart({...startupOptions,workspace,
        launcher:startup.launcher,policy:startup.policy,version,restoreCodexHome:restore.codexHome,pauseForSigningMaintenance:true}),
      assertNamedDisabled:async()=>{
        const entries=await readdir(resolve(home,'sessions'),{withFileTypes:true});
        const names=entries.filter(entry=>entry.isDirectory()&&/^[a-z][a-z0-9-]{0,47}$/.test(entry.name));
        if(names.length!==1)throw Error('relay_signing_maintenance_session_scope_unavailable');
        const registration=await readNamedSession(home,names[0]!.name);
        if(!registration||registration.enabled||registration.identity.organizationId!==config.organizationId
          ||registration.identity.deviceId!==config.deviceId||registration.identity.workspaceId!==selected.workspaceId)
          throw Error('relay_signing_maintenance_session_scope_unavailable');
        try{await lstat(resolve(home,'sessions',names[0]!.name,'service.lock'));
          throw Error('relay_signing_maintenance_session_lock_requires_reconciliation');
        }catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
      },
      assertRecoveredTrust:async(previousGeneration:number)=>{
        const current=await readDeviceConfig(),keyset=current?.serverSigningKeyset;
        if(!current||current.organizationId!==config.organizationId||current.deviceId!==config.deviceId
          ||current.hqUrl!==config.hqUrl||current.relayUrl!==config.relayUrl||current.enrolledAt!==config.enrolledAt
          ||current.connectionMode!==config.connectionMode
          ||current.installationId!==config.installationId||current.publicKeyEd25519!==config.publicKeyEd25519
          ||current.setupClaimReference!==config.setupClaimReference||current.setupClaimRepositoryFingerprint!==config.setupClaimRepositoryFingerprint
          ||!keyset||keyset.generation<=previousGeneration||!validateTrustedServerSigningKeysetContract(keyset).ok
          ||!verifyInitialServerSigningKeyset(keyset,createPublicKey({key:{kty:'OKP',crv:'Ed25519',x:current.serverPublicKeyEd25519},format:'jwk'}),current.organizationId).ok)
          throw Error('relay_signing_maintenance_trust_not_recovered');
        await loadDeviceEnrollmentAnchor({config:current,readOnly:true});
      },
      recoverableJournal: startup.backend === 'container-entrypoint' ? recoverableContainerJournal : undefined,
      inspectStartup: async () => {
        const current = await inspectOwnedRelayAutostart(startupOptions);
        if (current.launcher !== expectedLauncher || current.policy !== startup.policy
          || current.workspace !== workspace) throw new Error('relay_upgrade_workspace_conflict');
        return current;
      },
      launcherContents: version => stableRepositoryLauncherContents(version,
        { platform: process.platform, nodeDirectory: dirname(process.execPath), ...(npmCliPath === undefined ? {} : {npmCliPath}),
          ...(providerDirectory.length ? {providerDirectory} : {}) }),
      legacyLauncherContents: version => stableRepositoryLauncherContents(version),
      // A recorded launcher was written for whichever provider was known then, so any protected provider command
      // in its directory passes. Only the launcher this run writes is checked for the set-up providers.
      verifyPriorLaunchers: (version, contents) => verifyRecordedRepositoryLaunchers(version, contents,
        { platform: process.platform, nodePath: process.execPath }),
      recordNextLaunchers: process.platform === 'linux',
      verifyRecoveryLaunchers: (version, contents) => verifyRollbackRepositoryLaunchers(version, contents),
      verifyNextLaunchers: (version, contents) => verifyRollbackRepositoryLaunchers(version, contents, launcherProviders),
      configureStartup: (version, restore) => supervised ? recordRelayAutostartVersion(startupOptions, version) : enableRelayAutostart({ ...startupOptions, workspace,
        launcher: startup.launcher, policy: startup.policy, version,
        ...(restore ? {restoreCodexHome: restore.codexHome}
          : {codexHome: process.platform === 'linux' ? process.env.CODEX_HOME : undefined}) }),
      start: async () => {
        if (!supervised) return startRelayAutostart(startupOptions);
        const command = relayStartupCommand(startup, home);
        proof = watchOwnedChild(spawn(command.file, command.args, { cwd: command.cwd, stdio: 'ignore',
          windowsHide: true, env: relayChildEnvironment() })).exited;
      },
      stop: async () => {
        if (supervised) return stopSupervised();
        await assertSessionsStopped();
        const activationLocks = resolve(home, 'registry', 'skill-activation-locks');
        const locks = await readdir(activationLocks).catch(error => {
          if (error.code === 'ENOENT') return []; throw error;
        });
        for (const lock of locks) {
          if (lock.endsWith('.lock') && await pidProcessState(resolve(activationLocks, lock)) !== 'stopped') {
            throw new Error('relay_upgrade_work_in_progress: recovery must wait for a safe task boundary.');
          }
        }
        const binding = await readFile(resolve(home, 'relay', 'supervisor-workspace.json'), 'utf8')
          .then(value => JSON.parse(value)).catch(() => null);
        if (await relaySupervisorProcessState(home) !== 'stopped'
          && binding?.workspaceId !== selected.workspaceId) throw new Error('relay_upgrade_process_unverified');
        await stopRelayAutostart(startupOptions);
        const stopped = await relayStop() as Record<string, unknown>;
        if (stopped.ok !== true) throw new Error('relay_upgrade_stop_unconfirmed');
      },
      verify: async (version, since) => {
        // The first poll of a slow computer can take minutes; a failure would undo a good upgrade.
        for (let attempt = 0; attempt < 300; attempt++) {
          const read = (name: string) => readFile(resolve(home, 'relay', name), 'utf8').catch(() => 'null');
          const supervisorPid = Number((await read('supervisor.pid')).trim());
          const relayPid = Number((await read('relay.pid')).trim());
          const supervisor = JSON.parse(await read('supervisor-workspace.json'));
          const lastPoll = JSON.parse(await read('last-successful-poll.json'));
          if (await relaySupervisorProcessState(home) === 'running' && await relayProcessState(home) === 'running'
            && relayRuntimeObservationReady({ version, workspaceId: selected.workspaceId, since,
              supervisorPid, relayPid, supervisor, lastPoll, allowLegacyPoll: version !== VERSION })) return;
          if (attempt < 299) await new Promise(resolveWait => setTimeout(resolveWait, 1000));
        }
        throw new Error('relay_upgrade_receiver_unconfirmed');
      },
    }).finally(() => proof ? stopSupervised() : undefined);
    const validation = await validateContract(resolve(fileURLToPath(new URL('.', import.meta.url)), 'schemas'),
      maintenance?'https://schemas.dharma-ai.io/local-signing-maintenance-upgrade/v1'
        :'https://schemas.dharma-ai.io/local-relay-upgrade/v1', receipt);
    if (!validation.ok) throw new Error('relay_upgrade_receipt_invalid');
    // The launcher now carries these directories; the next setup or upgrade keeps them from this record (K1).
    // A record that cannot be written leaves nothing kept next time; it never fails a completed upgrade.
    if (!flags.has('rollback') && (receipt as {state?: unknown}).state === 'completed') {
      await recordSetUpProviderDirectories({home, workspace, providerDirectory}).catch(() => {});
    }
    return receipt;
  });
}

export async function waitForRelayReadiness(options: {
  processState?: () => Promise<'running' | 'stopped' | 'unknown'>;
  probe?: () => Promise<Awaited<ReturnType<typeof probeRelayConnection>>>;
  attempts?: number;
  delayMs?: number;
  wait?: (delayMs: number) => Promise<void>;
  expectedVersion?: string;
} = {}) {
  const processState = options.processState || relayProcessState;
  const probe = options.probe || probeRelayConnection;
  const attempts = options.attempts || 80;
  const delayMs = options.delayMs ?? 250;
  const wait = options.wait || ((durationMs: number) => new Promise<void>((resolveWait) => setTimeout(resolveWait, durationMs)));
  let lastState: 'running' | 'stopped' | 'unknown' = 'unknown';
  let acknowledgementPending = false;

  for (let attempt = 0; attempt < attempts; attempt += 1) {
    lastState = await processState();
    if (lastState === 'running') {
      try {
        const acknowledged = await probe();
        if (!acknowledged.connected) throw new Error('Relay session is not connected.');
        if (options.expectedVersion && acknowledged.relayVersion !== options.expectedVersion) {
          throw new Error(`relay_version_mismatch:${acknowledged.relayVersion}:${options.expectedVersion}`);
        }
        return { state: 'running' as const, probe: acknowledged };
      } catch (error) {
        if (String((error as Error).message).startsWith('relay_version_mismatch:')) throw error;
        acknowledgementPending = true;
      }
    }
    if (attempt < attempts - 1) await wait(delayMs);
  }

  const reason = acknowledgementPending ? 'relay_session_unacknowledged' : `relay_process_${lastState}`;
  throw new Error(`The outbound relay did not become ready after bootstrap (${reason}).`);
}

async function startRelayDaemon(policyPath: string) {
  const hostScope = currentBootstrapHostScope();
  const step = <T>(operation: () => Promise<T>) => hostScope ? hostScope.step(operation) : operation();
  await hostScope?.assert();
  const config = await readDeviceConfig();
  if (!config) throw new Error('Relay startup requires current device enrollment.');
  const policy = await loadOrganizationPolicy(policyPath);
  const workspaceId = policy.serverAuthorization?.workspaceId;
  const selected = (await registry()).find(row => row.workspaceId === workspaceId
    && row.organizationId === config.organizationId && resolve(row.path, '.dharma', 'approved-policy.json') === policyPath);
  if (!selected) throw new Error('Relay policy must belong to this enrolled repository.');
  await assertBootstrapHostSource(selected.path, String(selected.repositoryRemoteHash || ''));
  const alreadyRunning = await relayProcessState() === 'running';
  const supervisorState = await relaySupervisorProcessState();
  if (supervisorState === 'unknown') throw new Error('Relay supervisor process state is unknown.');
  const startup = await step(() => relayAutostartStatus({ home: dharmaHome() }));
  const hostPending = startup.restartCoverage === 'wsl-host-logon' && startup.hostLifecycle !== 'running';
  const ownedSupervisorReady = async () => {
    if (await relaySupervisorProcessState() !== 'running') return false;
    const pid = Number((await readFile(resolve(dharmaHome(), 'relay', 'supervisor.pid'), 'utf8')
      .catch(() => '0')).trim());
    const binding = await readFile(resolve(dharmaHome(), 'relay', 'supervisor-workspace.json'), 'utf8')
      .then(value => JSON.parse(value) as { pid: number; policyPath: string; version?: string;
        organizationId?: string; deviceId?: string; standardRepositories?: boolean }).catch(() => null);
    if (!Number.isSafeInteger(pid) || pid < 1 || binding?.pid !== pid) return false;
    if (binding.version !== VERSION || !binding.standardRepositories) {
      // relay upgrade needs an owned startup entry; a relay started after a skipped autostart has none.
      throw new Error(startup.backend === null
        ? 'relay_runtime_upgrade_required: this relay runs without autostart; stop it with .dharma/bin/dharma relay stop in the repository, then run setup again.'
        : 'relay_runtime_upgrade_required: safely stop and upgrade the existing startup-anchor relay; do not retarget a working receiver.');
    }
    if (binding.organizationId !== config.organizationId || binding.deviceId !== config.deviceId) {
      throw new Error('relay_workspace_conflict: the active supervisor belongs to another enrollment.');
    }
    return true;
  };
  if (supervisorState === 'running' && hostPending) {
    if (!await ownedSupervisorReady()) throw new Error('relay_supervisor_owner_unconfirmed',
      {cause: new Error('setup_runtime_process_unconfirmed')});
    throw new Error('relay_startup_owner_transition_required: stop this verified device relay with dharma relay stop before resuming bootstrap; do not start a second supervisor.',
      {cause: new Error('setup_runtime_startup_unconfirmed')});
  }
  if (supervisorState === 'stopped' || hostPending) {
    const startupBackend = startup.backend;
    // A setup turn cannot own a supervisor intended to outlive that turn.
    // launchd already runs this entry and restarts it forever; a detached supervisor beside it would only hold its lock.
    if (hostScope || startupBackend === 'container-entrypoint' || startupBackend === 'systemd-user'
      || startupBackend === 'launchd-user' && startup.state === 'enabled') {
      await step(() => startRelayAutostart({ home: dharmaHome() }));
    } else {
      await step(async () => {
        const child = spawn(process.execPath, [fileURLToPath(import.meta.url), 'relay', 'supervise', '--policy', policyPath], {
          cwd: dirname(dirname(policyPath)), detached: !hostScope, stdio: 'ignore', env: relayChildEnvironment(), windowsHide: true,
        });
        if (hostScope) captureBootstrapHostChild(hostScope, child);
        else child.unref();
      });
    }
  }
  let supervisorReady = false;
  // The macOS entry starts through npm, which can download the release first.
  const attempts = startup.backend === 'launchd-user' ? 480 : 80;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    await hostScope?.assert();
    if (await ownedSupervisorReady()) {
      supervisorReady = true;
      break;
    }
    if (attempt < attempts - 1) await new Promise((resolveWait) => setTimeout(resolveWait, 250));
  }
  if (!supervisorReady) throw new Error('The relay supervisor did not become ready after bootstrap.');
  // A relay that was already running may sit in its credential retry after this setup changed the enrollment.
  // A wake that cannot be written (a rename refused on Windows) only delays the relay; it never fails setup.
  if (alreadyRunning) await step(() => wakeRepositoryRelays(dharmaHome())).catch(() => {
    process.stderr.write('The running relay could not be woken; it retries on its own schedule.\n');
  });
  const readiness = await waitForRelayReadiness({ expectedVersion: VERSION, attempts: 120, delayMs: 1000, processState: async () => {
    await hostScope?.assert();
    if (await relayProcessState() !== 'running') return 'stopped';
    const pid = Number((await readFile(resolve(dharmaHome(), 'relay', 'relay.pid'), 'utf8')).trim());
    const poll = await readFile(resolve(dharmaHome(), 'relay', 'repositories', selected.workspaceId,
      'last-successful-poll.json'), 'utf8').then(value => JSON.parse(value)).catch(() => null);
    return repositoryRelayObservationReady({ observation: poll, workspaceId: selected.workspaceId,
      version: VERSION, pid }) ? 'running' : 'stopped';
  } }).catch(async (error: unknown) => {
    // A relay that cannot read the device key loops under its supervisor; name that cause for setup.
    const cause = setupRelayIdentityStoreCause((await currentSessionOpenFailure().catch(() => null))?.code);
    throw cause && error instanceof Error ? new Error(error.message, { cause: new Error(cause, { cause: error }) }) : error;
  });
  await hostScope?.assert();
  return { started: !alreadyRunning, supervisor: 'running' as const, ...readiness };
}

async function supervisedDemoCycle(registration: DemoWatchRegistration, signal: AbortSignal) {
  signal.throwIfAborted();
  const workspace = await realpath(registration.workspace);
  if (workspace !== registration.workspace) throw new Error('Demo watch checkout is no longer canonical.');
  const root = await gitValue(workspace, ['rev-parse', '--show-toplevel']);
  if (registration.knowledgeOnly) {
    if (root) throw Object.assign(new Error('Demo knowledge-only workspace became a Git checkout.'),
      { code: 'demo_watch_workspace_changed' });
  } else {
    const remote = await gitValue(workspace, ['config', '--get', 'remote.origin.url']);
    if (!root || !remote || normalizeGitRemoteIdentity(remote) !== registration.normalizedRepository) {
      throw Object.assign(new Error('Demo watch repository binding changed.'), { code: 'demo_watch_repository_changed' });
    }
  }
  const scope = { hqUrl: registration.hqUrl, organizationId: registration.organizationId,
    repositoryId: registration.repositoryId, normalizedRepository: registration.normalizedRepository,
    installationId: await loadOrCreateInstallationId(), stateRoot: dharmaHome() };
  const nativeDirectory = registration.provider === 'codex' ? resolve(workspace, '.agents', 'skills')
    : registration.provider === 'claude' ? resolve(workspace, '.claude', 'skills')
      : nativeSkillDirectory(registration.provider);
  return withDemoDeviceLock(scope, async () => {
    signal.throwIfAborted();
    const deps = await createDemoDeviceTransport(scope, { fetcher: (url, options) => {
      signal.throwIfAborted();
      return fetch(url, { ...options,
        signal: options?.signal ? AbortSignal.any([options.signal, signal]) : signal });
    } });
    return demoRepositoryPackage({ scope, workspace, provider: registration.provider,
      knowledgeOnly: registration.knowledgeOnly,
      nativeSkillDirectory: nativeDirectory }, deps);
  });
}

async function relaySupervise(flags: Map<string, string | boolean>) {
  const demoOnly = flags.has('demo-only');
  if (demoOnly && flags.has('policy')) throw new Error('Demo-only supervision cannot select a standard policy.');
  const policyPath = demoOnly ? null : resolve(required(flags, 'policy'));
  const config = policyPath ? await readDeviceConfig() : null;
  const policyWorkspace = policyPath ? dirname(dirname(policyPath)) : null;
  const selectedWorkspace = policyPath && config && policyWorkspace
    ? selectDeviceWorkspace(await registry(), {
      organizationId: config.organizationId, deviceId: config.deviceId, path: policyWorkspace,
    }) : null;
  if (policyPath) {
    if (!config) throw new Error('Relay supervision requires an enrolled device.');
    if (!selectedWorkspace) throw new Error('Relay policy must be the canonical policy of one registered workspace.');
    if (resolve(selectedWorkspace.path, '.dharma', 'approved-policy.json') !== policyPath) {
      throw new Error('Relay policy must be the canonical policy of one registered workspace.');
    }
  } else if (!(await listDemoWatchRegistrations(dharmaHome())).length) {
    throw new Error('Relay supervision requires at least one registered Demo repository.');
  }
  const releaseLease = await acquireRelaySupervisorLease();
  const bindingPath = resolve(dharmaHome(), 'relay', 'supervisor-workspace.json');
  const controller = new AbortController();
  let stopRequested = false;
  const stop = () => { stopRequested = true; controller.abort(); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  const services: Promise<unknown>[] = [];
  const health = createDemoWatchHealthRecorder({ home: dharmaHome(), pid: process.pid, version: VERSION });
  try {
    await writeJsonAtomic(bindingPath, { pid: process.pid, workspaceId: selectedWorkspace?.workspaceId ?? null,
      policyPath, demoWatches: true, version: VERSION, standardRepositories: Boolean(policyPath),
      organizationId: config?.organizationId ?? null, deviceId: config?.deviceId ?? null });
    const demo = runDemoSupervisor({ signal: controller.signal,
      list: () => listDemoWatchRegistrations(dharmaHome()), cycle: (registration, signal) => {
        if (!health.available(demoWatchRegistrationKey(registration))) {
          throw Object.assign(new Error('Demo watch health storage is unavailable.'),
          { code: 'demo_watch_health_unavailable' });
        }
        return supervisedDemoCycle(registration, signal);
      },
      onObservation: observation => {
        health.record(observation);
        process.stderr.write(`${JSON.stringify({ event: 'demo_watch_cycle', ...observation })}\n`);
      },
    });
    services.push(demo);
    const standard: ReturnType<typeof superviseRelay> = policyPath ? superviseRelay({
      signal: controller.signal,
      start: () => spawn(process.execPath, [fileURLToPath(import.meta.url), 'relay', 'start', '--policy', policyPath], {
        cwd: dirname(dirname(policyPath)),
        stdio: 'ignore',
        env: relayChildEnvironment(), windowsHide: true,
      }),
      onExit: async exit => {
        const path = relayChildFailurePath();
        const previous = await readFile(path, 'utf8').then(value => JSON.parse(value) as unknown).catch(() => null);
        await writeJsonAtomic(path, relayChildExitReceipt({ previous, exit, supervisorPid: process.pid, version: VERSION }));
      },
    }) : Promise.resolve({ restarts: 0 });
    services.push(standard);
    // The next release needs every service of this one stopped.
    void standard.then(result => { if (result.updateReady) controller.abort(); }, () => undefined);
    const sessions = policyPath ? superviseNamedSessions(controller.signal) : Promise.resolve();
    services.push(sessions);
    // One `sessions watch` per codex_queue name attached on this device: automatic receive needs no manual step.
    const codexWatchers = policyPath ? superviseRelayCodexQueueWatchers(controller.signal) : Promise.resolve();
    services.push(codexWatchers);
    const [demoResult, standardResult] = await Promise.all([demo, standard, sessions, codexWatchers]);
    return { ok: true, stopped: true, restarts: standardResult.restarts, demo: demoResult,
      ...(standardResult.updateReady && !stopRequested ? { updateReady: true } : {}) };
  } finally {
    controller.abort();
    const settled = await Promise.allSettled(services);
    await health.drain();
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    // Preserve ownership records when an owned child may still be running.
    if (settled.some(result => result.status === 'rejected'
      && result.reason instanceof Error && result.reason.message === 'owned_child_stop_unconfirmed')) {
      throw new Error('relay_supervisor_child_stop_unconfirmed');
    }
    const binding = await readFile(bindingPath, 'utf8')
      .then(value => JSON.parse(value) as { pid: number }).catch(() => null);
    if (binding?.pid === process.pid) await rm(bindingPath, { force: true });
    await releaseLease();
  }
}

function cliUpdatePath() { return resolve(dharmaHome(), 'relay', 'cli-update.json'); }

async function readCliUpdate(): Promise<CliUpdateRecord | null> {
  const value = await readFile(cliUpdatePath(), 'utf8').then(text => JSON.parse(text) as unknown).catch(() => null);
  const checked = await validateContract(resolve(fileURLToPath(new URL('.', import.meta.url)), 'schemas'),
    'https://schemas.dharma-ai.io/local-cli-update/v1', value);
  return checked.ok ? value as CliUpdateRecord : null;
}

/** npm as the launcher of this release uses it, outside every repository so that no project setting applies. */
async function runCliUpdateNpm(args: string[], signal?: AbortSignal): Promise<string> {
  const npm = process.platform === 'linux' ? await resolveRepositoryNpmCli() : process.env.npm_execpath;
  if (!npm || !isAbsolute(npm) || basename(npm) !== 'npm-cli.js') throw new Error('cli_update_npm_unavailable');
  const { stdout } = await execFileAsync(process.execPath, [npm, ...args], { cwd: dharmaHome(), env: relayChildEnvironment(),
    encoding: 'utf8', windowsHide: true, timeout: 20 * 60_000, maxBuffer: 1_048_576, ...(signal ? { signal } : {}) });
  return stdout;
}

/** The startup entry that this supervisor runs from, when an automatic update can change it. A container image decides
 * its own version, and a relay that something else starts has no entry to change. */
async function updatableRelayStartup(policyPath: string) {
  const startup = await inspectOwnedRelayAutostart({ home: dharmaHome() }).catch(() => null);
  return startup && startup.backend !== 'container-entrypoint' && startup.policy === policyPath ? startup : null;
}

async function installPreparedCliUpdate(workspace: string): Promise<void> {
  await installCliUpdate({ now: () => new Date(), readRecord: readCliUpdate,
    writeRecord: record => writeJsonAtomic(cliUpdatePath(), record),
    upgrade: async version => {
      try {
        await runCliUpdateNpm(['exec', '--yes', '--umask=077', '--', `@dharma-ai-labs/agent-fabric@${version}`,
          'relay', 'upgrade', '--workspace', workspace, '--apply', '--supervised', '--json']);
        return null;
      } catch (error) {
        const output = error as { stdout?: unknown; stderr?: unknown };
        return /^relay_[a-z_]{1,72}/m.exec(String(output.stderr ?? ''))?.[0]
          ?? (/"state":\s*"rolled_back"/.test(String(output.stdout ?? '')) ? 'relay_upgrade_rolled_back' : 'cli_update_upgrade_failed');
      }
    } });
}

/**
 * Supervises this device's relay and, when its receiver has prepared a newer release, installs that release and hosts it.
 * The process that the service manager watches stays, so there is never more than one process above the supervisor.
 */
async function superviseUpdatingRelay(flags: Map<string, string | boolean>): Promise<Output> {
  for (;;) {
    const result = await relaySupervise(flags);
    if (!result.updateReady) return result;
    const startup = await updatableRelayStartup(resolve(String(flags.get('policy'))));
    if (!startup) continue;
    // Whatever happened to the update, a release must run: Windows does not start this process again.
    await installPreparedCliUpdate(startup.workspace).catch(() => {
      process.stderr.write(`${JSON.stringify({ event: 'cli_update', outcome: 'unrecorded' })}\n`);
    });
    if (process.env.DHARMA_RELAY_HOSTED === '1') return { ok: true, stopped: true, exitCode: RELAY_HOSTED_RESTART_EXIT };
    const controller = new AbortController(), stop = () => controller.abort();
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    try {
      const command = relayStartupCommand(startup, dharmaHome());
      const exitCode = await hostRelay({ signal: controller.signal, start: () => spawn(command.file, command.args, {
        // Windows: only a child without inherited output gets its own console, and this one's console host can have ended.
        cwd: command.cwd, stdio: process.platform === 'win32' ? 'ignore' : ['ignore', 'inherit', 'inherit'], windowsHide: true,
        env: { ...relayChildEnvironment(), DHARMA_RELAY_HOSTED: '1' } }) });
      return { ok: exitCode === 0, stopped: true, exitCode };
    } finally {
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
    }
  }
}

/** A named session answers while it works; one that does not answer counts as working. */
async function namedSessionWorking(): Promise<boolean> {
  const home = dharmaHome();
  const entries = await readdir(resolve(home, 'sessions'), { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[a-z][a-z0-9-]{0,47}$/.test(entry.name)
      || await pidProcessState(resolve(home, 'sessions', entry.name, 'service.lock')) === 'stopped') continue;
    const status = await namedSessionRequest(home, entry.name, { action: 'status' }).catch(() => null) as
      { admission?: { pending?: unknown } } | null;
    if (status?.admission?.pending !== 0) return true;
  }
  return false;
}

/** Calls `handOver` once a newer release is prepared and this receiver may make way for it. Only a receiver of a
 * supervisor of the same release checks: nobody else would install the update. */
async function checkForRelayCliUpdates(input: { signal: AbortSignal; policyPath: string; config: DeviceConfig;
  exclusive: ReturnType<typeof serializeRelayWork>; handOver(): void }): Promise<void> {
  const binding = await readFile(resolve(dharmaHome(), 'relay', 'supervisor-workspace.json'), 'utf8')
    .then(value => JSON.parse(value) as { pid?: unknown; version?: unknown } | null).catch(() => null);
  if (binding?.pid !== process.ppid || binding.version !== VERSION) return;
  let trusted: ReturnType<typeof createActionDecisionPublicKeyResolver> = () => null;
  await runCliUpdateChecks({ signal: input.signal, exclusive: input.exclusive, handOver: input.handOver,
    sessionWorking: namedSessionWorking,
    check: async () => {
      if (!await updatableRelayStartup(input.policyPath)) return 'current';
      const outcome = await checkForCliUpdate({ organizationId: input.config.organizationId, deviceId: input.config.deviceId,
        currentVersion: VERSION, now: () => new Date(), signal: input.signal, readRecord: readCliUpdate,
        writeRecord: record => writeJsonAtomic(cliUpdatePath(), record),
        // The trusted keys can change while the relay runs.
        resolvePublicKey: version => trusted(version),
        poll: async body => {
          const keyset = (await readDeviceConfig())?.serverSigningKeyset;
          trusted = keyset ? createActionDecisionPublicKeyResolver(keyset) : () => null;
          return await (await client({}, 'relay:cli-update')).signedPost('/agent-fabric/cli-release/poll', body) as Record<string, unknown>;
        },
        prepare: release => prepareCliRelease({ ...release, npm: args => runCliUpdateNpm(args, input.signal) }),
        sessionWorking: namedSessionWorking });
      if (outcome !== 'current') process.stderr.write(`${JSON.stringify({ event: 'cli_update', outcome })}\n`);
      return outcome;
    } });
}

/** The relay supervisor's codex_queue watchers. The platform directory is read at most once a minute, and only while a
 * codex_queue name is attached here; when it cannot be read, the local attachments decide, and a definitive 401 or 403
 * (a revoked device) stops every watcher. */
async function superviseRelayCodexQueueWatchers(signal: AbortSignal) {
  let directory: { at: number; states: Map<string, string> | null; revoked: boolean } | null = null;
  const plan = async (): Promise<CodexQueueWatchPlan> => {
    const config = await readDeviceConfig();
    const attachments = (await listSessionAttachments(dharmaHome())).filter(item => item.delivery === 'codex_queue');
    const device = config ? { organizationId: config.organizationId, deviceId: config.deviceId } : null;
    if (!device || !attachments.length) return codexQueueWatchPlan({ attachments, device, directory: null });
    if (!directory || Date.now() - directory.at >= 60_000) {
      try {
        const rows = await readSessionDirectory(await client());
        directory = { at: Date.now(), states: new Map(rows.map(row => [row.name, row.state])), revoked: false };
      } catch (error) {
        const failure = error as { status?: unknown; definitive?: unknown } | null;
        directory = { at: Date.now(), states: directory?.states ?? null,
          revoked: failure?.definitive === true && (failure.status === 401 || failure.status === 403) };
      }
    }
    return codexQueueWatchPlan({ attachments, device, directory: directory.states, revoked: directory.revoked });
  };
  const home = dharmaHome();
  await superviseCodexQueueWatchers({ signal, plan,
    start: async target => startCodexQueueWatcherProcess({ execPath: process.execPath, entry: fileURLToPath(import.meta.url),
      target, codexCommand: await relayVerifiedCodexPath({ env: relayChildEnvironment() }), supervisorPid: process.pid, env: relayChildEnvironment(), home }),
    record: async (name, value) => {
      const at = new Date().toISOString();
      await writeSessionWatchRecord(home, name, 'supervisor', { schema: 'dharma.session-watch-supervisor/v1', name, ...value,
        supervisorPid: process.pid, since: at, updatedAt: at });
    } });
}

async function superviseNamedSessions(signal: AbortSignal) {
  if (process.platform !== 'linux') return;
  const owner = createNamedSessionChildOwner(signal);
  return owner.run(async () => {
    let vault: LocalVault | undefined;
    try {
    while (!signal.aborted) {
      try {
        // The original setup initializes the protected vault before staging.
        // A missing/unavailable store is not permission for a plaintext fallback.
        await access(resolve(dharmaHome(), 'vault', 'vault.sqlite'));
        owner.assert();
        vault ??= await openBootstrapVault({root: resolve(dharmaHome(), 'vault')}) as LocalVault;
        owner.assert();
        await consumeCodexSetupSessions({vault, owner, signal,
          authorize: qualifyCodexSetupSessionRequest,
          onFailure: diagnostic => {
            process.stderr.write(`${JSON.stringify({event: 'named_session_setup_failure', diagnostic})}\n`);
          },
          start: async scope => {
            const request = scope.request;
            const status = await namedSessionCommand('start', new Map<string, string | boolean>([
              ['name', request.name], ['workspace-id', request.workspaceId], ['apply', true]])) as Record<string, unknown>;
            const pid = owner.ownedPid(request.name);
            // It answers, but another process started it, so this relay cannot vouch for it.
            if (!pid && status.ok === true) throw new Error('named_session_startup_not_relay_owned');
            if (!pid || status.ok !== true || status.membershipId !== request.membershipId
              || status.deviceId !== request.deviceId || status.organizationId !== request.organizationId
              || status.workspaceId !== request.workspaceId || status.repositoryBindingId !== request.repositoryBindingId
              || status.endpointId !== request.endpointId || status.provider !== 'codex') {
              throw new Error('setup_session_owner_unconfirmed');
            }
            const [child, supervisor] = await scope.step(() => Promise.all([
              readContainerProcessIdentity(pid), readContainerProcessIdentity(process.pid)]));
            if (child.parentPid !== process.pid || child.uid !== process.getuid!() || supervisor.uid !== process.getuid!()) {
              throw new Error('setup_session_owner_unconfirmed');
            }
            return {state: 'started', bindingId: String(status.bindingId), sessionId: String(status.sessionId),
              sessionPid: pid, supervisorPid: process.pid, sessionStartTicks: child.startTicks, supervisorStartTicks: supervisor.startTicks};
          }});
      } catch {
        if (!signal.aborted) process.stderr.write(`${JSON.stringify({event: 'named_session_setup_pending'})}\n`);
      }
      const root = resolve(dharmaHome(), 'sessions');
      const entries = await readdir(root, { withFileTypes: true }).catch(error => {
        if (error.code === 'ENOENT') return []; throw error;
      });
      for (const entry of entries.slice(0, 50)) {
        if (signal.aborted) break;
        if (!entry.isDirectory() || !/^[a-z][a-z0-9-]{0,47}$/.test(entry.name)) continue;
        try {
          const registration = await readNamedSession(dharmaHome(), entry.name);
          if (!registration?.enabled) continue;
          await namedSessionCommand('start', new Map<string, string | boolean>([
            ['name', registration.name], ['workspace-id', registration.identity.workspaceId], ['apply', true],
          ]));
        } catch (error) {
          // A person may be waiting for this start, and this process may have no log.
          await recordNamedSessionStartFailure(dharmaHome(), entry.name, error).catch(() => {});
          process.stderr.write(`${JSON.stringify({ event: 'named_session_reconnect_pending', name: entry.name })}\n`);
        }
      }
      await new Promise<void>(resolveWait => {
        const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolveWait(); };
        const timer = setTimeout(finish, 10_000); signal.addEventListener('abort', finish, { once: true });
        if (signal.aborted) finish();
      });
    }
    } finally {vault?.close();}
  });
}

/** Standing owner rechecks the exact approved source/device without adopting
 * a caller PID, changing enrollment or contacting another member's device. */
async function qualifyCodexSetupSessionRequest(request: Readonly<LocalCodexSetupSessionRequest>,
  connection?: CodexSetupCheckConnection): Promise<boolean> {
  const owner = currentNamedSessionChildOwner(); if (!owner) return false;
  try {owner.assert(); const qualified = await qualifyCodexSetupSessionSource(request, connection); owner.assert(); return qualified;}
  catch {return false;}
}

async function qualifyCodexSetupSessionSource(request: Readonly<LocalCodexSetupSessionRequest>,
  connection?: CodexSetupCheckConnection): Promise<boolean> {
  try {
    if (process.platform !== 'linux' || request.maximumCostCents !== 1000 || request.maximumTurnCostCents !== 25) return false;
    const config = await readDeviceConfig();
    if (!config || config.deviceId !== request.deviceId || config.organizationId !== request.organizationId
      || normalizeHqUrl(config.hqUrl) !== request.origin || config.setupClaimReference !== request.setupReference
      || config.setupClaimRepositoryFingerprint !== request.repositoryFingerprint) return false;
    const sender = await readContainerProcessIdentity(request.senderPid);
    if (sender.uid !== process.getuid!() || sender.startTicks !== request.senderStartTicks) return false;
    const rows = (await registry()).filter(row => row.path === request.workspaceRoot && row.workspaceId === request.workspaceId
      && row.organizationId === request.organizationId && row.repositoryRemoteHash === request.repositoryFingerprint && row.status === 'active');
    if (rows.length !== 1 || request.name !== `codex-${request.workspaceId.slice(0, 8)}`) return false;
    const item = rows[0]!, role = repositoryRoleScope(item);
    if (role.repositoryBindingId !== request.repositoryBindingId || role.endpointId !== request.endpointId) return false;
    const source = await preflightBootstrapWorkspaceIdentity(request.workspaceRoot);
    if (source.fingerprint !== request.repositoryFingerprint || await realpath(request.workspaceRoot) !== request.workspaceRoot) return false;
    const contract = await loadAgentFabricOnboardingContract();
    if (`sha256:${contract.sha256}` !== request.contractDigest) return false;
    const enrollment = await loadDeviceEnrollmentAnchor({config});
    const device = await enrolledDeviceIdentity(config);
    if (device.publicKeyEd25519 !== enrollment.devicePublicKeyEd25519) return false;
    const policy = await readCurrentWorkspaceAuthorization(async () => {
      const loaded = await loadVerifiedWorkspacePolicy(resolve(request.workspaceRoot, '.dharma', 'approved-policy.json'), request.workspaceId);
      verifyServerAuthorizedPolicy({policy: loaded, publicKeyEd25519: enrollment.serverPublicKeyEd25519,
        organizationId: request.organizationId, workspaceId: request.workspaceId});
      await assertWorkspaceAuthorizationCurrent(request.workspaceId, loaded.serverAuthorization!);
      return loaded;
    });
    if (policy.revision !== request.policyRevision || codexSetupSessionPolicyHash(policy) !== request.policyHash) return false;
    // Every check reads the live policy. A startup reuses only the signed session of its own request for that read.
    if (connection) await connection.read(request, config, () => client(), fabric => fetchRepositorySourceAuthorization(fabric, role));
    else await fetchRepositorySourceAuthorization(await client(), role);
    const existing = await readNamedSession(dharmaHome(), request.name);
    if (existing && (existing.identity.membershipId !== request.membershipId || existing.identity.deviceId !== request.deviceId
      || existing.identity.organizationId !== request.organizationId || existing.identity.workspaceId !== request.workspaceId
      || existing.identity.repositoryBindingId !== request.repositoryBindingId || existing.identity.endpointId !== request.endpointId)) return false;
    return Date.parse(request.issuedAt) <= Date.now() && Date.now() < Date.parse(request.expiresAt);
  } catch {return false;}
}

async function qualifyCodexSetupChildRequest(request: Readonly<LocalCodexSetupSessionRequest>, connection?: CodexSetupCheckConnection) {
  try {
    if (!await qualifyCodexSetupSessionSource(request, connection)) return false;
    const startup = await inspectOwnedRelayAutostart({home: dharmaHome()});
    const parent = await readContainerProcessIdentity(process.ppid);
    // The official container/systemd launcher enters through bin.js; direct
    // supervision enters through index.js in this same qualified package.
    const argv = await verifiedCliProcessArguments(parent, import.meta.url);
    const entrypoint = argv?.[1];
    if (typeof entrypoint !== 'string'
      || ![fileURLToPath(import.meta.url), fileURLToPath(new URL('./bin.js', import.meta.url))].includes(entrypoint)) return false;
    return ['systemd-user', 'container-entrypoint'].includes(startup.backend) && startup.version === VERSION
      && parent.uid === process.getuid!() && canonicalize(argv) === canonicalize([
        process.execPath, entrypoint, 'relay', 'supervise', '--policy', startup.policy]);
  } catch {return false;}
}

// Each reclaim is recorded by the lock module (stderr and the lock folder's reclaims.log). A failure here does not
// undo the stop: the next start reclaims any marker whose owner it can prove gone.
async function reclaimStoppedRelayMarkers(pids: number[]) {
  if (!pids.length) return;
  try { await reclaimStoppedRelayLockMarkers(pids); }
  catch (error) {
    const code = error instanceof Error && /^connection_[a-z_]+$/.test(error.message) ? error.message
      : (error as NodeJS.ErrnoException)?.code ?? 'unknown';
    process.stderr.write(`${JSON.stringify({ event: 'anchor_lock_stop_reclaim_failed', code })}\n`);
  }
}

async function relayStop(): Promise<Output> {
  const home = dharmaHome();
  const supervisor = await relaySupervisorProcessState(home);
  const relay = await relayProcessState(home);
  if (supervisor === 'unknown' || relay === 'unknown') {
    throw new Error('Relay process state is unknown; refusing to signal an unverified process.');
  }
  // On Windows SIGTERM ends a process at once, so a relay can stop inside its lock's recovery-mutex window.
  // Once both processes are confirmed stopped, the markers they left are reclaimed here, not at the next start.
  const stoppedPids: number[] = [];
  for (const [name, state] of [['supervisor', supervisor], ['relay', relay]] as const) {
    if (state !== 'running') continue;
    const pid = Number((await readFile(resolve(home, 'relay', `${name}.pid`), 'utf8').catch(() => '')).trim());
    if (Number.isSafeInteger(pid) && pid > 0) stoppedPids.push(pid);
  }
  const signalProcess = async (name: 'supervisor' | 'relay') => {
    const pidPath = resolve(home, 'relay', `${name}.pid`);
    const pid = Number((await readFile(pidPath, 'utf8')).trim());
    if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('Relay process identifier is invalid.');
    if (!stoppedPids.includes(pid)) stoppedPids.push(pid);
    try { process.kill(pid, 'SIGTERM'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
  };
  let receiverSignaled = false;
  if (supervisor === 'running') await signalProcess('supervisor');
  else if (relay === 'running') {
    await signalProcess('relay');
    receiverSignaled = true;
  }
  for (let attempt = 0; attempt < 120; attempt += 1) {
    const currentSupervisor = await relaySupervisorProcessState(home);
    const currentRelay = await relayProcessState(home);
    if (currentSupervisor === 'unknown' || currentRelay === 'unknown') {
      throw new Error('Relay process state became unknown while stopping.');
    }
    if (currentSupervisor === 'stopped' && currentRelay === 'running' && !receiverSignaled) {
      await signalProcess('relay');
      receiverSignaled = true;
    }
    if (currentSupervisor === 'stopped' && currentRelay === 'stopped') {
      await reclaimStoppedRelayMarkers(stoppedPids);
      return { ok: true, stopped: true, vaultPreserved: true };
    }
    if (attempt < 119) await new Promise(resolveWait => setTimeout(resolveWait, 1_000));
  }
  return { ok: false, stage: 'stopping', vaultPreserved: true };
}

export function providerHintFromEnvironment(env: NodeJS.ProcessEnv = process.env): ProviderId | null {
  if (env.CLAUDECODE === '1' || env.CLAUDE_CODE === '1') return 'claude';
  if (env.CODEX_THREAD_ID || env.CODEX_SESSION_ID || env.CODEX_SANDBOX) return 'codex';
  if (env.AGY_CONFIG_DIR || env.ANTIGRAVITY_CLI === '1') return 'agy';
  if (env.HERMES_HOME || env.HERMES_AGENT === '1') return 'hermes';
  return null;
}

export function providerHintFromProcessArgv(lineage: string[][]): ProviderId | null {
  const executables: Record<string, ProviderId> = {
    agy: 'agy',
    'agy.exe': 'agy',
    claude: 'claude',
    'claude.exe': 'claude',
    codex: 'codex',
    'codex.exe': 'codex',
    hermes: 'hermes',
    'hermes.exe': 'hermes',
  };
  for (const argv of lineage) {
    for (const argument of argv) {
      const provider = executables[basename(argument).toLowerCase()];
      if (provider) return provider;
    }
  }
  return null;
}

async function providerHintFromProcessAncestry(startPid = process.ppid): Promise<ProviderId | null> {
  if (process.platform !== 'linux') return null;
  const lineage: string[][] = [];
  const visited = new Set<number>();
  let pid = startPid;
  for (let depth = 0; depth < 12 && pid > 1 && !visited.has(pid); depth += 1) {
    visited.add(pid);
    try {
      const [cmdline, stat] = await Promise.all([
        readFile(`/proc/${pid}/cmdline`, 'utf8'),
        readFile(`/proc/${pid}/stat`, 'utf8'),
      ]);
      lineage.push(cmdline.split('\0').filter(Boolean));
      const parentMatch = stat.match(/^\d+\s+\(.+\)\s+\S\s+(\d+)/);
      if (!parentMatch) break;
      pid = Number(parentMatch[1]);
    } catch {
      break;
    }
  }
  return providerHintFromProcessArgv(lineage);
}

async function detectBootstrapProvider(workspace: string): Promise<ProviderId> {
  const hinted = providerHintFromEnvironment();
  if (hinted) return hinted;
  const processHint = await providerHintFromProcessAncestry();
  if (processHint) return processHint;
  const candidates = (await Promise.all(providerAdapters.map(async (adapter) => {
    try {
      const sessions = await adapter.discover({
        workspace,
        maximumSessions: 1,
        maximumBytesPerSession: 1_000_000,
        maximumRecordBytes: 250_000,
      });
      const latest = sessions
        .map((session) => Date.parse(session.endedAt))
        .filter(Number.isFinite)
        .sort((left, right) => right - left)[0];
      return latest === undefined ? null : { provider: adapter.providerId, latest };
    } catch {
      return null;
    }
  }))).filter((candidate): candidate is { provider: ProviderId; latest: number } => candidate !== null)
    .sort((left, right) => right.latest - left.latest);
  if (!candidates[0]) {
    throw new Error('Could not detect the active coding harness from this process or a workspace-qualified native session. Run the same command from inside the coding agent.');
  }
  return candidates[0].provider;
}

export function assertBootstrapResumeAuthority(input: {
  flags: Map<string, string | boolean>;
  existing: Pick<DeviceConfig, 'organizationId' | 'hqUrl'> | null;
  organizationId: string;
  hqUrl: string;
}) {
  if (input.flags.has('grant') || input.flags.has('grant-prompt') || input.flags.has('setup-reference') || input.flags.has('replace-existing-enrollment') || !input.flags.has('complete')) {
    throw new Error('Bootstrap resume requires --complete and cannot accept a grant or replace an enrollment.');
  }
  if (!input.existing || input.existing.organizationId !== input.organizationId
    || normalizeHqUrl(input.existing.hqUrl) !== input.hqUrl) {
    throw new Error('Bootstrap resume requires an existing device enrolled to this organization and portal.');
  }
}

/** Planning-only trusted host entry. Effectful admission remains unavailable
 * until the full continuation and native owner lifecycle are qualified. */
export async function bootstrapFromCodexSetup(input: CodexBootstrapHostInput): Promise<Output> {
  try {return await runCodexBootstrapHost(input, prepared => bootstrap(prepared.flags, prepared.scope));}
  catch (error) {
    const safe = new Set(['codex_setup_host_scope_invalid', 'codex_setup_host_scope_unavailable', 'codex_setup_host_context_conflict', 'codex_setup_host_source_mismatch']);
    let code = 'codex_setup_host_operation_failed';
    try {if (error instanceof Error && safe.has(error.message)) code = error.message;} catch {}
    throw new Error(code);
  }
}

/** Native-owner continuation: no caller-selected flags or replacement authority. */
export async function bootstrapFromCodexSetupScope(scope: BootstrapHostScope,
  observeFailure?: CodexSetupFailureObserver): Promise<Output> {
  try {return await runCodexBootstrapHostScope(scope, prepared => run(['bootstrap',
    ...[...prepared.flags].flatMap(([key, value]) => value === true ? [`--${key}`] : [`--${key}`, String(value)]),
  ]));}
  catch (error) {
    if (observeFailure) reportCodexSetupFailure(observeFailure, error, 'bootstrap');
    if (error instanceof Error && error.message === 'setup_session_sender_unavailable') {
      return {ok: false, stage: 'host_setup_unavailable',
        code: 'codex_setup_host_execution_unqualified', effects: false, grantRedeemed: false};
    }
    const safe = new Set(['codex_setup_host_scope_invalid', 'codex_setup_host_scope_unavailable',
      'codex_setup_host_context_conflict', 'codex_setup_host_source_mismatch', 'codex_setup_host_command_mismatch']);
    let code = 'codex_setup_host_operation_failed';
    try {if (error instanceof Error && safe.has(error.message)) code = error.message;} catch {}
    throw new Error(code);
  }
}

type CodexCompletionVault = Pick<ScopedLocalVault, 'recordCodexSetupReadiness' | 'getCodexSetupReadiness'
  | 'getProviderSessionBinding' | 'stageCodexSetupSession' | 'readCodexSetupSession'>;

/** One scope step covers the whole read. The relay replaces its poll file every 30 seconds, and a scope check
 * requalifies the host, so checks between these reads would let a healthy replacement look like a changed file. */
async function readBootstrapRuntimeJson(path: string, scope: BootstrapHostScope) {
  return scope.step(async () => {
    let file: Awaited<ReturnType<typeof open>> | undefined;
    try {
      const before = await lstat(path, {bigint: true});
      if (!before.isFile() || before.isSymbolicLink() || before.nlink !== 1n || before.size > 32_768n
        || before.uid !== BigInt(process.getuid!()) || (before.mode & 0o077n) !== 0n) {
        throw new Error('setup_runtime_state_unconfirmed');
      }
      file = await open(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK);
      const opened = await file.stat({bigint: true});
      const bytes = Buffer.alloc(Number(before.size) + 1);
      const read = await file.read(bytes, 0, bytes.length, 0);
      const after = await file.stat({bigint: true});
      const current = await lstat(path, {bigint: true});
      if (read.bytesRead !== Number(before.size) || [opened, after, current].some(value => !value.isFile()
        || value.nlink !== 1n || value.dev !== before.dev || value.ino !== before.ino || value.size !== before.size
        || value.mtimeNs !== before.mtimeNs || value.ctimeNs !== before.ctimeNs || value.mode !== before.mode
        || value.uid !== before.uid || value.gid !== before.gid)) {
        throw new Error('setup_runtime_state_unconfirmed');
      }
      return JSON.parse(bytes.subarray(0, read.bytesRead).toString('utf8')) as unknown;
    } finally {await file?.close();}
  });
}

/** Actual scoped runtime readback. No callback-supplied ready flag or receipt ID. */
async function observeCodexBootstrapRuntime(prepared: {scope: BootstrapHostScope; intent: Readonly<CodexSetupIntent>;
  flags: Map<string, string | boolean>}, vault: CodexCompletionVault,
  firstLearning: LocalCodexSetupReadiness['firstLearning'], intentDigest?: string,
  requirePostCommitAcknowledgment = false) {
  const {scope, intent} = prepared, workspace = String(prepared.flags.get('workspace'));
  const step = <T>(operation: () => Promise<T>) => scope.step(operation);
  await scope.assert();
  if (process.platform !== 'linux') throw new Error('setup_runtime_route_unqualified');
  const source = await step(() => preflightBootstrapWorkspaceIdentity(workspace));
  await assertBootstrapHostSource(workspace, source.fingerprint);
  const contract = await step(() => loadAgentFabricOnboardingContract());
  if (`sha256:${contract.sha256}` !== intent.contractDigest) throw new Error('setup_runtime_contract_changed');
  const config = await step(() => readDeviceConfig());
  if (!config || config.organizationId !== intent.organizationId || normalizeHqUrl(config.hqUrl) !== intent.origin) {
    throw new Error('setup_runtime_identity_unconfirmed');
  }
  const enrollment = await step(() => loadDeviceEnrollmentAnchor({config, hostScope: scope}));
  const device = await step(() => enrolledDeviceIdentity(config));
  if (device.publicKeyEd25519 !== enrollment.devicePublicKeyEd25519) throw new Error('setup_runtime_identity_unconfirmed');
  const rows = (await step(() => registry())).filter(row => row.path === workspace
    && row.organizationId === intent.organizationId && row.repositoryRemoteHash === intent.repositoryFingerprint && row.status === 'active');
  if (rows.length !== 1 || !rows[0]!.repositoryRole) throw new Error('setup_runtime_repository_unconfirmed');
  const item = rows[0]!, roleScope = repositoryRoleScope(item);
  const currentPolicy = (path: string, workspaceId: string) => readCurrentWorkspaceAuthorization(async () => {
    const loaded = await step(() => loadVerifiedWorkspacePolicy(path, workspaceId));
    verifyServerAuthorizedPolicy({policy: loaded, publicKeyEd25519: enrollment.serverPublicKeyEd25519,
      organizationId: intent.organizationId, workspaceId});
    await step(() => assertWorkspaceAuthorizationCurrent(workspaceId, loaded.serverAuthorization!));
    return loaded;
  });
  const policyPath = resolve(workspace, '.dharma', 'approved-policy.json');
  const policy = await currentPolicy(policyPath, item.workspaceId), policyHash = codexSetupSessionPolicyHash(policy);
  if (policy.revision !== intent.policyRevision) throw new Error('setup_runtime_policy_changed');
  const signed = await step(() => activeSkillAuthorization('codex', item.workspaceId, roleScope.repositoryAgentId, config));
  const anchor = await step(() => loadActiveSkillAuthorizationAnchor({config, workspaceId: item.workspaceId,
    organizationAgentId: roleScope.repositoryAgentId, provider: 'codex', fresh: true, hostScope: scope}));
  if (!signed || !anchor || signed.bundleId !== anchor.bundleId) throw new Error('setup_runtime_package_unconfirmed');
  const installation = await step(() => verifyAgentFabricSkillInstallation({provider: 'codex', workspace}));
  const content = await step(() => readNamedSessionPackageContent(installation, true));
  if (!installation.ready || content.bundleId !== signed.bundleId || content.bundleHash !== signed.bundleHash) {
    throw new Error('setup_runtime_package_unconfirmed');
  }
  const fabric = await step(() => client());
  const roles = await step(() => discoverRepositoryRoleMetadata(fabric, roleScope));
  const peers = roles.discovery?.peers as Array<Record<string, unknown>> | undefined;
  const own = peers?.filter(peer => peer.endpointId === roleScope.endpointId && peer.workspaceId === item.workspaceId);
  if (own?.length !== 1 || own[0]!.provider !== 'codex' || own[0]!.revision !== item.repositoryRole!.revision
    || sha256(canonicalize({roleName: own[0]!.roleName, description: own[0]!.description,
      questionCategories: own[0]!.questionCategories})) !== item.repositoryRole!.profileHash) {
    throw new Error('setup_runtime_role_unconfirmed');
  }
  const name = `codex-${item.workspaceId.slice(0, 8)}`;
  const session = await step(() => readNamedSession(dharmaHome(), name));
  if (!session?.enabled || session.identity.membershipId !== intent.recipientMembershipId
    || session.identity.deviceId !== config.deviceId || session.identity.organizationId !== intent.organizationId
    || session.identity.workspaceId !== item.workspaceId || session.identity.endpointId !== roleScope.endpointId
    || session.identity.repositoryBindingId !== roleScope.repositoryBindingId) throw new Error('setup_runtime_session_unconfirmed');
  const binding = await step(() => vault.getProviderSessionBinding(session.bindingId, session.identity));
  if (!binding || binding.owner !== 'dharma_bridge' || binding.workspaceRoot !== workspace
    || binding.bindingId !== session.bindingId || Object.entries(session.identity).some(([key, value]) =>
      binding[key as keyof typeof binding] !== value)
    || Date.parse(binding.expiresAt) <= Date.now()) throw new Error('setup_runtime_session_unconfirmed');
  const remote = await step(() => fabric.signedPost('/agent-fabric/provider-sessions', {
    schema: 'dharma.provider-session-registration/v1', action: 'inspect', provider: 'codex', mode: 'bridge_owned',
    workspaceId: item.workspaceId, endpointId: roleScope.endpointId, repositoryBindingId: roleScope.repositoryBindingId,
    bindingId: session.bindingId, expectedRevision: 0, leaseSeconds: 60,
  }));
  if (!isNamedSessionOwnerReceipt(remote, session.bindingId, session.identity)) throw new Error('setup_runtime_session_unconfirmed');
  const native = await step(() => namedSessionCommand('readiness', new Map<string, string | boolean>([
    ['name', name], ['workspace-id', item.workspaceId],
  ]))) as Record<string, unknown>;
  const nativeSkill = parseNamedCodexSkillObservation(native.nativeSkill);
  if (native.ok !== true || native.name !== name || native.bindingId !== binding.bindingId || native.sessionId !== binding.sessionId
    || Object.entries(session.identity).some(([key, value]) => native[key] !== value)
    || (Object.keys(content) as Array<keyof typeof content>).some(key => nativeSkill[key] !== content[key])) {
    throw new Error('setup_runtime_session_unconfirmed');
  }
  const startup = await step(() => inspectOwnedRelayAutostart({home: dharmaHome()}));
  const startupState = await step(() => relayAutostartStatus({home: dharmaHome()}));
  if (!['systemd-user', 'container-entrypoint'].includes(startup.backend) || startupState.state !== 'enabled'
    || startupState.backend !== startup.backend || startup.version !== VERSION || startupState.version !== VERSION
    || resolve(startup.workspace) !== startup.workspace
    || startup.policy !== resolve(startup.workspace, '.dharma', 'approved-policy.json')
    || startup.launcher !== resolve(startup.workspace, '.dharma', 'bin', 'dharma')
    || startup.backend === 'container-entrypoint' && startupState.lifecycle !== 'running'
    || startupState.restartCoverage === 'wsl-host-logon' && startupState.hostLifecycle !== 'running') {
    throw new Error('setup_runtime_startup_unconfirmed');
  }
  // A standard relay can retain another repository as its same-device anchor.
  // Verify that anchor independently; selected-repository evidence stays scoped.
  const anchorRows = await step(() => registry());
  const startupItem = selectDeviceWorkspace(anchorRows, {organizationId: intent.organizationId,
    deviceId: config.deviceId, path: startup.workspace});
  if (!startupItem || startupItem.status !== 'active' || startupItem.routeHash !== sha256(startup.workspace)) {
    throw new Error('setup_runtime_startup_unconfirmed');
  }
  const startupRoute = canonicalize({workspaceId: startupItem.workspaceId, path: startupItem.path,
    routeHash: startupItem.routeHash, repositoryRemoteHash: startupItem.repositoryRemoteHash, status: startupItem.status});
  const startupPolicy = await currentPolicy(startup.policy!, startupItem.workspaceId);
  const startupSnapshot = canonicalize(startup), startupStateSnapshot = canonicalize(startupState);
  const startupPolicyHash = codexSetupSessionPolicyHash(startupPolicy);
  const pidFrom = async (path: string) => {
    const value = await readBootstrapRuntimeJson(path, scope);
    if (!Number.isSafeInteger(value) || Number(value) < 1 || Number(value) > 2147483647) {
      throw new Error('setup_runtime_process_unconfirmed');
    }
    return Number(value);
  };
  const home = dharmaHome(), entry = fileURLToPath(import.meta.url);
  const supervisorPid = await pidFrom(resolve(home, 'relay', 'supervisor.pid'));
  const relayPid = await pidFrom(resolve(home, 'relay', 'relay.pid'));
  const sessionPid = await pidFrom(resolve(namedSessionPaths(home, name).root, 'service.lock'));
  const processes = await step(() => Promise.all([supervisorPid, relayPid, sessionPid].map(pid => readContainerProcessIdentity(pid))));
  const verifiedArgv = await step(() => Promise.all(processes.map(value => verifiedCliProcessArguments(value, import.meta.url))));
  if (verifiedArgv.some(value => value === null)) throw new Error('setup_runtime_process_unconfirmed');
  const supervisorEntry = verifiedArgv[0]?.[1];
  if (typeof supervisorEntry !== 'string'
    || ![entry, fileURLToPath(new URL('./bin.js', import.meta.url))].includes(supervisorEntry)) {
    throw new Error('setup_runtime_process_unconfirmed');
  }
  const argv = [[process.execPath, supervisorEntry, 'relay', 'supervise', '--policy', startup.policy],
    [process.execPath, entry, 'relay', 'start', '--policy', startup.policy],
    [process.execPath, entry, 'sessions', 'serve', '--name', name, '--workspace-id', item.workspaceId, '--apply']];
  if (processes.some((value, i) => value.uid !== process.getuid!() || !/^\d+$/.test(value.startTicks)
    || canonicalize(verifiedArgv[i]) !== canonicalize(argv[i])
      && (i !== 2 || canonicalize(verifiedArgv[i]) !== canonicalize([...argv[i]!, '--setup-handoff']))) || processes[1]!.parentPid !== supervisorPid
    || processes[2]!.parentPid !== supervisorPid) {
    throw new Error('setup_runtime_process_unconfirmed');
  }
  if (intentDigest !== undefined || processes[2]!.argv.includes('--setup-handoff')) {
    if (!intentDigest || !/^sha256:[a-f0-9]{64}$(?![\s\S])/.test(intentDigest)) throw new Error('setup_runtime_session_unconfirmed');
    const handoff = await step(() => vault.readCodexSetupSession(intent.operationId, intentDigest));
    const request = handoff?.request, result = handoff?.result;
    const acceptedAt = typeof handoff?.acceptedAt === 'string' ? Date.parse(handoff.acceptedAt) : NaN;
    const resultRecordedAt = typeof handoff?.resultRecordedAt === 'string' ? Date.parse(handoff.resultRecordedAt) : NaN;
    if (handoff?.state !== 'accepted' || !request || result?.state !== 'started'
      || !Number.isFinite(acceptedAt) || !Number.isFinite(resultRecordedAt)
      || new Date(acceptedAt).toISOString() !== handoff.acceptedAt
      || new Date(resultRecordedAt).toISOString() !== handoff.resultRecordedAt
      || acceptedAt < Date.parse(request.issuedAt) || acceptedAt >= Date.parse(request.expiresAt)
      || resultRecordedAt < acceptedAt || resultRecordedAt >= Date.parse(request.expiresAt)
      || request.setupReference !== intent.setupReference || request.membershipId !== intent.recipientMembershipId
      || request.organizationId !== intent.organizationId || request.deviceId !== config.deviceId
      || request.workspaceId !== item.workspaceId || request.workspaceRoot !== workspace || request.name !== name
      || request.repositoryBindingId !== roleScope.repositoryBindingId || request.endpointId !== roleScope.endpointId
      || request.repositoryFingerprint !== intent.repositoryFingerprint || request.policyRevision !== intent.policyRevision
      || request.scopeDigest !== intent.scopeDigest || request.contractDigest !== intent.contractDigest
      || result.bindingId !== binding.bindingId || result.sessionId !== binding.sessionId || result.sessionPid !== sessionPid
      || result.supervisorPid !== supervisorPid || result.sessionStartTicks !== processes[2]!.startTicks
      || result.supervisorStartTicks !== processes[0]!.startTicks) throw new Error('setup_runtime_session_unconfirmed');
    if (requirePostCommitAcknowledgment) assertCodexSetupSessionPostCommitAcknowledged(scope, {
      request, result, acceptedAt: handoff.acceptedAt!, resultRecordedAt: handoff.resultRecordedAt!,
    });
  }
  const supervisor = await readBootstrapRuntimeJson(resolve(home, 'relay', 'supervisor-workspace.json'), scope) as Record<string, unknown>;
  if (supervisor.pid !== supervisorPid || supervisor.organizationId !== intent.organizationId || supervisor.deviceId !== config.deviceId
    || supervisor.policyPath !== startup.policy || supervisor.version !== VERSION || supervisor.standardRepositories !== true) {
    throw new Error('setup_runtime_process_unconfirmed');
  }
  const poll = await readBootstrapRuntimeJson(resolve(home, 'relay', 'repositories', item.workspaceId,
    'last-successful-poll.json'), scope) as Record<string, unknown>;
  if (!repositoryRelayObservationReady({observation: poll, workspaceId: item.workspaceId, version: VERSION, pid: relayPid})) {
    throw new Error('setup_runtime_poll_unconfirmed');
  }
  const currentContent = await step(async () => readNamedSessionPackageContent(
    await verifyAgentFabricSkillInstallation({provider: 'codex', workspace}), true));
  if ((Object.keys(content) as Array<keyof typeof content>).some(key => currentContent[key] !== content[key])) {
    throw new Error('setup_runtime_package_changed');
  }
  const currentProcesses = await step(() => Promise.all([supervisorPid, relayPid, sessionPid].map(pid => readContainerProcessIdentity(pid))));
  if (processes.some((value, i) => canonicalize(value) !== canonicalize(currentProcesses[i]))) throw new Error('setup_runtime_process_changed');
  const currentStartup = await step(() => inspectOwnedRelayAutostart({home}));
  const currentStartupState = await step(() => relayAutostartStatus({home}));
  const currentStartupItem = selectDeviceWorkspace(await step(() => registry()), {organizationId: intent.organizationId,
    deviceId: config.deviceId, path: startup.workspace});
  const currentConfig = await step(() => readDeviceConfig());
  if (canonicalize(currentStartup) !== startupSnapshot || canonicalize(currentStartupState) !== startupStateSnapshot
    || !currentStartupItem || canonicalize({workspaceId: currentStartupItem.workspaceId, path: currentStartupItem.path,
      routeHash: currentStartupItem.routeHash, repositoryRemoteHash: currentStartupItem.repositoryRemoteHash,
      status: currentStartupItem.status}) !== startupRoute
    || !currentConfig || currentConfig.deviceId !== config.deviceId || currentConfig.organizationId !== intent.organizationId
    || normalizeHqUrl(currentConfig.hqUrl) !== intent.origin) throw new Error('setup_runtime_startup_changed');
  const currentStartupPolicy = await currentPolicy(startup.policy!, startupItem.workspaceId);
  if (codexSetupSessionPolicyHash(currentStartupPolicy) !== startupPolicyHash) throw new Error('setup_runtime_startup_changed');
  // The proof outlasts one renewal, so the authorization loaded first may be superseded by now. Only the same policy
  // content under a current authorization confirms it; the receipt still ends with the authorization loaded first.
  const currentItemPolicy = await currentPolicy(policyPath, item.workspaceId);
  if (codexSetupSessionPolicyHash(currentItemPolicy) !== policyHash) throw new Error('setup_runtime_policy_changed');
  return parseLocalCodexSetupReadiness({schema: 'dharma.local-codex-setup-readiness/v1',
    operationId: intent.operationId, organizationId: intent.organizationId, membershipId: session.identity.membershipId,
    deviceId: config.deviceId, workspaceId: item.workspaceId, repositoryBindingId: roleScope.repositoryBindingId,
    repositoryAgentId: roleScope.repositoryAgentId, endpointId: roleScope.endpointId, sessionBindingId: binding.bindingId,
    sessionId: binding.sessionId, repositoryFingerprint: intent.repositoryFingerprint, policyRevision: policy.revision,
    policyHash, manifestHash: content.manifestHash, catalogHash: content.catalogHash,
    bundleId: content.bundleId, bundleHash: content.bundleHash, activeReceiptHash: anchor.receiptHash,
    roleRevision: item.repositoryRole!.revision, roleProfileHash: item.repositoryRole!.profileHash, nativeSkillHash: content.skillsHash,
    contractDigest: intent.contractDigest, cliVersion: VERSION, relayPid, relayPolledAt: poll.at,
    startupBackend: startup.backend, firstLearning, verifiedAt: new Date().toISOString(),
    expiresAt: new Date(Math.min(Date.parse(intent.expiresAt), Date.parse(policy.serverAuthorization!.expiresAt),
      Date.parse(startupPolicy.serverAuthorization!.expiresAt),
      Date.parse(binding.expiresAt), signed.expiresAt ? Date.parse(signed.expiresAt) : Infinity)).toISOString()});
}

/** Trusted native host composition, not an MCP/model/peer tool. */
export async function createCodexBootstrapCompletionOwner(scope: BootstrapHostScope, vault: CodexCompletionVault,
  observeFailure?: CodexSetupFailureObserver) {
  const prepared = await runCodexBootstrapHostScope(scope, async value => value);
  let firstLearning: LocalCodexSetupReadiness['firstLearning'] | undefined;
  const readiness = createCodexSetupReadinessOwner({intent: prepared.intent,
    workspace: String(prepared.flags.get('workspace')), scope, vault,
    observe: async (_intent, _scope, retained, intentDigest) => {
      const disposition = firstLearning ?? retained?.firstLearning;
      if (!disposition) throw new Error('setup_runtime_first_learning_unconfirmed');
      // Keep the original execution's disposition; reobserve all live state.
      try {
        return await runCodexBootstrapHostScope(scope, current => observeCodexBootstrapRuntime(
          current, vault, disposition, intentDigest, retained === undefined));
      } catch (error) {
        // Verification answers only true or false; execution reports the first observation itself.
        if (retained && observeFailure) reportCodexSetupFailure(observeFailure, error, 'completion');
        throw error;
      }
    }});
  return Object.freeze({
    execute: async (lease: Readonly<CodexSetupExecutionLease>) => {
      try {
        await scope.step(() => assertCodexSetupExecutionLease(lease, prepared.intent));
        const result = await withCodexSetupSessionSender({scope, vault, lease},
          () => bootstrapFromCodexSetupScope(scope, observeFailure)) as Record<string, unknown>;
        await scope.step(() => assertCodexSetupExecutionLease(lease, prepared.intent));
        const workflow = result.workflowReadiness as Record<string, unknown> | undefined;
        if (result.ok !== true || result.stage !== 'complete' || !workflow
          || !['synchronized', 'no_eligible_history', 'denied_disclosure', 'deferred_daily_limit'].includes(String(workflow.firstLearning))) {
          // A startup refusal names its own fixed code; the prefix keeps a later failure with the same code apart.
          const reported = result.stage === 'startup_preflight' ? `startup_preflight:${result.code}` : result.stage;
          if (observeFailure) reportCodexSetupFailure(observeFailure,
            new Error(typeof reported === 'string' ? reported : 'setup_execution_unconfirmed'), 'completion');
          return {state: 'unconfirmed' as const, code: 'setup_execution_unconfirmed' as const};
        }
        firstLearning = workflow.firstLearning as LocalCodexSetupReadiness['firstLearning'];
        return await readiness.record(lease);
      } catch (error) {
        if (observeFailure) reportCodexSetupFailure(observeFailure, error, 'completion');
        throw error;
      } finally {clearCodexSetupSessionPostCommitAcknowledgment(scope);}
    },
    verify: readiness.verify,
  });
}

/** Controller entry: owns the official connection and never accepts a peer transport. */
export async function openCodexBootstrapNativeHost(input: Omit<Parameters<typeof startCodexBootstrapNativeHost>[0],
  'transport' | 'additionalFilesystemRules'> & {expectedAccountEmail: string}) {
  if (currentBootstrapHostScope()) throw new Error('codex_setup_host_context_conflict');
  const {workspace, name, signal, current, reserve, maximumProviderCostCents, expectedAccountEmail,
    initialUserPrompt: suppliedUserPrompt, initialUserPromptBinding: suppliedPromptBinding} = input;
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(name) || typeof reserve !== 'function'
    || !Number.isInteger(maximumProviderCostCents) || maximumProviderCostCents < 1 || maximumProviderCostCents > 10_000) {
    throw new Error('codex_setup_owned_input_invalid');
  }
  const prepared = prepareCodexBootstrapHost({intent: input.intent, workspace, signal, current});
  let initialUserPrompt: string | undefined;
  let initialUserPromptBinding: CodexSetupPromptBinding | undefined;
  try {
    initialUserPromptBinding = suppliedUserPrompt === undefined ? undefined : captureCodexSetupPromptBinding(suppliedPromptBinding);
    initialUserPrompt = captureCodexSetupUserPrompt(suppliedUserPrompt, prepared.intent, initialUserPromptBinding);
    if (initialUserPromptBinding && sourceRepositoryFingerprint(initialUserPromptBinding.repositoryRemoteUrl).fingerprint !== prepared.intent.repositoryFingerprint) {
      throw new Error('codex_setup_public_prompt_invalid');
    }
  }
  catch (error) {prepared.scope.close(); throw error;}
  let connection: Awaited<ReturnType<typeof openCodexSetupOwnedConnection>> | undefined;
  let host: Awaited<ReturnType<typeof startCodexBootstrapNativeHost>> | undefined;
  try {
    await prepared.scope.assert();
    const source = await preflightBootstrapWorkspaceIdentity(workspace);
    const contract = await loadAgentFabricOnboardingContract();
    if (source.fingerprint !== prepared.intent.repositoryFingerprint || `sha256:${contract.sha256}` !== prepared.intent.contractDigest) {
      throw new Error('codex_setup_owned_source_unconfirmed');
    }
    await prepared.scope.assert();
    connection = await openCodexSetupOwnedConnection({workspace, deviceHome: dharmaHome(),
      expectedAccountEmail, signal, current});
    await prepared.scope.assert();
    host = await startCodexBootstrapNativeHost({workspace, name, initialUserPrompt, initialUserPromptBinding,
      intent: prepared.intent, signal, maximumProviderCostCents,
      reserve, current: connection.current, transport: connection.transport,
      additionalFilesystemRules: connection.additionalFilesystemRules});
    await prepared.scope.assert();
    const ownedHost = host, ownedConnection = connection;
    let closing: Promise<void> | undefined;
    const close = () => closing ??= (async () => {
      try {await ownedHost.close();} finally {await ownedConnection.close();}
    })();
    // A terminal native turn must also release its owned transport.
    const settled = ownedHost.settled.then(close, async () => {
      try {await close();} finally {throw new Error('codex_setup_owned_completion_unconfirmed');}
    });
    void settled.catch(() => {});
    return Object.freeze({threadId: host.threadId, turnId: host.turnId, close, settled,
      initialUserPromptSha256: host.initialUserPromptSha256,
      get verifiedCompletion() {return ownedHost.verifiedCompletion;},
      get diagnostics() {return ownedHost.diagnostics;}});
  } catch (error) {
    let cleanupFailed = false;
    try {await host?.close();} catch {cleanupFailed = true;}
    try {await connection?.close();} catch {cleanupFailed = true;}
    if (cleanupFailed) throw new Error('codex_setup_owned_close_unconfirmed');
    // Pass on only a fixed classification, never the private failure itself.
    const {category} = classifyCodexSetupFailure(error, 'bootstrap');
    throw new Error('codex_setup_owned_start_unqualified',
      category === 'setup_runtime_unclassified' ? undefined : {cause: new Error(category)});
  } finally {prepared.scope.close();}
}

/** Prepared controller ingress for the portal's public command, never a shell evaluator. */
export async function openCodexBootstrapFromPortalCommand(input: Parameters<typeof openCodexBootstrapNativeHost>[0]
  & {portalArgs: readonly string[]; initialUserPrompt: string; initialUserPromptBinding: CodexSetupPromptBinding}) {
  if (currentBootstrapHostScope()) throw new Error('codex_setup_host_context_conflict');
  const {workspace, name, signal, current, reserve, maximumProviderCostCents, expectedAccountEmail, initialUserPrompt} = input;
  if (typeof initialUserPrompt !== 'string' || !initialUserPrompt) throw new Error('codex_setup_public_prompt_invalid');
  const initialUserPromptBinding = captureCodexSetupPromptBinding(input.initialUserPromptBinding);
  if (!Array.isArray(input.portalArgs) || input.portalArgs.length > 64) {
    throw new Error('codex_setup_portal_command_mismatch');
  }
  const args = [...input.portalArgs];
  if (args.some(value => typeof value !== 'string' || value.length > 4096 || /[\u0000-\u001f\u007f]/.test(value))) {
    throw new Error('codex_setup_portal_command_mismatch');
  }
  const prepared = prepareCodexBootstrapHost({intent: input.intent, workspace, signal, current});
  try {
    const parsed = parseCliOptions(args);
    const expected = prepared.flags;
    const allowed = new Set([...expected.keys(), 'repository-url-base64url']);
    if (parsed.positional.length !== 1 || parsed.positional[0] !== 'bootstrap'
      || [...parsed.flags.keys()].some(key => !allowed.has(key))
      || [...parsed.repeated.values()].some(values => values.length !== 1)) {
      throw new Error('codex_setup_portal_command_mismatch');
    }
    for (const [key, value] of expected) {
      const supplied = parsed.flags.get(key);
      if (key === 'workspace') {
        if (supplied !== undefined && (typeof supplied !== 'string' || resolve(workspace, supplied) !== workspace)) {
          throw new Error('codex_setup_portal_command_mismatch');
        }
      } else if (key === 'provider') {
        if (supplied !== undefined && supplied !== 'auto' && supplied !== 'codex') throw new Error('codex_setup_portal_command_mismatch');
      } else if (supplied !== value) throw new Error('codex_setup_portal_command_mismatch');
    }
    const selected = parsed.flags.get('repository-url-base64url');
    if (selected !== undefined) {
      if (typeof selected !== 'string' || !/^[A-Za-z0-9_-]+$/.test(selected)) throw new Error('codex_setup_portal_command_mismatch');
      const bytes = Buffer.from(selected, 'base64url'), decoded = bytes.toString('utf8');
      let url: URL, fingerprint: string;
      try {url = new URL(decoded); fingerprint = sourceRepositoryFingerprint(decoded).fingerprint;}
      catch {throw new Error('codex_setup_portal_command_mismatch');}
      if (bytes.toString('base64url') !== selected || !Buffer.from(decoded, 'utf8').equals(bytes)
        || /[\u0000-\u0020\u007f]/.test(decoded) || url.protocol !== 'https:' || url.username || url.password || url.search || url.hash
        || fingerprint !== prepared.intent.repositoryFingerprint) {
        throw new Error('codex_setup_portal_command_mismatch');
      }
    }
    await prepared.scope.assert();
    return await openCodexBootstrapNativeHost({workspace, name, signal, current, reserve, maximumProviderCostCents, initialUserPrompt, initialUserPromptBinding,
      expectedAccountEmail, intent: prepared.intent});
  } finally {prepared.scope.close();}
}

/** Official native-host composition. The caller supplies its already owned
 * transport and qualification, never a vault, executor or readiness callback. */
export async function startCodexBootstrapNativeHost(input: Omit<Parameters<typeof startCodexSetupNativeHost>[0],
  'openJournal' | 'execute' | 'verifyReadiness'>) {
  const root = resolve(dharmaHome(), 'vault');
  let completion: Awaited<ReturnType<typeof createCodexBootstrapCompletionOwner>> | undefined;
  let ownerScope: BootstrapHostScope | undefined;
  let verifiedCompletion: Readonly<{operationId: string; setupReference: string; readinessReceiptId: string}> | undefined;
  const failures: Readonly<CodexSetupFailureDiagnostic>[] = [];
  const observeFailure: CodexSetupFailureObserver = failure => {if (failures.length < 16) failures.push(failure);};
  const host = await startCodexSetupNativeHost({...input,
    openJournal: async scope => {
      let vault: ScopedLocalVault | undefined;
      try {
        await runCodexBootstrapHostScope(scope, async () => {
          // Capture the owned handle before the borrower's post-open check.
          // The original ALS scope selects the scoped LocalVault overload.
          vault = await openBootstrapVault({root}) as ScopedLocalVault;
        });
        completion = await createCodexBootstrapCompletionOwner(scope, vault!, observeFailure);
        ownerScope = scope;
        return Object.freeze({
          claim: (operationId: string, intentDigest: string) => vault!.claimCodexSetupOperation(operationId, intentDigest),
          read: (operationId: string, intentDigest: string) => vault!.readCodexSetupOperation(operationId, intentDigest),
          finish: (leaseId: string, intentDigest: string,
            result: Parameters<ScopedLocalVault['finishCodexSetupOperation']>[2]) =>
            vault!.finishCodexSetupOperation(leaseId, intentDigest, result),
          close: async () => {await vault!.close();},
        });
      } catch (error) {
        try {await vault?.close();} catch {throw new Error('codex_setup_native_journal_close_unconfirmed');}
        throw error;
      }
    },
    execute: async (_intent, _signal, _current, lease, scope) => {
      if (!completion || scope !== ownerScope) throw new Error('codex_setup_host_scope_unavailable');
      return completion.execute(lease);
    },
    verifyReadiness: async (receiptId, intent, digest) => {
      verifiedCompletion = undefined;
      if (!completion) return false;
      const verified = await completion.verify(receiptId, intent, digest);
      // This callback runs after the original admission's journal readback. A
      // completed native turn or another process's device config cannot set it.
      if (verified) verifiedCompletion = Object.freeze({operationId: intent.operationId,
        setupReference: intent.setupReference, readinessReceiptId: receiptId});
      return verified;
    },
  });
  return Object.freeze({...host, get verifiedCompletion() {return verifiedCompletion;},
    get diagnostics() {return Object.freeze([...failures]);}});
}

async function assertBootstrapStartupAnchor(organizationId: string, deviceId: string | null,
  step: <T>(operation: () => Promise<T>) => Promise<T>) {
  const home = dharmaHome();
  const existing = await step(() => relayAutostartStatus({ home }));
  if (existing.backend === null && existing.state === 'disabled') return;
  if (existing.state === 'unavailable'
    && !(existing.backend === 'systemd-user' && existing.reason === 'autostart_conflict')) {
    throw new Error(`${existing.reason}: the owned startup manager is unavailable.`);
  }
  const anchor = await step(() => inspectOwnedRelayAutostart({ home }, { allowLegacy: true }));
  if (anchor.policy === null) return;
  const current = await step(() => readDeviceConfig());
  if (!deviceId || !current || current.organizationId !== organizationId || current.deviceId !== deviceId) {
    throw new Error('relay_workspace_conflict: startup enrollment changed.');
  }
  const selected = selectDeviceWorkspace(await step(() => registry()), { organizationId,
    deviceId, path: anchor.workspace });
  if (!selected) throw new Error('relay_workspace_conflict: startup anchor is not registered to this device.');
  if (anchor.policy !== resolve(anchor.workspace, '.dharma', 'approved-policy.json')) {
    throw new Error('relay_workspace_conflict: startup policy is not canonical.');
  }
  const policyConflict = () => { throw new Error('relay_workspace_conflict: startup policy could not be verified.'); };
  const authorized = await step(() => loadOrganizationPolicy(anchor.policy!)).catch(policyConflict);
  const canonical = (await step(() => registry())).filter(row => row.workspaceId === authorized.serverAuthorization?.workspaceId
    && row.organizationId === organizationId && row.path === anchor.workspace
    && row.routeHash === selected.routeHash && row.repositoryRemoteHash === selected.repositoryRemoteHash);
  if (canonical.length !== 1) throw new Error('relay_workspace_conflict: startup policy route changed.');
  await step(() => loadVerifiedWorkspacePolicy(anchor.policy!, authorized.serverAuthorization?.workspaceId ?? '')).catch(policyConflict);
  if (anchor.version !== VERSION) {
    throw new Error('relay_runtime_upgrade_required: upgrade the existing startup anchor before connecting another repository.');
  }
}

/** Official public ingress. Only this local client, never the website or model,
 * owns the resulting native connection and its original setup execution lease. */
async function codexPortalSetup(flags: Map<string, string | boolean>): Promise<Output> {
  const allowed = new Set(['portal-url', 'organization-id', 'setup-reference', 'workspace',
    'maximum-provider-cost-cents', 'dry-run', 'stdin', 'portal-context-sha256', 'portal-prompt-sha256']);
  const portalMode = flags.has('portal-context-sha256') || flags.has('portal-prompt-sha256');
  if ([...flags.keys()].some(key => !allowed.has(key))
    || (portalMode ? flags.has('stdin')
      || typeof flags.get('portal-context-sha256') !== 'string' || !/^[a-f0-9]{64}$/.test(String(flags.get('portal-context-sha256')))
      || typeof flags.get('portal-prompt-sha256') !== 'string' || !/^[a-f0-9]{64}$/.test(String(flags.get('portal-prompt-sha256')))
      : flags.get('stdin') !== true)
    || flags.has('dry-run') && flags.get('dry-run') !== true
    || flags.has('maximum-provider-cost-cents') && typeof flags.get('maximum-provider-cost-cents') !== 'string') {
    throw new Error('codex_setup_ingress_options_invalid');
  }
  const controller = new AbortController(), stop = () => controller.abort();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, stop);
  let host: Awaited<ReturnType<typeof openCodexBootstrapFromPortalCommand>> | undefined;
  // Lingering cannot start a user manager in a WSL distribution that boots without systemd.
  const systemdUserFix = process.env.WSL_DISTRO_NAME
    ? 'the relay needs a systemd user manager, and this WSL distribution runs without systemd: add `[boot] systemd=true`'
      + ' (a [boot] section with the line systemd=true) to /etc/wsl.conf, restart the distribution from Windows'
      + ' (wsl --terminate <distribution>), then rerun setup with a fresh setup prompt.'
    : 'the relay needs a systemd user manager: run `loginctl enable-linger $USER` (or start Codex inside'
      + ' a login session) and export XDG_RUNTIME_DIR=/run/user/$(id -u); restart Codex fully, including its background'
      + ' app-server, after enabling linger.';
  const unitBusStoreFix = 'Run an unlocked Secret Service keyring on the systemd user bus (the bus the systemd user'
    + ' manager holds, by default unix:path=/run/user/$(id -u)/bus), such as gnome-keyring started by the systemd user'
    + ' manager; the relay service reads the device key there.';
  // One startup rule: these are the refusals of the checks bootstrap makes before it claims a setup reference.
  const startupFix = async (error: unknown) => {
    const {code, message} = startupPreflightFailure(error);
    const anchor = code !== 'relay_runtime_upgrade_required' ? null
      : await inspectOwnedRelayAutostart({home: dharmaHome()}).catch(() => null);
    return (anchor && await relayUpgradeSetupFix(anchor, {version: VERSION, home: dharmaHome(), codexHome: process.env.CODEX_HOME,
      processState: pidProcessState, readSession: readNamedSession}))
      ?? `${message} Then paste a fresh setup prompt.`;
  };
  // Causes a setup turn reports with their own fix rather than an unconfirmed readiness.
  const namedFixes: Record<string, () => Promise<string>> = {setup_systemd_user_unavailable: async () => systemdUserFix,
    // The relay reads the device key from this host's own store: the Windows vault on WSL.
    setup_relay_identity_store_unavailable: () => setupRelayIdentityStoreFixForHost(),
    setup_approval_expired: async () => 'This setup was not approved in the browser within 15 minutes;'
      + ' paste a fresh setup prompt and approve it when the browser page opens.',
    ...Object.fromEntries(startupPreflightCodes.map(code => [code, () => startupFix(new Error(code))]))};
  // The portal's fixed intent window; once it has closed, that is the cause of any later stop.
  let intent: {expiresAt: string} | undefined;
  const intentExpired = () => intent !== undefined && !(Date.now() < Date.parse(intent.expiresAt));
  const expiredResult = (error?: unknown) => ({ok: false, stage: 'setup_host_unconfirmed', code: 'codex_setup_intent_expired',
    fix: 'The setup prompt expired before setup finished; paste a fresh setup prompt and approve promptly.',
    requiresSupportedRecovery: true, diagnostics: [...(host?.diagnostics ?? []).slice(0, 15),
      classifyCodexSetupFailure(new Error('codex_setup_intent_expired', {cause: error}), 'bootstrap')]});
  try {
    const origin = normalizeHqUrl(required(flags, 'portal-url'));
    const organizationId = required(flags, 'organization-id'), setupReference = required(flags, 'setup-reference');
    // A dry run keeps the secure-store check it always ran and plans without the newer host checks.
    const hostChecks = process.platform === 'linux' && !flags.has('dry-run');
    // The device key lives in the system secure store. Check it before any input, portal request or provider.
    // The relay unit uses the systemd user manager's bus, so a private session bus would only fail the next check.
    if (process.platform === 'linux' && !await preflightCodexSetupSecureStore()) {
      return {ok: false, stage: 'setup_secure_store_unavailable', code: 'setup_secure_store_unavailable',
        effects: false, fix: 'Install libsecret-tools (secret-tool) and run an unlocked Secret Service keyring, such as'
          + ' gnome-keyring, on the systemd user bus: run `loginctl enable-linger $USER`, start the keyring under the systemd'
          + ' user manager, and run setup on that bus (DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u)/bus).'};
    }
    // A setup turn cannot skip autostart, so a systemd user manager that does not answer would spend the reference.
    if (hostChecks && await systemdUserManagerUnavailable({home: dharmaHome()})) {
      return {ok: false, stage: 'setup_systemd_user_unavailable', code: 'setup_systemd_user_unavailable',
        effects: false, fix: systemdUserFix};
    }
    if (hostChecks && await systemdUserBusSecureStoreUnavailable({home: dharmaHome()})) {
      return {ok: false, stage: 'setup_secure_store_unavailable', code: 'setup_secure_store_unavailable',
        effects: false, fix: unitBusStoreFix};
    }
    const sandboxFix = hostChecks ? await codexSetupSandboxFix() : null;
    if (sandboxFix) {
      return {ok: false, stage: 'setup_codex_sandbox_unavailable', code: 'setup_codex_sandbox_unavailable',
        effects: false, fix: sandboxFix};
    }
    // The owned session makes these startup checks too, but only after the prompt, a reservation and a model turn are
    // spent. A device enrolled elsewhere keeps the connection check that comes before them.
    const enrolled = hostChecks ? await readDeviceConfig() : null;
    if (hostChecks && (!enrolled || enrolled.organizationId === organizationId && normalizeHqUrl(enrolled.hqUrl) === origin)) {
      const anchorCheck = () => assertBootstrapStartupAnchor(organizationId, enrolled?.deviceId ?? null, operation => operation());
      try {
        try {await assertRelayStartupOwnership({home: dharmaHome(), version: VERSION});}
        catch (error) {
          // Relay upgrade accepts only a verified anchor of this device, so a broken anchor is reported first.
          if (startupPreflightFailure(error).code === 'relay_runtime_upgrade_required') await anchorCheck();
          throw error;
        }
        await anchorCheck();
      } catch (error) {
        const {code, reason} = startupPreflightFailure(error);
        return {ok: false, stage: 'startup_preflight', code, ...(reason ? {reason} : {}), effects: false, fix: await startupFix(error)};
      }
    }
    const inputPrompt = portalMode ? undefined : await readCodexSetupPublicStdin(process.stdin, controller.signal);
    const prepared = await requestCodexSetupHostPreparation({origin, organizationId, setupReference,
      cliVersion: VERSION, signal: controller.signal,
      ...(portalMode ? {portalContextSha256: String(flags.get('portal-context-sha256')),
        portalPromptSha256: String(flags.get('portal-prompt-sha256'))} : {initialUserPrompt: inputPrompt})});
    const prompt = prepared.initialUserPrompt;
    intent = prepared.intent;
    if (flags.has('dry-run')) return {ok: true, stage: 'setup_host_plan', effects: false,
      enrollmentChanged: false, requiresHostExecutionAdmission: true, requiresRecipientApproval: true,
      promptSha256: prepared.promptSha256, initialUserPromptSha256: prepared.initialUserPromptSha256,
        portalContextSha256: prepared.portalContextSha256,
      promptProvenance: prepared.promptProvenance, nativeOriginalUserPromptAttested: false,
      organizationId, setupReference, recipientMembershipId: prepared.intent.recipientMembershipId,
      repositoryFingerprint: prepared.intent.repositoryFingerprint, expiresAt: prepared.intent.expiresAt};
    if (process.platform !== 'linux' || !process.getuid?.() || !process.env.DHARMA_HOME || !process.env.CODEX_HOME) {
      throw new Error('codex_setup_ingress_context_unqualified');
    }
    const workspace = await realpath(String(flags.get('workspace') || '.'));
    const home = dharmaHome(), providerHome = process.env.CODEX_HOME, uid = process.getuid();
    const environment = {home: process.env.DHARMA_HOME, provider: providerHome};
    const currentDirectory = process.cwd(), file = fileURLToPath(import.meta.url), runtime = await lstat(file, {bigint: true});
    const cents = boundedInteger(flags.get('maximum-provider-cost-cents'), 25, 1, 25, '--maximum-provider-cost-cents');
    const privateDirectory = async (path: string, privateMode: boolean) => {
      if (!isAbsolute(path) || resolve(path) !== path || !path.startsWith(resolve(homedir()) + '/')) return false;
      const info = await lstat(path);
      return info.isDirectory() && !info.isSymbolicLink() && info.uid === uid
        && (info.mode & (privateMode ? 0o077 : 0o022)) === 0 && await realpath(path) === path;
    };
    const sourceIdentity = recentBootstrapSourceIdentity(workspace);
    const current = async () => {
      const qualificationSignal = currentBootstrapHostScope()?.signal ?? controller.signal;
      if (qualificationSignal.aborted || Date.now() >= Date.parse(prepared.intent.expiresAt)
        || process.getuid?.() !== uid || process.cwd() !== currentDirectory
        || process.env.DHARMA_HOME !== environment.home || process.env.CODEX_HOME !== environment.provider) return false;
      try {
        const now = await lstat(file, {bigint: true});
        return now.isFile() && !now.isSymbolicLink() && now.dev === runtime.dev && now.ino === runtime.ino
          && now.size === runtime.size && now.mtimeNs === runtime.mtimeNs && now.ctimeNs === runtime.ctimeNs
          && await privateDirectory(home, true) && await privateDirectory(providerHome, false)
          && (await sourceIdentity(qualificationSignal)).fingerprint === prepared.intent.repositoryFingerprint;
      } catch {return false;}
    };
    if (!await current() || await detectBootstrapProvider(workspace) !== 'codex') {
      throw new Error('codex_setup_ingress_context_unqualified');
    }
    // Read only public account identity through the official owned provider.
    // It is not the portal recipient, a credential copy or a nested login shell.
    const account = await openCodexSetupOwnedConnection({workspace, deviceHome: home,
      accountSelection: 'current_authenticated', signal: controller.signal, current});
    const expectedAccountEmail = account.accountEmail;
    await account.close();
    if (!await current()) throw new Error('codex_setup_ingress_context_unqualified');
    const portalArgs = ['bootstrap', '--portal-url', origin, '--organization-id', organizationId,
      '--setup-reference', setupReference, '--setup-recipient-membership-id', prepared.intent.recipientMembershipId,
      '--setup-scope-digest', prepared.intent.scopeDigest, '--setup-contract-digest', prepared.intent.contractDigest,
      '--workspace', workspace, '--repository-url-base64url',
      Buffer.from(prepared.binding.repositoryRemoteUrl).toString('base64url'),
      '--policy-revision', prepared.intent.policyRevision, '--complete'];
    host = await openCodexBootstrapFromPortalCommand({workspace, name: 'setup-' + setupReference.slice(0, 8),
      intent: prepared.intent, portalArgs, initialUserPrompt: prepared.initialUserPrompt,
      initialUserPromptBinding: prepared.binding, expectedAccountEmail, signal: controller.signal,
      current, maximumProviderCostCents: cents,
        reserve: async (operationId, requested) => {
          if (operationId !== prepared.intent.operationId || requested !== cents || !await current()) return false;
          // Recheck the unchanged source consent immediately before the native
          // turn reservation. This is still not browser approval or a policy lock.
          const rechecked = await requestCodexSetupHostPreparation({origin, organizationId, setupReference,
            cliVersion: VERSION, initialUserPrompt: prompt, signal: controller.signal});
          if (rechecked.promptSha256 !== prepared.promptSha256
            || canonicalize(rechecked.binding) !== canonicalize(prepared.binding)
            || canonicalize({...rechecked.intent, operationId: prepared.intent.operationId,
              hostContextId: prepared.intent.hostContextId, issuedAt: prepared.intent.issuedAt}) !== canonicalize(prepared.intent)) return false;
          return reserveCodexSetupLaunch({home, organizationId, setupReference, operationId,
            promptSha256: prepared.promptSha256, cents, current});
        }});
    await host.settled; await host.close();
    if (!await current()) throw new Error('codex_setup_ingress_context_unqualified');
      const completed = host.verifiedCompletion;
      if (!completed || completed.operationId !== prepared.intent.operationId
        || completed.setupReference !== setupReference || !UUID_PATTERN.test(completed.readinessReceiptId)) {
        if (intentExpired()) return expiredResult();
        const named = host.diagnostics.find(diagnostic => Object.hasOwn(namedFixes, diagnostic.category))?.category;
        if (named) {
          return {ok: false, stage: 'setup_host_unconfirmed', code: named, fix: await namedFixes[named]!(),
            nativeThreadId: host.threadId, nativeTurnId: host.turnId, diagnostics: host.diagnostics};
        }
        return {ok: false, stage: 'setup_host_unconfirmed', code: 'codex_setup_ingress_readiness_unconfirmed',
          nativeThreadId: host.threadId, nativeTurnId: host.turnId, diagnostics: host.diagnostics};
      }
    const config = await readDeviceConfig();
    if (!config || config.organizationId !== organizationId || normalizeHqUrl(config.hqUrl) !== origin
      || config.setupClaimReference !== setupReference
      || config.setupClaimRepositoryFingerprint !== prepared.intent.repositoryFingerprint) {
      return {ok: false, stage: 'setup_host_unconfirmed', effects: 'unconfirmed',
        code: 'codex_setup_ingress_readiness_unconfirmed', setupReference,
        nativeThreadId: host.threadId, nativeTurnId: host.turnId, diagnostics: host.diagnostics};
    }
    // One supported grant-free reconciliation, only for this consumed reference.
    // No replacement identity, grant replay or automatic provider-turn retry.
    const resume = parseCliOptions(portalArgs).flags;
    for (const key of ['setup-reference', 'setup-recipient-membership-id', 'setup-scope-digest', 'setup-contract-digest']) resume.delete(key);
    resume.set('resume', true);
    if (!await current()) throw new Error('codex_setup_ingress_context_unqualified');
    // The owned native host is closed. This is now ordinary enrolled-device
    // reconciliation: restore Node's normal termination instead of suppressing
    // SIGINT/SIGTERM with a controller that bootstrap does not consume.
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.removeListener(signal, stop);
    if (controller.signal.aborted) throw new Error('codex_setup_ingress_context_unqualified');
    const result = await bootstrap(resume);
    if (!result || typeof result !== 'object' || Array.isArray(result)) {
      return {ok: false, stage: 'setup_host_unconfirmed', code: 'codex_setup_ingress_readiness_unconfirmed'};
    }
    return {...result, portalIngress: {promptSha256: prepared.promptSha256,
        portalContextSha256: prepared.portalContextSha256,
      promptProvenance: prepared.promptProvenance, nativeOriginalUserPromptAttested: false,
      initialUserPromptSha256: prepared.initialUserPromptSha256, operationId: prepared.intent.operationId,
        readinessReceiptId: completed.readinessReceiptId,
      nativeThreadId: host.threadId, nativeTurnId: host.turnId,
      reservedProviderCostCents: cents, actualUsd: null, liability: 'UNSETTLED_NOT_RELEASED',
      hardInvoiceCapProven: false}};
  } catch (error) {
    if (intentExpired()) return expiredResult(error);
    const known = new Set(['codex_setup_ingress_options_invalid', 'codex_setup_public_input_unavailable',
      'codex_setup_public_prompt_invalid', 'codex_setup_portal_preparation_unavailable',
      'codex_setup_ingress_context_unqualified', 'codex_setup_owned_start_unqualified',
      'codex_setup_owned_close_unconfirmed', 'codex_setup_owned_completion_unconfirmed',
      'codex_setup_owned_connection_unqualified', 'named_session_os_transport_invalid', 'codex_setup_intent_expired',
      'setup_systemd_user_unavailable', 'setup_relay_identity_store_unavailable']);
    const code = error instanceof Error && known.has(error.message) ? error.message : 'codex_setup_ingress_unconfirmed';
    return {ok: false, stage: 'setup_host_unconfirmed', code,
      ...(Object.hasOwn(namedFixes, code) ? {fix: await namedFixes[code]!()} : {}),
      ...(code === 'named_session_os_transport_invalid' ? {fix: 'Start Codex with a unix:path session bus (DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/<uid>/bus).'} : {}),
      requiresSupportedRecovery: true,
      diagnostics: [...(host?.diagnostics ?? []).slice(0, 15), classifyCodexSetupFailure(error, 'bootstrap')]};
  } finally {
    controller.abort();
    for (const signal of ['SIGINT', 'SIGTERM'] as const) process.removeListener(signal, stop);
    try {await host?.close();}
    catch (error) {return {ok: false, stage: 'setup_host_unconfirmed', code: 'codex_setup_owned_close_unconfirmed',
      diagnostics: [...(host?.diagnostics ?? []).slice(0, 15), classifyCodexSetupFailure(error, 'completion')]};}
  }
}

async function bootstrap(flags: Map<string, string | boolean>, hostScope?: BootstrapHostScope): Promise<Output> {
  const step = <T>(operation: () => Promise<T>) => hostScope ? hostScope.step(operation) : operation();
  await hostScope?.assert();
  // Select returning identity before the grant parser. Explicit authority input
  // keeps its existing, separately approved setup flow.
  const automaticallyResuming = !['resume', 'grant', 'grant-prompt', 'setup-reference', 'replace-existing-enrollment'].some(key => flags.has(key))
    && automaticBootstrapResume(flags, await step(() => readDeviceConfig()));
  if ((automaticallyResuming || flags.has('resume')) && !isIsolatedDeviceSession()) {
    return runInIsolatedDeviceSession(() => bootstrap(flags, hostScope));
  }
  if (automaticallyResuming) {flags = new Map(flags); flags.set('resume', true);}
  const hqUrl = normalizeHqUrl(portalUrl(flags));
  const organizationId = required(flags, 'organization-id');
  const resuming = flags.has('resume');
  const grantMode = bootstrapGrantMode(flags);
  let bootstrapToken = grantMode === 'argument' ? required(flags, 'grant') : null;
  const selectedRemote = flags.get('repository-url-base64url');
  const joinedBindingId = typeof flags.get('join-repository-binding-id') === 'string'
    ? String(flags.get('join-repository-binding-id')) : null;
  const joinedFingerprint = typeof flags.get('join-source-fingerprint') === 'string'
    ? String(flags.get('join-source-fingerprint')) : null;
  if (grantMode === 'reference') {
    if (!hqUrl.startsWith('https:') || !/^org_[A-Za-z0-9]+$/.test(organizationId)
      || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(required(flags, 'policy-revision'))) {
      throw new Error('setup_claim_context_invalid');
    }
    if (joinedBindingId || joinedFingerprint || !flags.has('complete') || flags.has('no-relay-daemon')) {
      throw new Error('setup_claim_source_required: agent setup requires source-connected --complete with normal relay startup.');
    }
    for (const key of ['setup-reference', 'setup-recipient-membership-id']) {
      if (!UUID_PATTERN.test(required(flags, key))) throw new Error('setup_claim_context_invalid');
    }
    for (const key of ['setup-scope-digest', 'setup-contract-digest']) {
      if (!/^sha256:[a-f0-9]{64}$/.test(required(flags, key))) throw new Error('setup_claim_context_invalid');
    }
    const installedContract = await step(() => loadAgentFabricOnboardingContract());
    if (required(flags, 'setup-contract-digest') !== `sha256:${installedContract.sha256}`) {
      throw new Error('setup_claim_contract_mismatch: the portal setup must match this published client operating contract.');
    }
    // A prepared scope alone is not execution admission. Only the original
    // native turn's still-live private lease may enter this continuation.
    if (hostScope && !flags.has('dry-run')) {
      try {await originalCodexSetupSessionSender(hostScope);}
      catch {return {ok: false, stage: 'host_setup_unavailable',
        code: 'codex_setup_host_execution_unqualified', effects: false, grantRedeemed: false};}
    }
    if (flags.has('dry-run')) return { ok: true, stage: 'plan', setupTransport: 'public_claim_v1',
      organizationId, portalUrl: hqUrl, setupReference: required(flags, 'setup-reference'),
      requires: ['workspace-qualified coding harness', 'protected device store', 'exact recipient browser approval', 'signed startup readiness'],
      effects: false, grantRedeemed: false };
  }
  if (joinedBindingId && (!UUID_PATTERN.test(joinedBindingId) || !/^sha256:[a-f0-9]{64}$/.test(joinedFingerprint || '')
    || selectedRemote || flags.has('repository-key'))) {
    throw new Error('repository_join_selection_invalid: joining requires an exact existing binding and fingerprint, without a source selection.');
  }
  if (!joinedBindingId && joinedFingerprint) throw new Error('repository_join_selection_invalid');
  // Qualify the original host/plan above before reading enrollment metadata.
  // Refuse foreign context before checkout creation or private authority input.
  const targetConfig = await step(() => readDeviceConfig());
  if (targetConfig && !flags.has('replace-existing-enrollment')
    && (targetConfig.organizationId !== organizationId || normalizeHqUrl(targetConfig.hqUrl) !== hqUrl)) {
    return {ok: false, stage: 'connection_context', code: 'connection_context_mismatch',
      effects: false, grantRedeemed: false, enrollmentChanged: false,
      message: 'The existing local connection does not match the requested organization and portal. Select the intended installation; no repository selection or setup authority was used.'};
  }
  let repositorySelection: { workspace: string; selection: string };
  try {
    if (flags.has('repository-url-base64url') && typeof selectedRemote !== 'string') {
      throw new Error('repository_selection_invalid_url: selected repository URL is missing.');
    }
    if (selectedRemote && flags.has('repository-key')) {
      throw new Error('repository_selection_invalid_url: selected remote cannot be combined with a repository key.');
    }
    repositorySelection = joinedBindingId
      ? { workspace: resolve(dharmaHome(), 'joined-repositories', joinedBindingId), selection: 'existing_organization_binding' }
      : typeof selectedRemote === 'string'
      ? await step(() => resolveBootstrapRepositoryWorkspace({
        workspace: String(flags.get('workspace') || '.'),
        selectedRemoteBase64url: selectedRemote,
        organizationId,
        home: dharmaHome(),
        normalizeRemote: normalizeGitRemoteIdentity,
        withLock: (path) => acquirePidLock(path, 30_000,
          'repository_checkout_busy: another setup is selecting this repository; retry after it finishes.'),
      }))
      : { workspace: await step(() => realpath(String(flags.get('workspace') || '.'))), selection: 'provided' };
  } catch (error) {
    const message = error && typeof error === 'object' && 'message' in error && typeof error.message === 'string'
      ? error.message : '';
    const code = /^repository_[a-z_]+:/.exec(message)?.[0].slice(0, -1) || 'repository_selection_failed';
    return { ok: false, stage: 'repository_selection', code, grantRedeemed: false,
      message: code === 'repository_checkout_failed'
        ? 'Git could not clone the selected repository with this device\'s existing access. Confirm repository access or use a matching checkout; the grant was not redeemed.'
        : message.startsWith('repository_') ? message : 'Selected repository could not be verified; the grant was not redeemed.' };
  }
  const workspace = repositorySelection.workspace;
  if (selectedRemote) process.stderr.write(`Agent Fabric repository checkout: ${workspace}\n`);
  const policyRevision = required(flags, 'policy-revision');
  const repositoryIdentity = joinedBindingId
    ? { fingerprint: joinedFingerprint! }
    : await step(() => preflightBootstrapWorkspaceIdentity(
      workspace,
      typeof flags.get('repository-key') === 'string' ? String(flags.get('repository-key')) : null,
    ));
  const requestedProvider = String(flags.get('provider') || 'auto').trim().toLowerCase();
  await assertBootstrapHostSource(workspace, repositoryIdentity.fingerprint);
  const provider = requestedProvider === 'auto'
    ? await step(() => detectBootstrapProvider(joinedBindingId ? String(flags.get('workspace') || '.') : workspace))
    : requestedProvider;
  if (!isLocalProviderId(provider)) {
    throw new Error('Bootstrap provider must be auto, codex, claude, agy, or hermes.');
  }
  // #398: never report a Claude endpoint ready, or spend setup authority, while
  // its Claude Code CLI is signed out.
  if (provider === 'claude') {
    const signInBlocker = await step(() => claudeSignInPreflight());
    if (signInBlocker) return signInBlocker;
  }
  let existing = await step(() => readDeviceConfig());
  const enrollmentMismatch = Boolean(existing
    && (existing.organizationId !== organizationId || normalizeHqUrl(existing.hqUrl) !== hqUrl));
  if (resuming) assertBootstrapResumeAuthority({ flags, existing, organizationId, hqUrl });
  if (automaticallyResuming) {
    const registered = selectDeviceWorkspace(await step(() => registry()), {
      organizationId, deviceId: existing!.deviceId, path: workspace,
      repositoryRemoteHash: repositoryIdentity.fingerprint,
    });
    if (!registered || !registered.repositoryBindingId || !registered.endpointId) {
      throw new Error('connection_new_scope_requires_approval');
    }
    const approvedPolicy = await step(() => loadVerifiedWorkspacePolicy(resolve(workspace, '.dharma', 'approved-policy.json'), registered.workspaceId));
    if (approvedPolicy.organizationId !== organizationId || approvedPolicy.revision !== policyRevision
      || !approvedPolicy.serverAuthorization) throw new Error('connection_new_scope_requires_approval');
    verifyServerAuthorizedPolicy({policy: approvedPolicy, publicKeyEd25519: existing!.serverPublicKeyEd25519,
      organizationId, workspaceId: registered.workspaceId});
    if (flags.has('dry-run')) return {ok: true, stage: 'plan', effects: false, grantRedeemed: false,
      enrollmentChanged: false, deviceId: existing!.deviceId, workspaceId: registered.workspaceId,
      action: 'resume_approved_repository'};
    await step(() => assertWorkspaceAuthorizationCurrent(registered.workspaceId, approvedPolicy.serverAuthorization!));
    await step(() => resumeDeviceConnection({config: existing!, configPath: configPath(), statePath: protocolStatePath(),
      installationPath: installationIdentityPath(), version: VERSION, hostScope}));
  }
  if (enrollmentMismatch && !flags.has('replace-existing-enrollment')) {
    throw new Error('This DHARMA_HOME is enrolled to another organization or portal. Use a separate DHARMA_HOME.');
  }
  if (grantMode === 'reference') {
    try {
      await step(() => assertRelayStartupOwnership({ home: dharmaHome(), version: VERSION }));
      await assertBootstrapStartupAnchor(organizationId, existing?.deviceId ?? null, step);
    }
    catch (error) {
      await hostScope?.assert();
      return { ok: false, stage: 'startup_preflight', grantRedeemed: false, enrollmentChanged: false,
        ...startupPreflightFailure(error) };
    }
  }
  if (grantMode === 'prompt') bootstrapToken = await readPrivateBootstrapGrant();
  let config: DeviceConfig;
  let scopes: string[] | undefined;
  let recipientApproval: { required: boolean; browserOpened: boolean } = {
    required: false,
    browserOpened: false,
  };
  let rebind: { changed: boolean; backupId: string | null; previousOrganizationId: string | null } = {
    changed: false, backupId: null, previousOrganizationId: null,
  };
  if (resuming) {
    config = existing!;
  } else if (grantMode === 'reference') {
    const claimPlatform = await step(() => platform());
    const claimInstallationId = existing?.installationId ?? await step(() => loadOrCreateInstallationId());
    const result = await step(() => claimSetupReference({ hqUrl, organizationId,
      setupReference: required(flags, 'setup-reference'),
      recipientMembershipId: required(flags, 'setup-recipient-membership-id'),
      repositoryFingerprint: repositoryIdentity.fingerprint, policyRevision,
      scopeDigest: required(flags, 'setup-scope-digest'), contractDigest: required(flags, 'setup-contract-digest'),
      name: String(flags.get('device-name') || `${process.env.USER || process.env.USERNAME || 'developer'} device`),
      platform: claimPlatform, installationId: claimInstallationId,
      existingConfig: existing, configPath: configPath(),
      hostScope,
      onFailureDiagnostic: diagnostic => {
        process.stderr.write(`${JSON.stringify(diagnostic)}\n`);
        const message = setupClaimFailureMessage(diagnostic);
        if (message) process.stderr.write(`${message}\n`);
      },
      onRecipientApprovalRequired: async approval => {
        recipientApproval.required = true;
        recipientApproval.browserOpened = flags.has('no-browser') ? false : await step(() => openVerificationUri(approval.url));
        await hostScope?.assert();
        process.stderr.write(`Approve this exact device in the authenticated portal before ${approval.expiresAt}: ${approval.url}\n`);
        process.stderr.write(`Device fingerprint: ${approval.fingerprint}\nRepository fingerprint: ${approval.repositoryFingerprint}\n`);
      },
    }));
    config = result.config; scopes = result.scopes;
  } else {
    const name = String(flags.get('device-name') || `${process.env.USER || process.env.USERNAME || 'developer'} device`);
    const devicePlatform = await platform();
    const installationId = existing && !enrollmentMismatch
      ? existing.installationId
      : await loadOrCreateInstallationId();
    const identity = await loadOrCreateDeviceIdentity({ hqUrl, organizationId, installationId });
    const redeemed = await redeemBootstrapGrant({
      hqUrl,
      organizationId,
      bootstrapToken: bootstrapToken!,
      name,
      platform: devicePlatform,
      publicKeyEd25519: identity.publicKeyEd25519,
      repositoryFingerprint: joinedBindingId ? '' : repositoryIdentity.fingerprint,
      onRecipientApprovalRequired: async (approval) => {
        recipientApproval.required = true;
        recipientApproval.browserOpened = flags.has('no-browser')
          ? false
          : await openVerificationUri(approval.url);
        process.stderr.write(
          `Confirm this exact device in the authenticated Dharma portal before ${approval.expiresAt}: ${approval.url}\n`,
        );
      },
    }).catch((error: unknown) => {
      // A transport/server error must never reflect private input into CLI logs.
      let message = '';
      try { message = error instanceof Error ? error.message : String(error); } catch { /* sanitize below */ }
      const token = bootstrapToken!;
      if (!message || [token, encodeURIComponent(token), JSON.stringify(token).slice(1, -1)]
        .some((value) => message.includes(value))) {
        throw new Error('bootstrap_redemption_failed: the enrollment request failed; private input was withheld.');
      }
      throw error;
    }).finally(() => { bootstrapToken = null; });
    rebind = enrollmentMismatch && existing
      ? await archiveEnrollmentForAuthorizedRebind(existing)
      : rebind;
    if (rebind.changed) existing = null;
    config = existing || {
      schema: 'dharma.device-config/v1',
      hqUrl,
      organizationId,
      installationId,
      deviceId: redeemed.deviceId,
      deviceName: name,
      platform: devicePlatform,
      publicKeyEd25519: identity.publicKeyEd25519,
      serverPublicKeyEd25519: redeemed.serverPublicKeyEd25519,
      relayUrl: redeemed.relayUrl,
      enrolledAt: new Date().toISOString(),
    };
    if (config.deviceId !== redeemed.deviceId
      || config.publicKeyEd25519 !== identity.publicKeyEd25519
      || config.serverPublicKeyEd25519 !== redeemed.serverPublicKeyEd25519) {
      throw new Error('Bootstrap replay does not match the enrolled device identity.');
    }
    if (redeemed.serverSigningKeyset) {
      const verification = verifyInitialServerSigningKeyset(
        redeemed.serverSigningKeyset,
        createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: redeemed.serverPublicKeyEd25519 }, format: 'jwk' }),
        organizationId,
      );
      if (!verification.ok) throw new Error(`Bootstrap signing keyset was rejected: ${verification.reason}.`);
      config.serverSigningKeyset = redeemed.serverSigningKeyset;
    }
    await saveDeviceConfig(configPath(), config);
    await saveDeviceEnrollmentAnchor({ config, hostScope: currentBootstrapHostScope() });
    await saveOrganizationApiToken({
      hqUrl,
      organizationId,
      installationId: config.installationId,
      token: redeemed.organizationApiToken,
      hostScope: currentBootstrapHostScope(),
    });
    scopes = redeemed.organizationApiTokenScopes;
  }
  let organizationApiTokenStored = false;
  let credentialFailure: 'organization_api_credentials_required' | 'organization_api_credential_store_unavailable' | null = null;
  try {
    organizationApiTokenStored = Boolean(await step(() => loadOrganizationApiToken({
      hqUrl, organizationId, installationId: config.installationId,
      hostScope: currentBootstrapHostScope(),
    })));
    if (!organizationApiTokenStored && (currentBootstrapHostScope() || !String(credentialVariable('DHARMA_ORG_API_TOKEN') || '').trim())) {
      credentialFailure = 'organization_api_credentials_required';
    }
  } catch {
    // Secure-store diagnostics can contain secrets. Emit only the failed stage.
    credentialFailure = 'organization_api_credential_store_unavailable';
  }
  if (credentialFailure) {
    return {
      ok: false,
      stage: 'organization_api_credentials',
      repositorySelection,
      code: credentialFailure,
      message: 'The enrolled device is preserved, but its organization API credential is unavailable. Contact Dharma support for device-bound credential recovery; do not repeat enrollment or use another member\'s token.',
      sharedRepositoryReady: false,
      enrollment: {
        organizationId, deviceId: config.deviceId, status: 'approved', organizationApiTokenStored,
        scopes, recipientApproval, rebind,
      },
    };
  }
  const onboardFlags = new Map(flags);
  onboardFlags.delete('grant');
  onboardFlags.delete('grant-prompt');
  for (const key of ['setup-reference', 'setup-recipient-membership-id', 'setup-scope-digest', 'setup-contract-digest']) onboardFlags.delete(key);
  onboardFlags.set('portal-url', hqUrl);
  onboardFlags.set('organization-id', organizationId);
  onboardFlags.set('workspace', workspace);
  onboardFlags.set('policy-revision', policyRevision);
  onboardFlags.set('provider', provider);
  // Bootstrap installs the standing lifecycle owner before any relay, including
  // hostless resume and legacy input paths. Never create a competing detached owner.
  const deferSetupRelay = Boolean(hostScope) || flags.has('setup-reference') || !flags.has('no-relay-daemon');
  if (deferSetupRelay) onboardFlags.set('no-relay-daemon', true);
  const onboarded = await step(() => retryBootstrapOnboarding(async () => joinedBindingId
    ? await step(() => joinExistingRepository(onboardFlags, joinedBindingId, joinedFingerprint!)) as Record<string, unknown>
    : await step(() => onboard(onboardFlags)) as Record<string, unknown>));
  if (onboarded.ok !== true || onboarded.stage === 'approve_device') {
    return {
      ok: onboarded.ok === true,
      stage: onboarded.stage,
      repositorySelection,
      code: onboarded.code,
      sharedRepositoryReady: false,
      enrollment: {
        organizationId,
        deviceId: config.deviceId,
        status: 'approved',
        organizationApiTokenStored,
        scopes,
        recipientApproval,
        rebind,
      },
      repository: onboarded,
    };
  }
  const autostartResumeArguments = `bootstrap --resume --complete --portal-url ${hqUrl} --organization-id ${organizationId} --workspace . --policy-revision ${policyRevision}`
    + (joinedBindingId ? ` --join-repository-binding-id ${joinedBindingId} --join-source-fingerprint ${joinedFingerprint}` : '');
  const autostartResumeCommand = `dharma ${autostartResumeArguments}`;
  // Linux without a systemd user manager that answers (WSL without systemd, a container,
  // a su or sudo shell, a private session bus): enableRelayAutostart wrote nothing, so
  // the relay starts detached below and the receipt says autostart was skipped.
  const skipUnavailableAutostart = (error: unknown): RelayAutostartState & {skipped: true; enableCommand: string; message: string} => {
    if (hostScope || process.platform !== 'linux'
      || !/^systemd_user_unavailable:/.test(String((error as {message?: unknown} | null)?.message ?? ''))) throw error;
    // The pinned launcher needs no PATH entry; stopping the detached relay first leaves the
    // registered service as the only owner; the provider is named, as no agent session is assumed.
    const enableCommand = `.dharma/bin/dharma relay stop && .dharma/bin/dharma ${autostartResumeArguments} --provider ${provider}`;
    // WSL stops a distribution without systemd soon after its last terminal closes.
    const wsl = Boolean(process.env.WSL_DISTRO_NAME);
    const message = 'Autostart was skipped: this user\'s systemd user manager did not answer, so the relay runs now without autostart'
      + (wsl ? ', only while this WSL distribution keeps running (usually while a WSL terminal stays open),' : '')
      + ' and does not start again by itself after it stops or the machine restarts. To enable autostart, '
      + (wsl ? 'turn on systemd in /etc/wsl.conf, run wsl --shutdown from Windows, then run this in the repository: '
        : 'run this in the repository from a session where systemctl --user works (sign in directly rather than through su or sudo): ')
      + enableCommand;
    process.stderr.write(`${message}\n`);
    return {state: 'unavailable', backend: 'systemd-user', reason: 'systemd_user_unavailable',
      skipped: true, enableCommand, message};
  };
  const {launcher, autostart} = flags.has('no-relay-daemon')
    ? {launcher: await step(() => installStableRepositoryLauncher(workspace, [provider])),
      autostart: {state: 'disabled' as const, backend: null}}
    : await step(() => withOnboardingStage('autostart', String(onboarded.workspaceId || ''), autostartResumeCommand,
      () => withRelayStartupMutation(async () => {
        const home = dharmaHome();
        // Before the anchor check, which stops at any registration whose manager does not answer.
        await step(() => discardUnfinishedRelayStartup({ home, version: VERSION }));
        await assertBootstrapStartupAnchor(organizationId, config.deviceId, step);
        // Keep previous launcher bytes intact until startup ownership and version
        // admit this operation; the supported upgrade relies on those exact bytes.
        const launcher = await step(() => installStableRepositoryLauncher(workspace, [provider]));
        const autostart = await step(() => enableRelayAutostart({ home, workspace, policy: resolve(workspace, '.dharma', 'approved-policy.json'),
          launcher: resolve(workspace, process.platform === 'win32' ? launcher.windows : launcher.shell),
          version: VERSION, preserveStandardAnchor: true,
          codexHome: process.platform === 'linux' && provider === 'codex' ? process.env.CODEX_HOME : undefined })
          .catch(skipUnavailableAutostart));
        return {launcher, autostart};
      })));
  let sharedRepositoryReady = onboarded.sharedRepositoryReady === true;
  const completionRequested = flags.has('complete');
  const setupRelay = deferSetupRelay && !flags.has('no-relay-daemon')
    && (completionRequested || !hostScope && !flags.has('setup-reference'))
    ? await step(() => startRelayDaemon(resolve(workspace, '.dharma', 'approved-policy.json')))
    : null;
  if (!completionRequested) {
    return {
      ok: true,
      stage: sharedRepositoryReady ? onboarded.stage : 'shared_repository_pending',
      repositorySelection,
      localStage: onboarded.localStage ?? onboarded.stage,
      sharedRepositoryReady,
      enrollment: {
        organizationId,
        deviceId: config.deviceId,
        status: 'approved',
        organizationApiTokenStored,
        scopes,
        recipientApproval,
        rebind,
      },
      repository: onboarded,
      launcher,
      autostart,
    };
  }

  const skill = await step(() => verifyAgentFabricSkillInstallation({ provider, workspace }));
  if (!skill.ready) throw new Error(`Provider skill did not become ready: ${JSON.stringify(skill)}`);
  const policyPath = resolve(workspace, '.dharma', 'approved-policy.json');
  const firstLearning = (onboarded as Record<string, unknown>).firstLearningEvidence as Record<string, unknown> | undefined;
  const firstLearningReady = firstLearning?.state === 'synchronized' || firstLearning?.state === 'denied_disclosure'
    || firstLearning?.state === 'deferred_daily_limit'
    || joinedBindingId !== null && firstLearning?.state === 'shared_package_inherited';
  const relay = setupRelay ?? (flags.has('no-relay-daemon')
    ? { started: false, ...(await waitForRelayReadiness()) }
    : await step(() => startRelayDaemon(policyPath)));
  let repositoryReadiness: RepositoryReadinessResult | null = null;
  if (!sharedRepositoryReady && relay.state === 'running') {
    const workspaceId = String(onboarded.workspaceId || '');
    const resumeCommand = `dharma onboard --resume --organization-id ${organizationId} --workspace . --policy-revision ${policyRevision} --provider ${provider}`;
    const waitStartedAt = Date.now();
    // One device session for setup's activation passes, opened on first use.
    let setupFabricClient: Promise<AgentFabricClient> | undefined;
    const setupFabric = () => (setupFabricClient ??= client());
    repositoryReadiness = await step(() => withOnboardingStage('readiness', workspaceId, resumeCommand,
      () => waitForRepositoryReadiness(async () => {
        const current = (await step(() => registry())).find(item => item.workspaceId === workspaceId
          && item.organizationId === organizationId && item.path === workspace);
        if (!current) throw new Error('Enrolled repository workspace disappeared during publication.');
        return {
          state: current.repositoryPackage?.state || 'absent',
          ready: await setupProviderSharedReady(current, provider),
          candidateId: current.repositoryPackage?.candidateId || null,
        };
      }, { advance: setupSkillActivationAdvance<PreparedSkillUpdate>({
        // The relay may make no repository progress while this setup runs, so setup runs the relay's own
        // activation pass itself: the same locks, the relay's cache first, and its outcome in the relay's record.
        withLocks: (deadline, operation) => step(() => withWorkspaceSkillActivationLock(workspaceId, provider,
          () => withSkillPreparationTransaction({ home: dharmaHome(), workspaceId, provider, assertCurrent: () => {
            if (Date.now() >= deadline) throw new SkillActivationError('setup_readiness_deadline', 'Setup readiness wait ended.');
          } }, operation))),
        takeCached: async () => takeCachedSkillUpdate({ workspaceId, provider, policyPath, fabric: await setupFabric() }),
        prepare: async deadline => prepareSkillUpdate({ workspaceId, provider, policyPath, fabric: await setupFabric(),
          automatic: true, assertRunning: () => {
            if (Date.now() >= deadline) throw new SkillActivationError('setup_readiness_deadline', 'Setup readiness wait ended.');
          } }),
        activeBundleId: async () => {
          const current = (await registry()).find(item => item.workspaceId === workspaceId);
          return current ? (await activeSkillBundle(current, provider))?.bundleId ?? null : null;
        },
        discard: stale => rm(stale.sourceRoot, { recursive: true, force: true }),
        activate: prepared => activatePreparedSkillUpdate({ prepared, workspaceId, provider, policyPath, flags: new Map() }),
        record: result => recordSetupSkillActivation(workspaceId, provider, result),
      }), onProgress: progress => {
        if (progress.attempts % 6 !== 1) return;
        process.stderr.write(`Waiting for the shared repository package to install on this device (package ${progress.state}, `
          + `${Math.round(progress.elapsedMs / 1000)} s of ${Math.round(progress.maximumWaitMs / 1000)} s).\n`);
      }, explainPending: async () => repositoryReadinessPendingCode(
        await readRelaySkillActivationState(dharmaHome(), workspaceId), provider, waitStartedAt,
        await activeBundleOperationFor(
          () => nativeSkillDirectoryForWorkspace({ provider, workspaceId, workspace }), workspaceId)) })));
    if (repositoryReadiness.code) {
      process.stderr.write(`The shared repository package did not install on this device: ${repositoryReadiness.code}.\n`);
    }
    sharedRepositoryReady = repositoryReadiness.outcome === 'ready';
  }
  const apiFlags = new Map<string, string | boolean>([
    ['organization-id', organizationId], ['portal-url', hqUrl],
  ]);
  const [organization, agents, experiments, failures, remediations, skills, usage] = await Promise.all([
    step(() => runOrganizationCommand('organization', 'status', apiFlags)),
    step(() => runOrganizationCommand('agents', 'list', apiFlags)),
    step(() => runOrganizationCommand('experiments', 'list', apiFlags)),
    step(() => runOrganizationCommand('failures', 'list', apiFlags)),
    step(() => runOrganizationCommand('remediations', 'list', apiFlags)),
    step(() => runOrganizationCommand('skills', 'list', apiFlags)),
    step(() => runOrganizationCommand('usage', 'list', apiFlags)),
  ]);
  const organizationApi = summarizeBootstrapOrganizationApi({
    organizationId,
    organization,
    agents,
    experiments,
    failures,
    remediations,
    skills,
    usage,
  });
  const operatingContract = await step(() => loadAgentFabricOnboardingContract());
  let namedSession = !joinedBindingId && provider === 'codex' && process.platform === 'linux' && sharedRepositoryReady
    ? await step(() => withOnboardingStage('named_session', String(onboarded.workspaceId),
      `dharma bootstrap --resume --complete --portal-url ${hqUrl} --organization-id ${organizationId} --workspace . --policy-revision ${policyRevision}`,
      () => namedSessionCommand('start', new Map<string, string | boolean>([
      ['name', String(flags.get('session-name') || `codex-${String(onboarded.workspaceId).slice(0, 8)}`)],
      ['workspace-id', String(onboarded.workspaceId)], ['apply', true],
      ...(typeof flags.get('session-budget-cents') === 'string'
        ? [['session-budget-cents', String(flags.get('session-budget-cents'))] as [string, string]] : []),
    ])))) as Record<string, unknown>
    : null;
  if (namedSession) {
    const native = await step(() => withOnboardingStage('readiness', String(onboarded.workspaceId),
      `dharma bootstrap --resume --complete --portal-url ${hqUrl} --organization-id ${organizationId} --workspace . --policy-revision ${policyRevision}`,
      () => namedSessionCommand('readiness', new Map<string, string | boolean>([
        ['name', String(flags.get('session-name') || `codex-${String(onboarded.workspaceId).slice(0, 8)}`)],
        ['workspace-id', String(onboarded.workspaceId)],
      ])))) as Record<string, unknown>;
    if (['name', 'bindingId', 'sessionId', 'organizationId', 'repositoryBindingId', 'workspaceId',
      'endpointId', 'membershipId', 'deviceId', 'provider'].some(key => native[key] !== namedSession![key])) {
      throw new Error('named_session_readiness_scope_mismatch');
    }
    namedSession = {...namedSession, nativeSkill: parseNamedCodexSkillObservation(native.nativeSkill)};
  }
  const repositoryReceipt = onboarded as Record<string, unknown>;
  const namedSessionReady = Boolean(joinedBindingId) || provider !== 'codex' || process.platform !== 'linux'
    || Boolean(namedSession?.ok === true && namedSession.nativeSkill
      && ['running', 'executing'].includes(String(namedSession.state)));
  const role = repositoryReceipt.repositoryRole as Record<string, unknown> | undefined;
  const roleReady = Boolean(role);
  const relayReady = relay.state === 'running';
  const observedAutostart = autostart.backend === 'container-entrypoint' || autostart.restartCoverage === 'wsl-host-logon'
    ? await step(() => relayAutostartStatus({ home: dharmaHome() })) : autostart;
  const startupReady = !['win32', 'linux', 'darwin'].includes(process.platform)
    || observedAutostart.state === 'enabled'
      && (observedAutostart.backend !== 'container-entrypoint' || observedAutostart.lifecycle === 'running')
      && (observedAutostart.restartCoverage !== 'wsl-host-logon' || observedAutostart.hostLifecycle === 'running');
  const complete = sharedRepositoryReady && namedSessionReady && firstLearningReady
    && roleReady && relayReady && startupReady;
  return {
    ok: complete,
    stage: !sharedRepositoryReady
      ? repositoryReadiness?.outcome === 'blocked' ? 'shared_repository_blocked' : 'shared_repository_pending'
      : !namedSessionReady ? 'named_session_pending'
      : !firstLearningReady ? 'first_learning_pending'
      : !roleReady ? 'role_registration_pending'
      : !relayReady ? 'synchronization_pending'
      : !startupReady ? 'autostart_pending' : 'complete',
    ...(!sharedRepositoryReady && repositoryReadiness?.code ? { code: repositoryReadiness.code } : {}),
    repositorySelection,
    localStage: 'complete',
    sharedRepositoryReady,
    enrollment: {
      organizationId,
      deviceId: config.deviceId,
      status: 'approved',
      organizationApiTokenStored,
      scopes,
      recipientApproval,
      rebind,
    },
    repository: repositoryAfterReadiness(onboarded, repositoryReadiness),
    launcher,
    autostart: observedAutostart,
    provider,
    skill,
    evidence: {
      discovered: Number(firstLearning?.discovered || 0),
      synchronized: firstLearning,
      automaticDisclosure: { ready: firstLearning?.disclosureReady === true },
    },
    relayProbe: relay.probe,
    relay,
    namedSession,
    repositoryReadiness,
    organizationApi,
    operatingContract: {
      installed: skill.ready === true,
      sha256: operatingContract.sha256,
      file: 'AGENT_FABRIC_ONBOARDING.md',
    },
    workflowReadiness: {
      sharedPackage: sharedRepositoryReady ? 'ready' : 'pending',
      roleRegistration: roleReady ? 'ready' : 'pending',
      firstLearning: firstLearning?.state === 'synchronized'
        ? Number(firstLearning.discovered || 0) > 0 ? 'synchronized' : 'no_eligible_history'
        : String(firstLearning?.state || 'pending'),
      synchronization: relay.state === 'running' ? 'running' : 'pending',
      namedSession: namedSession && namedSessionReady ? 'ready'
        : joinedBindingId ? 'not_requested' : provider === 'codex' && process.platform === 'linux' ? 'pending' : 'not_supported',
    },
  };
}

export function summarizeBootstrapOrganizationApi(input: {
  organizationId: string;
  organization: unknown;
  agents: unknown;
  experiments: unknown;
  failures: unknown;
  remediations: unknown;
  skills: unknown;
  usage: unknown;
}) {
  if (!input.organization || typeof input.organization !== 'object' || Array.isArray(input.organization)) {
    throw new Error('Organization API readiness response was invalid.');
  }
  const count = (value: unknown, key: string) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const collection = (value as Record<string, unknown>)[key];
    return Array.isArray(collection) ? collection.length : null;
  };
  return {
    ready: true,
    organizationId: input.organizationId,
    counts: {
      agents: count(input.agents, 'agents'),
      experiments: count(input.experiments, 'windows'),
      failures: count(input.failures, 'failures'),
      remediations: count(input.remediations, 'remediations'),
      skills: count(input.skills, 'skills'),
      usage: count(input.usage, 'events'),
    },
  };
}

async function commandJsonBody(flags: Map<string, string | boolean>) {
  const inline = flags.get('json-body');
  const path = flags.get('body-file');
  if (typeof inline === 'string' && typeof path === 'string') {
    throw new Error('Use either --json-body or --body-file, not both.');
  }
  const serialized = typeof inline === 'string'
    ? inline
    : typeof path === 'string'
      ? await readFile(resolve(path), 'utf8')
      : '{}';
  const parsed = JSON.parse(serialized) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Command body must be a JSON object.');
  }
  return parsed as Record<string, unknown>;
}

function managedEvaluationArms(contract: AgentFabricManagedEvaluationContract) {
  return contract.comparison.mode === 'single_held_out'
    ? ['held_out_backtest'] as const
    : ['direct_baseline', 'stateful_dharma_runtime'] as const;
}

async function managedEvaluationCampaignFromPackage(
  flags: Map<string, string | boolean>,
): Promise<AgentFabricManagedEvaluationCampaignInput> {
  const packagePath = resolve(required(flags, 'file'));
  const parsed = JSON.parse(await readFile(packagePath, 'utf8')) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Evaluation package must be a JSON object.');
  }
  const taskPackage = parsed as Partial<AgentFabricManagedEvaluationTaskPackage>;
  if (taskPackage.schema_version !== 'managed-evaluation-task-package-v1') {
    throw new Error('Evaluation package schema_version must be managed-evaluation-task-package-v1.');
  }
  if (!String(taskPackage.package_id || '').trim()) {
    throw new Error('Evaluation package requires package_id.');
  }
  if (!taskPackage.evaluation_contract || typeof taskPackage.evaluation_contract !== 'object') {
    throw new Error('Evaluation package requires evaluation_contract.');
  }
  if (!Array.isArray(taskPackage.tasks) || taskPackage.tasks.length === 0) {
    throw new Error('Evaluation package requires at least one task.');
  }
  const agentId = required(flags, 'agent-id');
  const arms = managedEvaluationArms(taskPackage.evaluation_contract);
  return {
    name: String(flags.get('name') || taskPackage.package_id).trim(),
    ...(taskPackage.description ? { description: taskPackage.description } : {}),
    ...(typeof flags.get('topic-category') === 'string'
      ? { topicCategory: String(flags.get('topic-category')) }
      : {}),
    agentId,
    arms: [...arms],
    ...(flags.get('continuous-100') === true ? { automationMode: 'continuous_100' as const } : {}),
    ...(typeof flags.get('policy-candidate-id') === 'string'
      ? { policyCandidateId: String(flags.get('policy-candidate-id')) }
      : {}),
    evaluationContract: taskPackage.evaluation_contract,
    tasks: taskPackage.tasks,
  };
}

async function runManagedEvaluationCommand(
  subcommand: string | undefined,
  flags: Map<string, string | boolean>,
) {
  const api = await organizationApi(flags);
  if (subcommand === 'validate' || subcommand === 'launch') {
    const campaign = await managedEvaluationCampaignFromPackage(flags);
    const preflight = await api.preflightManagedEval(campaign);
    if (subcommand === 'validate') return preflight;
    requireExplicitConfirmation(flags, 'Launching a paid managed evaluation');
    const launched = await api.createManagedEval(campaign);
    return { ok: true, preflight, launched };
  }
  if (subcommand === 'status' || subcommand === 'results') {
    const campaignId = required(flags, 'campaign-id');
    const result = await api.getManagedEvals({ campaignId });
    if (subcommand === 'results') return result;
    const payload = result as Record<string, unknown>;
    return {
      ok: payload.ok === true,
      campaigns: Array.isArray(payload.campaigns) ? payload.campaigns : [],
      sessions: Array.isArray(payload.sessions) ? payload.sessions : [],
    };
  }
  return null;
}

export function requireExplicitConfirmation(flags: Map<string, string | boolean>, action: string) {
  if (flags.get('confirm') !== true) {
    throw new Error(`${action} requires --confirm after reviewing organization scope, cost, and authority.`);
  }
}

async function runOrganizationCommand(command: string | undefined, subcommand: string | undefined, flags: Map<string, string | boolean>) {
  const api = await organizationApi(flags);
  if (command === 'organization' && subcommand === 'status') return api.instructions();
  if (command === 'agents' && subcommand === 'list') return api.listAgents();
  if (command === 'agents' && subcommand === 'bind-runtime') {
    requireExplicitConfirmation(flags, 'Binding a managed or cloud BYOK runtime endpoint');
    const agentId = required(flags, 'agent-id');
    const body = await commandJsonBody(flags);
    const endpointKind = String(body.endpointKind || '');
    if (!['managed_runtime', 'cloud_byok'].includes(endpointKind)) {
      throw new Error('Runtime endpoint kind must be managed_runtime or cloud_byok.');
    }
    return api.bindRuntimeEndpoint(agentId, {
      endpointKind: endpointKind as 'managed_runtime' | 'cloud_byok',
      managedAgentId: String(body.managedAgentId || ''),
      runtimeBindingId: String(body.runtimeBindingId || ''),
      ...(body.priority === undefined ? {} : { priority: Number(body.priority) }),
    });
  }
  if (command === 'experiments' && subcommand === 'list') return api.listAnalysisWindows();
  if (command === 'experiments' && subcommand === 'run') {
    requireExplicitConfirmation(flags, 'Running an experiment');
    return api.requestAnalysis(await commandJsonBody(flags));
  }
  if (command === 'failures' && subcommand === 'list') return api.listFailures();
  if (command === 'remediations' && subcommand === 'list') return api.listRemediations();
  if (command === 'remediations' && subcommand === 'act') {
    const targetId = required(flags, 'target-id');
    const body = await commandJsonBody(flags);
    const action = String(flags.get('action') || body.action || '');
    if (!['stage_evaluation', 'run_backtest', 'link_backtest', 'approve', 'merge_pr', 'release', 'expand', 'rollback'].includes(action)) {
      throw new Error('Remediation action must be stage_evaluation, run_backtest, link_backtest, approve, merge_pr, release, expand, or rollback.');
    }
    if (action === 'stage_evaluation') {
      const endpointId = String(flags.get('endpoint-id') || body.endpointId || '');
      if (!UUID_PATTERN.test(endpointId)) throw new Error('stage_evaluation requires --endpoint-id with an exact endpoint UUID.');
      if (flags.get('dry-run') === true) {
        return {
          ok: true,
          planned: true,
          serverMutation: false,
          targetId,
          transition: { action, endpointId },
        };
      }
      requireExplicitConfirmation(flags, 'Staging a repository remediation evaluation');
      return api.transitionRemediationTarget(targetId, { action, endpointId });
    }
    requireExplicitConfirmation(flags, 'Changing a repository remediation release');
    return api.transitionRemediationTarget(targetId, {
      action: action as 'run_backtest' | 'link_backtest' | 'approve' | 'merge_pr' | 'release' | 'expand' | 'rollback',
      ...(Array.isArray(body.trajectoryIds) ? { trajectoryIds: body.trajectoryIds.map(String) } : {}),
      ...(typeof body.campaignId === 'string' ? { campaignId: body.campaignId } : {}),
      ...(typeof body.establishAutoUpdatePolicy === 'boolean'
        ? { establishAutoUpdatePolicy: body.establishAutoUpdatePolicy }
        : {}),
    });
  }
  if (command === 'skills' && subcommand === 'list') return api.listSkills();
  if (command === 'skills' && subcommand === 'release') {
    requireExplicitConfirmation(flags, 'Releasing a skill');
    return api.releaseSkill(await commandJsonBody(flags));
  }
  if (command === 'skills' && (subcommand === 'rollout' || subcommand === 'rollback')) {
    requireExplicitConfirmation(flags, `${subcommand === 'rollback' ? 'Rolling back' : 'Rolling out'} a skill`);
    const bundleId = required(flags, 'bundle-id');
    const body = await commandJsonBody(flags);
    return api.transitionSkillRollout(bundleId, {
      action: subcommand === 'rollback' ? 'rollback' : String(body.action || 'start') as 'start' | 'expand',
      ...(body.canaryPercent === undefined ? {} : { canaryPercent: Number(body.canaryPercent) }),
    });
  }
  if (command === 'tasks' && subcommand === 'list') return api.listTasks();
  if (command === 'tasks' && subcommand === 'dispatch') {
    requireExplicitConfirmation(flags, 'Dispatching a task');
    return api.dispatchTask(await commandJsonBody(flags));
  }
  if (command === 'handoffs' && subcommand === 'list') return api.listHandoffs();
  if (command === 'handoffs' && subcommand === 'dispatch') {
    requireExplicitConfirmation(flags, 'Dispatching an A2A handoff');
    return api.dispatchHandoff(await commandJsonBody(flags) as unknown as Parameters<typeof api.dispatchHandoff>[0]);
  }
  if (command === 'usage' && subcommand === 'list') return api.usage();
  return null;
}

async function openVerificationUri(url: string) {
  const attempts: Array<[string, string[]]> = process.platform === 'darwin'
    ? [['open', [url]]]
    : process.platform === 'win32'
      ? [['rundll32.exe', ['url.dll,FileProtocolHandler', url]]]
      : [
          ['wslview', [url]],
          ['rundll32.exe', ['url.dll,FileProtocolHandler', url]],
          ['xdg-open', [url]],
        ];
  return openWithFirstAvailableOpener(attempts);
}

export type ControlAgentCliClient = Pick<AgentFabricClient,
  'listControlAgentSessions'
  | 'createControlAgentSession'
  | 'submitControlAgentMessage'
  | 'listControlAgentEvents'
>;

type ControlAgentCliClientFactory = () => Promise<ControlAgentCliClient>;

function validatedControlAgentId(value: string, label: string) {
  if (!UUID_PATTERN.test(value)) throw new Error(`${label} must be a UUID.`);
  return value;
}

function controlAgentSessionId(response: Record<string, unknown>) {
  const session = response.session && typeof response.session === 'object' && !Array.isArray(response.session)
    ? response.session as Record<string, unknown>
    : null;
  const id = typeof session?.id === 'string' ? session.id : '';
  return validatedControlAgentId(id, 'Created control-agent session ID');
}

export function controlAgentDecisionUrl(input: {
  portalOrigin: string;
  organizationId: string;
  toolCallId: string;
  decision: 'approve' | 'reject';
  sessionId?: string;
}) {
  const url = new URL('/portal/dashboard', normalizeHqUrl(input.portalOrigin));
  url.searchParams.set('orgId', input.organizationId);
  url.searchParams.set('controlAgent', 'open');
  url.searchParams.set('toolCallId', validatedControlAgentId(input.toolCallId, 'Control-agent tool call ID'));
  url.searchParams.set('decision', input.decision);
  if (input.sessionId) {
    url.searchParams.set('sessionId', validatedControlAgentId(input.sessionId, 'Control-agent session ID'));
  }
  return url.toString();
}

export async function runAssistantCommand(
  subcommand: string | undefined,
  flags: Map<string, string | boolean>,
  openClient: ControlAgentCliClientFactory = client,
  openUrl: (url: string) => Promise<boolean> = openVerificationUri,
): Promise<Record<string, unknown>> {
  if (!['chat', 'history', 'status', 'approve', 'reject'].includes(String(subcommand))) {
    throw new Error('Assistant command must be chat, history, status, approve, or reject.');
  }

  if (subcommand === 'approve' || subcommand === 'reject') {
    const config = await readDeviceConfig();
    if (!config) throw new Error('Assistant approval requires an enrolled device. Run dharma login first.');
    const toolCallId = required(flags, 'tool-call-id');
    const sessionId = typeof flags.get('session-id') === 'string' ? String(flags.get('session-id')) : undefined;
    const url = controlAgentDecisionUrl({
      portalOrigin: portalUrl(flags, config.hqUrl),
      organizationId: config.organizationId,
      toolCallId,
      decision: subcommand,
      ...(sessionId ? { sessionId } : {}),
    });
    const opened = flags.has('no-open') ? false : await openUrl(url);
    return {
      ok: true,
      decision: subcommand,
      approvalPerformed: false,
      opened,
      url,
      nextStep: 'Review the exact tool authority and confirm or reject it in the authenticated Dharma portal.',
    };
  }

  const fabric = await openClient();
  if (subcommand === 'history') {
    const sessionId = typeof flags.get('session-id') === 'string'
      ? validatedControlAgentId(String(flags.get('session-id')), 'Control-agent session ID')
      : null;
    if (!sessionId) return fabric.listControlAgentSessions();
    const afterSequence = Number(flags.get('after-sequence') || 0);
    if (!Number.isSafeInteger(afterSequence) || afterSequence < 0) {
      throw new Error('--after-sequence must be a non-negative integer.');
    }
    return fabric.listControlAgentEvents(sessionId, afterSequence);
  }

  if (subcommand === 'status') {
    const sessionId = validatedControlAgentId(required(flags, 'session-id'), 'Control-agent session ID');
    const [session, events] = await Promise.all([
      fabric.listControlAgentSessions(sessionId),
      fabric.listControlAgentEvents(sessionId, 0),
    ]);
    return { ok: true, sessionId, session, events };
  }

  requireExplicitConfirmation(flags, 'Sending a paid organization control-agent message');
  const suppliedBody = flags.has('json-body') || flags.has('body-file')
    ? await commandJsonBody(flags)
    : { message: required(flags, 'message') };
  const message = typeof suppliedBody.message === 'string' ? suppliedBody.message.trim() : '';
  if (!message) throw new Error('Assistant chat requires a non-empty message.');
  const sessionIdFlag = typeof flags.get('session-id') === 'string'
    ? validatedControlAgentId(String(flags.get('session-id')), 'Control-agent session ID')
    : null;
  const created = sessionIdFlag ? null : await fabric.createControlAgentSession(String(flags.get('title') || 'CLI conversation'));
  const sessionId = sessionIdFlag || controlAgentSessionId(created!);
  const accepted = await fabric.submitControlAgentMessage(sessionId, suppliedBody);
  return {
    ok: true,
    sessionId,
    sessionCreated: Boolean(created),
    accepted,
    statusCommand: `dharma assistant status --session-id ${sessionId}`,
  };
}

async function login(flags: Map<string, string | boolean>): Promise<Output> {
  // The portal's login command carries a short-lived enrollment claim that lets this device start
  // enrolling; a malformed one is refused before anything is created.
  const enrollmentClaim = flags.get('enrollment-claim');
  if (enrollmentClaim !== undefined && (typeof enrollmentClaim !== 'string'
    || !/^dfe1\.[A-Za-z0-9_-]{16,256}\.[A-Za-z0-9_-]{43}$/.test(enrollmentClaim))) {
    throw new Error('connection_enrollment_claim_invalid: copy the login command from the portal again.');
  }
  if (typeof enrollmentClaim === 'string') {
    // An expired claim is refused here, before a key or file is created; the portal would refuse it too.
    let claimExpiresAt = Number.NaN;
    try {
      const payload = JSON.parse(Buffer.from(enrollmentClaim.split('.')[1]!, 'base64url').toString('utf8')) as {e?: unknown};
      claimExpiresAt = typeof payload.e === 'number' ? payload.e * 1_000 : Number.NaN;
    } catch {}
    if (!Number.isFinite(claimExpiresAt)) throw new Error('connection_enrollment_claim_invalid: copy the login command from the portal again.');
    if (claimExpiresAt <= Date.now()) throw new Error('connection_enrollment_claim_expired: copy a new login command from the portal.');
  }
  const preference = connectionPreference(flags);
  if (flags.has('reauthenticate') && (flags.get('reauthenticate') !== true || flags.has('resume') || flags.has('no-wait'))) {
    throw new Error('connection_reauthentication_options_invalid');
  }
  const existing = await readDeviceConfig();
  if (existing) {
    const hqUrl = normalizeHqUrl(portalUrl(flags, existing.hqUrl));
    const organizationId = String(flags.get('organization-id') || existing.organizationId);
    assertConnectionScope(existing, organizationId, hqUrl);
    await assertInstallationContinuity(existing, installationIdentityPath());
    if (flags.has('dry-run')) return {ok: true, status: 'plan', effects: false,
      action: flags.has('reauthenticate') ? 'reauthenticate_existing_device'
        : preference === 'manual' ? 'disable_unattended' : 'resume_existing_device', deviceId: existing.deviceId};
    if (!flags.has('reauthenticate') && preference !== 'manual' && preference !== 'resume' && !flags.has('resume') && existing.connectionMode !== 'resume') {
      throw new Error('connection_resume_opt_in_required: use login --resume once or login --unattended to opt in.');
    }
    const result = flags.has('reauthenticate') ? await reauthenticateExistingDevice(existing, flags)
      : preference === 'manual'
      ? {ok: true, status: 'preference_saved', connected: false, deviceId: existing.deviceId, providerAuthentication: 'not_checked'}
      : await resumeDeviceConnection({config: existing, configPath: configPath(), statePath: protocolStatePath(),
        installationPath: installationIdentityPath(), version: VERSION, hostScope: currentBootstrapHostScope()});
    if (preference) {
      const release = await acquirePidLock(`${configPath()}.connection.lock`, 10_000, 'connection_preference_busy');
      try {
        const current = await readDeviceConfig();
        // The preference binding excludes trust snapshots, so a keyset that resume
        // or reauthentication just installed is not a changed enrollment.
        if (!current || canonicalize({...current, serverSigningKeyset: null})
          !== canonicalize({...existing, serverSigningKeyset: null})) throw new Error('connection_state_changed');
        await saveDeviceConnectionPreference({configPath: configPath(), config: current, connectionMode: preference,
          hostScope: currentBootstrapHostScope()});
      } finally {await release();}
    }
    return {...result, connectionMode: preference ?? existing.connectionMode ?? 'manual'};
  }
  if (flags.has('reauthenticate')) throw new Error('connection_reauthentication_existing_identity_required');
  if (flags.has('dry-run')) {
    if (!flags.has('resume')) await assertUnenrolledHome([`${configPath()}.connection.json`, installationIdentityPath(), pendingEnrollmentPath(), workspaceRegistryPath()]);
    return {ok: true, status: 'plan', effects: false, action: flags.has('resume') ? 'resume_pending_approval' : 'request_first_enrollment'};
  }
  const releaseEnrollment = await acquirePidLock(`${configPath()}.enrollment.lock`, 10_000, 'connection_enrollment_busy');
  try {
    // A competing first caller may have completed while this caller waited.
    if (await readDeviceConfig()) return await login(flags);
    if (!flags.has('resume')) await assertUnenrolledHome([`${configPath()}.connection.json`, installationIdentityPath(), pendingEnrollmentPath(), workspaceRegistryPath()]);
    type PendingEnrollment = {
      hqUrl: string;
      organizationId: string;
      installationId?: string;
      name: string;
      platform: DeviceConfig['platform'];
      publicKeyEd25519: string;
      deviceCode: string;
      verificationUri: string;
      browserCode: string;
      expiresAt: string;
      connectionMode?: DeviceConfig['connectionMode'];
    };
    async function assertEnrollmentHomeCompatible(hqUrl: string, organizationId: string): Promise<void> {
      let existing: DeviceConfig | null = null;
      try {
        existing = JSON.parse(await readFile(configPath(), 'utf8')) as DeviceConfig;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new Error(`Existing device enrollment could not be validated: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (existing && existing.organizationId !== organizationId) {
        throw new Error('This DHARMA_HOME is enrolled to a different organization. Use a separate DHARMA_HOME for each organization.');
      }
      if (existing && normalizeHqUrl(existing.hqUrl) !== normalizeHqUrl(hqUrl)) {
        throw new Error('This device is enrolled to a different Dharma portal origin. Use a separate DHARMA_HOME for each portal origin.');
      }
      let registered: Array<{ organizationId?: unknown }> = [];
      try {
        const parsed = JSON.parse(await readFile(workspaceRegistryPath(), 'utf8')) as unknown;
        if (!Array.isArray(parsed)) throw new Error('workspace registry must be an array');
        registered = parsed as Array<{ organizationId?: unknown }>;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          throw new Error(`Existing workspace registry could not be validated: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (registered.some((workspace) => workspace.organizationId !== organizationId)) {
        throw new Error('This DHARMA_HOME contains workspaces from a different organization. Use a separate DHARMA_HOME for each organization.');
      }
    }
    let pending: PendingEnrollment;
    if (flags.has('resume')) {
      try {pending = JSON.parse(await readFile(pendingEnrollmentPath(), 'utf8')) as PendingEnrollment;}
      catch {throw new Error('connection_pending_state_unavailable');}
      if (!pending || typeof pending.hqUrl !== 'string' || typeof pending.organizationId !== 'string'
        || typeof pending.deviceCode !== 'string' || typeof pending.verificationUri !== 'string'
        || !Number.isFinite(Date.parse(pending.expiresAt))
        || pending.connectionMode !== undefined && pending.connectionMode !== 'manual' && pending.connectionMode !== 'resume') {
        throw new Error('connection_pending_state_invalid');
      }
      await assertEnrollmentHomeCompatible(pending.hqUrl, pending.organizationId);
    } else {
      const hqUrl = normalizeHqUrl(portalUrl(flags));
      const organizationId = required(flags, 'organization-id');
      await assertEnrollmentHomeCompatible(hqUrl, organizationId);
      const name = String(flags.get('device-name') || `${process.env.USER || process.env.USERNAME || 'developer'} device`);
      const devicePlatform = await platform();
      const installationId = await loadOrCreateInstallationId();
      const identity = await loadOrCreateDeviceIdentity({ hqUrl, organizationId, installationId });
      const enrollment = await beginEnrollment({ hqUrl, organizationId, name, platform: devicePlatform, publicKeyEd25519: identity.publicKeyEd25519, idempotencyKey: installationId,
        ...(typeof enrollmentClaim === 'string' ? { enrollmentClaim } : {}) }).catch(async (error: unknown) => {
        // When the portal refuses the start for its claim, this run's installation identity is removed
        // again, so the next login with a new command starts over instead of needing recovery.
        if (/^enrollment_claim_(?:required|invalid): /.test(String((error as {message?: unknown} | null)?.message ?? ''))) {
          await rm(installationIdentityPath(), {force: true});
        }
        throw error;
      });
      pending = {
        hqUrl, organizationId, installationId, name, platform: devicePlatform, publicKeyEd25519: identity.publicKeyEd25519,
        deviceCode: enrollment.deviceCode, verificationUri: enrollment.verificationUri,
        browserCode: enrollment.browserCode,
        expiresAt: new Date(Date.now() + enrollment.expiresInSeconds * 1_000).toISOString(),
        ...(preference ? {connectionMode: preference} : {}),
      };
      await mkdir(dharmaHome(), { recursive: true, mode: 0o700 });
      await writeFile(pendingEnrollmentPath(), `${JSON.stringify(pending, null, 2)}\n`, { mode: 0o600 });
      const browserOpened = flags.has('no-browser') ? false : await openVerificationUri(pending.verificationUri);
      if (flags.has('no-wait')) {
        return { ok: true, status: 'pending', deviceCode: pending.deviceCode, verificationUri: pending.verificationUri, browserCode: pending.browserCode, browserOpened, expiresAt: pending.expiresAt };
      }
      process.stderr.write(`Approve this device in your browser: ${pending.verificationUri}\n`);
    }
    const deadline = Date.parse(pending.expiresAt);
    while (Date.now() < deadline) {
      const result = await pollEnrollment({ hqUrl: pending.hqUrl, deviceCode: pending.deviceCode });
      if (result.status === 'approved') {
        if (typeof result.deviceId !== 'string' || typeof result.relayUrl !== 'string' || typeof result.serverPublicKeyEd25519 !== 'string') {
          throw new Error('Enrollment was approved but the relay or server signing key is not configured.');
        }
        const config: DeviceConfig = {
          schema: 'dharma.device-config/v1', hqUrl: pending.hqUrl, organizationId: pending.organizationId, deviceId: result.deviceId,
          ...(pending.installationId ? { installationId: pending.installationId } : {}),
          deviceName: pending.name, platform: pending.platform, publicKeyEd25519: pending.publicKeyEd25519,
          serverPublicKeyEd25519: result.serverPublicKeyEd25519, relayUrl: result.relayUrl, enrolledAt: new Date().toISOString(),
          ...(preference ?? pending.connectionMode ? {connectionMode: preference ?? pending.connectionMode} : {}),
        };
        if (result.serverSigningKeyset) {
          const candidate = result.serverSigningKeyset as TrustedServerSigningKeyset;
          const verification = verifyInitialServerSigningKeyset(
            candidate,
            createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: result.serverPublicKeyEd25519 }, format: 'jwk' }),
            pending.organizationId,
          );
          if (!verification.ok) throw new Error(`Enrollment signing keyset was rejected: ${verification.reason}.`);
          config.serverSigningKeyset = candidate;
        }
        await saveDeviceConfig(configPath(), config);
        await saveDeviceEnrollmentAnchor({ config, hostScope: currentBootstrapHostScope() });
        if (config.connectionMode) await saveDeviceConnectionPreference({configPath: configPath(), config,
          connectionMode: config.connectionMode, hostScope: currentBootstrapHostScope()});
        await rm(pendingEnrollmentPath(), { force: true });
        return { ok: true, status: 'approved', deviceId: config.deviceId, organizationId: pending.organizationId, relayUrl: config.relayUrl };
      }
      if (result.status === 'denied' || result.status === 'expired') throw new Error(`Enrollment ${result.status}.`);
      if (flags.has('no-wait')) return { ok: true, status: 'pending', verificationUri: pending.verificationUri, expiresAt: pending.expiresAt };
      await new Promise((accept) => setTimeout(accept, 2_000));
    }
    throw new Error(`Enrollment timed out. Approve it at ${pending.verificationUri}`);
  } finally {await releaseEnrollment();}
}

async function reauthenticateExistingDevice(config: DeviceConfig, flags: Map<string, string | boolean>): Promise<Record<string, unknown>> {
  const release = await acquirePidLock(`${configPath()}.enrollment.lock`, 10_000, 'connection_enrollment_busy');
  try {
    await assertDeviceEnrollmentAnchorAbsent({config, hostScope: currentBootstrapHostScope(), orExpiredTrust: true});
    const identity = await enrolledDeviceIdentity(config).catch(() => {throw new Error('connection_identity_requires_recovery');});
    if (identity.publicKeyEd25519 !== config.publicKeyEd25519) throw new Error('connection_identity_requires_recovery');
    const fetcher: typeof fetch = (url, init) => fetch(url, {...init, redirect: 'error', signal: AbortSignal.timeout(30_000)});
    const enrollmentClaim = flags.get('enrollment-claim');
    const approval = await beginEnrollment({hqUrl: config.hqUrl, organizationId: config.organizationId,
      name: config.deviceName, platform: config.platform, publicKeyEd25519: identity.publicKeyEd25519,
      idempotencyKey: randomUUID(), fetcher, ...(typeof enrollmentClaim === 'string' ? {enrollmentClaim} : {})})
      .catch((error: unknown) => {
        // The portal's answer about the claim tells the user what to do; anything else stays generic.
        const message = String((error as {message?: unknown} | null)?.message ?? '');
        if (/^enrollment_claim_(?:required|invalid): /.test(message)) throw error;
        throw new Error('connection_reauthentication_transport_unavailable');
      });
    const approvalUrl = new URL(approval.verificationUri);
    if (approvalUrl.origin !== config.hqUrl || approvalUrl.username || approvalUrl.password
      || !Number.isFinite(approval.expiresInSeconds) || approval.expiresInSeconds <= 0) {
      throw new Error('connection_reauthentication_approval_invalid');
    }
    const browserOpened = flags.has('no-browser') ? false : await openVerificationUri(approval.verificationUri);
    process.stderr.write(`Approve the existing device in your browser: ${approval.verificationUri}\n`);
    const deadline = Date.now() + Math.min(approval.expiresInSeconds * 1000, 300_000);
    while (Date.now() < deadline) {
      const result = await pollEnrollment({hqUrl: config.hqUrl, deviceCode: approval.deviceCode, fetcher})
        .catch(() => {throw new Error('connection_reauthentication_transport_unavailable');});
      if (result.status === 'approved') {
        // Browser approval can restore this exact identity's missing anchor, or renew
        // one whose signing trust expired while the device was off. A replacement
        // identity, endpoint or trust root requires separate recovery.
        if (result.organizationId !== config.organizationId || result.deviceId !== config.deviceId || result.relayUrl !== config.relayUrl
          || result.serverPublicKeyEd25519 !== config.serverPublicKeyEd25519) {
          throw new Error('connection_reauthentication_identity_mismatch');
        }
        const successor = assertReauthenticationSigningTrust(config, result.serverSigningKeyset);
        const current = await readDeviceConfig();
        if (!current || canonicalize(current) !== canonicalize(config)) throw new Error('connection_state_changed');
        await assertInstallationContinuity(config, installationIdentityPath());
        await assertDeviceEnrollmentAnchorAbsent({config, hostScope: currentBootstrapHostScope(), orExpiredTrust: true});
        const next = successor ? {...config, serverSigningKeyset: successor} : config;
        // The protected anchor is the write-ahead record. If the process stops
        // before device.json is replaced, startup recovery completes it (C9).
        await saveDeviceEnrollmentAnchor({config: next, hostScope: currentBootstrapHostScope(), requireAbsent: true, orExpiredTrust: true});
        if (successor) await saveDeviceConfig(configPath(), next, currentBootstrapHostScope());
        return {ok: true, status: 'reauthenticated', deviceId: config.deviceId, organizationId: config.organizationId,
          connected: false, browserOpened, providerAuthentication: 'not_checked'};
      }
      if (result.status === 'denied' || result.status === 'expired') throw new Error('connection_reauthentication_rejected');
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
    throw new Error('connection_reauthentication_expired');
  } finally {await release();}
}

type AcceptedTrajectoryHead = { revision: number; capsuleHash: string } | null;

export function acceptedTrajectoryHead(value: unknown, trajectoryId: string): AcceptedTrajectoryHead {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Trajectory head response is invalid.');
  }
  const response = value as Record<string, unknown>;
  if (response.trajectoryId !== trajectoryId) throw new Error('Trajectory head response does not match the requested trajectory.');
  if (response.head === null) return null;
  if (!response.head || typeof response.head !== 'object' || Array.isArray(response.head)) {
    throw new Error('Trajectory head response is invalid.');
  }
  const head = response.head as Record<string, unknown>;
  const revision = Number(head.revision);
  const capsuleHash = String(head.capsuleHash || '');
  if (!Number.isSafeInteger(revision) || revision < 1 || !/^sha256:[a-f0-9]{64}$/.test(capsuleHash)) {
    throw new Error('Trajectory head response is invalid.');
  }
  return { revision, capsuleHash };
}

async function capture(flags: Map<string, string | boolean>, batch = false): Promise<Output> {
  const sessionIds = await readSessionAllowlist(flags);
  if (batch && !sessionIds && !flags.has('maximum-sessions')) {
    throw new Error('Batch capture requires --maximum-sessions or --session-ids-file. Run evidence preview first.');
  }
  if (!batch && sessionIds && sessionIds.length !== 1) {
    throw new Error('Single capture requires exactly one session ID when --session-ids-file is used.');
  }
  const workspace = await realpath(required(flags, 'workspace'));
  const provider = required(flags, 'provider');
  const policyPath = required(flags, 'policy');
  const adapter = providerAdapter(provider);
  if (!adapter) throw new Error(`Unsupported capture provider: ${provider}`);
  const root = flags.get('source-root');
  const maximumSessions = batch
    ? boundedInteger(flags.get('maximum-sessions'), sessionIds?.length || 1, 1, 1_000, '--maximum-sessions')
    : 1;
  const sessions = await adapter.discover({
    workspace,
    roots: typeof root === 'string' ? [root] : undefined,
    sessionIds: sessionIds || undefined,
    maximumSessions,
    maximumBytesPerSession: boundedInteger(
      flags.get('maximum-bytes-per-session'), 8_388_608, 65_536, 67_108_864, '--maximum-bytes-per-session',
    ),
  });
  if (sessions.length === 0) throw new Error('No workspace-qualified provider sessions were found.');
  if (sessionIds && sessions.length !== sessionIds.length) {
    throw new Error(`Only ${sessions.length} of ${sessionIds.length} explicitly selected sessions were found in this workspace.`);
  }
  const session = sessions.at(-1)!;
  const device = JSON.parse(await readFile(configPath(), 'utf8')) as DeviceConfig;
  const registered = selectDeviceWorkspace(await registry(), {
    organizationId: device.organizationId, deviceId: device.deviceId, path: workspace,
  });
  if (!registered) throw new Error('Workspace is not registered locally. Run dharma workspace add.');
  const captureProvenance = (collectedAt: string) => ({
    sourceClass: (typeof root === 'string' ? 'explicit_import' : 'provider_discovery') as
      'explicit_import' | 'provider_discovery',
    collectedAt,
    taskReceiptHash: null,
  });
  let policy = await loadVerifiedWorkspacePolicy(policyPath, registered.workspaceId);
  const fabric = flags.has('sync')
    ? await client() as AgentFabricClient & {
      getTrajectoryHead(body: { trajectoryId: string; workspaceId: string }): Promise<Record<string, unknown>>;
    }
    : null;
  if (fabric && (fabric.config.organizationId !== device.organizationId
    || fabric.config.deviceId !== device.deviceId)) {
    throw new Error('The enrolled device changed during evidence capture. Retry from the current device home.');
  }
  if (fabric) policy = await refreshVerifiedWorkspacePolicyForTransmission(policyPath, registered.workspaceId, fabric);
  const vault = await openBootstrapVault({
    root: resolve(dharmaHome(), 'vault'),
    rawLocalDays: rawLocalRetentionDays(policy),
  });
  try {
    const capsules = [];
    const syncResults = [];
    // Once a batch meets the daily limit it queues its remaining sessions without an upload; the relay sends them later.
    let dailyLimit: unknown = null;
    if (fabric) {
      try { await syncPendingRetentionCapsules(vault, fabric, policy, registered.workspaceId); }
      catch (error) {
        if (!batch || !isDailyContentLimit(error)) throw error;
        dailyLimit = error;
      }
    }
    const echoDigests = excludedValueDigestsBySource(sessions, policy, registered.workspaceId,
      new Set((batch ? sessions : [session]).map((selected) => selected.sourcePath)));
    for (const selected of batch ? sessions : [session]) {
      const rawTurn = Buffer.from(`${selected.records.map((record) => JSON.stringify(record.native)).join('\n')}\n`);
      const rawContentId = sha256(rawTurn);
      const firstRevision = buildTrajectoryCapsule({
        organizationId: device.organizationId, deviceId: device.deviceId, workspaceId: registered.workspaceId,
        session: selected, policy, rawContentId, rawBytes: rawTurn.byteLength, rawKind: 'raw-provider-turn',
        captureProvenance: captureProvenance(selected.endedAt),
        excludedValueDigests: echoDigests.get(selected.sourcePath) ?? [],
      });
      const serverHead = fabric
        ? acceptedTrajectoryHead(await fabric.getTrajectoryHead({
          trajectoryId: firstRevision.trajectoryId,
          workspaceId: registered.workspaceId,
        }), firstRevision.trajectoryId)
        : null;
      if (fabric) {
        await vault.discardCapsuleRevisionsAfter(firstRevision.trajectoryId, serverHead?.revision || 0);
      }
      const latestMetadata = await vault.getLatestCapsuleMetadata(firstRevision.trajectoryId);
      const latestCapsule = latestMetadata
        ? await vault.getLatestCapsule<ReturnType<typeof buildTrajectoryCapsule>>(firstRevision.trajectoryId)
        : null;
      const evidenceHash = (value: ReturnType<typeof buildTrajectoryCapsule>) => {
        const { revision: _revision, previousRevisionHash: _previous, capsuleHash: _hash, ...evidence } = value;
        return sha256(canonicalize(evidence));
      };
      const localRevisionCanBeRetried = !fabric || Boolean(latestCapsule && (
        serverHead
          ? latestCapsule.capsuleHash === serverHead.capsuleHash
            || (latestCapsule.revision === serverHead.revision + 1
              && latestCapsule.previousRevisionHash === serverHead.capsuleHash)
          : latestCapsule.revision === 1 && latestCapsule.previousRevisionHash === null
      ));
      const capsule = latestCapsule && localRevisionCanBeRetried
        && evidenceHash(latestCapsule) === evidenceHash(firstRevision)
        ? latestCapsule
        : (fabric ? serverHead : latestMetadata)
          ? buildTrajectoryCapsule({
            organizationId: device.organizationId, deviceId: device.deviceId, workspaceId: registered.workspaceId,
            session: selected, policy, rawContentId, rawBytes: rawTurn.byteLength, rawKind: 'raw-provider-turn',
            revision: (fabric ? serverHead!.revision : latestMetadata!.revision) + 1,
            previousRevisionHash: fabric ? serverHead!.capsuleHash : latestMetadata!.capsuleHash,
            captureProvenance: captureProvenance(selected.endedAt),
            excludedValueDigests: echoDigests.get(selected.sourcePath) ?? [],
          })
          : firstRevision;
      const validation = await validateContract(resolve(import.meta.dirname, 'schemas'), trajectoryCapsuleSchemaId(capsule), capsule);
      if (!validation.ok) throw new Error(`Trajectory capsule failed schema validation: ${JSON.stringify(validation.errors)}`);
      if (!latestCapsule || latestCapsule.capsuleHash !== capsule.capsuleHash) {
        await vault.commitCapture({
          raw: { plaintext: rawTurn, kind: 'raw-provider-turn', expectedContentId: rawContentId },
          capsule: {
            plaintext: Buffer.from(JSON.stringify(capsule)), trajectoryId: capsule.trajectoryId,
            revision: capsule.revision, capsuleHash: capsule.capsuleHash,
          },
          session: {
            sessionId: selected.sessionId, provider: selected.provider, workspaceId: registered.workspaceId,
            sourceLocator: selected.sourcePath, status: selected.coverage, observedAt: selected.endedAt,
          },
        });
      }
      capsules.push(capsule);
      if (fabric) {
        await vault.queueCapsuleSync(capsule.trajectoryId, capsule.revision);
        if (dailyLimit) continue;
        try {
          await reserveDailyContentUpload(capsule as unknown as Record<string, unknown>, policy);
          // An unknown delivery outcome retains the local advisory reservation.
          // HQ performs the authoritative, idempotent organization/day charge.
          syncResults.push(await fabric.syncTrajectory(capsule));
        } catch (error) {
          if (isDefinitiveSecretDisclosureRejection(error)) {
            await vault.discardPendingCapsuleSync(capsule.trajectoryId, capsule.revision, 'secret_disclosure_forbidden');
          }
          if (!batch || !isDailyContentLimit(error)) throw error;
          dailyLimit = error;
          continue;
        }
        await vault.markCapsuleSynced(capsule.trajectoryId, capsule.revision);
      }
    }
    if (dailyLimit) throw dailyLimit;
    const output = flags.get('output');
    if (!batch) {
      const capsule = capsules[0]!;
      if (typeof output === 'string') await writeFile(resolve(output), `${JSON.stringify(capsule, null, 2)}\n`, { mode: 0o600 });
      if (flags.has('sync')) return { capsule, sync: syncResults[0] };
      return capsule;
    }
    const manifest = {
      ok: true,
      captured: capsules.length,
      synced: syncResults.length,
      coverage: {
        observed: capsules.filter((capsule) => capsule.coverage.state === 'observed').length,
        partial: capsules.filter((capsule) => capsule.coverage.state === 'partial').length,
      },
      trajectories: capsules.map((capsule) => ({
        trajectoryId: capsule.trajectoryId,
        sessionId: capsule.sessionId,
        capsuleHash: capsule.capsuleHash,
        status: capsule.status,
        eventCount: capsule.events.length,
        timeRange: capsule.timeRange,
      })),
    };
    if (typeof output === 'string') await writeFile(resolve(output), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
    return manifest;
  } finally { await vault.close(); }
}

type SegmentCaptureFabric = AgentFabricClient & {
  getTrajectoryHead(body: { trajectoryId: string; workspaceId: string }): Promise<Record<string, unknown>>;
};

// Segmented capture of whole long sessions. Without a vault and client it only
// plans: nothing is written, uploaded or recorded in the segment ledger.
async function captureWorkspaceSessionSegments(input: {
  workspace: WorkspaceRecord; organizationId: string; deviceId: string; policy: OrganizationPolicy;
  provider: 'claude' | 'codex'; roots?: string[]; sessionIds?: string[] | null; since?: Date | null;
  maximumSessions: number; idleMinutes: number; maximumUploadBytes?: number; maximumRecordBytes?: number;
  deadline?: number; sourceClass: 'provider_discovery' | 'explicit_import';
  vault: Awaited<ReturnType<typeof openBootstrapVault>> | null; fabric: SegmentCaptureFabric | null;
  /** Wraps each vault and HQ store operation, e.g. in the relay's work lock. */
  storeLock?: <T>(operation: () => Promise<T>) => Promise<T>;
}): Promise<SessionSegmentCaptureReport> {
  const allowed = input.sessionIds ? new Set(input.sessionIds) : null;
  const sources: Array<{ path: string; modifiedAt: Date }> = [];
  // With an allowlist, other transcripts are skipped before their file details are read.
  const include = allowed ? (path: string) => sessionIdAllowed(input.provider, path, allowed) : undefined;
  const listed = await listProviderSessionFiles(input.provider, input.roots, include ? { include } : {});
  for (const file of allowed ? allowlistedSessionFiles(input.provider, listed, allowed) : listed) {
    if (sources.length >= input.maximumSessions) break;
    if (input.since && file.modifiedAt < input.since) continue;
    if (!await sessionWorkspaceQualified(input.provider, file.path, input.workspace.path)) continue;
    sources.push(file);
  }
  sources.sort((left, right) => left.modifiedAt.getTime() - right.modifiedAt.getTime());
  const { vault, fabric, policy } = input;
  const workspaceId = input.workspace.workspaceId;
  return captureSessionSegments({
    organizationId: input.organizationId, deviceId: input.deviceId, workspaceId, workspacePath: input.workspace.path,
    provider: input.provider, sources: sources.map((source) => source.path), policy,
    ledgerRoot: resolve(dharmaHome(), 'evidence', 'session-segments'), sourceClass: input.sourceClass,
    idleMinutes: input.idleMinutes, maximumUploadBytes: input.maximumUploadBytes, maximumRecordBytes: input.maximumRecordBytes,
    deadline: input.deadline,
    // The device names what the session started with from the bundle it verifies, never from the provider.
    sessionSkillVersions: async ({ startedAt }) => {
      const config = JSON.parse(await readFile(configPath(), 'utf8')) as DeviceConfig;
      const nativeRoot = await nativeSkillDirectoryForWorkspace({ provider: input.provider, workspaceId });
      const active = await activeSkillAuthorization(input.provider, workspaceId,
        String(input.workspace.repositoryAgentId || ''), config, nativeRoot);
      if (!active) return sessionSkillVersionsAtStart(null, startedAt);
      return sessionSkillVersionsAtStart({ ...active, ...await verifiedActiveSkillVersion(nativeRoot, workspaceId, active) }, startedAt);
    },
    validate: async (capsule) => {
      const validation = await validateContract(resolve(import.meta.dirname, 'schemas'), trajectoryCapsuleSchemaId(capsule), capsule);
      if (!validation.ok) throw new Error(`Trajectory capsule failed schema validation: ${JSON.stringify(validation.errors)}`);
    },
    store: vault && fabric ? lockedSegmentStore(input.storeLock, {
      commit: (item) => vault.commitCapture({
        raw: { plaintext: item.raw, kind: 'raw-provider-turn', expectedContentId: item.rawContentId },
        capsule: {
          plaintext: Buffer.from(JSON.stringify(item.capsule)), trajectoryId: item.capsule.trajectoryId,
          revision: item.capsule.revision, capsuleHash: item.capsule.capsuleHash,
        },
        session: {
          sessionId: item.localSessionId, provider: input.provider, workspaceId,
          sourceLocator: item.sourcePath, status: item.capsule.coverage.state, observedAt: item.observedAt,
        },
      }).then(() => undefined),
      head: async (capsule) => acceptedTrajectoryHead(await fabric.getTrajectoryHead({
        trajectoryId: capsule.trajectoryId, workspaceId,
      }), capsule.trajectoryId),
      sync: async (capsule) => {
        await vault.queueCapsuleSync(capsule.trajectoryId, capsule.revision);
        try {
          await reserveDailyContentUpload(capsule as unknown as Record<string, unknown>, policy);
          await fabric.syncTrajectory(capsule);
        } catch (error) {
          if (isDefinitiveSecretDisclosureRejection(error)) {
            await vault.discardPendingCapsuleSync(capsule.trajectoryId, capsule.revision, 'secret_disclosure_forbidden');
          }
          throw error;
        }
        await vault.markCapsuleSynced(capsule.trajectoryId, capsule.revision);
      },
    }) : undefined,
  });
}

function lockedSegmentStore(lock: (<T>(operation: () => Promise<T>) => Promise<T>) | undefined,
  store: SessionSegmentStore): SessionSegmentStore {
  if (!lock) return store;
  return {
    commit: (item) => lock(() => store.commit(item)),
    head: (capsule) => lock(() => store.head(capsule)),
    sync: (capsule) => lock(() => store.sync(capsule)),
  };
}

async function captureSegments(flags: Map<string, string | boolean>): Promise<Output> {
  const provider = required(flags, 'provider');
  if (provider !== 'claude' && provider !== 'codex') throw new Error('Segmented capture supports the claude and codex providers.');
  const workspacePath = await realpath(required(flags, 'workspace'));
  const policyPath = required(flags, 'policy');
  const root = flags.get('source-root');
  const sinceFlag = flags.get('since');
  const since = typeof sinceFlag === 'string' ? new Date(sinceFlag) : null;
  if (since && !Number.isFinite(since.getTime())) throw new Error('--since must be an ISO 8601 timestamp.');
  const device = JSON.parse(await readFile(configPath(), 'utf8')) as DeviceConfig;
  const registered = selectDeviceWorkspace(await registry(), {
    organizationId: device.organizationId, deviceId: device.deviceId, path: workspacePath,
  });
  if (!registered) throw new Error('Workspace is not registered locally. Run dharma workspace add.');
  let policy = await loadVerifiedWorkspacePolicy(policyPath, registered.workspaceId);
  const fabric = flags.has('sync') ? await client() as SegmentCaptureFabric : null;
  if (fabric && (fabric.config.organizationId !== device.organizationId || fabric.config.deviceId !== device.deviceId)) {
    throw new Error('The enrolled device changed during evidence capture. Retry from the current device home.');
  }
  // HQ answers on every --sync run; a refusal stops before the vault or any upload.
  if (fabric) policy = await refreshWorkspacePolicyForSessionSegmentUpload(policyPath, registered.workspaceId, fabric);
  const vault = fabric ? await openBootstrapVault({ root: resolve(dharmaHome(), 'vault'), rawLocalDays: rawLocalRetentionDays(policy) }) : null;
  try {
    if (vault && fabric) {
      await syncPendingRetentionCapsules(vault, fabric, policy, registered.workspaceId, { sessionSegmentUpload: 'available' });
    }
    const report = await captureWorkspaceSessionSegments({
      workspace: registered, organizationId: device.organizationId, deviceId: device.deviceId, policy, provider,
      roots: typeof root === 'string' ? [root] : undefined,
      sessionIds: await readSessionAllowlist(flags),
      since: since ?? (flags.has('lookback-hours')
        ? new Date(Date.now() - boundedInteger(flags.get('lookback-hours'), 24, 1, 8_760, '--lookback-hours') * 3_600_000) : null),
      maximumSessions: boundedInteger(flags.get('maximum-sessions'), 20, 1, 1_000, '--maximum-sessions'),
      idleMinutes: boundedInteger(flags.get('idle-minutes'), 30, 0, 10_080, '--idle-minutes'),
      maximumUploadBytes: flags.has('maximum-upload-bytes')
        ? boundedInteger(flags.get('maximum-upload-bytes'), 1, 1, Number.MAX_SAFE_INTEGER, '--maximum-upload-bytes') : undefined,
      maximumRecordBytes: flags.has('maximum-record-bytes')
        ? boundedInteger(flags.get('maximum-record-bytes'), 16_777_216, 4_096, 67_108_864, '--maximum-record-bytes') : undefined,
      sourceClass: typeof root === 'string' ? 'explicit_import' : 'provider_discovery',
      vault, fabric,
    });
    const output = flags.get('output');
    if (typeof output === 'string') await writeFile(resolve(output), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    return report;
  } finally { await vault?.close(); }
}

async function evidencePreview(flags: Map<string, string | boolean>): Promise<Output> {
  const workspace = await realpath(required(flags, 'workspace'));
  const provider = required(flags, 'provider');
  const adapter = providerAdapter(provider);
  if (!adapter) throw new Error(`Unsupported preview provider: ${provider}`);
  const root = flags.get('source-root');
  const maximumSessions = Math.min(Math.max(Number(flags.get('maximum-sessions') || 100), 1), 1_000);
  const maximumBytesPerSession = Math.min(
    Math.max(Number(flags.get('maximum-bytes-per-session') || 8_388_608), 65_536),
    67_108_864,
  );
  const sessions = await adapter.discover({
    workspace,
    roots: typeof root === 'string' ? [root] : undefined,
    maximumSessions,
    maximumBytesPerSession,
  });
  const eventKinds: Record<string, number> = {};
  let records = 0;
  for (const session of sessions) {
    records += session.records.length;
    for (const record of session.records) eventKinds[record.kind] = (eventKinds[record.kind] || 0) + 1;
  }
  let automaticDisclosure: Record<string, unknown>;
  const policyPath = flags.get('policy');
  if (typeof policyPath === 'string') {
    const device = JSON.parse(await readFile(configPath(), 'utf8')) as DeviceConfig;
    const registered = selectDeviceWorkspace(await registry(), {
      organizationId: device.organizationId, deviceId: device.deviceId, path: workspace,
    });
    if (!registered) throw new Error('Workspace is not registered locally. Run dharma workspace add.');
    const policy = await loadVerifiedWorkspacePolicy(policyPath, registered?.workspaceId);
    const captureProvenance = (collectedAt: string) => ({
      sourceClass: (typeof root === 'string' ? 'explicit_import' : 'provider_discovery') as
        'explicit_import' | 'provider_discovery',
      collectedAt,
      taskReceiptHash: null,
    });
    const echoDigests = excludedValueDigestsBySource(sessions, policy, registered.workspaceId);
    const capsules = sessions.map((session) => {
      const rawTurn = Buffer.from(`${session.records.map((record) => JSON.stringify(record.native)).join('\n')}\n`);
      return buildTrajectoryCapsule({
        organizationId: device.organizationId,
        deviceId: device.deviceId,
        workspaceId: registered.workspaceId,
        session,
        policy,
        rawContentId: sha256(rawTurn),
        rawBytes: rawTurn.byteLength,
        rawKind: 'raw-provider-turn',
        captureProvenance: captureProvenance(session.endedAt),
        excludedValueDigests: echoDigests.get(session.sourcePath) ?? [],
      });
    });
    const disclosureFailures = capsules.map((capsule) => {
      try {
        return containsDisallowedLocalPath(capsule) ? 'local_path_disclosure_forbidden' : null;
      } catch {
        return 'local_path_inspection_depth_exceeded';
      }
    }).filter((reason) => reason !== null);
    automaticDisclosure = {
      ready: disclosureFailures.length === 0,
      blockedCapsuleCount: disclosureFailures.length,
      reasonCodes: [...new Set(disclosureFailures)].sort(),
      disclosureClass: 'automatic_capsule',
      disclosureMode: capsules[0]?.automaticDisclosureMode ?? policy.evidence.automaticDisclosure?.mode ?? 'local_analysis',
      consentReceiptId: policy.evidence.automaticDisclosure?.consentReceiptId ?? null,
      disclosedClasses: [...new Set(capsules.flatMap((capsule) => capsule.redactionReceipt.disclosedClasses))].sort(),
      excludedClasses: [...new Set(capsules.flatMap((capsule) => capsule.redactionReceipt.excludedClasses))].sort(),
      capsuleBytes: capsules.reduce((total, capsule) => total + Buffer.byteLength(canonicalize(capsule)), 0),
      rawProviderBytesLocal: capsules.reduce((total, capsule) => total + (capsule.contentIndex[0]?.bytes || 0), 0),
      rawProviderBytesUploaded: capsules.reduce((total, capsule) => total + (
        capsule.automaticDisclosureMode === 'customer_authorized_content'
          ? Buffer.byteLength(canonicalize(capsule.events.map((event) => event.payload.nativeProviderPayload ?? null)))
          : 0
      ), 0),
      semanticReviewCandidates: capsules.filter((capsule) => capsule.localAnalysis?.semanticReviewRecommended).length,
      syncRequiresExplicitFlag: true,
    };
  } else {
    automaticDisclosure = {
      ready: false,
      reason: 'Add --policy <path> to calculate exact automatic-capsule bytes and content classes before sync.',
      disclosureClass: 'automatic_capsule',
      rawProviderBytesUploaded: 0,
      syncRequiresExplicitFlag: true,
    };
  }
  return {
    ok: true,
    provider,
    workspaceQualified: true,
    trajectoryCount: sessions.length,
    recordCount: records,
    coverage: {
      observed: sessions.filter((session) => session.coverage === 'observed').length,
      partial: sessions.filter((session) => session.coverage === 'partial').length,
    },
    timeRange: sessions.length > 0
      ? { start: sessions[0]!.startedAt, end: sessions.at(-1)!.endedAt }
      : null,
    eventKinds: Object.fromEntries(Object.entries(eventKinds).sort(([left], [right]) => left.localeCompare(right))),
    automaticDisclosure,
    sessions: sessions.map((session) => ({
      sessionId: session.sessionId,
      startedAt: session.startedAt,
      endedAt: session.endedAt,
      coverage: session.coverage,
      records: session.records.length,
    })),
  };
}

async function workspaceAdd(flags: Map<string, string | boolean>, positional: string[]): Promise<Output> {
  const path = await realpath(positional[0] || required(flags, 'path'));
  if ((await registry()).some(record => record.path === path && record.accessMode === 'knowledge_only')) {
    throw new Error('repository_join_source_operation_denied');
  }
  const device = JSON.parse(await readFile(configPath(), 'utf8')) as DeviceConfig;
  const organizationId = String(flags.get('organization-id') || device.organizationId);
  if (organizationId !== device.organizationId) throw new Error('Workspace organization must match the enrolled device.');
  const workspaceId = workspaceIdForDevice({ organizationId, deviceId: device.deviceId, path });
  const remote = await gitValue(path, ['config', '--get', 'remote.origin.url']);
  const identity = sourceRepositoryFingerprint(remote, typeof flags.get('repository-key') === 'string' ? String(flags.get('repository-key')) : null);
  const entry: WorkspaceRecord = {
    workspaceId, organizationId, name: String(flags.get('name') || basename(path)), path,
    routeHash: `sha256:${createHash('sha256').update(path).digest('hex')}`,
    repositoryRemoteHash: identity.fingerprint,
    repositoryIdentityVersion: 'normalized-v1',
    repositoryAgentId: null,
    repositoryBindingId: null,
    repositoryAgentKey: null,
    controlBranch: null,
    defaultBranch: await gitValue(path, ['branch', '--show-current']), status: 'active',
  };
  await saveWorkspaceRecord(entry);
  return {
    ok: true,
    workspaceId,
    organizationId,
    sourceFingerprint: identity.fingerprint,
    repositoryIdentitySource: identity.source,
    pathStoredLocally: true,
    pathDisclosedToServer: false,
  };
}

async function workspaceRecoverRegistry(flags: Map<string, string | boolean>): Promise<Output> {
  if (flags.has('apply') && flags.has('dry-run')) throw new Error('registry_recovery_flags_conflict');
  const config = await readDeviceConfig();
  if (!config) throw new Error('registry_recovery_enrollment_required');
  const enrollment = await loadDeviceEnrollmentAnchor({ config, hostScope: currentBootstrapHostScope() });
  const workspace = await realpath(String(flags.get('workspace') || '.'));
  const home = dharmaHome();
  const startup = await inspectOwnedRelayAutostart({ home });
  const policyPath = resolve(workspace, '.dharma', 'approved-policy.json');
  const launcher = resolve(workspace, '.dharma', 'bin', process.platform === 'win32' ? 'dharma.cmd' : 'dharma');
  if (startup.workspace !== workspace || startup.policy !== policyPath || startup.launcher !== launcher) {
    throw new Error('registry_recovery_startup_anchor_mismatch');
  }
  const policy = await loadOrganizationPolicy(policyPath);
  const workspaceId = policy.serverAuthorization?.workspaceId;
  if (!workspaceId || policy.organizationId !== config.organizationId) {
    throw new Error('registry_recovery_policy_scope_mismatch');
  }
  verifyServerAuthorizedPolicy({ policy, publicKeyEd25519: enrollment.serverPublicKeyEd25519,
    organizationId: config.organizationId, workspaceId });
  await assertWorkspaceAuthorizationCurrent(workspaceId, policy.serverAuthorization!);
  const remote = await gitValue(workspace, ['config', '--get', 'remote.origin.url']);
  if (!remote) throw new Error('registry_recovery_repository_identity_missing');
  const repositoryFingerprint = sourceRepositoryFingerprint(remote).fingerprint;
  const api = await organizationApi(new Map());
  const projection = resolveRegistryRecoveryProjection({ organizationId: config.organizationId,
    deviceId: config.deviceId, workspaceId, policyRevision: policy.revision, repositoryFingerprint,
    workspaces: await api.listWorkspaces(), repositoryAgents: await api.listRepositoryAgents() });
  const entry: WorkspaceRecord = {
    workspaceId, organizationId: config.organizationId,
    name: projection.name || basename(workspace), path: workspace,
    routeHash: `sha256:${createHash('sha256').update(workspace).digest('hex')}`,
    repositoryRemoteHash: repositoryFingerprint, repositoryIdentityVersion: 'normalized-v1',
    repositoryAgentId: projection.repositoryAgentId, repositoryBindingId: projection.repositoryBindingId,
    endpointId: projection.endpointId, repositoryAgentKey: projection.repositoryAgentKey,
    controlBranch: projection.controlBranch, defaultBranch: projection.defaultBranch, status: 'active',
  };
  const path = workspaceRegistryPath();
  const original = await inspectRegistryRecoveryFile<WorkspaceRecord>(path);
  const planned = appendRecoveredWorkspace(original.records, entry);
  if (!flags.has('apply')) return { ok: true, dryRun: true, workspaceId, organizationId: config.organizationId,
    deviceId: config.deviceId, registryState: original.kind, registryHash: original.hash,
    backupRequired: original.bytes !== null && !planned.alreadyPresent, alreadyPresent: planned.alreadyPresent,
    serverMutation: false, newEnrollment: false, startupMutation: false, signedPackageMutation: false };
  const release = await acquirePidLock(`${path}.mutation.lock`, 10_000,
    'Workspace registry is busy; preserve it for recovery.');
  try {
    const recovered = await applyRegistryRecoveryFile({ home, path,
      expectedKind: original.kind, expectedHash: original.hash, entry });
    return { ok: true, ...recovered, workspaceId, registryStateBefore: original.kind,
      serverMutation: false, newEnrollment: false, startupMutation: false, signedPackageMutation: false };
  } finally { await release(); }
}

async function discoverRepositoryAt(path: string) {
  const canonical = await realpath(path);
  const topLevel = await gitValue(canonical, ['rev-parse', '--show-toplevel']);
  if (!topLevel) return null;
  const workspace = await realpath(topLevel);
  const remote = await gitValue(workspace, ['config', '--get', 'remote.origin.url']);
  let normalizedRemote: string | null = null;
  let fingerprint: string | null = null;
  if (remote) {
    normalizedRemote = normalizeGitRemoteIdentity(remote);
    fingerprint = sourceRepositoryFingerprint(remote).fingerprint;
  }
  return {
    name: basename(workspace),
    path: workspace,
    remote: normalizedRemote,
    sourceFingerprint: fingerprint,
    defaultBranch: await gitValue(workspace, ['branch', '--show-current']),
    connectable: Boolean(fingerprint),
    requiredAction: fingerprint ? null : 'Supply --repository-key when connecting this repository.',
  };
}

async function repositoriesDiscover(flags: Map<string, string | boolean>, positional: string[], roots: Array<string | boolean>): Promise<Output> {
  const requested = [...positional, ...roots.filter((value): value is string => typeof value === 'string')];
  if (requested.length === 0) requested.push(String(flags.get('root') || '.'));
  const discovered = new Map<string, Awaited<ReturnType<typeof discoverRepositoryAt>>>();
  for (const requestedRoot of requested) {
    const root = await realpath(requestedRoot);
    const direct = await discoverRepositoryAt(root);
    if (direct) {
      discovered.set(direct.path, direct);
      continue;
    }
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = await discoverRepositoryAt(resolve(root, entry.name));
      if (candidate) discovered.set(candidate.path, candidate);
    }
  }
  return {
    ok: true,
    scanBoundary: 'explicit_roots_and_immediate_children',
    repositories: [...discovered.values()].filter(Boolean),
  };
}

function repositoryKeyAssignments(paths: string[], values: Array<string | boolean>): Map<number, string> {
  const keys = values.filter((value): value is string => typeof value === 'string');
  const assignments = new Map<number, string>();
  if (keys.length === 0) return assignments;
  const named = keys.filter((value) => value.includes('='));
  if (named.length > 0 && named.length !== keys.length) {
    throw new Error('Use either ordered --repository-key values or path=key assignments, not both.');
  }
  if (named.length > 0) {
    for (const value of named) {
      const split = value.indexOf('=');
      const path = resolve(value.slice(0, split));
      const index = paths.findIndex((candidate) => resolve(candidate) === path);
      if (index < 0) throw new Error(`Repository key assignment does not match a selected repository: ${value.slice(0, split)}`);
      assignments.set(index, value.slice(split + 1));
    }
    return assignments;
  }
  if (keys.length !== paths.length) {
    if (paths.length === 1 && keys.length === 1) return new Map([[0, keys[0]!]]);
    throw new Error('Provide one ordered --repository-key per selected repository without a hosted remote.');
  }
  keys.forEach((key, index) => assignments.set(index, key));
  return assignments;
}

async function repositoriesConnect(
  flags: Map<string, string | boolean>,
  positional: string[],
  repeatedRepos: Array<string | boolean>,
  repeatedKeys: Array<string | boolean>,
  repeatedProviders: Array<string | boolean>,
): Promise<Output> {
  const selected = [...positional, ...repeatedRepos.filter((value): value is string => typeof value === 'string')];
  if (selected.length === 0) selected.push(String(flags.get('repo') || '.'));
  const canonical = await Promise.all(selected.map((path) => realpath(path)));
  const unique = [...new Set(canonical)];
  const keys = repositoryKeyAssignments(unique, repeatedKeys.length ? repeatedKeys : (
    typeof flags.get('repository-key') === 'string' ? [String(flags.get('repository-key'))] : []
  ));
  const providerIds = parseSelectedProviderIds(repeatedProviders.length ? repeatedProviders : (
    typeof flags.get('provider') === 'string' ? [String(flags.get('provider'))] : []
  ));
  const results: Output[] = [];
  for (let index = 0; index < unique.length; index += 1) {
    const connectFlags = new Map(flags);
    connectFlags.set('workspace', unique[index]!);
    const repositoryKey = keys.get(index);
    if (repositoryKey) connectFlags.set('repository-key', repositoryKey);
    else connectFlags.delete('repository-key');
    if (providerIds) connectFlags.set('providers', providerIds.join(','));
    const result = await onboard(connectFlags);
    results.push(result);
    if ((result as Record<string, unknown>)?.stage === 'approve_device') break;
  }
  const states = results.map(result => result as Record<string, unknown>);
  const blocked = states.filter(result => result.ok !== true).length;
  const connected = states.filter(result => result.ok === true && result.sharedRepositoryReady === true).length;
  const locallyReady = states.filter(result => result.ok === true && (
    ['ready', 'ready_with_provider_actions', 'complete'].includes(String(result.localStage))
    || ['ready', 'ready_with_provider_actions', 'complete'].includes(String(result.stage))
  )).length;
  return {
    ok: blocked === 0,
    requested: unique.length,
    attempted: results.length,
    locallyReady,
    connected,
    blocked,
    pending: states.length - blocked - connected,
    sharedRepositoryReady: connected === unique.length,
    repositories: results,
  };
}

export function parseSelectedProviderIds(values: Array<string | boolean>): ProviderId[] | null {
  const selected = [...new Set(values
    .filter((value): value is string => typeof value === 'string')
    .flatMap((value) => value.split(','))
    .map((value) => value.trim())
    .filter(Boolean))];
  if (selected.length === 0) return null;
  if (selected.some((value) => !isLocalProviderId(value))) {
    throw new Error('Repository providers must be codex, claude, agy, or hermes. Repeat --provider to select more than one.');
  }
  return selected as ProviderId[];
}

export function actionDecisionCapabilityFreshUntil(
  keyset: TrustedServerSigningKeyset,
  trustedKeyVersions: string[],
  now = new Date(),
): string {
  const trustedExpiries = keyset.keys
    .filter((key) => trustedKeyVersions.includes(key.keyVersion))
    .map((key) => Date.parse(key.notAfter));
  const earliestExpiry = Math.min(Date.parse(keyset.expiresAt), ...trustedExpiries);
  if (!Number.isFinite(earliestExpiry) || earliestExpiry <= now.getTime()) {
    throw new Error('trusted_server_signing_keys_invalid_or_expired');
  }
  return new Date(Math.min(now.getTime() + 5 * 60_000, earliestExpiry)).toISOString();
}

function selectedProviderAdapters(providerIds: ProviderId[] | null) {
  return providerIds
    ? providerAdapters.filter((adapter) => providerIds.includes(adapter.providerId))
    : providerAdapters;
}

async function providersHoldingInstalledBundle(workspace: WorkspaceRecord): Promise<ProviderId[]> {
  const installed: ProviderId[] = [];
  for (const provider of LOCAL_PROVIDER_IDS) {
    // An unreadable native tree counts as holding a bundle, so its provider stays on the launcher PATH.
    const holdsBundle = await nativeSkillDirectoryForWorkspace({ provider, workspaceId: workspace.workspaceId, workspace: workspace.path })
      .then(root => pathExists(resolve(root, '.dharma-managed', 'workspaces', workspace.workspaceId, 'ACTIVE_BUNDLE')), () => true);
    if (holdsBundle) installed.push(provider);
  }
  return installed;
}

/** The bundle a provider has active for the workspace and when it became active, for status only. */
async function activeSkillBundle(workspace: WorkspaceRecord, provider: ProviderId): Promise<{ bundleId: string; at: string } | null> {
  try {
    const root = await nativeSkillDirectoryForWorkspace({ provider, workspaceId: workspace.workspaceId, workspace: workspace.path });
    const pointer = resolve(root, '.dharma-managed', 'workspaces', workspace.workspaceId, 'ACTIVE_BUNDLE');
    const [bundleId, metadata] = await Promise.all([readFile(pointer, 'utf8'), stat(pointer)]);
    return { bundleId: bundleId.trim(), at: metadata.mtime.toISOString() };
  } catch {
    return null;
  }
}

/** The providers holding an installed bundle whose executable passes setup's protection check. */
async function protectedBundleHolders(workspace: WorkspaceRecord): Promise<ProviderId[]> {
  const holders: ProviderId[] = [];
  for (const provider of await providersHoldingInstalledBundle(workspace)) {
    // The first one on the relay PATH can belong to another user; such a holder is not put on the launcher PATH.
    const protectedExecutable = await resolveRepositoryProviderDirectory({provider,
      searchPath: providerProcessEnvironment(process.env).PATH}).then(() => true, () => false);
    if (protectedExecutable) holders.push(provider);
  }
  return holders;
}

export async function receiptAwareProviderCapabilities(
  providers: ProviderCapability[],
  now = new Date(),
): Promise<ProviderCapability[]> {
  const hostScope = currentBootstrapHostScope();
  await hostScope?.assert();
  const selfTestedAt = now.toISOString();
  let freshUntil = now.toISOString();
  let receiverState: 'available' | 'unavailable' = 'unavailable';
  let reason = 'device_not_enrolled';
  let trustedKeyVersions: string[] = [];
  try {
    const config = await recoverDeviceEnrollmentConsistency({ configPath: configPath(), now,
      hostScope });
    await loadDeviceEnrollmentAnchor({ config, hostScope });
    const keyset = config.serverSigningKeyset;
    if (!keyset) throw new Error('trusted_server_signing_keyset_unavailable');
    if (!validateTrustedServerSigningKeysetContract(keyset).ok
      || Date.parse(keyset.expiresAt) <= now.getTime()) {
      throw new Error('trusted_server_signing_keyset_invalid_or_expired');
    }
    const resolver = createActionDecisionPublicKeyResolver(keyset, now);
    trustedKeyVersions = keyset.keys
      .filter((key) => resolver(key.keyVersion) !== null)
      .map((key) => key.keyVersion);
    if (trustedKeyVersions.length === 0) throw new Error('trusted_server_signing_keys_unavailable');
    freshUntil = actionDecisionCapabilityFreshUntil(keyset, trustedKeyVersions, now);
    await new FileActionExecutionJournal(resolve(dharmaHome(), 'relay', 'action-execution-journal')).selfTest(hostScope);
    receiverState = 'available';
    reason = '';
  } catch (error) {
    await hostScope?.assert();
    reason = hostScope ? 'codex_setup_host_receiver_unavailable' : error instanceof Error ? error.message : String(error);
  }
  await hostScope?.assert();
  return providers.map((provider) => {
    const available = provider.taskExecution === 'available' && receiverState === 'available';
    return {
      ...provider,
      actionDecisionReceipts: available ? 'available' as const : 'unavailable' as const,
      actionDecisionReceiver: {
        protocol: 'action_decision_receipts_v1' as const,
        protocolVersion: 1 as const,
        journalSchema: 'dharma.action-execution-journal/v1' as const,
        state: available ? 'available' as const : 'unavailable' as const,
        selfTestedAt, freshUntil,
        trustedKeyVersions: available ? trustedKeyVersions : [],
        ...(!available ? { reason: provider.taskExecution !== 'available' ? 'provider_task_execution_unavailable' : reason } : {}),
      },
    };
  });
}

async function repositoriesList(flags: Map<string, string | boolean>): Promise<Output> {
  const verbose = flags.has('verbose') || flags.has('diagnostic');
  const items = await registry();
  const repo = flags.get('repo');
  const workspaceId = flags.get('workspace-id');
  if (repo !== undefined && typeof repo !== 'string') throw new Error('Repository path must be a string.');
  if (workspaceId !== undefined && typeof workspaceId !== 'string') throw new Error('Workspace ID must be a string.');
  const selectedPath = repo === undefined ? null : await realpath(resolve(repo));
  const selected = items.filter((item) =>
    (selectedPath === null || item.path === selectedPath)
    && (workspaceId === undefined || item.workspaceId === workspaceId));
  if ((repo !== undefined || workspaceId !== undefined) && selected.length === 0) {
    throw new Error('Requested repository workspace is not registered on this device.');
  }
  return {
    ok: true,
    repositories: await Promise.all(selected.map(async (item) => ({
      workspaceId: item.workspaceId,
      name: item.name,
      repositoryAgentId: item.repositoryAgentId || null,
      repositoryAgentKey: item.repositoryAgentKey || null,
      controlBranch: item.controlBranch || null,
      connected: Boolean(item.repositoryAgentId && item.controlBranch),
      repositoryPackageState: item.repositoryPackage?.state || 'unknown',
      repositoryPackageCandidateId: item.repositoryPackage?.candidateId ?? null,
      repositoryPackageError: item.repositoryPackage?.state === 'blocked'
        && item.repositoryPackage.candidateRefusal?.candidateId === item.repositoryPackage.candidateId
        ? item.repositoryPackage.candidateRefusal?.errorCode ?? null : null,
      sharedRepositoryReady: await repositorySharedReady(item),
      ...(verbose ? { localPath: item.path, sourceFingerprint: item.repositoryRemoteHash } : {}),
    }))),
  };
}

export async function repositorySharedReady(
  item: WorkspaceRecord,
  loadInstalled: (workspace: WorkspaceRecord) => Promise<unknown> = installedRepositoryKnowledge,
) {
  try { return Boolean(await loadInstalled(item)); }
  catch { return false; }
}

/** Setup is ready only when the provider it set up holds the release, not when any provider on this device does. */
export function setupProviderSharedReady(
  item: WorkspaceRecord,
  provider: ProviderId,
  loadInstalled: (workspace: WorkspaceRecord, provider: ProviderId) => Promise<unknown> = installedRepositoryKnowledge,
) {
  return repositorySharedReady(item, workspace => loadInstalled(workspace, provider));
}

/** The onboard result with the readiness wait's outcome, so the inner block agrees with the top level. */
export function repositoryAfterReadiness<T extends Record<string, unknown>>(onboarded: T,
  readiness: Pick<RepositoryReadinessResult, 'outcome'> | null): T {
  if (readiness?.outcome === 'blocked') return { ...onboarded, stage: 'shared_repository_blocked' };
  if (readiness?.outcome !== 'ready') return onboarded;
  const shared = onboarded.sharedRepository as Record<string, unknown> | undefined;
  return { ...onboarded, stage: 'ready', sharedRepositoryReady: true,
    sharedRepository: { ...shared, authority: 'signed_repository_release', activation: true } };
}

export function canonicalRepositoryPackage(value: unknown): NonNullable<WorkspaceRecord['repositoryPackage']> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Dharma HQ did not return canonical repository package state.');
  }
  const row = value as Record<string, unknown>;
  const keys = ['state', 'candidateId', 'operationId', 'snapshotHash', 'sourceManifestHash', 'releaseId', 'generation', 'consolidationMode'];
  if (!keys.every(key => Object.hasOwn(row, key)) || Object.keys(row).some(key => !keys.includes(key))
    || !['absent', 'accepted', 'processing', 'published', 'blocked'].includes(String(row.state))
    || !Number.isSafeInteger(row.generation) || Number(row.generation) < 0) {
    throw new Error('Dharma HQ returned invalid canonical repository package state.');
  }
  const nullableUuid = (candidate: unknown) => candidate === null || typeof candidate === 'string' && UUID_PATTERN.test(candidate);
  const nullableHash = (candidate: unknown) => candidate === null || typeof candidate === 'string' && /^sha256:[a-f0-9]{64}$/.test(candidate);
  const absent = row.state === 'absent';
  if (![row.candidateId, row.releaseId].every(nullableUuid)
    || ![row.operationId, row.snapshotHash, row.sourceManifestHash].every(nullableHash)
    || ![null, 'initial_repository', 'repository_update'].includes(row.consolidationMode as null | string)
    || absent !== (row.candidateId === null && row.operationId === null && row.snapshotHash === null
      && row.sourceManifestHash === null && row.releaseId === null && row.consolidationMode === null && row.generation === 0)
    || (row.state === 'published') !== (row.releaseId !== null)
    || (!absent && (row.candidateId === null || row.operationId === null || row.snapshotHash === null
      || row.sourceManifestHash === null || row.consolidationMode === null))) {
    throw new Error('Dharma HQ returned inconsistent canonical repository package state.');
  }
  return row as NonNullable<WorkspaceRecord['repositoryPackage']>;
}

export function canonicalRepositoryPackagePolicyGeneration(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return value;
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    throw new Error('Dharma HQ returned invalid repository package policy generation.');
  }
  return value;
}

export function repositoryPackageNeedsPolicyRefresh(
  repositoryPackage: NonNullable<WorkspaceRecord['repositoryPackage']>,
  activeGenerationId: string,
): boolean {
  return repositoryPackage.state === 'published'
    && typeof repositoryPackage.sourcePolicyGenerationId === 'string'
    && repositoryPackage.sourcePolicyGenerationId !== activeGenerationId;
}

export function canonicalEndpointRole(value: unknown): WorkspaceRecord['repositoryRole'] {
  if (value === null) return null;
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Dharma HQ returned invalid endpoint role state.');
  const row = value as Record<string, unknown>;
  if (Object.keys(row).sort().join(',') !== 'profileHash,revision'
    || !Number.isSafeInteger(row.revision) || Number(row.revision) < 1
    || typeof row.profileHash !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(row.profileHash)) {
    throw new Error('Dharma HQ returned invalid endpoint role state.');
  }
  return { revision: Number(row.revision), profileHash: row.profileHash };
}

async function bindRepositoryAgent(fabric: AgentFabricClient, item: WorkspaceRecord,
  joinExistingBindingId?: string): Promise<WorkspaceRecord> {
  const remote = await gitValue(item.path, ['config', '--get', 'remote.origin.url']);
  const currentIdentity = item.repositoryIdentityVersion === 'normalized-v1'
    ? item.repositoryRemoteHash
    : remote ? sourceRepositoryFingerprint(remote).fingerprint : item.repositoryRemoteHash;
  if (!currentIdentity) {
    throw new Error('Repository identity is missing. Re-run dharma workspace add with --repository-key.');
  }
  const response = await fabric.connectRepositoryAgent({
    sourceFingerprint: currentIdentity,
    displayName: item.name,
    defaultSourceRef: item.defaultBranch,
    workspaceId: item.workspaceId,
    legacySourceFingerprint: item.repositoryIdentityVersion === 'normalized-v1' ? null : item.repositoryRemoteHash,
    ...(!joinExistingBindingId ? setupClaimSourceRegistration(fabric.config, currentIdentity) : {}),
    ...(joinExistingBindingId ? { joinExistingBindingId } : {}),
  });
  const repositoryAgent = response.repositoryAgent && typeof response.repositoryAgent === 'object'
    ? response.repositoryAgent as Record<string, unknown>
    : null;
  const branch = repositoryAgent?.branch && typeof repositoryAgent.branch === 'object'
    ? repositoryAgent.branch as Record<string, unknown>
    : null;
  const endpoint = response.endpoint && typeof response.endpoint === 'object' && !Array.isArray(response.endpoint)
    ? response.endpoint as Record<string, unknown>
    : null;
  const updated: WorkspaceRecord = {
    ...item,
    repositoryRemoteHash: currentIdentity,
    repositoryIdentityVersion: 'normalized-v1',
    repositoryAgentId: String(repositoryAgent?.organization_agent_id || ''),
    repositoryBindingId: String(repositoryAgent?.id || ''),
    endpointId: typeof response.endpointId === 'string' ? response.endpointId
      : typeof endpoint?.id === 'string' ? endpoint.id : item.endpointId || null,
    repositoryPackage: {
      ...canonicalRepositoryPackage(response.repositoryPackage),
      sourcePolicyGenerationId: canonicalRepositoryPackagePolicyGeneration(
        response.repositoryPackageSourcePolicyGenerationId),
      localBaselineSnapshotHash: item.repositoryBindingId === repositoryAgent?.id
        ? item.repositoryPackage?.localBaselineSnapshotHash : null,
      publishedLocalSnapshotHash: item.repositoryBindingId === repositoryAgent?.id
        ? item.repositoryPackage?.publishedLocalSnapshotHash : null,
      pendingLocalSnapshotHash: item.repositoryBindingId === repositoryAgent?.id
        ? item.repositoryPackage?.pendingLocalSnapshotHash : null,
      pendingLocalOperationId: item.repositoryBindingId === repositoryAgent?.id
        ? item.repositoryPackage?.pendingLocalOperationId : null,
    },
    repositoryRole: canonicalEndpointRole(response.endpointRole),
    repositoryAgentKey: String(repositoryAgent?.agent_key || ''),
    controlBranch: String(repositoryAgent?.control_branch || branch?.branch || ''),
  };
  if (!/^[0-9a-f-]{36}$/i.test(updated.repositoryAgentId || '')
    || !/^[0-9a-f-]{36}$/i.test(updated.repositoryBindingId || '')
    || !UUID_PATTERN.test(updated.endpointId || '')
    || !/^repo:[a-f0-9]{24}$/.test(updated.repositoryAgentKey || '')
    || !/^agents\/[a-z0-9][a-z0-9._-]*-[a-f0-9]{8}$/.test(updated.controlBranch || '')) {
    throw new Error('Dharma HQ returned an invalid repository-agent binding.');
  }
  if (joinExistingBindingId && updated.repositoryBindingId !== joinExistingBindingId) {
    throw new Error('repository_join_binding_mismatch');
  }
  await saveWorkspaceRecord(updated);
  return updated;
}

function repositoryRoleScope(item: WorkspaceRecord): RepositoryRoleScope {
  if (!item.repositoryAgentId || !item.repositoryBindingId || !item.endpointId || !item.repositoryRemoteHash) {
    throw new Error('Repository role operations require a complete signed endpoint and repository binding.');
  }
  return { organizationId: item.organizationId, workspaceId: item.workspaceId,
    repositoryBindingId: item.repositoryBindingId, repositoryAgentId: item.repositoryAgentId,
    endpointId: item.endpointId, sourceFingerprint: item.repositoryRemoteHash };
}

async function repositoryRoleCommand(action: 'register' | 'discover' | 'ask' | 'reply', flags: Map<string, string | boolean>) {
  const workspaceId = required(flags, 'workspace-id');
  const item = (await registry()).find(candidate => candidate.workspaceId === workspaceId);
  if (!item) throw new Error('Repository role workspace is not registered locally.');
  const scope = repositoryRoleScope(item), transport = await client();
  if (['ask', 'reply'].includes(action) && flags.has('session-name')) {
    const name = required(flags, 'session-name');
    const registered = await readNamedSession(dharmaHome(), name);
    if (!registered || registered.identity.workspaceId !== workspaceId) throw new Error('named_session_scope_mismatch');
    return namedSessionRequest(dharmaHome(), name, action === 'ask' ? {
      action: 'ask', targetBindingId: required(flags, 'target-session-binding-id'),
      taskId: required(flags, 'task-id'), category: required(flags, 'category'), question: required(flags, 'question'),
    } : { action: 'read', questionId: required(flags, 'question-id'),
      taskId: required(flags, 'task-id'), targetBindingId: required(flags, 'target-session-binding-id') });
  }
  if (action === 'register') {
    const categories = required(flags, 'question-categories').split(',').map(value => value.trim()).filter(Boolean);
    return registerRepositoryRoleMetadata(transport, scope, { expectedRevision: Number(flags.get('expected-revision') || 0),
      roleName: required(flags, 'role-name'), questionCategories: categories,
      description: required(flags, 'role-description') });
  }
  if (action === 'discover') {
    const category = typeof flags.get('category') === 'string' ? String(flags.get('category')) : undefined;
    return discoverRepositoryRoleMetadata(transport, scope, category);
  }
  if (action === 'ask') return askRepositoryRoleQuestion({ transport, scope,
    category: required(flags, 'category'), question: required(flags, 'question'),
    targetEndpointId: typeof flags.get('target-endpoint-id') === 'string' ? String(flags.get('target-endpoint-id')) : undefined });
  return readRepositoryRoleReply({ transport, scope, questionId: required(flags, 'question-id') });
}

/** Original setup submits to the standing owner; it never spawns its worker. */
async function requestBootstrapNamedSession(hostScope: BootstrapHostScope,
  flags: Map<string, string | boolean>): Promise<Output> {
  const sender = await originalCodexSetupSessionSender(hostScope);
  const prepared = await inspectCodexBootstrapHostPreparation(hostScope);
  const workspace = String(prepared.flags.get('workspace')), intent = sender.intent;
  const workspaceId = required(flags, 'workspace-id'), name = `codex-${workspaceId.slice(0, 8)}`;
  if (flags.get('name') !== name || [...flags.keys()].some(key => !['name', 'workspace-id', 'apply'].includes(key))) {
    throw new Error('setup_session_scope_changed');
  }
  const step = <T>(operation: () => Promise<T>) => hostScope.step(operation);
  const config = await step(() => readDeviceConfig());
  const rows = (await step(() => registry())).filter(row => row.workspaceId === workspaceId && row.path === workspace
    && row.organizationId === intent.organizationId && row.repositoryRemoteHash === intent.repositoryFingerprint && row.status === 'active');
  if (!config || config.organizationId !== intent.organizationId || normalizeHqUrl(config.hqUrl) !== intent.origin
    || config.setupClaimReference !== intent.setupReference || config.setupClaimRepositoryFingerprint !== intent.repositoryFingerprint
    || rows.length !== 1) throw new Error('setup_session_scope_changed');
  const item = rows[0]!, role = repositoryRoleScope(item);
  await step(() => assertBootstrapHostSource(workspace, intent.repositoryFingerprint));
  const enrollment = await step(() => loadDeviceEnrollmentAnchor({config, hostScope}));
  const policy = await readCurrentWorkspaceAuthorization(async () => {
    const loaded = await step(() => loadVerifiedWorkspacePolicy(resolve(workspace, '.dharma', 'approved-policy.json'), workspaceId));
    verifyServerAuthorizedPolicy({policy: loaded, publicKeyEd25519: enrollment.serverPublicKeyEd25519,
      organizationId: intent.organizationId, workspaceId});
    await step(() => assertWorkspaceAuthorizationCurrent(workspaceId, loaded.serverAuthorization!));
    return loaded;
  });
  if (policy.revision !== intent.policyRevision) throw new Error('setup_session_scope_changed');
  const senderProcess = await step(() => readContainerProcessIdentity(process.pid));
  if (senderProcess.uid !== process.getuid!()) throw new Error('setup_session_scope_changed');
  const result = await awaitCodexSetupSession({vault: sender.vault, scope: hostScope, leaseId: sender.lease.leaseId,
    request: {schema: 'dharma.local-codex-setup-session/v1', operationId: intent.operationId, intentDigest: sender.lease.intentDigest,
      setupReference: intent.setupReference, senderPid: process.pid, senderStartTicks: senderProcess.startTicks,
      organizationId: intent.organizationId, membershipId: intent.recipientMembershipId, deviceId: config.deviceId,
      workspaceId, repositoryBindingId: role.repositoryBindingId, endpointId: role.endpointId, provider: 'codex',
      origin: intent.origin, repositoryFingerprint: intent.repositoryFingerprint, policyRevision: policy.revision,
      policyHash: codexSetupSessionPolicyHash(policy), scopeDigest: intent.scopeDigest, contractDigest: intent.contractDigest,
      name, workspaceRoot: workspace, maximumCostCents: 1000, maximumTurnCostCents: 25,
      issuedAt: new Date().toISOString(), expiresAt: new Date(Math.min(Date.parse(intent.expiresAt),
        Date.parse(policy.serverAuthorization!.expiresAt))).toISOString()}});
  await step(() => assertCodexSetupExecutionLease(sender.lease, intent));
  if (result.state !== 'started') {
    throw new Error(isNamedSessionStartupFailure(result.category) ? result.category : 'setup_session_accepted_unconfirmed');
  }
  const status = await step(() => namedSessionCommand('status', new Map<string, string | boolean>([
    ['name', name], ['workspace-id', workspaceId]]))) as Record<string, unknown>;
  if (status.ok !== true || status.bindingId !== result.bindingId || status.sessionId !== result.sessionId
    || status.membershipId !== intent.recipientMembershipId || status.deviceId !== config.deviceId
    || status.organizationId !== intent.organizationId || status.workspaceId !== workspaceId
    || status.repositoryBindingId !== role.repositoryBindingId || status.endpointId !== role.endpointId || status.provider !== 'codex') {
    throw new Error('setup_session_scope_changed');
  }
  return status;
}

async function namedSessionCommand(action: string, flags: Map<string, string | boolean>): Promise<Output> {
  const diagnostic = namedSessionReadinessDiagnosticRequested(action,flags);
  const hostScope = currentBootstrapHostScope();
  const setupSessionScope = currentAcceptedSetupSessionScope();
  const supervisorOwner = currentNamedSessionChildOwner();
  if (action === 'attach' || action === 'list') {
    // Delivery-only bindings carry messages only, so the Linux sandbox and workspace gates below do not
    // apply; the platform refuses to route any execution to a codex_queue or claude_hook binding.
    if (hostScope || setupSessionScope || supervisorOwner) throw new Error('session_names_scope_invalid');
    return sessionNamesCommand(action, flags, sessionMessagingHost());
  }
  if (action === 'watch') {
    if (hostScope || setupSessionScope || supervisorOwner) throw new Error('session_names_scope_invalid');
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.once('SIGINT', stop); process.once('SIGTERM', stop);
    try { return await sessionWatchCommand(flags, sessionMessagingHost(), undefined, controller.signal); }
    finally { process.removeListener('SIGINT', stop); process.removeListener('SIGTERM', stop); }
  }
  if(action==='reconcile-stopped-lock'&&(hostScope||setupSessionScope||supervisorOwner
    ||[...flags.keys()].some(k=>!['name','workspace-id','registration-sha256','lock-sha256','apply','dry-run','json'].includes(k))
    ||['apply','dry-run','json'].some(k=>flags.has(k)&&flags.get(k)!==true)
    ||flags.has('apply')&&flags.has('dry-run')))throw Error('named_session_stopped_lock_options_invalid');
  if (hostScope && (supervisorOwner || setupSessionScope)) throw new Error('named_session_child_owner_conflict');
  if (setupSessionScope && !['start', 'status', 'readiness'].includes(action)) throw new Error('setup_session_scope_changed');
  const step = <T>(operation: () => Promise<T>) => hostScope ? hostScope.step(operation)
    : setupSessionScope ? setupSessionScope.step(operation) : operation();
  await hostScope?.assert();
  if (action === 'start' && hostScope && flags.has('apply')) {
    return requestBootstrapNamedSession(hostScope, flags);
  }
  const name = String(flags.get('name') || 'codex');
  const paths = namedSessionPaths(dharmaHome(), name);
  if (process.platform !== 'linux') throw new Error('codex_session_sandbox_unqualified');
  const workspaceId = required(flags, 'workspace-id');
  let startupAdmission: (() => Promise<void>) | undefined;
  const releaseStartupAdmission = async () => {
    const release = startupAdmission; startupAdmission = undefined; await release?.();
  };
  try {
  if (['start', 'serve'].includes(action) && flags.has('apply') || action==='reconcile-stopped-lock') {
    // The supervisor's own check runs again on its next pass and must not delay it.
    // Assigned inside the step: a scope withdrawn right after the lock is taken must still release it.
    await step(async () => {startupAdmission = supervisorOwner && !setupSessionScope
      ? await acquireNamedSessionStartupAdmission(dharmaHome(), 250) : await acquireNamedSessionStartupAdmission();});
  }
  let childMessage: Readonly<CodexSetupChildMessage> | undefined;
  if (flags.has('setup-handoff')) {
    if (action !== 'serve' || flags.get('setup-handoff') !== true
      || [...flags.keys()].some(key => !['name', 'workspace-id', 'apply', 'setup-handoff'].includes(key))) {
      throw new Error('setup_child_unavailable');
    }
    childMessage = await receiveCodexSetupChildStart({process, signal: new AbortController().signal});
  }
  const item = (await step(() => registry())).find(row => row.workspaceId === workspaceId);
  const config = await step(() => readDeviceConfig());
  if (!item || !config || item.organizationId !== config.organizationId) throw new Error('named_session_scope_mismatch');
  await assertBootstrapHostSource(item.path, String(item.repositoryRemoteHash || ''));
  const scope = repositoryRoleScope(item);
  const existing = await step(() => readNamedSession(dharmaHome(), name));
  if (setupSessionScope && (name !== setupSessionScope.request.name || workspaceId !== setupSessionScope.request.workspaceId
    || existing && existing.identity.membershipId !== setupSessionScope.request.membershipId)) throw new Error('setup_session_scope_changed');
  if (existing && (existing.identity.workspaceId !== item.workspaceId
    || existing.identity.organizationId !== config.organizationId || existing.identity.deviceId !== config.deviceId
    || existing.identity.endpointId !== scope.endpointId || existing.identity.repositoryBindingId !== scope.repositoryBindingId)) {
    throw new Error('named_session_scope_mismatch');
  }
  if (action === 'status') {
    try { return await namedSessionRequest(dharmaHome(), name, { action: 'status' }); }
    catch { return { ok: true, name, state: 'stopped', registered: Boolean(existing), enabled: existing?.enabled ?? false,
      bindingId: existing?.bindingId ?? null }; }
  }
  if(action==='reconcile-stopped-lock'){
    if(!existing)throw Error('named_session_stopped_lock_unconfirmed');
    return await reconcileStoppedNamedSessionLock({home:dharmaHome(),name,registration:existing,
      registrationSha256:required(flags,'registration-sha256'),lockSha256:required(flags,'lock-sha256'),apply:flags.has('apply')},{
      assertTopology:async()=>{
        await assertRelayAutostartPaused({home:dharmaHome()});
        if(await relayProcessState(dharmaHome())!=='stopped'||await relaySupervisorProcessState(dharmaHome())!=='stopped')
          throw Error('named_session_stopped_lock_unconfirmed');
        try{await namedSessionRequest(dharmaHome(),name,{action:'status'},{diagnostic:true});
          throw Error('named_session_stopped_lock_unconfirmed');}
        catch(error){
          if(!(error instanceof NamedSessionTransportFailure)||error.diagnostic.phase!=='connect'
            ||!['ENOENT','ECONNREFUSED'].includes(String(error.diagnostic.osCode)))throw Error('named_session_stopped_lock_unconfirmed');
        }
      },
      processState:async pid=>{try{process.kill(pid,0);return 'running';}
        catch(error){return(error as NodeJS.ErrnoException).code==='ESRCH'?'stopped':'unknown';}},
    });
  }
  if (action === 'readiness') {
    if (!existing?.enabled) throw new Error('named_session_readiness_unavailable');
    let result: Record<string,unknown>;
    try {result = await namedSessionRequest(dharmaHome(), name, {action:'readiness'}, {diagnostic});}
    catch (error) {
      if (diagnostic && error instanceof NamedSessionTransportFailure) return namedSessionReadinessDiagnostic(existing,error);
      throw error;
    }
    // Only a read-only session adds this field; its text is rebuilt here from the fixed notice.
    const {writeAccess, ...observed} = result;
    if (Object.keys(observed).sort().join(',') !== 'bindingId,deviceId,endpointId,membershipId,name,nativeSkill,ok,organizationId,provider,repositoryBindingId,schema,sessionId,workspaceId'
      || result.schema !== 'dharma.named-session-readiness/v1' || result.name !== name || result.bindingId !== existing.bindingId
      || typeof result.sessionId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$(?![\s\S])/.test(result.sessionId)
      || Object.entries(existing.identity).some(([key, value]) => result[key] !== value)) {
      throw new Error('named_session_readiness_scope_mismatch');
    }
    return {...observed, nativeSkill: parseNamedCodexSkillObservation(result.nativeSkill),
      ...(Object.hasOwn(result, 'writeAccess') ? {writeAccess: parseNamedSessionWriteAccess(writeAccess)} : {})};
  }
  if (action === 'work') return namedSessionRequest(dharmaHome(), name, { action: 'work',
    workId: String(flags.get('work-id') || randomUUID()), prompt: required(flags, 'prompt') });
  if (['quiesce', 'resume'].includes(action) || action === 'stop' && flags.has('drained')) {
    const allowed = ['name', 'workspace-id', 'fence-id', 'apply', 'dry-run', 'json',
      ...(action === 'stop' ? ['drained'] : action === 'resume' ? ['recover-stopped'] : [])];
    if (hostScope || supervisorOwner || setupSessionScope || !existing
      || [...flags.keys()].some(key => !allowed.includes(key))
      || ['apply', 'dry-run', 'drained', 'recover-stopped', 'json'].some(key => flags.has(key) && flags.get(key) !== true)
      || flags.has('apply') && flags.has('dry-run')) throw new Error('named_session_maintenance_unavailable');
    const fenceId = required(flags, 'fence-id');
    if (!UUID_PATTERN.test(fenceId)) throw new Error('named_session_fence_invalid');
    const requestAction = action === 'stop' ? 'stop-drained' : action;
    if (!flags.has('apply')) return {ok:true, planned:true, name, workspaceId, action:requestAction, fenceId,
      mode:flags.has('recover-stopped')?'stopped_recovery':'live'};
    if (action === 'resume' && flags.has('recover-stopped')) return withRelayStartupMutation(async () => {
      let vault: LocalVault | ScopedLocalVault | undefined;
      try {
        return await recoverStoppedNamedSession({registration:existing, fenceId, workspace:item.path,
          processState:() => pidProcessState(resolve(paths.root, 'service.lock')),
          readRegistration:() => readNamedSession(dharmaHome(), name),
          readBinding:async () => {
            vault = await openBootstrapVault({root:resolve(dharmaHome(), 'vault')});
            return vault.getProviderSessionBinding(existing.bindingId, existing.identity);
          },
          saveRegistration:value => saveNamedSession(dharmaHome(), value)});
      } finally {await vault?.close();}
    });
    return maintainNamedSession({action:requestAction as 'quiesce' | 'resume' | 'stop-drained', fenceId,
      registration:existing, request:body => namedSessionRequest(dharmaHome(), name, body)});
  }
  if (action === 'audit') {
    if (!existing?.enabled || [...flags.keys()].some(key => !['name', 'workspace-id', 'work-id'].includes(key))) {
      throw new Error('named_session_audit_unavailable');
    }
    const workId = required(flags, 'work-id');
    if (!/^[A-Za-z0-9_-]{1,128}$(?![\s\S])/.test(workId)) throw new Error('named_session_work_invalid');
    const result = await namedSessionRequest(dharmaHome(), name, {action: 'audit', workId});
    if (!(await validateContract(resolve(dirname(fileURLToPath(import.meta.url)), 'schemas'),
      'https://schemas.dharma-ai.io/named-session-native-audit/v1', result)).ok
      || result.bindingId !== existing.bindingId || result.workId !== workId
      || Object.entries(existing.identity).some(([key, value]) => result[key] !== value)) {
      throw new Error('named_session_audit_scope_mismatch');
    }
    return result;
  }
  if (action === 'stop') {
    if (!flags.has('apply')) return { ok: true, planned: true, name, action: 'stop' };
    const current = await namedSessionRequest(dharmaHome(), name, {action:'status'}).catch(() => null);
    if (current?.admission) {
      if (!existing || current.bindingId !== existing.bindingId
        || Object.entries(existing.identity).some(([key,value]) => current[key] !== value)) {
        throw new Error('named_session_scope_mismatch');
      }
      // The capable service rejects an unfenced stop without changing its registration.
      return namedSessionRequest(dharmaHome(), name, {action:'stop'});
    }
    if (existing) await saveNamedSession(dharmaHome(), { ...existing, enabled: false });
    try { return await namedSessionRequest(dharmaHome(), name, { action: 'stop' }); }
    catch { return { ok: true, name, state: 'stopped', enabled: false }; }
  }
  if (!['start', 'serve'].includes(action)) throw new Error('named_session_action_invalid');
  if (!flags.has('apply')) {
    // The plan reads the local approved policy; --apply refreshes and verifies it before the start.
    const localWork = await loadOrganizationPolicy(resolve(item.path, '.dharma', 'approved-policy.json'))
      .then(policy => namedSessionWriteRoots(policy.tasks.writePaths).length ? 'workspace_write' : 'read_only', () => 'unconfirmed');
    return { ok: true, planned: true, name, workspaceId,
      provider: 'codex', localWork, peerQuestions: 'read_only', network: 'deny' };
  }
  await step(async () => verifyNamedSessionVisibleSkill(
    await verifyAgentFabricSkillInstallation({ provider: 'codex', workspace: item.path }),
    await repositorySharedReady(item)));
  if (action === 'start') {
    if (existing && !existing.enabled) {
      if (existing.maintenanceFence) {
        if (hostScope || supervisorOwner || setupSessionScope || !flags.has('fence-id') || flags.get('apply')!==true
          || [...flags.keys()].some(key=>!['name','workspace-id','fence-id','apply','json'].includes(key))) {
          throw new Error('named_session_quiesced');
        }
        await activateMaintenanceRestart({registration:existing, fenceId:required(flags,'fence-id'),
          processState:() => pidProcessState(resolve(paths.root,'service.lock')),
          readRegistration:() => readNamedSession(dharmaHome(),name), saveRegistration:value=>saveNamedSession(dharmaHome(),value)});
      } else {
        if (supervisorOwner) throw new Error('named_session_disabled');
        const live = await step(() => namedSessionRequest(dharmaHome(), name, {action:'status'})).catch(() => null);
        if (live?.admission && (live.admission as Record<string, unknown>).state !== 'open') {
          throw new Error('named_session_quiesced');
        }
        await step(() => saveNamedSession(dharmaHome(), { ...existing, enabled: true }));
      }
    }
    try { return await step(() => namedSessionRequest(dharmaHome(), name, { action: 'status' })); } catch { /* Start an owned worker below. */ }
    // The relay supervisor starts every registered session on its next pass, and setup accepts only a session it owns.
    // A process started here could win that race. The supervisor passes no budget options, so those start here.
    if (existing && !hostScope && !supervisorOwner && !setupSessionScope
      && !flags.has('session-budget-cents') && !flags.has('turn-budget-cents') && await relayStartsNamedSessions()) {
      const began = Date.now();
      let failure: NamedSessionStartupFailure | undefined;
      await releaseStartupAdmission();
      return await waitForNamedSessionStartup({step, assertActive: async () => {}, readFailure: () => failure,
        observe: async () => {
          failure = await readNamedSessionStartFailure(dharmaHome(), name, began);
          return namedSessionRequest(dharmaHome(), name, {action: 'status'});
        }});
    }
    const args = [fileURLToPath(import.meta.url), 'sessions', 'serve', '--name', name,
      '--workspace-id', workspaceId, '--apply'];
    if (setupSessionScope) args.push('--setup-handoff');
    for (const key of ['session-budget-cents', 'turn-budget-cents']) {
      if (flags.has(key)) args.push(`--${key}`, required(flags, key));
    }
    let startupChild: ReturnType<typeof observeNamedSessionStartupChild> | undefined;
    try {
    // The child takes this same admission lock before private startup. Never
    // wait for it while holding its parent-side registration/enablement lock.
    await releaseStartupAdmission();
    await step(async () => {
      const start = () => {
        const child = spawn(process.execPath, args, { cwd: item.path, detached: !hostScope && !supervisorOwner,
          stdio: setupSessionScope ? ['ignore', 'ignore', 'pipe', 'ipc'] : ['ignore', 'ignore', 'pipe'], env: relayChildEnvironment(), windowsHide: true });
        startupChild = observeNamedSessionStartupChild(child);
        return child;
      };
      if (supervisorOwner) {
        const child = await supervisorOwner.spawn(name, start);
        if (setupSessionScope) await sendCodexSetupChildStart({owner: supervisorOwner, child, scope: setupSessionScope});
        return;
      }
      const child = start();
      if (hostScope) captureBootstrapHostChild(hostScope, child);
      else {child.on('error', () => {}); child.unref();}
    });
    return await waitForNamedSessionStartup({step, sequence: setupSessionScope?.sequence,
      assertActive: async () => {await hostScope?.assert();},
      observe: () => namedSessionRequest(dharmaHome(), name, {action: 'status'}),
      readFailure: () => startupChild?.readFailure(),
      maximumWaitMs: setupSessionScope
        ? Math.min(120_000, Date.parse(setupSessionScope.request.expiresAt) - Date.now()) : 120_000});
    } finally {startupChild?.dispose();}
  }
  await mkdir(paths.root, { recursive: true, mode: 0o700 });
  const vault = await openBootstrapVault({root: resolve(dharmaHome(), 'vault')})
    .catch(error => {throw namedSessionStartupPhaseError('vault', error);});
  let releaseLock: (() => Promise<void>) | undefined;
  const controller = new AbortController(), stop = () => controller.abort();
  process.once('SIGTERM', stop); process.once('SIGINT', stop);
  if (childMessage) process.once('disconnect', stop);
  let transport: Awaited<ReturnType<typeof openCodexAppServerTransport>> | undefined;
  try {
    releaseLock = await acquirePidLock(resolve(paths.root, 'service.lock'), 250, 'named_session_already_running')
      .catch(error => {throw namedSessionStartupPhaseError('lock', error);});
    // A startup poll may predate quiescence. Recheck durable admission after winning the owner lock.
    assertNamedSessionStartupRegistration(existing, await step(() => readNamedSession(dharmaHome(), name)));
    // Once the per-service lock is held, maintenance cannot acquire its stopped
    // topology. Release home-wide admission before the long-lived provider loop.
    await releaseStartupAdmission();
    const startProvider = async (childScope?: CodexSetupChildScope) => {
    // A generator cannot await between two steps, so in a setup scope one check stands between them instead of two.
    const providerSteps = function* () {
    let startupPhase: NamedSessionStartupPhase = 'client';
    try {
    const startupStep = function* <T>(operation: () => Promise<T>): Generator<StartupEffect, T, unknown> {
      return (yield operation) as T;
    };
    if (childScope && existing && existing.identity.membershipId !== childScope.request.membershipId) {
      throw new Error('setup_child_unavailable');
    }
    const hostScope = currentBootstrapHostScope();
    const fabric = admitSignedRequests(yield* startupStep(() => AgentFabricClient.open({ configPath: configPath(),
      statePath: resolve(paths.root, 'protocol-state.json'), hostScope })), hostScope);
    if (fabric.config.organizationId !== config.organizationId || fabric.config.deviceId !== config.deviceId
      || fabric.config.publicKeyEd25519 !== config.publicKeyEd25519) throw new Error('named_session_trust_scope_mismatch');
    startupPhase = 'trust';
    const trust = createNamedSessionTrust({ configPath: configPath(), identity: fabric.config });
    yield* startupStep(() => trust.refresh());
    startupPhase = 'session';
    yield* startupStep(() => fabric.openSession(VERSION));
    startupPhase = 'policy';
    const policyPath = resolve(item.path, '.dharma', 'approved-policy.json');
    const policy = yield* startupStep(() => refreshVerifiedWorkspacePolicyForTransmission(policyPath, workspaceId, fabric));
    const writeRoots = namedSessionWriteRoots(policy.tasks.writePaths);
    // An empty list is valid: both sandboxes stay read-only and authorizeLocalWork refuses every task.
    startupPhase = 'registration';
    let registration = existing, pending: NamedSessionRegistration | undefined;
    let ownerReceipt: Record<string, unknown>;
    // Resolve authenticated ownership before opening any provider transport.
    if (registration) {
      const response = yield* startupStep(() => fabric.signedPost('/agent-fabric/provider-sessions', {
        schema: 'dharma.provider-session-registration/v1', action: 'inspect', provider: 'codex', mode: 'bridge_owned',
        workspaceId, endpointId: scope.endpointId, repositoryBindingId: scope.repositoryBindingId,
        bindingId: registration!.bindingId, expectedRevision: 0, leaseSeconds: 60,
      }));
      if (!isNamedSessionReconnectReceipt(response, registration.bindingId, registration.identity)) {
        throw new Error('named_session_registration_invalid');
      }
      ownerReceipt = response;
    } else {
      const maximumCostCents = boundedInteger(flags.get('session-budget-cents'), 1000, 1, 10000, '--session-budget-cents');
      const maximumTurnCostCents = boundedInteger(flags.get('turn-budget-cents'), 25, 1, maximumCostCents, '--turn-budget-cents');
      const bindingId = randomUUID();
      const response = yield* startupStep(() => fabric.signedPost('/agent-fabric/provider-sessions', {
        schema: 'dharma.provider-session-registration/v1', action: 'attach', provider: 'codex', mode: 'bridge_owned',
        workspaceId, endpointId: scope.endpointId, repositoryBindingId: scope.repositoryBindingId,
        bindingId, expectedRevision: 0, leaseSeconds: 60,
      }));
      const remote = response.registration as Record<string, unknown> | undefined;
      if (!remote || !UUID_PATTERN.test(String(remote.membershipId))
        || childScope && remote.membershipId !== childScope.request.membershipId || remote.revision !== 1) {
        throw new Error('named_session_registration_invalid');
      }
      const identity = {organizationId: config.organizationId, repositoryBindingId: scope.repositoryBindingId,
        workspaceId, endpointId: scope.endpointId, membershipId: String(remote.membershipId), deviceId: config.deviceId,
        provider: 'codex' as const};
      if (!isNamedSessionOwnerReceipt(response, bindingId, identity)) throw new Error('named_session_registration_invalid');
      ownerReceipt = response;
      pending = {schema: 'dharma.named-session/v1', name, bindingId, identity,
        maximumCostCents, maximumTurnCostCents, enabled: true};
    }
    startupPhase = 'environment';
    const environment = namedCodexEnvironment(process.env);
    const codexHome = resolve(environment.CODEX_HOME || resolve(homedir(), '.codex'));
    const privateRoots = [dharmaHome()];
    if (environment.XDG_RUNTIME_DIR) privateRoots.push(environment.XDG_RUNTIME_DIR);
    if (environment.DBUS_SESSION_BUS_ADDRESS) privateRoots.push(environment.DBUS_SESSION_BUS_ADDRESS.slice('unix:path='.length).split(',')[0]!);
    startupPhase = 'filesystem';
    const filesystem = yield* startupStep(() => namedCodexFilesystem({ environment, workspace: item.path, privateRoots, codexHome,
      writeRoots }));
    startupPhase = 'transport';
    yield* startupStep(async () => {
    const expectedOwner = registration ?? pending!;
    const ownerConfirmed = registration
      ? isNamedSessionReconnectReceipt(ownerReceipt, expectedOwner.bindingId, expectedOwner.identity)
      : isNamedSessionOwnerReceipt(ownerReceipt, expectedOwner.bindingId, expectedOwner.identity);
    if (!ownerConfirmed) {
      throw new Error('named_session_registration_invalid');
    }
    transport = await openCodexWithoutUserMcpServers(item.path, withoutMcp => openCodexAppServerTransport({ command: filesystem.providerExecutable, cwd: item.path,
      environment: filesystem.environment, experimentalApi: true, toolCallTimeoutMs: 60_000,
      argv: [...namedCodexNodeOutputArguments(), '-c', 'allow_login_shell=false', '-c', 'default_permissions="dharma_bridge"',
        // The permission profiles limit shell commands only; connectors, plugins and web search run outside them.
        '-c', 'features.apps=false', '-c', 'features.plugins=false', '-c', 'web_search="disabled"',
        '-c', `permissions.dharma_bridge.filesystem=${filesystem.peer}`,
        '-c', 'permissions.dharma_bridge.network={enabled=false}',
        '-c', `permissions.dharma_work.filesystem=${filesystem.work}`,
        '-c', 'permissions.dharma_work.network={enabled=false}', ...withoutMcp, 'app-server'] }));
    return transport;
    });
    startupPhase = 'account';
    const account = (yield* startupStep(() => transport!.request('account/read', { refreshToken: false }))) as { account?: unknown };
    if (!account.account) throw new Error('named_session_provider_authentication_required');
    if (pending) {
      startupPhase = 'thread';
      const threadId = yield* startupStep(() => startNamedCodexThread(transport!, item.path, name));
      const declaredRecoveryToolHash = inspectNamedCodexRecoveryToolDeclaration(transport!,threadId);
      if (!declaredRecoveryToolHash) throw new Error('named_session_thread_invalid');
      startupPhase = 'binding';
      yield* startupStep(async () => vault.saveProviderSessionBinding({ schema: 'dharma.local-provider-session-binding/v1', ...pending!.identity,
        bindingId: pending!.bindingId, owner: 'dharma_bridge', sessionId: threadId, workspaceRoot: item.path,
        createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 30 * 86400000).toISOString(),
        maximumProviderCostCents: pending!.maximumTurnCostCents }));
      yield* startupStep(async () => vault.saveProviderSessionRecoveryDeclaration(pending!.bindingId,pending!.identity,declaredRecoveryToolHash));
      registration = pending;
      yield* startupStep(async () => saveNamedSession(dharmaHome(), registration!));
    }
    return {registration: registration!, filesystem, fabric, trust, policyPath, writeRoots};
    } catch (error) {throw namedSessionStartupPhaseError(startupPhase, error);}
    };
    if (childScope) return childScope.sequence(providerSteps);
    const steps = providerSteps();
    let next = steps.next();
    while (!next.done) {
      let value: unknown;
      try {value = await next.value();}
      catch (error) {next = steps.throw(error); continue;}
      next = steps.next(value);
    }
    return next.value;
    };
    const {registration, filesystem, fabric, trust, policyPath, writeRoots} = childMessage
      ? await runCodexSetupChildStartup({vault: vault as LocalVault, message: childMessage, name, workspaceId,
        signal: controller.signal, authorize: qualifyCodexSetupChildRequest}, startProvider)
      : await startProvider();
    const authorizeLifetime = async () => {
      const current = await refreshVerifiedWorkspacePolicyForTransmission(policyPath, workspaceId, fabric);
      if (!writeRoots.every(root => current.tasks.writePaths.includes(`${root}/**`))) return false;
      const response = await fabric.signedPost('/agent-fabric/provider-sessions', {
        schema: 'dharma.provider-session-registration/v1', action: 'inspect', provider: 'codex', mode: 'bridge_owned',
        workspaceId, endpointId: scope.endpointId, repositoryBindingId: scope.repositoryBindingId,
        bindingId: registration!.bindingId, expectedRevision: 0, leaseSeconds: 60,
      });
      return isNamedSessionOwnerReceipt(response, registration!.bindingId, registration!.identity);
    };
    const refreshLifetime = () => renewNamedSessionLifetime({ vault, bindingId: registration!.bindingId,
      identity: registration!.identity, trust, authorize: authorizeLifetime });
    await refreshLifetime().catch(error => {throw namedSessionStartupPhaseError('lifetime', error);});
    const channelTransport = { async signedPost(route: string, body: unknown) {
      await trust.refresh();
      const response = await fabric.signedPost(route, body);
      await trust.refresh();
      return response;
    } };
    // Fresh server acceptance and this live-owner claim fence peer execution;
    // durable reservations retain cost even when delivery or execution is uncertain.
    const consumed = new Set<string>();
    let taskState: { workId: string; before: RepositoryPackageSnapshot; bundleId: string; bundleHash: string;
      evidenceRevision: string; consentReceiptId: string | undefined;
      packageContent: import('./namedSessionPackageGate.js').NamedSessionPackageContent;
      providerContext: NonNullable<import('./namedSessionRepositoryState.js').NamedSessionRepositoryState['providerContext']> } | null = null;
    let taskStateFailure: 'source_state_unavailable' | 'public_context_unavailable' | 'runtime_version_unavailable' = 'source_state_unavailable';
    const taskSnapshot = async () => {
      const sourceAuthorization = await fetchRepositorySourceAuthorization(fabric, repositoryRoleScope(item));
      return inventoryRepositoryPackage({ workspace: item.path, organizationId: item.organizationId,
        workspaceId, repositoryBindingId: item.repositoryBindingId!, repositoryAgentId: item.repositoryAgentId!, sourceAuthorization });
    };
    const readCurrentRepositoryContext = async (contentMode: 'references' | 'verified_inline' = 'references', referenceText?: string) => readNamedSessionRepositoryContext({
      installation: await verifyAgentFabricSkillInstallation({provider: 'codex', workspace: item.path}),
      sharedRepositoryReady: await repositorySharedReady(item), scope: repositoryRoleScope(item), workspaceRoot: item.path, contentMode, referenceText,
      loadAuthority: async () => ({policy: await refreshVerifiedWorkspacePolicyForTransmission(policyPath, workspaceId, fabric),
        source: await fetchRepositorySourceAuthorization(fabric, repositoryRoleScope(item))}) });
    return await runNamedSessionService({ home: dharmaHome(), registration, vault, signal: controller.signal,
        localWriteRoots: writeRoots, additionalFilesystemRules: filesystem.additionalFilesystemRules,
      readPeerRepositoryContext: question => readCurrentRepositoryContext('verified_inline', question.question),
      observeNativeSkill: async () => {
        const installation = await verifyAgentFabricSkillInstallation({provider: 'codex', workspace: item.path});
        const native = await observeNamedCodexSkill(transport!, {workspace: item.path, installation,
          sharedRepositoryReady: await repositorySharedReady(item)});
        const current = await verifyAgentFabricSkillInstallation({provider: 'codex', workspace: item.path});
        if (!current.signedLifecycleReady || current.activeBundleId !== native.bundleId
          || current.activeBundleHash !== native.bundleHash || current.nativeSkillPath !== installation.nativeSkillPath
          || !await repositorySharedReady(item)) throw new Error('named_session_native_skill_unavailable');
        return native;
      },
      syncTaskExports: () => syncNamedSessionTaskExports({ vault, bindingId: registration!.bindingId,
        identity: registration!.identity,
        loadPolicy: () => refreshVerifiedWorkspacePolicyForTransmission(policyPath, workspaceId, fabric),
        send: codexTaskExportUpload(fabric) }),
      withActivationBoundary: (operation, work) => withNamedSessionActivationBoundary(workspaceId, async () => {
        await refreshLifetime();
        const skill = await verifyAgentFabricSkillInstallation({ provider: 'codex', workspace: item.path });
        const sharedReady = await repositorySharedReady(item);
        const packageContent = await readNamedSessionPackageContent(skill, sharedReady);
        const bundleId = packageContent.bundleId;
        taskState = null;
        taskStateFailure = 'source_state_unavailable';
        if (work) {
          const current = await loadVerifiedWorkspacePolicy(policyPath, workspaceId);
          if (current.evidence.automaticDisclosure?.mode === 'customer_authorized_content' && skill.activeBundleHash) {
            try {
              taskStateFailure = 'public_context_unavailable';
              const binding = await vault.getProviderSessionBinding(registration!.bindingId, registration!.identity);
              if (!binding) throw new Error('named_session_binding_unavailable');
              const retained = await readCodexPublicContext(transport!, { threadId: binding.sessionId, workspaceRoot: binding.workspaceRoot });
              taskStateFailure = 'runtime_version_unavailable';
              const versionEnvironment = providerProcessEnvironment(process.env);
              const versionLaunch = providerLaunch('codex', ['--version'], versionEnvironment);
              const version = (await execFileAsync(versionLaunch.command, versionLaunch.argv, { timeout: 10_000, maxBuffer: 4096,
                env: versionEnvironment, windowsHide: true })).stdout.trim();
              if (!/^codex-cli [0-9]+\.[0-9]+\.[0-9]+(?:[-+][a-zA-Z0-9.-]+)?$/.test(version)) {
                throw new Error('named_session_runtime_version_unavailable');
              }
              const contextContentHash = await vault.putBlob(Buffer.from(retained.bytes), 'named-session-public-context');
              if (contextContentHash !== retained.contextHash) throw new Error('named_session_context_integrity_failed');
              taskStateFailure = 'source_state_unavailable';
              const before = await taskSnapshot();
              const sourceContentHash = await vault.putBlob(Buffer.from(serializeRepositoryPackageSnapshot(before)), 'named-session-source-state');
              await vault.putBlob(Buffer.from(JSON.stringify({ workId: work.workId, bindingId: registration!.bindingId,
                sourceContentHash, sourceSnapshotHash: before.manifest.snapshotHash, bundleId, bundleHash: skill.activeBundleHash,
                packageContent, contextContentHash, evidenceRevision: current.revision,
                consentReceiptId: current.evidence.automaticDisclosure.consentReceiptId })),
              'named-session-source-boundary');
              taskState = { workId: work.workId, before, bundleId, bundleHash: skill.activeBundleHash, packageContent,
                evidenceRevision: current.revision, consentReceiptId: current.evidence.automaticDisclosure.consentReceiptId,
                providerContext: { retainedContextHash: retained.contextHash, contextContentHash,
                  runtimeVersion: version.slice('codex-cli '.length), requestedModel: retained.context.configuredModel,
                  executedModel: null, replayMode: 'task_level' } };
            }
            catch { /* Source capture failure must not replay or rewrite a coding task. */ }
          }
        }
        try {
          const context = work ? await readCurrentRepositoryContext() : undefined;
          return await operation(context);
        }
        finally { taskState = null; }
      }),
      retainRepositoryState: async capture => {
        const current = await loadVerifiedWorkspacePolicy(policyPath, workspaceId);
        if (current.evidence.automaticDisclosure?.mode !== 'customer_authorized_content') {
          return { state: 'not_authorized', acceptedLearningObservation: false };
        }
        if (!taskState) return { state: 'blocked', code: taskStateFailure, acceptedLearningObservation: false };
        if (current.revision !== taskState.evidenceRevision
          || current.evidence.automaticDisclosure.consentReceiptId !== taskState.consentReceiptId) {
          throw new Error('named_session_repository_state_consent_changed');
        }
        const binding = await vault.getProviderSessionBinding(registration!.bindingId, registration!.identity);
        if (!binding) throw new Error('named_session_binding_unavailable');
        const receipt = await retainNamedSessionRepositoryState({ vault, binding, capture, workId: taskState.workId,
          before: taskState.before, after: await taskSnapshot(), activeBundleId: taskState.bundleId, activeBundleHash: taskState.bundleHash,
          taskExport: { policy: current, contextBytes: await vault.getBlob(taskState.providerContext.contextContentHash),
            contextHash: taskState.providerContext.retainedContextHash } });
        return { ...receipt, providerContext: taskState.providerContext,
          packageContent: { manifestHash: taskState.packageContent.manifestHash,
            catalogHash: taskState.packageContent.catalogHash, skillsHash: taskState.packageContent.skillsHash } };
      },
      authorizeLocalWork: async () => {
        // every() is true for an empty list, so a read-only session must refuse here.
        if (!writeRoots.length) return false;
        const current = await refreshVerifiedWorkspacePolicyForTransmission(policyPath, workspaceId, fabric);
        return writeRoots.every(root => current.tasks.writePaths.includes(`${root}/**`));
      },
      queueEvidence: async capture => {
        const current = await loadVerifiedWorkspacePolicy(policyPath, workspaceId);
        const binding = await vault.getProviderSessionBinding(registration!.bindingId, registration!.identity);
        if (!binding) throw new Error('named_session_binding_unavailable');
        // The existing relay rechecks current authority, disclosure limits and device binding before upload.
        return queueNamedSessionEvidence({ vault, capture, binding, policy: current,
          excludedValues: fileExcludedValueStore(resolve(dharmaHome(), 'excluded-values')) });
      },
      openTransport: async () => transport!, channelTransport,
      verifier: { resolvePublicKey: trust.resolvePublicKey, consume: async id => { if (consumed.has(id)) return false; consumed.add(id); return true; } },
      authorizeContent: createNamedPeerContentAuthorization({ scope: repositoryRoleScope(item), diagnostics: true,
        loadCurrentPolicy: () => refreshVerifiedWorkspacePolicyForTransmission(policyPath, workspaceId, fabric),
        loadCurrentSourceAuthorization: () => fetchRepositorySourceAuthorization(fabric, repositoryRoleScope(item)) }) })
      .catch(error => {throw namedSessionStartupPhaseError('service', error);});
  } finally {
    try { if (transport) await transport.close(); }
    finally {
      try {await vault.close();}
      finally {await releaseLock?.(); process.removeListener('SIGTERM', stop); process.removeListener('SIGINT', stop);
        if (childMessage) process.removeListener('disconnect', stop);}
    }
  }
  } finally {await releaseStartupAdmission();}
}

async function workspaceSync(flags: Map<string, string | boolean>, positional: string[]): Promise<Output> {
  const workspaceId = positional[0] || required(flags, 'workspace-id');
  const policyRevision = required(flags, 'policy-revision');
  const item = (await registry()).find((candidate) => candidate.workspaceId === workspaceId);
  if (!item) throw new Error('Workspace is not registered locally.');
  if (!flags.has('apply')) {
    return {
      ok: true, workspaceId, planned: true, serverMutation: false, localMutation: false,
      next: `dharma workspace sync ${workspaceId} --policy-revision ${policyRevision} --apply`,
    };
  }
  const fabric = await client();
  const providerIds = parseSelectedProviderIds(typeof flags.get('provider') === 'string' ? [String(flags.get('provider'))] : []);
  const prepared = await registerWorkspaceBeforeRepositoryBind(fabric, item, policyRevision, providerIds);
  return prepared.synchronized;
}

async function syncWorkspacePolicy(
  fabric: AgentFabricClient,
  item: WorkspaceRecord,
  policyRevision: string,
  apply = true,
  providerIds: ProviderId[] | null = null,
  probed: ProviderCapability[] | null = null,
) {
  const providers = probed
    ?? await providerCapabilitiesForWorkspacePolicy(providerIds ?? await connectedProviderScope(item.workspaceId), item.workspaceId);
  const telemetry = await relayAutostartReport();
  return withWorkspacePolicySyncOrder(fabric, item.workspaceId,
    () => syncWorkspacePolicyHoldingRefreshLock(fabric, item, policyRevision, apply, providers, telemetry));
}

/**
 * The providers `repositories connect --provider` selected for a workspace, or null when no connect selected any.
 * A policy sync that names no providers, such as the relay's refresh, registers these instead of every adapter, so
 * the server keeps no endpoint for a provider the user did not connect. It is kept apart from the workspace record,
 * which a running relay rewrites from its own copy. Unknown entries are ignored, and an unreadable record counts as
 * no selection, so it never stops a policy refresh.
 */
async function connectedProviderScope(workspaceId: string): Promise<ProviderId[] | null> {
  if (!UUID_PATTERN.test(workspaceId)) return null;
  const recorded: unknown = await readFile(
    resolve(dharmaHome(), 'registry', 'connected-providers', `${workspaceId}.json`), 'utf8',
  ).then(text => JSON.parse(text) as unknown).catch(() => null);
  const selected = Array.isArray(recorded)
    ? [...new Set(recorded.filter((value): value is ProviderId => typeof value === 'string' && isLocalProviderId(value)))]
    : [];
  return selected.length ? selected : null;
}

/**
 * Adds a connect's provider selection, or setup's provider, to the one recorded for the workspace. A later connect
 * with `--provider` removes none; a connect without it clears the record with clearConnectedProviderScope.
 */
async function recordConnectedProviderScope(workspaceId: string, providerIds: ProviderId[]) {
  if (!UUID_PATTERN.test(workspaceId)) throw new Error('Workspace identifier is invalid.');
  const selected = [...new Set([...((await connectedProviderScope(workspaceId)) ?? []), ...providerIds])];
  await writeJsonAtomic(resolve(dharmaHome(), 'registry', 'connected-providers', `${workspaceId}.json`), selected);
}

/** Removes a workspace's recorded selection, so its relay registers every adapter again. */
async function clearConnectedProviderScope(workspaceId: string) {
  if (!UUID_PATTERN.test(workspaceId)) throw new Error('Workspace identifier is invalid.');
  await rm(resolve(dharmaHome(), 'registry', 'connected-providers', `${workspaceId}.json`), { force: true });
}

// Provider probes spawn up to six blocking commands, and the relay autostart report can
// start PowerShell, systemctl or launchctl, so both run before either lock of a policy
// sync. A slow command must not stall every signed request on this device.
async function providerCapabilitiesForWorkspacePolicy(providerIds: ProviderId[] | null, workspaceId?: string) {
  const providers = await receiptAwareProviderCapabilities(
    await Promise.all(selectedProviderAdapters(providerIds).map(async (adapter) => (await relayProviderCapability(adapter)).capability)),
  );
  return containedTaskRunnerForWorkspacePolicy(providers, workspaceId);
}

/**
 * Adds the contained-task runner capability (registered command IDs, Linux host, fresh probe) to
 * each provider that can run contained tasks here. Without a usable Linux sandbox, or without a
 * verified local policy for the workspace, nothing is added and the server keeps gating writes.
 */
async function containedTaskRunnerForWorkspacePolicy(providers: ProviderCapability[], workspaceId?: string) {
  if (!workspaceId || process.platform !== 'linux') return providers;
  try {
    const sandbox = await detectRegisteredCommandSandbox({ relayStateDirectory: resolve(dharmaHome(), 'relay') });
    if (!sandbox.usable || sandbox.host !== 'linux') return providers;
    const item = (await registry()).find((candidate) => candidate.workspaceId === workspaceId);
    if (!item) return providers;
    const policy = await loadVerifiedWorkspacePolicy(resolve(item.path, '.dharma', 'approved-policy.json'), workspaceId);
    return providers.map((provider) => {
      const containedTaskRunner = provider.taskExecution === 'available'
        ? containedTaskRunnerCapability({ provider: provider.provider, sandbox, policy })
        : null;
      return containedTaskRunner ? { ...provider, containedTaskRunner } : provider;
    });
  } catch {
    return providers;
  }
}

// Every policy sync takes device signing control and then the refresh lock. A caller
// that holds signing control and then refreshes would lose a timeout to the relay in the
// reverse order. The control nests through its async owner, so a sync inside such a
// hold reuses it. A sync makes one signed call (registerWorkspace) and
// only reads local files before it, so its hold makes at most one network send: when
// that call first sends another kept request, the hold and the refresh lock end, and
// the sync runs again, taking control and then the refresh lock, before its own
// request is signed.
async function withWorkspacePolicySyncOrder<T>(
  fabric: AgentFabricClient,
  workspaceId: string,
  operation: () => Promise<T>,
): Promise<T> {
  return withClientSigningControl({ config: fabric.config, hostScope: currentBootstrapHostScope() },
    () => withWorkspacePolicyRefreshLock(workspaceId, operation), { perSend: true });
}

async function syncWorkspacePolicyHoldingRefreshLock(
  fabric: AgentFabricClient,
  item: WorkspaceRecord,
  policyRevision: string,
  apply: boolean,
  providers: ProviderCapability[],
  telemetry: DeviceTelemetryOptions,
  renewalOf?: NonNullable<OrganizationPolicy['serverAuthorization']>,
) {
  const response = await fabric.registerWorkspace({
    workspaceId: item.workspaceId, name: item.name, routeHash: item.routeHash,
    repositoryRemoteHash: item.repositoryRemoteHash, defaultBranch: item.defaultBranch,
    repositoryAgentId: item.repositoryAgentId,
    policyRevision, providers,
  }, telemetry);
  const canonical = reconcileWorkspaceRegistration(await registry(), item, response);
  const config = await readDeviceConfig();
  const generated = await materializeWorkspacePolicy({
    workspace: canonical.path,
    organizationId: canonical.organizationId,
    revision: String((response.workspace as Record<string, unknown> | undefined)?.policyRevision || policyRevision),
    serverPolicyAuthorization: response.organizationPolicyAuthorization,
    // The anchored pin, read before anything is verified or written.
    serverPublicKeyEd25519: config ? (await anchoredServerSigningTrust(config)).serverPublicKeyEd25519 : undefined,
    workspaceId: canonical.workspaceId,
    dryRun: !apply,
    renewalOf,
  });
  return {
    ...response,
    localPolicy: {
      path: generated.relativePath,
      revision: generated.policy.revision,
      disclosureMode: generated.policy.evidence.automaticDisclosure?.mode || 'local_analysis',
      applied: generated.applied,
    },
  };
}

function reconcileWorkspaceRegistration(
  records: readonly WorkspaceRecord[],
  requested: WorkspaceRecord,
  response: Record<string, unknown>,
): WorkspaceRecord {
  const workspace = response.workspace && typeof response.workspace === 'object' && !Array.isArray(response.workspace)
    ? response.workspace as Record<string, unknown> : null;
  if (response.ok !== true || response.organizationId !== requested.organizationId
    || !workspace || typeof workspace.id !== 'string' || !UUID_PATTERN.test(workspace.id)
    || workspace.status !== 'active') {
    throw new Error('fabric_workspace_registration_scope_mismatch');
  }
  if (workspace.id === requested.workspaceId) return requested;
  // The authenticated server upsert preserves the original ID for this device's
  // route. Local records are hints only; signed policy verification still follows.
  const candidates = records.filter(record => record.workspaceId === workspace.id);
  if (candidates.length > 1) throw new Error('fabric_workspace_registration_ambiguous');
  const canonical = candidates[0];
  if (canonical) {
    if (canonical.organizationId !== requested.organizationId || canonical.path !== requested.path
      || canonical.routeHash !== requested.routeHash || canonical.status !== 'active'
      || canonical.repositoryRemoteHash !== requested.repositoryRemoteHash) {
      throw new Error('fabric_workspace_registration_scope_mismatch');
    }
    return canonical;
  }
  // A restored credential store may lack the old registry row. Do not carry
  // workspace-specific endpoint/package state into the server-returned identity.
  return { ...requested, workspaceId: workspace.id, repositoryAgentId: null,
    repositoryBindingId: null, endpointId: null, repositoryPackage: undefined,
    repositoryRole: null, repositoryAgentKey: null, controlBranch: null };
}

async function registerWorkspaceBeforeRepositoryBind(
  fabric: AgentFabricClient,
  item: WorkspaceRecord,
  policyRevision: string,
  providerIds: ProviderId[] | null = null,
) {
  // Repository connect is fenced by a server-side workspace, provider capability,
  // and signed device-session record. Register those facts before requesting the
  // permanent repository binding and control branch.
  const selection = providerIds ?? await connectedProviderScope(item.workspaceId);
  const providers = await providerCapabilitiesForWorkspacePolicy(selection, item.workspaceId);
  const synchronized = await syncWorkspacePolicy(fabric, item, policyRevision, true, providerIds, providers);
  const canonical = reconcileWorkspaceRegistration(await registry(), item, synchronized);
  const providerUnavailable = () => new Error(`repository_connect_provider_unavailable: `
    + `${providers.map(provider => provider.provider).join(', ') || 'no provider'} cannot take tasks on this device; `
    + 'its executable was not found on PATH or failed the PATH protection check. The workspace is registered and no '
    + 'repository was connected. After the provider is reachable, a portal setup resumes with `dharma bootstrap '
    + `--resume --complete --portal-url ${fabric.config.hqUrl} --organization-id ${canonical.organizationId} `
    + `--workspace . --policy-revision ${policyRevision}\`; any other connect reruns its own command.`);
  // HQ binds the repository endpoint to every task-capable provider registered on the workspace and keeps an
  // endpoint already bound to the repository agent. Only when this run probed and registered every provider, none
  // can take tasks, and the workspace is not bound yet does the connect certainly fail after the binding and branch
  // exist, so stop before it; the workspace stays registered for a resume. In every other case HQ decides, and
  // answers repository_connect_endpoint_required when nothing binds, which gets the same message.
  if (selection === null && !canonical.repositoryBindingId && !canonical.endpointId
    && !providers.some(provider => provider.taskExecution !== 'unavailable')) {
    throw providerUnavailable();
  }
  try {
    const registered = await bindRepositoryAgent(fabric, canonical);
    return { registered, synchronized };
  } catch (error) {
    if ((error as { serverCode?: unknown } | null)?.serverCode === 'repository_connect_endpoint_required') {
      throw providerUnavailable();
    }
    throw error;
  }
}

async function joinExistingRepository(flags: Map<string, string | boolean>, bindingId: string,
  sourceFingerprint: string): Promise<Output> {
  const config = await readDeviceConfig();
  if (!config || config.organizationId !== required(flags, 'organization-id')) {
    throw new Error('repository_join_enrollment_required');
  }
  const workspace = resolve(dharmaHome(), 'joined-repositories', bindingId);
  await mkdir(workspace, { recursive: true, mode: 0o700 });
  if (await realpath(workspace) !== workspace) throw new Error('repository_join_workspace_symlink_denied');
  const markerPath = resolve(workspace, '.dharma', 'join-identity.json');
  const expectedMarker = { organizationId: config.organizationId, bindingId, sourceFingerprint };
  const existingMarker = await readFile(markerPath, 'utf8').then(value => JSON.parse(value) as Record<string, unknown>)
    .catch(error => { if (error?.code === 'ENOENT') return null; throw error; });
  if (existingMarker && canonicalize(existingMarker) !== canonicalize(expectedMarker)) {
    throw new Error('repository_join_workspace_identity_conflict');
  }
  if (!existingMarker) {
    const entries = await readdir(workspace);
    if (entries.length) throw new Error('repository_join_workspace_not_empty');
    await mkdir(resolve(workspace, '.dharma'), { recursive: true, mode: 0o700 });
    await writeJsonAtomic(markerPath, expectedMarker);
  }
  if (!await gitValue(workspace, ['rev-parse', '--verify', 'HEAD'])) {
    const template = resolve(workspace, '.dharma', 'empty-git-template');
    await mkdir(template, { recursive: true, mode: 0o700 });
    await execFileAsync('git', ['-c', `init.templateDir=${template}`, 'init', '--initial-branch=main', workspace], { windowsHide: true });
    await execFileAsync('git', ['-C', workspace, '-c', 'user.name=Dharma Agent Fabric',
      '-c', 'user.email=agent-fabric@localhost', '-c', 'commit.gpgsign=false', '-c', `core.hooksPath=${template}`,
      'commit', '--allow-empty', '-m', 'Initialize isolated knowledge workspace'], { windowsHide: true });
  }
  const workspaceId = workspaceIdForDevice({ organizationId: config.organizationId,
    deviceId: config.deviceId, path: workspace });
  let item = selectDeviceWorkspace(await registry(), { organizationId: config.organizationId,
    deviceId: config.deviceId, path: workspace, repositoryRemoteHash: sourceFingerprint });
  if (item && item.accessMode !== 'knowledge_only') throw new Error('repository_join_workspace_mode_conflict');
  if (!item) {
    item = {
      workspaceId, organizationId: config.organizationId, name: `joined-${bindingId.slice(0, 8)}`,
      path: workspace, routeHash: `sha256:${createHash('sha256').update(workspace).digest('hex')}`,
      repositoryRemoteHash: sourceFingerprint, repositoryIdentityVersion: 'normalized-v1',
      repositoryAgentId: null, repositoryBindingId: null, repositoryAgentKey: null,
      controlBranch: null, defaultBranch: null, status: 'active', accessMode: 'knowledge_only',
    };
    await saveWorkspaceRecord(item);
  }
  const provider = String(flags.get('provider') || 'codex');
  if (!isLocalProviderId(provider)) throw new Error('repository_join_provider_invalid');
  const fabric = await client();
  const synchronized = await syncWorkspacePolicy(fabric, item, required(flags, 'policy-revision'), true, [provider]);
  item = reconcileWorkspaceRegistration(await registry(), item, synchronized);
  item = await bindRepositoryAgent(fabric, item, bindingId);
  if (item.repositoryPackage?.state !== 'published' || !item.repositoryAgentId || !item.endpointId) {
    return { ok: false, stage: 'shared_repository_pending', code: 'repository_join_package_unavailable',
      workspaceId: item.workspaceId, sharedRepositoryReady: false };
  }
  const roleInput = {
    roleName: String(flags.get('role-name') || 'Knowledge collaborator'),
    questionCategories: (typeof flags.get('question-categories') === 'string'
      ? String(flags.get('question-categories')).split(',').map(value => value.trim()).filter(Boolean)
      : ['repository-knowledge', 'lexicon', 'skills']).sort(),
    description: String(flags.get('role-description') || 'Uses the signed repository package and answers bounded knowledge questions.'),
  };
  const profileHash = sha256(canonicalize(roleInput));
  const role = item.repositoryRole?.profileHash === profileHash
    ? { stage: 'repository_role_observed', reused: true }
    : await registerRepositoryRoleMetadata(fabric, repositoryRoleScope(item), {
      expectedRevision: item.repositoryRole?.revision || 0, ...roleInput,
    });
  if (item.repositoryRole?.profileHash !== profileHash) {
    const revision = Number(((role as Record<string, unknown>).role as Record<string, unknown> | undefined)?.revision);
    if (!Number.isSafeInteger(revision) || revision < 1) throw new Error('repository_join_role_registration_failed');
    item = { ...item, repositoryRole: { revision, profileHash } };
    await saveWorkspaceRecord(item);
  }
  const providers = await receiptAwareProviderCapabilities(
    await Promise.all(selectedProviderAdapters([provider]).map(adapter => adapter.capability())));
  if (!item.repositoryAgentId || !item.repositoryAgentKey || !item.controlBranch) {
    throw new Error('repository_join_binding_incomplete');
  }
  await installRepositoryJoinConnection({ workspace, workspaceId: item.workspaceId,
    organizationId: config.organizationId, bindingId, sourceFingerprint,
    repositoryAgentId: item.repositoryAgentId, repositoryAgentKey: item.repositoryAgentKey,
    controlBranch: item.controlBranch, hqUrl: config.hqUrl,
    policyRevision: required(flags, 'policy-revision'),
    onboardingMarkdown: (await loadAgentFabricOnboardingContract()).markdown });
  const nativeSkills = await installAvailableNativeAgentFabricBootstraps({ providers,
    workspace, workspaceId: item.workspaceId, organizationId: config.organizationId, hqUrl: config.hqUrl });
  const relay = flags.has('no-relay-daemon') ? { started: false, state: 'not_started' }
    : await startRelayDaemon(resolve(workspace, '.dharma', 'approved-policy.json'));
  // As onboard's, join readiness counts only a release installed for the provider it set up.
  const sharedRepositoryReady = await setupProviderSharedReady(item, provider);
  return { ok: true, stage: sharedRepositoryReady ? 'ready' : 'shared_repository_pending',
    localStage: 'ready', sharedRepositoryReady, organizationId: config.organizationId,
    workspaceId: item.workspaceId, deviceId: config.deviceId, accessMode: 'knowledge_only',
    repositoryAgent: { id: item.repositoryAgentId, key: item.repositoryAgentKey,
      bindingId: item.repositoryBindingId, controlBranch: item.controlBranch },
    repositoryPackage: item.repositoryPackage, repositoryRole: role, providers,
    firstLearningEvidence: { state: 'shared_package_inherited', discovered: 0,
      disclosureReady: false, note: 'No local source or trajectory history was read.' },
    nativeSkills: nativeSkills.installed, nativeSkillFailures: nativeSkills.failures,
    workspaceSync: synchronized, relay };
}

/** Process-backed host for `sessions attach|list` and `msg`: the device and signed client are read
 * only after a command has checked its options and consent. */
function sessionMessagingHost(): SessionMessagingHost {
  return { home: dharmaHome(), cwd: process.cwd(), env: process.env, now: () => new Date(),
    device: async () => {
      const config = await readDeviceConfig();
      if (!config) throw new Error('session_messaging_device_not_enrolled');
      const identity = await enrolledDeviceIdentity(config);
      return { organizationId: config.organizationId, deviceId: config.deviceId,
        privateKey: createPrivateKey({ key: identity.privateJwk, format: 'jwk' }) };
    },
    transport: () => client(), stdin: () => readSessionMessageStdin(process.stdin) };
}

async function readDeviceConfig(): Promise<DeviceConfig | null> {
  const scope = currentBootstrapHostScope();
  return scope ? scope.step(() => readExistingDeviceConfig(configPath())) : readExistingDeviceConfig(configPath());
}

/** The server signing trust (pin and keyset) for verifying the workspace policy authorization and
 * signed tasks. device.json alone is not trusted for it: anything that runs as the relay user can
 * rewrite that file. The value comes from the secure-store enrollment anchor, which refuses a config
 * whose pin or keyset differs from it ("does not match the secure enrollment anchor") and a device
 * that has no anchor ("not anchored in secure storage"); both name `dharma login` as the remedy.
 * Read-only: it takes no enrollment lock and migrates nothing. Only on a mismatch does it run the verified
 * enrollment recovery, which takes the enrollment lock under signing control (reentrant within a hold). */
async function anchoredServerSigningTrust(config: DeviceConfig) {
  const hostScope = currentBootstrapHostScope();
  let enrollment: Awaited<ReturnType<typeof loadDeviceEnrollmentAnchor>>;
  try { enrollment = await loadDeviceEnrollmentAnchor({ config, hostScope, readOnly: true }); }
  catch (error) {
    if ((error as Error | undefined)?.message
      !== 'Device configuration does not match the secure enrollment anchor. Run dharma login again.') throw error;
    // An interrupted keyset install leaves the anchor, its write-ahead record, one keyset ahead of device.json.
    // This check runs before session open, which completes that install, so complete it here the same way.
    // The recovery verifies the keyset and refuses a pin that differs from the anchor.
    const recovered = await recoverDeviceEnrollmentConsistency({ configPath: configPath(), hostScope });
    if (recovered.serverPublicKeyEd25519 !== config.serverPublicKeyEd25519) throw error;
    enrollment = await loadDeviceEnrollmentAnchor({ config: recovered, hostScope, readOnly: true });
  }
  return { serverPublicKeyEd25519: enrollment.serverPublicKeyEd25519, serverSigningKeyset: enrollment.serverSigningKeyset };
}

async function enrolledDeviceIdentity(config: DeviceConfig, store?: SecureSecretStore) {
  const hostScope = currentBootstrapHostScope();
  return loadDeviceIdentity({config, store, hostScope});
}

async function activeSkillAuthorization(
  provider: ProviderId,
  workspaceId: string,
  organizationAgentId: string,
  config: DeviceConfig,
  nativeRoot?: string,
) {
  const root = nativeRoot ?? await nativeSkillDirectoryForWorkspace({ provider, workspaceId });
  const pointer = resolve(root, '.dharma-managed', 'workspaces', workspaceId, 'ACTIVE_BUNDLE');
  if (!await pathExistsOrThrow(pointer)) return null;
  if (!organizationAgentId) throw new Error('Workspace is not bound to a repository agent. Run dharma workspace sync.');
  const [identity, enrollment, active] = await Promise.all([
    enrolledDeviceIdentity(config),
    loadDeviceEnrollmentAnchor({ config, hostScope: currentBootstrapHostScope() }),
    loadActiveSkillAuthorizationAnchor({ config, workspaceId, organizationAgentId, provider, hostScope: currentBootstrapHostScope() }),
  ]);
  if (!active) throw new Error('Active skill state is not anchored in secure storage. Run dharma skill sync again.');
  if (identity.publicKeyEd25519 !== enrollment.devicePublicKeyEd25519) {
    throw new Error('Active skill device identity does not match secure enrollment state.');
  }
  const authorizationInput = (expectedReceiptHash: string) => ({
    hostScope: currentBootstrapHostScope(),
    nativeSkillDirectory: root,
    workspaceId,
    provider,
    organizationId: config.organizationId,
    organizationAgentId,
    deviceId: config.deviceId,
    serverPublicKey: createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: enrollment.serverPublicKeyEd25519 },
      format: 'jwk',
    }),
    devicePublicKey: createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: identity.publicKeyEd25519 },
      format: 'jwk',
    }),
    expectedReceiptHash,
  });
  try {
    return await getActiveSkillBundleAuthorization(authorizationInput(active.receiptHash));
  } catch (error) {
    if (!(error instanceof Error)
      || error.message !== 'Active bundle receipt is not the current protected authorization.') throw error;
    const refreshed = await loadActiveSkillAuthorizationAnchor({
      config, workspaceId, organizationAgentId, provider, fresh: true,
      hostScope: currentBootstrapHostScope(),
    });
    if (!refreshed) throw error;
    return getActiveSkillBundleAuthorization(authorizationInput(refreshed.receiptHash));
  }
}

async function expiredSkillAuthorizationForReplacement(
  provider: ProviderId,
  workspaceId: string,
  organizationAgentId: string,
  config: DeviceConfig,
  nativeRoot?: string,
) {
  const root = nativeRoot ?? await nativeSkillDirectoryForWorkspace({ provider, workspaceId });
  if (!organizationAgentId) throw new Error('Workspace is not bound to a repository agent. Run dharma workspace sync.');
  const [identity, enrollment, active] = await Promise.all([
    enrolledDeviceIdentity(config),
    loadDeviceEnrollmentAnchor({ config, hostScope: currentBootstrapHostScope() }),
    loadActiveSkillAuthorizationAnchor({ config, workspaceId, organizationAgentId, provider, hostScope: currentBootstrapHostScope() }),
  ]);
  if (!active) throw new Error('Active skill state is not anchored in secure storage. Run dharma skill sync again.');
  if (identity.publicKeyEd25519 !== enrollment.devicePublicKeyEd25519) {
    throw new Error('Active skill device identity does not match secure enrollment state.');
  }
  const authorizationInput = (expectedReceiptHash: string) => ({
    hostScope: currentBootstrapHostScope(),
    nativeSkillDirectory: root,
    workspaceId,
    provider,
    organizationId: config.organizationId,
    organizationAgentId,
    deviceId: config.deviceId,
    serverPublicKey: createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: enrollment.serverPublicKeyEd25519 },
      format: 'jwk',
    }),
    devicePublicKey: createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: identity.publicKeyEd25519 },
      format: 'jwk',
    }),
    expectedReceiptHash,
  });
  try {
    return await getExpiredSkillBundleAuthorizationForReplacement(authorizationInput(active.receiptHash));
  } catch (error) {
    if (!(error instanceof Error)
      || error.message !== 'Active bundle receipt is not the current protected authorization.') throw error;
    const refreshed = await loadActiveSkillAuthorizationAnchor({
      config, workspaceId, organizationAgentId, provider, fresh: true,
      hostScope: currentBootstrapHostScope(),
    });
    if (!refreshed) throw error;
    return getExpiredSkillBundleAuthorizationForReplacement(authorizationInput(refreshed.receiptHash));
  }
}

// Null when the file needs one fresh server authorization before the relay runs: the
// replay state is ahead of it (the anti-rollback refusal), or its signed authorization
// expired and is otherwise still the verified, last accepted one. Every other
// verification failure still throws.
async function loadVerifiedWorkspacePolicyUnlessReplayAhead(path: string, workspaceId: string) {
  try { return await loadVerifiedWorkspacePolicy(path, workspaceId); }
  catch (error) {
    if ((error as Error | undefined)?.message
      === 'Server workspace policy authorization is older than the last accepted authorization.') return null;
    if (await expiredWorkspacePolicyAuthorization(path, workspaceId)) return null;
    throw error;
  }
}

// The file's server authorization when its only fault is that it has expired: verified
// as at its last valid instant against the enrolled server key, organization and
// workspace, with the file's evidence matching the signed grant and the replay state
// naming this exact authorization. Null for anything else.
async function expiredWorkspacePolicyAuthorization(path: string, workspaceId: string) {
  try {
    const policy = await loadOrganizationPolicy(path);
    const authorization = policy.serverAuthorization;
    const expiresAt = Date.parse(String(authorization?.expiresAt ?? ''));
    const config = await readDeviceConfig();
    if (!authorization || !config || !Number.isFinite(expiresAt) || expiresAt > Date.now()
      || policy.organizationId !== config.organizationId) return null;
    verifyServerAuthorizedPolicy({ policy, publicKeyEd25519: config.serverPublicKeyEd25519,
      organizationId: config.organizationId, workspaceId, now: new Date(expiresAt - 1) });
    await assertWorkspaceAuthorizationCurrent(workspaceId, authorization);
    return authorization;
  } catch { return null; }
}

// A renewal is the same authorization for a new period. HQ must sign the same
// organization, workspace, revision and evidence grant (disclosure, limits and excluded
// paths); any other answer is a policy change, which only an explicit
// `dharma workspace sync` applies.
function assertWorkspacePolicyRenewalScope(
  previous: NonNullable<OrganizationPolicy['serverAuthorization']>,
  next: NonNullable<OrganizationPolicy['serverAuthorization']>,
) {
  if (next.organizationId !== previous.organizationId || next.workspaceId !== previous.workspaceId
    || canonicalize(next.policy) !== canonicalize(previous.policy)) {
    throw new Error('workspace_policy_authorization_renewal_scope_changed');
  }
}

// The relay's one fresh server authorization before it runs. The device signs one
// registration for the revision the file holds, under the same refresh lock and
// anti-rollback checks as any sync, and the file is verified again afterwards. An
// expired authorization is renewed only within its own scope; a renewal that fails
// leaves both files as they were and stops the loop with a stable code, so the
// supervisor retries it with backoff and `dharma status` names it.
async function renewWorkspacePolicyAuthorizationForRelay(policyPath: string, workspaceId: string, fabric: AgentFabricClient) {
  const expired = await expiredWorkspacePolicyAuthorization(policyPath, workspaceId);
  if (!expired) return refreshVerifiedWorkspacePolicyForTransmission(policyPath, workspaceId, fabric);
  try {
    return (await refreshVerifiedWorkspacePolicyWithServerCapabilities(policyPath, workspaceId, fabric, expired)).policy;
  } catch (error) {
    // A typed failure, such as a scope change or a device signing lock failure, keeps its own code and retry.
    if (REPOSITORY_RELAY_FAILURE_CODES.has(String((error as Error | undefined)?.message))) throw error;
    throw new Error('workspace_policy_authorization_renewal_failed', { cause: error });
  }
}

// One minute's policy refresh in a running relay loop. A failed refresh is reported and
// tried again the next minute while the held authorization is still current. Once it is
// not, the loop stops here instead of running on it; the supervisor restarts the loop
// with backoff and the start renews the authorization before any work.
async function refreshRunningRelayWorkspacePolicy(input: { fabric: AgentFabricClient; workspace: WorkspaceRecord;
  policyPath: string; held: OrganizationPolicy }): Promise<{ policy: OrganizationPolicy; fresh: boolean }> {
  try {
    await syncWorkspacePolicy(input.fabric, input.workspace, input.held.revision, true);
    return { policy: await loadVerifiedWorkspacePolicy(input.policyPath, input.workspace.workspaceId), fresh: true };
  } catch (error) {
    process.stderr.write(`${JSON.stringify({ event: 'relay_policy_refresh_failed', workspaceId: input.workspace.workspaceId })}\n`);
    const policy = await withRepositoryRelayStage('policy_verification', () =>
      loadVerifiedWorkspacePolicy(input.policyPath, input.workspace.workspaceId).catch(() => {
        throw new Error('workspace_policy_authorization_renewal_failed', { cause: error });
      }));
    return { policy, fresh: false };
  }
}

async function loadVerifiedWorkspacePolicy(path: string, workspaceId?: string) {
  const policy = await loadOrganizationPolicy(path);
  const authorization = policy.serverAuthorization;
  // The signed grant decides too: a file relabelled no-content still holds a content grant to the expiry check.
  const content = policy.evidence.automaticDisclosure?.mode === 'customer_authorized_content'
    || authorization?.policy?.evidence?.automaticDisclosure?.mode === 'customer_authorized_content';
  const authorizedWorkspaceId = workspaceId || authorization?.workspaceId;
  if (!content && !authorization) {
    // Local operator configuration with no server-derived field: the workspace was never registered or
    // the server returned no authorization. A workspace that accepted one keeps a replay record, so a
    // file whose authorization was removed fails closed instead of loading as local configuration.
    if (authorizedWorkspaceId && await pathExistsOrThrow(workspaceAuthorizationStatePath(authorizedWorkspaceId))) {
      throw new Error('Workspace policy lost its server authorization. Run dharma workspace sync again.');
    }
    return policy;
  }
  const config = await readDeviceConfig();
  const registered = authorizedWorkspaceId
    ? (await registry()).some((item) => item.workspaceId === authorizedWorkspaceId && item.organizationId === policy.organizationId)
    : false;
  if (!config || policy.organizationId !== config.organizationId || !authorizedWorkspaceId || !registered) {
    throw new Error(content ? 'Content policy does not match an enrolled organization and workspace.'
      : 'Workspace policy does not match an enrolled organization and workspace.');
  }
  const base: OrganizationPolicy = { ...structuredClone(policy),
    evidence: { ...structuredClone(policy.evidence), automaticDisclosure: { mode: 'local_analysis' } }, serverAuthorization: undefined };
  let verified: OrganizationPolicy;
  if (content) {
    verified = applyServerEvidencePolicy(base, authorization, config.serverPublicKeyEd25519, config.organizationId, authorizedWorkspaceId);
    await assertWorkspaceAuthorizationCurrent(authorizedWorkspaceId, verified.serverAuthorization!);
  } else {
    // A no-content authorization is verified too, and its signed fields replace the file's. One that has
    // expired still loads, as before, so local commands keep working offline: it grants no disclosure,
    // and a content grant always needs a current authorization.
    const expiresAt = Date.parse(String(authorization!.expiresAt));
    const at = Number.isFinite(expiresAt) && expiresAt <= Date.now() ? new Date(expiresAt - 1) : new Date();
    verified = applyServerEvidencePolicy(base, authorization, config.serverPublicKeyEd25519, config.organizationId,
      authorizedWorkspaceId, at);
  }
  // The pin used above is device.json's; nothing verified is returned unless the secure-store anchor holds it.
  await anchoredServerSigningTrust(config);
  return verified;
}

export async function installRepositoryAgentFabricSkill(input: RepositoryInstallerInput) {
  const scope = currentBootstrapHostScope();
  input = captureRepositoryInstallerInput(input);
  const prepared = await prepareRepositoryInstallerWorkspace(input.workspace, input.workspaceId);
  input = {...input, workspace: prepared.workspace};
  const ownership = prepared.ownership;
  const contract = scope ? await scope.step(() => loadAgentFabricOnboardingContract()) : await loadAgentFabricOnboardingContract();
  const skill = `---
name: dharma-agent-fabric
description: Connect this repository to Dharma Agent Fabric for shared knowledge, signed skills, and team coordination.
---

${contract.markdown}
`;
  const reference = `# Organization connection

- HQ API: ${input.hqUrl}
- Organization: ${input.organizationId}
- Workspace: ${input.workspaceId}
- Repository agent: ${input.repositoryAgentKey || 'pending'}
- Permanent control branch: ${input.controlBranch || 'pending'}
- Policy revision: ${input.policyRevision}
- OpenAPI: ${input.hqUrl}/api/v1/agent-fabric/openapi.json
- Organization instructions: ${input.hqUrl}/api/v1/orgs/${input.organizationId}/agent-fabric/instructions

The CLI enrolls this device through browser-confirmed Clerk organization consent. Local provider credentials remain on this device. Managed and cloud BYOK execution are brokered by Dharma HQ and expose neither private runtime URLs nor cloud credentials.
`;
  const connection = {
    schema: 'dharma.repository-connection/v2',
    hqUrl: input.hqUrl,
    organizationId: input.organizationId,
    workspaceId: input.workspaceId,
    repositoryAgentId: input.repositoryAgentId || null,
    repositoryAgentKey: input.repositoryAgentKey || null,
    controlBranch: input.controlBranch || null,
    policyRevision: input.policyRevision,
    openapiUrl: `${input.hqUrl}/api/v1/agent-fabric/openapi.json`,
    instructionsUrl: `${input.hqUrl}/api/v1/orgs/${input.organizationId}/agent-fabric/instructions`,
  };
  const repositoryAgent = {
    schema: 'dharma.repository-agent/v1',
    organizationId: input.organizationId,
    organizationAgentId: input.repositoryAgentId || null,
    agentKey: input.repositoryAgentKey || null,
    controlBranch: input.controlBranch || null,
    workspaceId: input.workspaceId,
  };
  if (ownership !== 'signed') {
    await writeRepositoryInstallerFile(input.workspace, '.agents/skills/dharma-agent-fabric/SKILL.md', skill);
    await writeRepositoryInstallerFile(input.workspace, '.agents/skills/dharma-agent-fabric/references/organization.md', reference);
    await writeRepositoryInstallerFile(input.workspace, '.agents/skills/dharma-agent-fabric/.dharma-agent-fabric.json',
      `${JSON.stringify({ managedBy: 'dharma-agent-fabric', workspaceId: input.workspaceId }, null, 2)}\n`);
  }
  const knowledge = input.repositoryAgentId
    ? ownership === 'signed'
      ? await readRepositoryKnowledgeSource({ workspace: input.workspace,
        organizationId: input.organizationId, repositoryAgentId: input.repositoryAgentId,
        repositoryBindingId: input.repositoryBindingId, workspaceId: input.workspaceId }).then((source) => {
          if (!source || source.kind !== 'delivered_v2_requires_verified_release') {
            throw new Error('Signed repository skill is missing its retained knowledge release.');
          }
          return { catalog: source.catalog, relativePath: '.agents/skills/dharma-agent-fabric/knowledge/CATALOG.json',
            disposition: 'signed_release_reused' as const };
        })
      : await initializeRepositoryKnowledge({ workspace: input.workspace,
        organizationId: input.organizationId, repositoryAgentId: input.repositoryAgentId })
    : null;
  const repositoryPackage = await writeRepositoryPackageSnapshot({
    workspace: input.workspace, snapshot: await inventoryRepositoryPackage(input),
  });
  await writeRepositoryInstallerFile(input.workspace, '.dharma/agent-fabric.json', `${JSON.stringify(connection, null, 2)}\n`);
  await writeRepositoryInstallerFile(input.workspace, '.dharma/repository-agent.json', `${JSON.stringify(repositoryAgent, null, 2)}\n`);
  await scope?.assert();
  return {
    skillPath: '.agents/skills/dharma-agent-fabric/SKILL.md',
    connectionPath: '.dharma/agent-fabric.json',
    repositoryAgentPath: '.dharma/repository-agent.json',
    repositoryPackage,
    knowledge,
  };
}

async function repositoryInstallerRecoveryCommand(flags: Map<string, string | boolean>) {
  if (flags.has('apply') === flags.has('dry-run')) throw new Error('Choose exactly one of --apply or --dry-run.');
  const fromWorkspaceId = required(flags, 'from-workspace-id');
  const workspaceId = required(flags, 'workspace-id');
  const workspace = await realpath(String(flags.get('workspace') || '.'));
  const organizationId = required(flags, 'organization-id');
  const config = await readDeviceConfig();
  if (!config || config.organizationId !== organizationId) throw new Error('Recovery requires current organization enrollment.');
  await loadDeviceEnrollmentAnchor({ config, hostScope: currentBootstrapHostScope() });
  const identity = await preflightBootstrapWorkspaceIdentity(workspace);
  const registered = selectLegacyInstallerRecoveryWorkspace(await registry(), { organizationId, deviceId: config.deviceId,
    path: workspace, repositoryRemoteHash: identity.fingerprint, workspaceId });
  const repositoryAgentKey = `repo:${identity.fingerprint.slice('sha256:'.length, 'sha256:'.length + 24)}`;
  if (!registered?.repositoryBindingId || !registered.repositoryAgentId
    || registered.repositoryAgentKey !== repositoryAgentKey) {
    throw new Error('Recovery requires the enrolled device canonical repository binding.');
  }
  const policy = await loadVerifiedWorkspacePolicy(resolve(workspace, '.dharma', 'approved-policy.json'), registered.workspaceId);
  if (policy.organizationId !== organizationId || policy.serverAuthorization?.workspaceId !== registered.workspaceId) {
    throw new Error('Recovery requires a current signed workspace policy.');
  }
  await assertWorkspaceAuthorizationCurrent(registered.workspaceId, policy.serverAuthorization);
  const scope = { organizationId, workspaceId: registered.workspaceId,
    repositoryBindingId: registered.repositoryBindingId, repositoryAgentId: registered.repositoryAgentId };
  validateRepositorySourceAuthorization(await fetchRepositorySourceAuthorization(await client(), scope), scope, new Date());
  const recovery = await recoverLegacyRepositoryInstaller({ workspace, fromWorkspaceId,
    workspaceId: registered.workspaceId, repositoryAgentKey, apply: flags.has('apply') });
  return { ok: true, dryRun: !recovery.applied, serverMutation: false, recovery,
    nextAction: 'Resume pinned onboarding; recovery is not signed skill installation or activation.' };
}

export async function repositoryRestoreCommand(flags: Map<string, string | boolean>) {
  flags = new Map(flags);
  const allowed = new Set(['workspace-id', 'dry-run', 'apply', 'plan-hash', 'fence-upload', 'json']);
  if ([...flags].some(([key, value]) => !allowed.has(key)
    || (['workspace-id', 'plan-hash'].includes(key) ? typeof value !== 'string' || !value : value !== true))
    || flags.has('apply') === flags.has('dry-run') || flags.has('apply') !== flags.has('plan-hash')
    || flags.has('fence-upload') && !flags.has('apply')) {
    throw new Error('repository_source_restoration_option_invalid');
  }
  const workspaceId = required(flags, 'workspace-id'), apply = flags.has('apply');
  const config = await readDeviceConfig();
  const workspace = (await registry()).find(row => row.workspaceId === workspaceId && row.organizationId === config?.organizationId);
  if (!config || !workspace?.repositoryBindingId || !workspace.repositoryAgentId
    || workspace.accessMode === 'knowledge_only' || !apply && workspace.repositoryPackage?.pendingLocalOperationId) {
    throw new Error('repository_source_restoration_workspace_not_authorized');
  }
  // A bound workspace that never published (for example a newly joined device)
  // has no package receipt. It may only re-initialize, after the server confirms
  // every published generation was rolled back; it can never restore signed knowledge.
  const unpublished = !workspace.repositoryPackage || workspace.repositoryPackage.generation < 1;
  const localPackage: NonNullable<WorkspaceRecord['repositoryPackage']> = workspace.repositoryPackage ?? { state: 'absent',
    candidateId: null, operationId: null, snapshotHash: null, sourceManifestHash: null, releaseId: null, generation: 0,
    consolidationMode: null };
  // An explicit recovery must not race the relay's candidate outbox or silently
  // undo containment. The operator uses the normal owned relay stop/start flow.
  if (apply && (await relaySupervisorProcessState() !== 'stopped' || await relayProcessState() !== 'stopped')) {
    throw new Error('repository_source_restoration_requires_stopped_relay');
  }
  const policy = await loadVerifiedWorkspacePolicy(resolve(workspace.path, '.dharma', 'approved-policy.json'), workspaceId);
  if (!policy.serverAuthorization) throw new Error('repository_source_restoration_workspace_not_authorized');
  await assertWorkspaceAuthorizationCurrent(workspaceId, policy.serverAuthorization);
  const enrollment = await loadDeviceEnrollmentAnchor({ config, hostScope: currentBootstrapHostScope(), readOnly: !apply });
  const fabric = await AgentFabricClient.open({ configPath: configPath(), statePath: protocolStatePath(),
    hostScope: currentBootstrapHostScope(), readOnly: !apply });
  await fabric.openSession(VERSION);
  const scope = { organizationId: workspace.organizationId, workspaceId,
    repositoryBindingId: workspace.repositoryBindingId, repositoryAgentId: workspace.repositoryAgentId };
  if (apply) {
    const authorization = validateRepositorySourceAuthorization(await fetchRepositorySourceAuthorization(fabric, scope), scope, new Date());
    if (!authorization.policy.automaticValidatedPublication) throw new Error('repository_source_restoration_publication_denied');
    if (flags.has('fence-upload')) {
      if (localPackage.pendingLocalOperationId) throw new Error('repository_source_restoration_workspace_not_authorized');
      let fenced: Awaited<ReturnType<typeof fenceRepositoryRestorationUpload>> | undefined;
      const assertFenceAuthority = async () => {
        const current = validateRepositorySourceAuthorization(await fetchRepositorySourceAuthorization(fabric, scope), scope, new Date());
        if (canonicalize(current) !== canonicalize(authorization)) throw new Error('repository_source_restoration_policy_changed');
        await assertWorkspaceAuthorizationCurrent(workspaceId, policy.serverAuthorization!);
        if (await relaySupervisorProcessState() !== 'stopped' || await relayProcessState() !== 'stopped') {
          throw new Error('repository_source_restoration_requires_stopped_relay');
        }
      };
      await saveWorkspaceRecord(workspace, { expected: workspace, beforeSave: async () => {
        await assertFenceAuthority();
        fenced = await fenceRepositoryRestorationUpload({ transport: fabric, scope,
          outboxRoot: resolve(dharmaHome(), 'relay', 'repository-candidates'), planHash: required(flags, 'plan-hash'),
          policyGenerationId: authorization.generationId,
          expectedPreviousOperationId: localPackage.operationId ?? null });
        // Persist acknowledged containment even if source authority rolls over
        // during the request. This receipt cannot authorize another upload.
        if (await relaySupervisorProcessState() !== 'stopped' || await relayProcessState() !== 'stopped') {
          throw new Error('repository_source_restoration_requires_stopped_relay');
        }
        if (fenced.fence) await checkpointRepositoryRestorationFence({ scope, fenced,
          outboxRoot: resolve(dharmaHome(), 'relay', 'repository-candidates') });
        await assertFenceAuthority();
      } });
      if (!fenced) throw new Error('repository_source_restoration_fence_unavailable');
      return { ok: true, stage: fenced.fence ? 'repository_restoration_upload_fenced' : 'repository_restoration_admission_found',
        fence: fenced.fence, candidate: fenced.candidate, localMutation: true, serverSourceMutation: false,
        serverOperationFenced: Boolean(fenced.fence), activated: false,
        nextAction: fenced.fence ? 'Obtain a fresh restoration dry-run plan before applying; retain the terminal fence archive.'
          : 'Retry the original plan without --fence-upload to reconcile the admitted candidate; no operation was cancelled.' };
    }
    const recovered = await recoverRepositoryRestorationCandidate({ transport: fabric, scope,
      outboxRoot: resolve(dharmaHome(), 'relay', 'repository-candidates'), planHash: required(flags, 'plan-hash') });
    if (recovered) {
      const currentOperationId = localPackage.operationId ?? null;
      if (currentOperationId !== recovered.previousOperationId && currentOperationId !== recovered.candidate.operationId) {
        throw new Error('repository_source_restoration_checkpoint_registry_changed');
      }
      if (localPackage.pendingLocalOperationId
        && localPackage.pendingLocalOperationId !== recovered.candidate.operationId) {
        throw new Error('repository_source_restoration_checkpoint_registry_changed');
      }
      if (recovered.candidate.state === 'published' && recovered.candidate.releaseId === recovered.priorReleaseId) {
        throw new Error('repository_source_restoration_archived_release_reused');
      }
      let admissionAuthorization: RepositorySourceAuthorization | undefined;
      for (const hash of new Set([recovered.candidate.snapshotHash, recovered.localSnapshotHash,
        ...(recovered.baselineSnapshotHash ? [recovered.baselineSnapshotHash] : [])])) {
        const snapshot = await readRepositoryPackageSnapshot(workspace.path, hash);
        if (!snapshot || snapshot.manifest.organizationId !== scope.organizationId || snapshot.manifest.workspaceId !== workspaceId
          || snapshot.manifest.knowledge?.repositoryAgentId !== scope.repositoryAgentId
          || hash === recovered.candidate.snapshotHash && sha256(canonicalize(snapshot.manifest)) !== recovered.sourceManifestHash) {
          throw new Error('repository_source_restoration_checkpoint_snapshot_invalid');
        }
        // Historical policy may predate admission, but every retained snapshot
        // must belong to this exact repository binding, including the baseline.
        const historical = validateRepositorySourceAuthorization(snapshot.manifest.sourceAuthorization, scope);
        if (hash === recovered.localSnapshotHash || hash === recovered.candidate.snapshotHash) {
          if (admissionAuthorization && canonicalize(historical) !== canonicalize(admissionAuthorization)) {
            throw new Error('repository_source_restoration_checkpoint_snapshot_invalid');
          }
          admissionAuthorization = historical;
        }
      }
      if (!admissionAuthorization) throw new Error('repository_source_restoration_checkpoint_snapshot_invalid');
      const currentAuthorization = validateRepositorySourceAuthorization(await fetchRepositorySourceAuthorization(fabric, scope), scope, new Date());
      if (canonicalize(currentAuthorization) !== canonicalize(authorization)) throw new Error('repository_source_restoration_policy_changed');
      if (await relaySupervisorProcessState() !== 'stopped' || await relayProcessState() !== 'stopped') {
        throw new Error('repository_source_restoration_requires_stopped_relay');
      }
      await assertWorkspaceAuthorizationCurrent(workspaceId, policy.serverAuthorization);
      const candidate = recovered.candidate;
      const pending = candidate.state === 'accepted' || candidate.state === 'processing';
      await saveWorkspaceRecord({ ...workspace, repositoryPackage: { ...localPackage,
        ...candidate, sourceManifestHash: recovered.sourceManifestHash, consolidationMode: 'repository_update',
        sourcePolicyGenerationId: admissionAuthorization.generationId,
        localBaselineSnapshotHash: candidate.state === 'blocked' ? recovered.baselineSnapshotHash : recovered.localSnapshotHash,
        publishedLocalSnapshotHash: candidate.state === 'published' ? recovered.localSnapshotHash : recovered.baselineSnapshotHash,
        pendingLocalSnapshotHash: pending ? recovered.localSnapshotHash : null,
        pendingLocalOperationId: pending ? candidate.operationId : null } }, { expected: workspace,
        beforeSave: async () => {
          const lockedAuthorization = validateRepositorySourceAuthorization(await fetchRepositorySourceAuthorization(fabric, scope), scope, new Date());
          if (canonicalize(lockedAuthorization) !== canonicalize(authorization)) throw new Error('repository_source_restoration_policy_changed');
          await assertWorkspaceAuthorizationCurrent(workspaceId, policy.serverAuthorization!);
          if (await relaySupervisorProcessState() !== 'stopped' || await relayProcessState() !== 'stopped') {
            throw new Error('repository_source_restoration_requires_stopped_relay');
          }
          await checkpointRepositoryRestorationCandidate({ scope, recovered,
          outboxRoot: resolve(dharmaHome(), 'relay', 'repository-candidates') }); },
        afterSave: saved => checkpointRepositoryRestorationRegistry({ scope, repositoryPackage: saved.repositoryPackage!,
          outboxRoot: resolve(dharmaHome(), 'relay', 'repository-candidates') }) });
      return { ok: candidate.state !== 'blocked', stage: 'repository_restoration_candidate_recovered',
        planHash: recovered.planHash, candidate, priorReleaseId: recovered.priorReleaseId,
        localMutation: true, serverSourceMutation: false, activated: false,
        nextAction: 'Resume the owned relay; recovery only reconciled the existing candidate receipt.' };
    }
  }
  if (localPackage.pendingLocalOperationId) throw new Error('repository_source_restoration_workspace_not_authorized');
  if (!['published', 'blocked', ...(unpublished ? ['absent'] : [])].includes(localPackage.state)) {
    throw new Error('repository_source_restoration_publication_pending');
  }
  const baseline = repositorySourceComparisonBaseline(localPackage,
    localPackage.publishedLocalSnapshotHash ?? null);
  const restorationAttempt = await readRepositoryRestorationAttempt({ scope,
    outboxRoot: resolve(dharmaHome(), 'relay', 'repository-candidates') });
  const collected = await collectRepositorySourceRestoration({ ...scope, workspace: workspace.path, transport: fabric,
    restorationAttempt,
    serverPublicKey: createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: enrollment.serverPublicKeyEd25519 }, format: 'jwk' }),
    loadPublishedLocalBaseline: () => baseline ? readRepositoryPackageSnapshot(workspace.path, baseline) : Promise.resolve(null),
    loadResolution: () => readActiveRepositorySourceResolution(workspace.path) });
  if (unpublished && !collected.reinitialize) throw new Error('repository_source_restoration_workspace_not_authorized');
  const planHash = sha256(canonicalize({ schema: 'dharma.repository-restoration-plan/v1', ...scope,
    priorReleaseId: collected.priorReleaseId, priorGeneration: collected.priorGeneration,
    headCandidateId: collected.headCandidateId, headSnapshotHash: collected.headSnapshotHash, operationId: collected.operationId,
    expectedLatestSourceFingerprint: collected.expectedLatestSourceFingerprint,
    localSnapshotHash: collected.local.manifest.snapshotHash, snapshotHash: collected.snapshot.manifest.snapshotHash,
    // Only the re-initialization path names itself, so existing restoration plan hashes are unchanged.
    ...(collected.reinitialize ? { reinitialize: true } : {}) }));
  if (!apply) return { ok: true, stage: 'repository_restoration_planned', dryRun: true, planHash,
    reinitialize: collected.reinitialize,
    priorReleaseId: collected.priorReleaseId, priorGeneration: collected.priorGeneration,
    headCandidateId: collected.headCandidateId, operationId: collected.operationId,
    expectedLatestSourceFingerprint: collected.expectedLatestSourceFingerprint,
    snapshotHash: collected.snapshot.manifest.snapshotHash, localMutation: false, serverSourceMutation: false,
    protocolSessionCreated: true, activated: false, published: false };
  if (required(flags, 'plan-hash') !== planHash) throw new Error('repository_source_restoration_plan_changed');
  let candidate: RepositoryCandidateReceipt | undefined;
  await saveWorkspaceRecord(workspace, { expected: workspace, preparePackage: async () => {
    await assertWorkspaceAuthorizationCurrent(workspaceId, policy.serverAuthorization!);
    if (await relaySupervisorProcessState() !== 'stopped' || await relayProcessState() !== 'stopped') {
      throw new Error('repository_source_restoration_requires_stopped_relay');
    }
    await collected.assertCurrent();
    if (await relaySupervisorProcessState() !== 'stopped' || await relayProcessState() !== 'stopped') {
      throw new Error('repository_source_restoration_requires_stopped_relay');
    }
    const finalAuthorization = validateRepositorySourceAuthorization(await fetchRepositorySourceAuthorization(fabric, scope), scope, new Date());
    if (canonicalize(finalAuthorization) !== canonicalize(collected.snapshot.manifest.sourceAuthorization)) {
      throw new Error('repository_source_restoration_policy_changed');
    }
    await assertWorkspaceAuthorizationCurrent(workspaceId, policy.serverAuthorization!);
    const sourcePolicyGenerationId = collected.snapshot.manifest.sourceAuthorization?.generationId;
    if (!sourcePolicyGenerationId) throw new Error('repository_source_restoration_policy_changed');
    if (await relaySupervisorProcessState() !== 'stopped' || await relayProcessState() !== 'stopped') {
      throw new Error('repository_source_restoration_requires_stopped_relay');
    }
    await collected.assertLocalCurrent();
    await collected.assertHeadCurrent();
    const postScanAuthorization = validateRepositorySourceAuthorization(await fetchRepositorySourceAuthorization(fabric, scope), scope, new Date());
    if (canonicalize(postScanAuthorization) !== canonicalize(collected.snapshot.manifest.sourceAuthorization)) {
      throw new Error('repository_source_restoration_policy_changed');
    }
    await assertWorkspaceAuthorizationCurrent(workspaceId, policy.serverAuthorization!);
    if (await relaySupervisorProcessState() !== 'stopped' || await relayProcessState() !== 'stopped') {
      throw new Error('repository_source_restoration_requires_stopped_relay');
    }
    // Network head/authority waits can outlive the preceding local scan.
    await collected.assertLocalCurrent();
    // These are bounded observations, not a filesystem/server transaction.
    // Later edits require a new plan; never replace the immutable plan bytes.
    await collected.assertHeadCurrent();
    const admissionAuthorization = validateRepositorySourceAuthorization(await fetchRepositorySourceAuthorization(fabric, scope), scope, new Date());
    if (canonicalize(admissionAuthorization) !== canonicalize(collected.snapshot.manifest.sourceAuthorization)) {
      throw new Error('repository_source_restoration_policy_changed');
    }
    await assertWorkspaceAuthorizationCurrent(workspaceId, policy.serverAuthorization!);
    if (await relaySupervisorProcessState() !== 'stopped' || await relayProcessState() !== 'stopped') {
      throw new Error('repository_source_restoration_requires_stopped_relay');
    }
    await writeRepositoryPackageSnapshot({ workspace: workspace.path, snapshot: collected.local, candidateOnly: true });
    if (collected.snapshot.manifest.snapshotHash !== collected.local.manifest.snapshotHash) {
      await writeRepositoryPackageSnapshot({ workspace: workspace.path, snapshot: collected.snapshot, candidateOnly: true });
    }
    candidate = await synchronizeRepositoryCandidate({ transport: fabric,
      outboxRoot: resolve(dharmaHome(), 'relay', 'repository-candidates'), scope,
      snapshot: collected.snapshot, initialRepository: false,
      expectedLatestSourceFingerprint: collected.expectedLatestSourceFingerprint,
      restoration: { planHash, localSnapshotHash: collected.local.manifest.snapshotHash,
        baselineSnapshotHash: baseline, previousOperationId: localPackage.operationId ?? null,
        priorReleaseId: collected.priorReleaseId, headCandidateId: collected.headCandidateId,
        ...(restorationAttempt ? { attemptId: restorationAttempt } : {}) } });
    if (await relaySupervisorProcessState() !== 'stopped' || await relayProcessState() !== 'stopped') {
      throw new Error('repository_source_restoration_requires_stopped_relay');
    }
    if (candidate.state === 'published' && candidate.releaseId === collected.priorReleaseId) {
      throw new Error('repository_source_restoration_archived_release_reused');
    }
    const pending = candidate.state === 'accepted' || candidate.state === 'processing';
    return { ...localPackage,
      ...candidate, sourceManifestHash: sha256(canonicalize(collected.snapshot.manifest)), consolidationMode: 'repository_update',
      sourcePolicyGenerationId,
      localBaselineSnapshotHash: candidate.state === 'blocked' ? baseline : collected.local.manifest.snapshotHash,
      publishedLocalSnapshotHash: candidate.state === 'published' ? collected.local.manifest.snapshotHash : baseline,
      pendingLocalSnapshotHash: pending ? collected.local.manifest.snapshotHash : null,
      pendingLocalOperationId: pending ? candidate.operationId : null };
  }, afterSave: saved => checkpointRepositoryRestorationRegistry({ scope, repositoryPackage: saved.repositoryPackage!,
    outboxRoot: resolve(dharmaHome(), 'relay', 'repository-candidates') }) });
  if (!candidate) throw new Error('repository_source_restoration_admission_unavailable');
  return { ok: candidate.state !== 'blocked', stage: 'repository_restoration_candidate_submitted', planHash, candidate,
    reinitialize: collected.reinitialize,
    priorReleaseId: collected.priorReleaseId, localMutation: true, serverSourceMutation: true, activated: false,
    nextAction: 'Resume the owned relay; evaluation, signing, delivery and activation must pass independently.' };
}

export async function repositorySourceResolutionCommand(flags: Map<string, string | boolean>) {
  flags = new Map(flags);
  const allowed = new Set(['workspace-id', 'dry-run', 'prepare', 'apply', 'plan-hash', 'choose-reviewed-local', 'json']);
  if ([...flags].some(([key, value]) => !allowed.has(key)
    || (['workspace-id', 'plan-hash'].includes(key) ? typeof value !== 'string' || !value : value !== true))) {
    throw new Error('repository_source_resolution_option_invalid');
  }
  const prepare = flags.get('prepare') === true, apply = flags.get('apply') === true;
  if ([flags.get('dry-run') === true, prepare, apply].filter(Boolean).length > 1
    || apply !== (typeof flags.get('plan-hash') === 'string')
    || apply !== (flags.get('choose-reviewed-local') === true)) {
    throw new Error('repository_source_resolution_option_conflict');
  }
  const workspaceId = required(flags, 'workspace-id');
  const config = await readDeviceConfig();
  const workspace = (await registry()).find(row => row.workspaceId === workspaceId && row.organizationId === config?.organizationId);
  if (!config || !workspace || !workspace.repositoryBindingId || !workspace.repositoryAgentId
    || workspace.accessMode === 'knowledge_only' || !workspace.repositoryPackage) {
    throw new Error('repository_source_resolution_workspace_not_authorized');
  }
  if (workspace.repositoryPackage.state !== 'published' || workspace.repositoryPackage.pendingLocalOperationId) {
    throw new Error('repository_source_resolution_publication_pending');
  }
  const fabric = await AgentFabricClient.open({ configPath: configPath(), statePath: protocolStatePath(),
    hostScope: currentBootstrapHostScope(), readOnly: true });
  await fabric.openSession(VERSION);
  const scope = { organizationId: workspace.organizationId, workspaceId, repositoryBindingId: workspace.repositoryBindingId,
    repositoryAgentId: workspace.repositoryAgentId };
  const authorization = await fetchRepositorySourceAuthorization(fabric, scope);
  const retainedKnowledge = await installedRepositoryKnowledge(workspace);
  if (!retainedKnowledge) throw new Error('repository_source_resolution_signed_knowledge_missing');
  const local = await inventoryRepositoryPackage({ ...scope, workspace: workspace.path, sourceAuthorization: authorization, retainedKnowledge });
  const published = await fetchPublishedRepositorySource({ transport: fabric, scope, authorization, local });
  const baseline = repositorySourceComparisonBaseline(workspace.repositoryPackage,
    workspace.repositoryPackage.publishedLocalSnapshotHash ?? null);
  const previousLocal = baseline ? await readRepositoryPackageSnapshot(workspace.path, baseline) : null;
  const input = { local, previousLocal, published };
  const proposed = apply ? await readRepositorySourceResolutionPlan(workspace.path, required(flags, 'plan-hash'))
    : planRepositorySourceResolution(input);
  const resolved = reconcileRepositorySourceSnapshot({ ...input, resolution: proposed });
  if (canonicalize(await fetchRepositorySourceAuthorization(fabric, scope)) !== canonicalize(authorization)) {
    throw new Error('repository_source_resolution_policy_changed');
  }
  const currentKnowledge = await installedRepositoryKnowledge(workspace);
  if (!currentKnowledge || !retainedKnowledge.catalogBytes.equals(currentKnowledge.catalogBytes)
    || !retainedKnowledge.manifestBytes.equals(currentKnowledge.manifestBytes)) {
    throw new Error('repository_source_resolution_knowledge_changed');
  }
  const currentLocal = await inventoryRepositoryPackage({ ...scope, workspace: workspace.path,
    sourceAuthorization: authorization, retainedKnowledge: currentKnowledge });
  if (currentLocal.manifest.snapshotHash !== local.manifest.snapshotHash) {
    throw new Error('repository_source_resolution_local_changed');
  }
  if (prepare) await saveRepositorySourceResolutionPlan(workspace.path, proposed);
  if (apply) await activateRepositorySourceResolution(workspace.path, proposed);
  return { ok: true, stage: apply ? 'resolution_approved_for_relay' : prepare ? 'resolution_prepared' : 'resolution_preview',
    dryRun: !prepare && !apply, localMutation: prepare || apply, serverMutation: true,
    protocolSessionCreated: true, serverSourceMutation: false, durableRelayStateMutation: false,
    authority: 'current_source_policy_only', plan: proposed.plan, planHash: proposed.planHash,
    resolvedSnapshotHash: resolved.manifest.snapshotHash, published: false };
}

async function repositorySnapshotCommand(flags: Map<string, string | boolean>, outputs: Array<string | boolean>) {
  if (flags.has('apply') && flags.has('dry-run')) throw new Error('Choose --apply or --dry-run, not both.');
  if (outputs.some(value => typeof value !== 'string')) throw new Error('--approved-output requires a workspace-relative file path.');
  const workspace = String(flags.get('workspace') || '.');
  const apply = flags.get('apply') === true;
  if (apply) {
    await access(resolve(workspace, '.agents/skills/dharma-agent-fabric/.dharma-agent-fabric.json')).catch(() => {
      throw new Error('Snapshot --apply requires an installed managed repository skill; use --dry-run before onboarding.');
    });
  }
  const registeredWorkspace = (await registry()).find(record => record.path === resolve(workspace)
    && record.organizationId === flags.get('organization-id') && record.workspaceId === flags.get('workspace-id'));
  if (registeredWorkspace?.accessMode === 'knowledge_only') {
    throw new Error('repository_join_source_operation_denied');
  }
  const sourceAuthorization = registeredWorkspace?.repositoryAgentId && registeredWorkspace.repositoryBindingId
    ? await fetchRepositorySourceAuthorization(await client(), {
      organizationId: registeredWorkspace.organizationId,
      workspaceId: registeredWorkspace.workspaceId,
      repositoryAgentId: registeredWorkspace.repositoryAgentId,
      repositoryBindingId: registeredWorkspace.repositoryBindingId,
    }) : undefined;
  const snapshot = await inventoryRepositoryPackage({
    workspace, organizationId: required(flags, 'organization-id'), workspaceId: required(flags, 'workspace-id'),
    repositoryAgentId: registeredWorkspace?.repositoryAgentId,
    repositoryBindingId: registeredWorkspace?.repositoryBindingId,
    sourceAuthorization,
    approvedOutputs: outputs as string[],
  });
  const persisted = apply ? await writeRepositoryPackageSnapshot({ workspace, snapshot }) : null;
  return { ok: true, dryRun: !apply, localMutation: apply, serverMutation: false,
    authority: 'local_inventory_not_signed', snapshot, persisted };
}

async function onboard(flags: Map<string, string | boolean>): Promise<Output> {
  const workspace = await realpath(String(flags.get('workspace') || flags.get('path') || '.'));
  const organizationId = required(flags, 'organization-id');
  const policyRevision = required(flags, 'policy-revision');
  const requestedHqUrl = normalizeHqUrl(portalUrl(flags));
  const providerIds = parseSelectedProviderIds(typeof flags.get('providers') === 'string'
    ? [String(flags.get('providers'))]
    : typeof flags.get('provider') === 'string' ? [String(flags.get('provider'))] : []);
  const repositoryKey = typeof flags.get('repository-key') === 'string' ? String(flags.get('repository-key')) : null;
  let config = await readDeviceConfig();
  if (!config) {
    if (currentBootstrapHostScope()) throw new Error('codex_setup_host_enrollment_missing');
    const loginFlags = new Map(flags);
    loginFlags.set('hq-url', requestedHqUrl);
    loginFlags.set('organization-id', organizationId);
    if (flags.has('non-interactive')) {
      loginFlags.set('no-browser', true);
      loginFlags.set('no-wait', true);
    }
    const enrollment = await login(loginFlags) as Record<string, unknown>;
    if (enrollment.status !== 'approved') {
      return {
        ok: true,
        stage: 'approve_device',
        enrollment,
        nextCommand: onboardingResumeCommand({ organizationId, policyRevision, repositoryKey, providerIds }),
      };
    }
    config = await readDeviceConfig();
  }
  if (!config) throw new Error('Device enrollment did not produce a local device configuration.');
  if (config.organizationId !== organizationId) {
    throw new Error('This DHARMA_HOME is enrolled to a different organization. Use a separate DHARMA_HOME for each organization.');
  }
  if ((flags.has('portal-url') || flags.has('hq-url')) && config.hqUrl !== requestedHqUrl) {
    throw new Error('This device is enrolled to a different Dharma portal origin. Use a separate DHARMA_HOME for each portal origin.');
  }
  const hqUrl = config.hqUrl;
  const registryState = await inspectRegistryRecoveryFile<WorkspaceRecord>(workspaceRegistryPath());
  if (registryState.kind === 'corrupt_zero') {
    const anchor = await inspectOwnedRelayAutostart({ home: dharmaHome() });
    if (anchor.policy === null) throw new Error('registry_recovery_startup_anchor_mismatch');
    await workspaceRecoverRegistry(new Map<string, string | boolean>([
      ['workspace', anchor.workspace], ['apply', true],
    ]));
  }
  if ((await registry()).some(record => record.path === workspace && record.accessMode === 'knowledge_only')) {
    throw new Error('repository_join_source_operation_denied');
  }
  const repositoryIdentity = await preflightBootstrapWorkspaceIdentity(workspace, repositoryKey);
  let registered = selectDeviceWorkspace(await registry(), {
    organizationId,
    deviceId: config.deviceId,
    path: workspace,
    repositoryRemoteHash: repositoryIdentity.fingerprint,
  });
  // Only `repositories connect --provider` passes `providers`. Setup passes `provider`, and a plain connect neither.
  const connectSelection = providerIds && typeof flags.get('providers') === 'string' ? providerIds : null;
  const recordedSelection = registered ? await connectedProviderScope(registered.workspaceId) : null;
  // A workspace registered without a recorded selection (by setup, a plain connect or an earlier release) has its
  // relay register every adapter. A later connect that names fewer providers leaves it that way and removes none.
  const keepsEveryAdapter = connectSelection !== null && registered !== null && recordedSelection === null;
  // On a workspace whose connect recorded a selection, setup adds its provider to the record and a plain connect
  // removes the record, so the relay registers every adapter again. Both happen before this run registers the
  // workspace, so the relay's next refresh never drops the provider this run registers.
  if (registered && connectSelection === null && recordedSelection !== null) {
    if (providerIds) await recordConnectedProviderScope(registered.workspaceId, providerIds);
    else await clearConnectedProviderScope(registered.workspaceId);
  }
  if (!registered) {
    const addFlags = new Map<string, string | boolean>([
      ['organization-id', organizationId],
      ['path', workspace],
      ['name', String(flags.get('name') || basename(workspace))],
    ]);
    if (repositoryKey) addFlags.set('repository-key', repositoryKey);
    await workspaceAdd(addFlags, [workspace]);
    registered = selectDeviceWorkspace(await registry(), {
      organizationId,
      deviceId: config.deviceId,
      path: workspace,
      repositoryRemoteHash: repositoryIdentity.fingerprint,
    });
    // Record a new workspace's selection at once, so a connect that stops before the record below still leaves it.
    if (registered && connectSelection) await recordConnectedProviderScope(registered.workspaceId, connectSelection);
  }
  if (!registered) throw new Error('Workspace registration failed.');
  const fabric = await client();
  const prepared = await registerWorkspaceBeforeRepositoryBind(fabric, registered, policyRevision, providerIds);
  registered = prepared.registered;
  // Record the connect's selection before any step that can stop this connect, such as a source policy the owner
  // has not allowed yet, so the relay registers no other provider.
  if (connectSelection && !keepsEveryAdapter) {
    await recordConnectedProviderScope(registered.workspaceId, connectSelection);
  }
  // This connect's `providers` output lists only the providers it named, so it says when the relay registers more.
  const scopeRecordPath = resolve(dharmaHome(), 'registry', 'connected-providers', `${registered.workspaceId}.json`);
  const providerScope = keepsEveryAdapter && connectSelection ? {
    recorded: false,
    relayRegisters: 'every_installed',
    reason: 'workspace_has_no_recorded_selection',
    recordPath: scopeRecordPath,
    message: 'This repository already serves every installed provider, so its relay keeps registering all of them. '
      + `To keep it to ${connectSelection.join(', ')}, write ${JSON.stringify(connectSelection)} to ${scopeRecordPath}.`,
  } : undefined;
  const synced = prepared.synchronized as Record<string, unknown>;
  const localPolicy = synced.localPolicy as Record<string, unknown> | undefined;
  const authoritativeRevision = String(localPolicy?.revision || policyRevision);
  const generatedPolicy = await loadVerifiedWorkspacePolicy(resolve(workspace, '.dharma', 'approved-policy.json'), registered.workspaceId);
  if (!registered.repositoryBindingId || !registered.repositoryAgentId) {
    throw new Error('Repository onboarding requires the canonical repository binding and logical agent.');
  }
  let sourceAuthorization;
  try {
    sourceAuthorization = await fetchRepositorySourceAuthorization(fabric, {
      organizationId, workspaceId: registered.workspaceId,
      repositoryBindingId: registered.repositoryBindingId, repositoryAgentId: registered.repositoryAgentId,
    });
  } catch {
    return { ok: false, stage: 'repository_source_authorization_required', organizationId,
      workspaceId: registered.workspaceId, code: 'repository_source_policy_unavailable',
      sharedRepositoryReady: false, localInventoryFallback: false, ...(providerScope ? { providerScope } : {}) };
  }
  const boundRepository = registered;
  const onboardWorkspaceId = registered.workspaceId;
  const resumeCommand = onboardingResumeCommand({
    organizationId,
    policyRevision: authoritativeRevision,
    repositoryKey,
    providerIds,
  });
  const staged = <T>(stage: OnboardingStage, operation: () => Promise<T>) =>
    withOnboardingStage(stage, onboardWorkspaceId, resumeCommand, operation);
  const installed = await staged('local_skill_inventory', async () => installRepositoryAgentFabricSkill({
    workspace,
    hqUrl,
    organizationId,
    workspaceId: boundRepository.workspaceId,
    repositoryAgentId: boundRepository.repositoryAgentId,
    repositoryBindingId: boundRepository.repositoryBindingId,
    sourceAuthorization,
    repositoryAgentKey: boundRepository.repositoryAgentKey,
    controlBranch: boundRepository.controlBranch,
    policyRevision: authoritativeRevision,
  }));
  const canonicalPackage = registered.repositoryPackage!;
  const onboardingProvider = providerIds?.[0] || 'codex';
  const onboardingEvidenceFlags = new Map<string, string | boolean>([
    ['workspace', workspace], ['provider', onboardingProvider],
    ['policy', resolve(workspace, '.dharma', 'approved-policy.json')], ['maximum-sessions', '20'],
  ]);
  const onboardingEvidencePreview = await staged('first_learning_preview',
    async () => evidencePreview(onboardingEvidenceFlags)) as Record<string, unknown>;
  const discoveredTrajectories = Number(onboardingEvidencePreview.trajectoryCount || 0);
  const disclosureReady = (onboardingEvidencePreview.automaticDisclosure as Record<string, unknown> | undefined)?.ready === true;
  let onboardingEvidence = initialBootstrapEvidenceDisposition(discoveredTrajectories, disclosureReady);
  if (discoveredTrajectories > 0 && disclosureReady) {
    onboardingEvidenceFlags.set('sync', true);
    onboardingEvidence = await staged('first_learning_sync', async () => {
      const result = await synchronizeBootstrapEvidence(
        async () => await retryBootstrapOnboarding(
          async () => await capture(onboardingEvidenceFlags, true) as { captured: number; synced: number },
        ),
      );
      if (publishedPackageCanDeferSecretEvidence(result, canonicalPackage, sourceAuthorization.generationId)) {
        return { ...result, state: 'denied_disclosure' as const };
      }
      requireCompletedBootstrapEvidence(result, discoveredTrajectories);
      return result;
    });
  }
  const initialSnapshot = await staged('package_snapshot', async () => inventoryRepositoryPackage({ workspace, organizationId,
    workspaceId: boundRepository.workspaceId, repositoryAgentId: boundRepository.repositoryAgentId,
    repositoryBindingId: boundRepository.repositoryBindingId, sourceAuthorization }));
  await staged('package_snapshot', async () => writeRepositoryPackageSnapshot({ workspace,
    snapshot: initialSnapshot, candidateOnly: true }));
  const candidateScope = { organizationId, workspaceId: registered.workspaceId,
    repositoryBindingId: registered.repositoryBindingId, repositoryAgentId: registered.repositoryAgentId };
  const outboxRoot = resolve(dharmaHome(), 'relay', 'repository-candidates');
  const refreshPolicy = repositoryPackageNeedsPolicyRefresh(canonicalPackage, sourceAuthorization.generationId);
  const retryBlockedInitial = canonicalPackage.state === 'blocked' && canonicalPackage.generation === 0
    && canonicalPackage.consolidationMode === 'initial_repository';
  const submitPackage = canonicalPackage.state === 'absent' || refreshPolicy || retryBlockedInitial;
  if (submitPackage) await staged('package_publication', async () => assertSetupUploadSource(workspace, repositoryIdentity.fingerprint, repositoryKey));
  const candidate: Awaited<ReturnType<typeof adoptRepositoryCandidate>> = await staged('package_publication', async () => submitPackage
    ? await synchronizeRepositoryCandidate({ transport: fabric, outboxRoot, scope: candidateScope,
      snapshot: initialSnapshot, initialRepository: canonicalPackage.generation === 0,
      ...(retryBlockedInitial ? { blockedCandidate: {
        candidateId: canonicalPackage.candidateId!, operationId: canonicalPackage.operationId!,
        snapshotHash: canonicalPackage.snapshotHash!, state: 'blocked' as const, releaseId: null,
      } } : {}) })
    : await adoptRepositoryCandidate({ outboxRoot, scope: candidateScope,
      sourceManifestHash: canonicalPackage.sourceManifestHash!,
      consolidationMode: canonicalPackage.consolidationMode!, candidate: {
        candidateId: canonicalPackage.candidateId!, operationId: canonicalPackage.operationId!,
        snapshotHash: canonicalPackage.snapshotHash!, state: canonicalPackage.state as RepositoryCandidateReceipt['state'],
        releaseId: canonicalPackage.releaseId,
      } }));
  const beforePackageSave = registered;
  const restorationRegistryBaseline = candidate.restorationRegistryBaseline;
  registered = { ...registered, repositoryPackage: {
    state: candidate.state, candidateId: candidate.candidateId, operationId: candidate.operationId,
    snapshotHash: candidate.snapshotHash,
    sourceManifestHash: submitPackage
      ? sha256(canonicalize(initialSnapshot.manifest)) : canonicalPackage.sourceManifestHash,
    releaseId: candidate.releaseId,
    generation: candidate.state === 'published' ? Math.max(1, canonicalPackage.generation) : canonicalPackage.generation,
    consolidationMode: restorationRegistryBaseline ? 'repository_update' : canonicalPackage.generation === 0 ? 'initial_repository'
      : refreshPolicy ? 'repository_update' : canonicalPackage.consolidationMode,
    sourcePolicyGenerationId: submitPackage ? sourceAuthorization.generationId : canonicalPackage.sourcePolicyGenerationId,
    localBaselineSnapshotHash: initialSnapshot.manifest.snapshotHash,
    publishedLocalSnapshotHash: candidate.state === 'published'
      && candidate.snapshotHash === initialSnapshot.manifest.snapshotHash
      ? initialSnapshot.manifest.snapshotHash : canonicalPackage.publishedLocalSnapshotHash ?? null,
    pendingLocalSnapshotHash: submitPackage
      ? candidate.state === 'accepted' || candidate.state === 'processing'
        ? initialSnapshot.manifest.snapshotHash : null : null,
    pendingLocalOperationId: submitPackage
      ? candidate.state === 'accepted' || candidate.state === 'processing'
        ? candidate.operationId : null : null,
    ...restorationRegistryBaseline,
  } };
  await saveWorkspaceRecord(registered, restorationRegistryBaseline ? {
    expected: beforePackageSave,
    afterSave: saved => checkpointRepositoryRestorationRegistry({ outboxRoot, scope: candidateScope,
      repositoryPackage: saved.repositoryPackage! }),
  } : undefined);
  const providers = await staged('role_registration', async () => receiptAwareProviderCapabilities(
    await Promise.all(selectedProviderAdapters(providerIds).map((adapter) => adapter.capability())),
  ));
  const roleRequested = ['role-name', 'question-categories', 'role-description'].some(key => flags.has(key));
  if (roleRequested && !['role-name', 'question-categories', 'role-description'].every(key => flags.has(key))) {
    throw new Error('Repository role overrides require --role-name, --question-categories, and --role-description together.');
  }
  const derivedRole = deriveRepositoryRole({ snapshot: initialSnapshot,
    providers: providers.map(provider => provider.provider).filter(isLocalProviderId) });
  const roleInput = roleRequested ? {
    roleName: required(flags, 'role-name'),
      questionCategories: required(flags, 'question-categories').split(',').map(value => value.trim()).filter(Boolean),
      description: required(flags, 'role-description'),
  } : derivedRole;
  const profileHash = sha256(canonicalize(roleInput));
  const roleWorkspace = registered;
  let role: unknown = registered.repositoryRole?.profileHash === profileHash
    ? { stage: 'repository_role_observed', reused: true, role: { ...roleInput, revision: registered.repositoryRole.revision } }
    : await staged('role_registration', async () => registerRepositoryRoleMetadata(fabric, repositoryRoleScope(roleWorkspace), {
      expectedRevision: roleWorkspace.repositoryRole?.revision || Number(flags.get('role-revision') || 0), ...roleInput,
    }));
  if (registered.repositoryRole?.profileHash !== profileHash) {
    const revision = Number(((role as Record<string, unknown>).role as Record<string, unknown> | undefined)?.revision);
    if (!Number.isSafeInteger(revision) || revision < 1) throw new Error('Repository role registration returned no durable revision.');
    registered = { ...registered, repositoryRole: { revision, profileHash } };
    await saveWorkspaceRecord(registered);
  }
  const nativeSkillResult = await staged('native_skill_install', async () => installAvailableNativeAgentFabricBootstraps({
    providers,
    workspace,
    workspaceId: registered.workspaceId,
    organizationId,
    hqUrl,
  }));
  const primaryProvider = providers[0]?.provider || 'codex';
  const relay = flags.has('no-relay-daemon')
    ? { started: false, state: 'not_started' }
    : await staged('relay_start', async () => startRelayDaemon(resolve(workspace, '.dharma', 'approved-policy.json')));
  const sharedRepositoryReady = await staged('readiness', async () => providerIds?.length === 1
    ? setupProviderSharedReady(registered, providerIds[0]!) : repositorySharedReady(registered));
  return {
    ok: true,
    stage: sharedRepositoryReady ? 'ready' : 'shared_repository_pending',
    localStage: nativeSkillResult.failures.length ? 'ready_with_provider_actions' : 'ready',
    sharedRepositoryReady,
    sharedRepository: { authority: sharedRepositoryReady ? 'signed_repository_release' : 'local_inventory_not_signed',
      publication: candidate.state, activation: sharedRepositoryReady },
    organizationId,
    workspaceId: registered.workspaceId,
    repositoryAgent: {
      id: registered.repositoryAgentId,
      key: registered.repositoryAgentKey,
      bindingId: registered.repositoryBindingId,
      controlBranch: registered.controlBranch,
    },
    deviceId: config.deviceId,
    providers,
    ...(providerScope ? { providerScope } : {}),
    organizationPolicy: {
      path: '.dharma/approved-policy.json',
      revision: generatedPolicy.revision,
      disclosureMode: generatedPolicy.evidence.automaticDisclosure?.mode || 'local_analysis',
      commandIds: Object.keys(generatedPolicy.tasks.allowedCommands).sort(),
      writePaths: generatedPolicy.tasks.writePaths,
    },
    repositorySkill: installed,
    repositoryCandidate: { candidateId: candidate.candidateId, operationId: candidate.operationId,
      snapshotHash: candidate.snapshotHash, state: candidate.state, releaseId: candidate.releaseId },
    firstLearningEvidence: {
      discovered: discoveredTrajectories,
      disclosureReady,
      ...onboardingEvidence,
    },
    repositoryRole: role,
    relay,
    nativeSkills: nativeSkillResult.installed,
    nativeSkillFailures: nativeSkillResult.failures,
    workspaceSync: synced,
    next: {
      preview: `dharma evidence preview --workspace . --provider ${primaryProvider}`,
      sync: `dharma evidence capture-batch --workspace . --provider ${primaryProvider} --policy .dharma/approved-policy.json --maximum-sessions 20 --sync`,
      relay: 'dharma relay start --policy .dharma/approved-policy.json',
      verifySkill: `dharma skills verify --provider ${primaryProvider} --workspace .`,
    },
  };
}

async function evidenceSync(flags: Map<string, string | boolean>): Promise<Output> {
  const capsule = JSON.parse(await readFile(resolve(required(flags, 'file')), 'utf8')) as Record<string, unknown>;
  const workspaceId = typeof flags.get('workspace-id') === 'string' ? String(flags.get('workspace-id')) : String(capsule.workspaceId || '');
  const validation = await validateContract(resolve(import.meta.dirname, 'schemas'), trajectoryCapsuleSchemaId(capsule), capsule);
  if (!validation.ok) throw new Error(`Trajectory capsule failed schema validation: ${JSON.stringify(validation.errors)}`);
  assertCapsuleIntegrity(capsule);
  const trajectoryId = String(capsule.trajectoryId || '');
  const revision = Number(capsule.revision);
  const vault = await openBootstrapVault({
    root: resolve(dharmaHome(), 'vault'),
  });
  try {
    const storedCapsule = await vault.getCapsule<Record<string, unknown>>(trajectoryId, revision);
    if (canonicalize(storedCapsule) !== canonicalize(capsule)) {
      throw new Error('Trajectory capsule file does not exactly match the encrypted local-vault revision.');
    }
    const fabric = await client();
    const policy = await refreshVerifiedWorkspacePolicyForTransmission(required(flags, 'policy'), workspaceId, fabric);
    assertCapsuleAuthorizedByCurrentPolicy(storedCapsule, policy);
    await reserveDailyContentUpload(storedCapsule, policy);
    return fabric.syncTrajectory(storedCapsule);
  } finally {
    await vault.close();
  }
}

type EvidenceRequest = {
  schema: 'dharma.evidence-request/v1' | 'dharma.evidence-request/v2';
  requestId: string;
  organizationId: string;
  deviceId: string;
  workspaceId: string;
  trajectoryId: string;
  capsuleRevision?: number;
  capsuleHash?: string;
  purpose: string;
  selectors: Array<{ contentId: string; range?: { start: number; end: number } | null; reason?: string | null }>;
  maximumBytes: number;
  retentionClass: string;
  requestedBy: string;
  authorityDecisionId: string;
  createdAt: string;
  expiresAt: string;
  nonce: string;
  keyVersion?: string;
  signature: string;
};

/**
 * The redacted lines an evidence response sends for the requested records.
 * `prompts_and_responses` reduces each record as a capsule does, so a response
 * never carries tool or MCP content the capsule left out. Secret field names
 * and their values are replaced as in a capsule.
 */
export function evidenceExpansionContent(sourceRecords: unknown[], policy: OrganizationPolicy, stats: RedactionStats): string {
  const captureContent = policyCaptureContent(policy);
  if (captureContent === 'prompts_and_responses') stats.classes.add('automatic_content_omission');
  return sourceRecords.map((record) => redactValue(captureContentRecord(record, captureContent), stats, '', {
    pseudonymizeIdentity: policy.evidence.pseudonymizeIdentity,
    replaceSecretFieldNames: true,
    redactTokenCredentials: true,
  })).map((record) => JSON.stringify(record)).join('\n');
}

/**
 * Digests of values read from excluded paths, per session file. Discovery returns a file as one
 * session per turn; each turn's capsule redacts values read in any turn of the same file.
 */
export function excludedValueDigestsBySource(sessions: ProviderSession[], policy: OrganizationPolicy, workspaceId: string,
  sources?: ReadonlySet<string>) {
  const bySource = new Map<string, ProviderSession['records'][number][]>();
  for (const session of sessions) {
    if (sources && !sources.has(session.sourcePath)) continue;
    const records = bySource.get(session.sourcePath);
    if (records) records.push(...session.records);
    else bySource.set(session.sourcePath, [...session.records]);
  }
  return new Map([...bySource].map(([source, records]) => [source, excludedValueDigests(records, policy.evidence.excludePaths, workspaceId)]));
}

/**
 * Why a requested evidence range must be withheld, or null to send it. The records are judged
 * together: a tool result is withheld with its excluded call, and a result whose call lies outside
 * the range cannot be qualified and is withheld too.
 */
export function evidenceRangeExclusion(sourceRecords: unknown[], policy: OrganizationPolicy):
  'configured_excluded_path' | 'unqualified_tool_result' | null {
  const reasons = excludedToolRecords(sourceRecords.map((native) => ({ native })), policy.evidence.excludePaths);
  return reasons.includes('configured_excluded_path') ? 'configured_excluded_path'
    : reasons.includes('unqualified_tool_result') ? 'unqualified_tool_result' : null;
}

async function processEvidenceRequest(
  fabric: AgentFabricClient,
  policy: Awaited<ReturnType<typeof loadOrganizationPolicy>>,
  workspaceId?: string,
): Promise<Record<string, unknown>> {
  assertPolicy(policy);
  const config = JSON.parse(await readFile(configPath(), 'utf8')) as DeviceConfig;
  const workspaces = (await registry()).filter((item) => !workspaceId || item.workspaceId === workspaceId);
  if (workspaces.length === 0) throw new Error('Evidence workspace is not registered locally.');
  let request: EvidenceRequest | null = null;
  let workspace: WorkspaceRecord | null = null;
  for (const item of workspaces) {
    const polled = await fabric.pollEvidence({ workspaceId: item.workspaceId });
    if (polled.request && typeof polled.request === 'object') {
      request = polled.request as EvidenceRequest;
      workspace = item;
      break;
    }
  }
  if (!request || !workspace) return { ok: true, request: null };
  const contractId = request.schema === 'dharma.evidence-request/v2'
    ? 'https://schemas.dharma-ai.io/evidence-request/v2'
    : 'https://schemas.dharma-ai.io/evidence-request/v1';
  const contract = await validateContract(resolve(import.meta.dirname, 'schemas'), contractId, request);
  if (!contract.ok) throw new Error(`Evidence request failed schema validation: ${JSON.stringify(contract.errors)}`);
  const { signature, ...unsignedRequest } = request;
  const serverPublicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: config.serverPublicKeyEd25519 }, format: 'jwk' });
  if (!verifyCanonicalObject(unsignedRequest, signature, serverPublicKey)) throw new Error('Evidence request signature is invalid.');
  if (request.organizationId !== config.organizationId || request.deviceId !== config.deviceId
    || request.workspaceId !== workspace.workspaceId || policy.organizationId !== config.organizationId) {
    throw new Error('Evidence request does not match the enrolled organization, device, workspace, or policy.');
  }
  if (Date.parse(request.expiresAt) <= Date.now()) throw new Error('Evidence request has expired.');
  const requestReceipt = evidenceRequestReceiptPath(request.requestId);
  await mkdir(dirname(requestReceipt), { recursive: true, mode: 0o700 });
  let requestHandle;
  try {
    requestHandle = await open(requestReceipt, 'wx', 0o600);
    await requestHandle.writeFile(`${JSON.stringify({
      schema: 'dharma.evidence-request-receipt/v1',
      requestId: request.requestId,
      nonce: request.nonce,
      state: 'processing',
      acceptedAt: new Date().toISOString(),
    })}\n`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Evidence request was already accepted locally.');
    throw error;
  } finally {
    await requestHandle?.close().catch(() => undefined);
  }
  const vault = await openBootstrapVault({
    root: resolve(dharmaHome(), 'vault'),
    rawLocalDays: rawLocalRetentionDays(policy),
  });
  try {
    await syncPendingRetentionCapsules(vault, fabric, policy, workspace.workspaceId);
    const capsule = await vault.getLatestCapsule<Record<string, unknown>>(request.trajectoryId);
    assertCapsuleIntegrity(capsule);
    if (!request.capsuleRevision || !request.capsuleHash) {
      throw new Error('Legacy evidence request lacks a signed capsule revision and must be reissued.');
    }
    if (Number(capsule.revision) !== request.capsuleRevision || capsule.capsuleHash !== request.capsuleHash) {
      throw new Error('Evidence request is not bound to the current local capsule revision.');
    }
    const capsuleReceipt = capsule.redactionReceipt && typeof capsule.redactionReceipt === 'object' && !Array.isArray(capsule.redactionReceipt)
      ? capsule.redactionReceipt as Record<string, unknown> : {};
    // A capsule that omitted a record for an excluded path, or redacted a value read from one in an
    // earlier capsule of the session, has raw content that holds it: none of that content is expanded.
    const expansionBlockedByExcludedPath = Number(capsuleReceipt.excludedPaths || 0) > 0
      || (Array.isArray(capsuleReceipt.classes) && capsuleReceipt.classes.includes('configured_excluded_path'));
    const contentIndex = Array.isArray(capsule.contentIndex) ? capsule.contentIndex : [];
    const available = new Set(contentIndex.flatMap((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return [];
      const record = item as Record<string, unknown>;
      return record.availableLocally === true && record.uploaded !== true && typeof record.contentId === 'string'
        ? [record.contentId] : [];
    }));
    const stats: RedactionStats = { classes: new Set(), redactedValues: 0, excludedPaths: 0, inputBytes: 0, outputBytes: 0 };
    const approved: Array<{ contentId: string; bytes: number; chunkHash: string; contentBase64: string }> = [];
    const excluded: Array<{ contentId: string; reasonCode: string }> = [];
    const authorizedBytes = Math.min(request.maximumBytes, policy.evidence.maximumExpansionBytes);
    let bytesPrepared = 0;
    for (const selector of request.selectors) {
      if (expansionBlockedByExcludedPath) {
        excluded.push({ contentId: selector.contentId, reasonCode: 'configured_excluded_path' });
        continue;
      }
      if (!available.has(selector.contentId)) { excluded.push({ contentId: selector.contentId, reasonCode: 'not_available_in_capsule' }); continue; }
      try {
        const source = await vault.getBlob(selector.contentId);
        const start = selector.range?.start ?? 0;
        const end = selector.range?.end ?? source.byteLength;
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end > source.byteLength) {
          excluded.push({ contentId: selector.contentId, reasonCode: 'invalid_range' });
          continue;
        }
        const selected = source.subarray(start, end).toString('utf8');
        const sourceLines = selected.split(/\r?\n/).filter(Boolean);
        const sourceRecords: unknown[] = [];
        let structured = sourceLines.length > 0;
        for (const line of sourceLines) {
          try { sourceRecords.push(JSON.parse(line) as unknown); }
          catch { structured = false; break; }
        }
        if (!structured) {
          excluded.push({ contentId: selector.contentId, reasonCode: 'malformed_structured_content' });
          continue;
        }
        const rangeExclusion = evidenceRangeExclusion(sourceRecords, policy);
        if (rangeExclusion) {
          excluded.push({ contentId: selector.contentId, reasonCode: rangeExclusion });
          continue;
        }
        const redactedValue = evidenceExpansionContent(sourceRecords, policy, stats);
        const redacted = Buffer.from(redactedValue, 'utf8');
        if (redacted.byteLength === 0) {
          excluded.push({ contentId: selector.contentId, reasonCode: 'redacted_empty' });
          continue;
        }
        if (bytesPrepared + redacted.byteLength > authorizedBytes) {
          excluded.push({ contentId: selector.contentId, reasonCode: 'byte_limit_exceeded' });
          continue;
        }
        approved.push({
          contentId: selector.contentId, bytes: redacted.byteLength,
          chunkHash: sha256(redacted), contentBase64: redacted.toString('base64'),
        });
        bytesPrepared += redacted.byteLength;
      } catch {
        excluded.push({ contentId: selector.contentId, reasonCode: 'vault_content_unavailable' });
      }
    }
    const unsignedResponse = {
      schema: 'dharma.evidence-response/v1', responseId: randomUUID(), requestId: request.requestId,
      organizationId: config.organizationId, deviceId: config.deviceId, workspaceId: workspace.workspaceId,
      trajectoryId: request.trajectoryId, approved, excluded,
      redactionReceipt: { policyRevision: policy.revision, classes: [...stats.classes].sort(), redactedValues: stats.redactedValues },
      bytesPrepared, createdAt: new Date().toISOString(),
    };
    const response = { ...unsignedResponse, responseHash: sha256(canonicalize(unsignedResponse)), signature: null };
    const responseContract = await validateContract(resolve(import.meta.dirname, 'schemas'), 'https://schemas.dharma-ai.io/evidence-response/v1', response);
    if (!responseContract.ok) throw new Error(`Evidence response failed schema validation: ${JSON.stringify(responseContract.errors)}`);
    const expansionReservation = sha256(canonicalize({ requestId: request.requestId, responseHash: response.responseHash }));
    await reserveDailyEvidenceBytes(expansionReservation, bytesPrepared, policy);
    const accepted = await fabric.postEvidenceResponse(request.requestId, response);
    const receipt = accepted.receipt && typeof accepted.receipt === 'object' ? accepted.receipt as Record<string, unknown> : {};
    const receiptHash = typeof receipt.hash === 'string' && /^sha256:[a-f0-9]{64}$/.test(receipt.hash)
      ? receipt.hash : response.responseHash;
    await vault.recordDisclosure(unsignedResponse.responseId, receiptHash, bytesPrepared);
    await writeJsonAtomic(requestReceipt, {
      schema: 'dharma.evidence-request-receipt/v1',
      requestId: request.requestId,
      nonce: request.nonce,
      state: 'completed',
      responseId: unsignedResponse.responseId,
      responseHash: response.responseHash,
      completedAt: new Date().toISOString(),
    });
    return {
      ok: true, requestId: request.requestId, responseId: unsignedResponse.responseId,
      approved: approved.length, excluded: excluded.length, bytesPrepared, receipt,
    };
  } finally { await vault.close(); }
}

async function runOneEvidenceRequest(flags: Map<string, string | boolean>): Promise<Output> {
  const workspaceId = required(flags, 'workspace-id');
  const fabric = await client();
  const policy = await refreshVerifiedWorkspacePolicyForTransmission(required(flags, 'policy'), workspaceId, fabric);
  return processEvidenceRequest(fabric, policy, workspaceId);
}

export function taskReceiptSession(task: TaskEnvelope, receipt: TaskReceipt, workspace: string): ProviderSession {
  const instructionRecord = {
    native: {
      taskId: task.taskId,
      type: 'user_message',
      role: 'user',
      content: providerInstructionsForTask(task),
    },
    sourcePath: 'dharma-task-receipt',
    line: 1,
    workspace,
    timestamp: receipt.startedAt,
    kind: 'user_message',
    coverage: 'observed' as const,
  };
  return {
    provider: task.target.provider,
    sessionId: `dharma-task-${task.taskId}`,
    sourcePath: 'dharma-task-receipt',
    workspace,
    coverage: 'observed',
    startedAt: receipt.startedAt,
    endedAt: receipt.completedAt,
    records: [instructionRecord, ...receipt.commandResults.flatMap((result, index) => {
      if (result.commandId.startsWith('provider.')) {
        return providerExecutionRecords({
          provider: task.target.provider,
          stdout: result.stdout,
          workspace,
          startedAt: receipt.startedAt,
          endedAt: receipt.completedAt,
        }).map((record, recordIndex) => ({
          ...record,
          line: (index + 2) * 1_000_000 + recordIndex,
          native: {
            ...record.native,
            taskId: task.taskId,
            commandId: result.commandId,
            exitCode: result.exitCode,
            signal: result.signal,
            timedOut: result.timedOut,
            stdoutSha256: result.stdoutSha256,
            stderrSha256: result.stderrSha256,
          },
        }));
      }
      return [{
        native: {
          taskId: task.taskId,
          commandId: result.commandId,
          exitCode: result.exitCode,
          signal: result.signal,
          timedOut: result.timedOut,
          stdout: result.stdout,
          stderr: result.stderr,
          stdoutSha256: result.stdoutSha256,
          stderrSha256: result.stderrSha256,
        },
        sourcePath: 'dharma-task-receipt',
        line: index + 2,
        workspace,
        timestamp: receipt.completedAt,
        kind: 'validation',
        coverage: 'observed' as const,
      }];
    })],
  };
}

function prepareSignedTaskTrajectory(input: {
  policy: OrganizationPolicy;
  task: TaskEnvelope;
  receipt: TaskReceipt;
  taskReceiptHash: string;
  collectedAt: string;
  workspace: WorkspaceRecord;
  device: DeviceConfig;
  activeSkill: Awaited<ReturnType<typeof activeSkillAuthorization>>;
  activeSkillVerifiedAt: string;
}) {
  if (!input.activeSkill || input.task.skillBundle?.bundleId !== input.activeSkill.bundleId) {
    throw new Error('Signed task trajectory requires the active task-pinned skill bundle.');
  }
  const session = taskReceiptSession(input.task, input.receipt, input.workspace.path);
  const rawTurn = Buffer.from(`${session.records.map((record) => JSON.stringify(record.native)).join('\n')}\n`);
  const rawContentId = sha256(rawTurn);
  const capsule = buildTrajectoryCapsule({
    organizationId: input.device.organizationId,
    deviceId: input.device.deviceId,
    workspaceId: input.workspace.workspaceId,
    session,
    policy: input.policy,
    rawContentId,
    rawBytes: rawTurn.byteLength,
    rawKind: 'raw-provider-turn',
    taskId: input.task.taskId,
    captureProvenance: {
      sourceClass: 'signed_task_execution',
      collectedAt: input.collectedAt,
      taskReceiptHash: input.taskReceiptHash,
    },
    activeSkillBundleId: input.activeSkill.bundleId,
    activeSkillBundleActivatedAt: input.activeSkill.activatedAt,
    activeSkillBundleExpiresAt: input.activeSkill.expiresAt,
    activeSkillBundleVerifiedAt: input.activeSkillVerifiedAt,
  });
  return { capsule, rawTurn, rawContentId, session };
}

async function syncSignedTaskTrajectory(input: {
  fabric: AgentFabricClient;
  policy: OrganizationPolicy;
  workspace: WorkspaceRecord;
  prepared: ReturnType<typeof prepareSignedTaskTrajectory>;
}) {
  const { capsule, rawTurn, rawContentId, session } = input.prepared;
  const validation = await validateContract(
    resolve(import.meta.dirname, 'schemas'),
    trajectoryCapsuleSchemaId(capsule),
    capsule,
  );
  if (!validation.ok) throw new Error(`Signed task capsule failed schema validation: ${JSON.stringify(validation.errors)}`);
  assertCapsuleAuthorizedByCurrentPolicy(capsule as unknown as Record<string, unknown>, input.policy);
  const vault = await openBootstrapVault({
    root: resolve(dharmaHome(), 'vault'),
    rawLocalDays: rawLocalRetentionDays(input.policy),
  });
  try {
    const existing = await vault.getCapsuleMetadata(capsule.trajectoryId, capsule.revision);
    if (!existing) {
      await vault.commitCapture({
        raw: { plaintext: rawTurn, kind: 'raw-provider-turn', expectedContentId: rawContentId },
        capsule: {
          plaintext: Buffer.from(JSON.stringify(capsule)), trajectoryId: capsule.trajectoryId,
          revision: capsule.revision, capsuleHash: capsule.capsuleHash,
        },
        session: {
          sessionId: session.sessionId, provider: session.provider, workspaceId: input.workspace.workspaceId,
          sourceLocator: session.sourcePath, status: session.coverage, observedAt: session.endedAt,
        },
      });
    } else if (existing.capsuleHash !== capsule.capsuleHash) {
      throw new Error('Signed task evidence already exists with different immutable content.');
    }
    await vault.queueCapsuleSync(capsule.trajectoryId, capsule.revision);
    await reserveDailyContentUpload(capsule as unknown as Record<string, unknown>, input.policy);
    const synced = await input.fabric.syncTrajectory(capsule);
    await vault.markCapsuleSynced(capsule.trajectoryId, capsule.revision);
    return synced;
  } finally {
    await vault.close();
  }
}

type SignedTaskTrajectoryRecovery = {
  schema: 'dharma.signed-task-trajectory-recovery/v1';
  taskId: string;
  workspaceId: string;
  prepared: {
    capsule: TrajectoryCapsule;
    rawTurnBase64: string;
    rawContentId: string;
    session: ProviderSession;
  };
};

export function assertRecoveredTaskWorkspacePolicy(input: {
  recoveryWorkspaceId: string;
  workspace: { workspaceId: string; organizationId: string };
  policy: Pick<OrganizationPolicy, 'organizationId' | 'serverAuthorization'>;
}): void {
  if (input.workspace.workspaceId !== input.recoveryWorkspaceId) {
    throw new Error('Recovered task completion does not match its registered workspace.');
  }
  if (input.policy.organizationId !== input.workspace.organizationId
    || (input.policy.serverAuthorization
      && input.policy.serverAuthorization.workspaceId !== input.workspace.workspaceId)) {
    throw new Error('Recovered task completion policy does not authorize its workspace.');
  }
}

export function recoveredTaskPolicyWasSuperseded(
  capsule: Pick<TrajectoryCapsule, 'redactionReceipt'>,
  currentPolicy: Pick<OrganizationPolicy, 'revision'>,
): boolean {
  return capsule.redactionReceipt?.policyRevision !== currentPolicy.revision;
}

export function assertTaskWorkspacePolicy(input: {
  task: Pick<TaskEnvelope, 'organizationId' | 'workspaceId'>;
  workspace: { workspaceId: string; organizationId: string };
  policy: Pick<OrganizationPolicy, 'organizationId' | 'serverAuthorization'>;
}): void {
  if (input.task.workspaceId !== input.workspace.workspaceId
    || input.task.organizationId !== input.workspace.organizationId
    || input.policy.organizationId !== input.workspace.organizationId
    || (input.policy.serverAuthorization
      && input.policy.serverAuthorization.workspaceId !== input.workspace.workspaceId)) {
    throw new Error('Task workspace policy does not match the signed task and local registration.');
  }
}

export async function acknowledgeTaskActionDecision(input: {
  task: Pick<TaskEnvelope, 'taskId' | 'actionDecision'>;
  receipt: Pick<TaskReceipt, 'actionAcknowledgement'>;
  postEnforcement: (decisionId: string, acknowledgement: NonNullable<TaskReceipt['actionAcknowledgement']>) => Promise<unknown>;
}): Promise<boolean> {
  const acknowledgement = input.receipt.actionAcknowledgement;
  if (!acknowledgement) return false;
  const decisionId = input.task.actionDecision?.id;
  if (!decisionId) throw new Error('Task produced an action acknowledgement without an embedded decision.');
  if (acknowledgement.taskId !== input.task.taskId) {
    throw new Error('Task action acknowledgement does not match the executed task.');
  }
  await input.postEnforcement(decisionId, acknowledgement);
  return true;
}

export async function postTaskOutcome(input: {
  task: Pick<TaskEnvelope, 'taskId' | 'actionDecision'>;
  receipt: Pick<TaskReceipt, 'status' | 'actionAcknowledgement'>;
  payload: Record<string, unknown>;
  postEnforcement: (decisionId: string, acknowledgement: NonNullable<TaskReceipt['actionAcknowledgement']>) => Promise<unknown>;
  postEvent: (taskId: string, eventType: TaskReceipt['status'], payload: Record<string, unknown>) => Promise<unknown>;
}) {
  await acknowledgeTaskActionDecision(input);
  return input.postEvent(input.task.taskId, input.receipt.status, input.payload);
}

async function stageSignedTaskTrajectoryRecovery(
  taskId: string,
  workspaceId: string,
  policy: OrganizationPolicy,
  prepared: ReturnType<typeof prepareSignedTaskTrajectory>,
): Promise<void> {
  const vault = await openBootstrapVault({
    root: resolve(dharmaHome(), 'vault'),
    rawLocalDays: rawLocalRetentionDays(policy),
  });
  try {
    const recovery: SignedTaskTrajectoryRecovery = {
      schema: 'dharma.signed-task-trajectory-recovery/v1', taskId, workspaceId,
      prepared: {
        capsule: prepared.capsule,
        rawTurnBase64: prepared.rawTurn.toString('base64'),
        rawContentId: prepared.rawContentId,
        session: prepared.session,
      },
    };
    await vault.stageTaskCompletionRecovery(taskId, Buffer.from(JSON.stringify(recovery)));
  } finally {
    await vault.close();
  }
}

async function finalizeRecoveredSignedTaskTrajectories(
  fabric: AgentFabricClient,
  vaultPolicy: OrganizationPolicy,
  onlyTaskId?: string,
): Promise<Array<{ taskId: string; trajectory: Record<string, unknown> }>> {
  const completions = fabric.listRecoveredTaskCompletions()
    .filter((item) => !onlyTaskId || item.taskId === onlyTaskId);
  const finalized: Array<{ taskId: string; trajectory: Record<string, unknown> }> = [];
  for (const completion of completions) {
    const vault = await openBootstrapVault({
      root: resolve(dharmaHome(), 'vault'),
      rawLocalDays: rawLocalRetentionDays(vaultPolicy),
    });
    let recovery: SignedTaskTrajectoryRecovery | null;
    try {
      recovery = await vault.getTaskCompletionRecovery<SignedTaskTrajectoryRecovery>(completion.taskId);
    } finally {
      await vault.close();
    }
    if (!recovery || recovery.schema !== 'dharma.signed-task-trajectory-recovery/v1'
      || recovery.taskId !== completion.taskId) {
      throw new Error(`Recovered task completion ${completion.taskId} is missing its encrypted local evidence.`);
    }
    const workspace = (await registry()).find((item) => item.workspaceId === recovery.workspaceId);
    if (!workspace) throw new Error(`Recovered task completion ${completion.taskId} has no registered workspace.`);
    const recoveryPolicy = await refreshVerifiedWorkspacePolicyForTransmission(
      resolve(workspace.path, '.dharma', 'approved-policy.json'),
      recovery.workspaceId,
      fabric,
    );
    assertRecoveredTaskWorkspacePolicy({
      recoveryWorkspaceId: recovery.workspaceId,
      workspace,
      policy: recoveryPolicy,
    });
    const rawTurn = Buffer.from(recovery.prepared.rawTurnBase64, 'base64');
    if (recovery.prepared.capsule.taskId !== completion.taskId
      || recovery.prepared.capsule.workspaceId !== recovery.workspaceId
      || recovery.prepared.capsule.capsuleHash !== completion.trajectoryCapsuleHash
      || sha256(rawTurn) !== recovery.prepared.rawContentId) {
      throw new Error(`Recovered task completion ${completion.taskId} does not match its trajectory capsule.`);
    }
    const capsule = {
      ...recovery.prepared.capsule,
      captureProvenance: {
        ...recovery.prepared.capsule.captureProvenance,
        taskReceiptHash: completion.receiptHash,
      },
    };
    assertCapsuleIntegrity(capsule as unknown as Record<string, unknown>);
    if (recoveredTaskPolicyWasSuperseded(capsule, recoveryPolicy)) {
      const supersededVault = await openBootstrapVault({
        root: resolve(dharmaHome(), 'vault'),
        rawLocalDays: rawLocalRetentionDays(vaultPolicy),
      });
      try {
        const existing = await supersededVault.getCapsuleMetadata(capsule.trajectoryId, capsule.revision);
        if (!existing) {
          await supersededVault.commitCapture({
            raw: { plaintext: rawTurn, kind: 'raw-provider-turn', expectedContentId: recovery.prepared.rawContentId },
            capsule: {
              plaintext: Buffer.from(JSON.stringify(capsule)), trajectoryId: capsule.trajectoryId,
              revision: capsule.revision, capsuleHash: capsule.capsuleHash,
            },
            session: {
              sessionId: recovery.prepared.session.sessionId,
              provider: recovery.prepared.session.provider,
              workspaceId: recovery.workspaceId,
              sourceLocator: recovery.prepared.session.sourcePath,
              status: recovery.prepared.session.coverage,
              observedAt: recovery.prepared.session.endedAt,
            },
          });
        } else if (existing.capsuleHash !== capsule.capsuleHash) {
          throw new Error('Recovered task evidence already exists with different immutable content.');
        }
        await supersededVault.discardPendingCapsuleSync(capsule.trajectoryId, capsule.revision, 'policy_revision_superseded');
      } finally {
        await supersededVault.close();
      }
      await fabric.acknowledgeRecoveredTaskCompletion(completion.taskId, completion.receiptHash);
      const acknowledgedVault = await openBootstrapVault({
        root: resolve(dharmaHome(), 'vault'),
        rawLocalDays: rawLocalRetentionDays(vaultPolicy),
      });
      try { await acknowledgedVault.clearTaskCompletionRecovery(completion.taskId); }
      finally { await acknowledgedVault.close(); }
      finalized.push({
        taskId: completion.taskId,
        trajectory: {
          ok: false,
          status: 'withheld',
          reason: 'policy_revision_superseded',
          trajectoryId: capsule.trajectoryId,
          revision: capsule.revision,
        },
      });
      continue;
    }
    let trajectory: Record<string, unknown>;
    try {
      trajectory = await syncSignedTaskTrajectory({
        fabric, policy: recoveryPolicy, workspace,
        prepared: {
          capsule,
          rawTurn,
          rawContentId: recovery.prepared.rawContentId,
          session: recovery.prepared.session,
        },
      });
    } catch (error) {
      // The capsule is already in the upload queue. The relay sends it when the allowance is new, or retires it when
      // HQ refuses it for good. Throwing here would stop every workspace loop that starts on this device.
      const reason = isDailyContentLimit(error) ? DAILY_CONTENT_LIMIT_CODE : definitiveCapsuleContractRejection(error);
      if (!reason) throw error;
      trajectory = { ok: false, status: 'queued', reason, trajectoryId: capsule.trajectoryId, revision: capsule.revision };
    }
    await fabric.acknowledgeRecoveredTaskCompletion(completion.taskId, completion.receiptHash);
    const cleanupVault = await openBootstrapVault({
      root: resolve(dharmaHome(), 'vault'),
      rawLocalDays: rawLocalRetentionDays(vaultPolicy),
    });
    try { await cleanupVault.clearTaskCompletionRecovery(completion.taskId); }
    finally { await cleanupVault.close(); }
    finalized.push({ taskId: completion.taskId, trajectory });
  }
  return finalized;
}

async function executeOneTask(
  fabric: AgentFabricClient,
  leaseSeconds: number,
  exactStudyTask?: { taskId: string; workspaceId: string },
  taskStarted?: () => void,
): Promise<Record<string, unknown>> {
  const polled = await fabric.pollTask(leaseSeconds, exactStudyTask?.taskId);
  if (exactStudyTask) assertStudyExactPoll(polled, exactStudyTask.taskId, exactStudyTask.workspaceId);
  const taskRow = polled.task as { envelope?: TaskEnvelope } | null | undefined;
  if (!taskRow?.envelope) return { ok: true, task: null };
  taskStarted?.();
  const task = taskRow.envelope;
  const workspace = (await registry()).find((item) => item.workspaceId === task.workspaceId);
  if (!workspace) throw new Error('Task workspace is not registered on this device.');
  if (workspace.accessMode === 'knowledge_only' && !(task.taskType === 'external_request'
    && task.authority.readPaths.length === 1 && task.authority.readPaths[0] === '.'
    && task.authority.writePaths.length === 0 && task.authority.commands.length === 0
    && task.authority.network === 'deny' && task.acceptance.commands.length === 0
    && task.acceptance.requiredArtifacts.length === 0)) {
    await fabric.postTaskEvent(task.taskId, 'failed', {
      phase: 'preflight', code: 'knowledge_only_task_denied',
    });
    return { ok: false, taskId: task.taskId, code: 'knowledge_only_task_denied' };
  }
  // Registered commands run only inside an operating-system sandbox. Before policy sync, locks,
  // `started` or skill hashing, a task that names them needs network `deny` (checked first) and
  // a usable sandbox from a live probe of this host. Otherwise it gets one terminal `failed`
  // event with the reason and the relay loop keeps running. The runner checks the same again.
  // A contained task (dispatched without an action decision) also needs the sandbox: it runs only
  // on a Linux host where the sandbox is usable, and is refused here otherwise.
  let registeredCommandSandbox: RegisteredCommandSandbox | undefined;
  if (taskNamesRegisteredCommands(task) || isContainedTaskEnvelope(task)) {
    const sandbox = task.authority.network === 'deny'
      ? await detectRegisteredCommandSandbox({ relayStateDirectory: resolve(dharmaHome(), 'relay') })
      : undefined;
    try {
      assertContainedTaskAdmission(task, sandbox);
    } catch (error) {
      if (!(error instanceof ContainedTaskRefusedError)) throw error;
      await fabric.postTaskEvent(task.taskId, 'failed', { phase: 'preflight', code: error.code, reason: error.reason });
      return { ok: false, taskId: task.taskId, code: error.code, reason: error.reason };
    }
    const admission = registeredCommandAdmission(task, sandbox);
    if (!admission.admitted) {
      await fabric.postTaskEvent(task.taskId, 'failed', {
        phase: 'preflight', code: REGISTERED_COMMANDS_REFUSED, reason: admission.reason,
      });
      return { ok: false, taskId: task.taskId, code: REGISTERED_COMMANDS_REFUSED, reason: admission.reason };
    }
    registeredCommandSandbox = sandbox;
  }
  const taskPolicy = await refreshVerifiedWorkspacePolicyForTransmission(
    resolve(workspace.path, '.dharma', 'approved-policy.json'),
    workspace.workspaceId,
    fabric,
  );
  assertTaskWorkspacePolicy({ task, workspace, policy: taskPolicy });
  // The registered commands this task may run are read here, once, before locks, `started` and
  // the provider. The runner resolves commands only from this frozen copy. The provider runs
  // unsandboxed and may rewrite the approved policy file; nothing reads it again for this task.
  const commandPolicy = snapshotRegisteredCommandPolicy(task, taskPolicy);
  if (await relayProviderUnsafePath(task.target.provider)) {
    await fabric.postTaskEvent(task.taskId, 'failed', { phase: 'preflight', code: PROVIDER_UNSAFE_PATH });
    return { ok: false, taskId: task.taskId, code: PROVIDER_UNSAFE_PATH };
  }
  const config = JSON.parse(await readFile(configPath(), 'utf8')) as DeviceConfig;
  const waitingHeartbeats: Promise<unknown>[] = [];
  const waitingHeartbeat = setInterval(() => {
    waitingHeartbeats.push(fabric.postTaskEvent(task.taskId, 'lease_extended', {
      taskId: task.taskId,
      phase: 'waiting_for_skill_activation_lock',
    }).catch(() => undefined));
  }, Math.max(5_000, Math.floor(leaseSeconds * 500)));
  try {
  return await withWorkspaceSkillActivationLock(task.workspaceId, task.target.provider, async () => {
  if (task.target.deviceId !== config.deviceId) throw new Error('Task target does not match this enrolled device.');
  const serverTrust = await anchoredServerSigningTrust(config);
  const serverPublicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: serverTrust.serverPublicKeyEd25519 }, format: 'jwk' });
  const serverPublicKeyResolver = serverTrust.serverSigningKeyset
    ? createActionDecisionPublicKeyResolver(serverTrust.serverSigningKeyset)
    : undefined;
  const activeSkill = await activeSkillAuthorization(
    task.target.provider, task.workspaceId, String(workspace.repositoryAgentId || ''), config,
  );
  const activeBundleId = activeSkill?.bundleId ?? null;
  try {
    assertTaskSkillPin(task.skillBundle, activeSkill);
  } catch (error) {
    await fabric.postTaskEvent(task.taskId, 'failed', {
      phase: 'preflight',
      code: taskSkillPinFailureCode(error),
      taskBundleId: task.skillBundle?.bundleId || null,
      localBundleId: activeBundleId,
    }).catch(() => undefined);
    throw error;
  }
  await fabric.postTaskEvent(task.taskId, 'started', {
    bundleId: task.skillBundle?.bundleId || null,
    bundleHash: task.skillBundle?.bundleHash || null,
  });
  const heartbeats: Promise<unknown>[] = [];
  const heartbeat = setInterval(() => {
    heartbeats.push(fabric.postTaskEvent(task.taskId, 'lease_extended', { taskId: task.taskId }).catch(() => undefined));
  }, Math.max(15_000, Math.floor(leaseSeconds * 500)));
  let receipt;
  try {
    const repositoryKnowledge = task.skillBundle && workspace.repositoryBindingId && workspace.repositoryAgentId
      && task.authority.writePaths.length === 0 && task.authority.commands.length === 0
      && task.authority.network === 'deny' && task.authority.readPaths.includes('.')
      ? await installedRepositoryKnowledge(workspace, task.target.provider) : null;
    const requiredSkillFiles = await requiredSkillFilesForTask(task, workspace.path);
    receipt = await executeTask({
      task, policy: taskPolicy, workspace: workspace.path, relayStateDirectory: resolve(dharmaHome(), 'relay'), serverPublicKey,
      ...(repositoryKnowledge && activeSkill ? { verifiedRepositoryKnowledge: {
        organizationId: config.organizationId, workspaceId: workspace.workspaceId, provider: task.target.provider,
        bundleId: activeSkill.bundleId, bundleHash: activeSkill.bundleHash,
        catalogBytes: repositoryKnowledge.catalogBytes, manifestBytes: repositoryKnowledge.manifestBytes,
      } } : {}),
      requiredSkillFiles,
      ...(activeSkill ? { verifiedSkillBundle: { bundleId: activeSkill.bundleId, bundleHash: activeSkill.bundleHash } } : {}),
      ...(serverPublicKeyResolver ? { serverPublicKeyResolver } : {}),
      ...(registeredCommandSandbox ? { registeredCommandSandbox } : {}),
      commandPolicy,
      receiptStore: new FileTaskReceiptStore(resolve(dharmaHome(), 'relay', 'receipts')),
      ...(task.actionDecision ? {
        actionDecisions: {
          resolvePublicKey: config.serverSigningKeyset
            ? createActionDecisionPublicKeyResolver(config.serverSigningKeyset)
            : () => null,
        },
      } : {}),
    });
  } finally {
    clearInterval(heartbeat);
    await Promise.allSettled(heartbeats);
  }
  const summary = {
    status: receipt.status, branch: receipt.branch,
    response: taskResponsePreview(receipt),
    commandResults: receipt.commandResults.map(({ commandId, exitCode, signal, timedOut, stdoutSha256, stderrSha256 }) => ({ commandId, exitCode, signal, timedOut, stdoutSha256, stderrSha256 })),
    startedAt: receipt.startedAt, completedAt: receipt.completedAt,
    // The sandbox the task was admitted with, as the receipt records it (revision 2 receipts only).
    ...(receipt.commandSandbox ? { commandSandbox: receipt.commandSandbox } : {}),
    ...(receipt.changedFileCount === undefined ? {} : { changedFileCount: receipt.changedFileCount }),
  };
  const collectedAt = receipt.completedAt;
  const prepared = receipt.status === 'completed' && task.skillBundle
    ? prepareSignedTaskTrajectory({
      policy: taskPolicy, task, receipt, taskReceiptHash: `sha256:${'0'.repeat(64)}`, collectedAt,
      workspace, device: config, activeSkill,
      // The receipt is durable and retry-idempotent. Its start time is after
      // the first successful local bundle verification, so it is also the
      // stable verification timestamp for a recovered trajectory.
      activeSkillVerifiedAt: receipt.startedAt,
    })
    : null;
  if (prepared) await stageSignedTaskTrajectoryRecovery(task.taskId, workspace.workspaceId, taskPolicy, prepared);
  await postTaskOutcome({
    task,
    receipt,
    payload: {
      ...summary,
      ...(prepared ? { trajectoryCapsuleHash: prepared.capsule.capsuleHash } : {}),
    },
    postEnforcement: (decisionId, acknowledgement) => fabric.postActionEnforcement(decisionId, acknowledgement),
    postEvent: (taskId, eventType, payload) => fabric.postTaskEvent(taskId, eventType, payload),
  });
  let trajectory = null;
  if (receipt.status === 'completed' && task.skillBundle) {
    const finalized = await finalizeRecoveredSignedTaskTrajectories(
      fabric,
      taskPolicy,
      task.taskId,
    );
    trajectory = finalized[0]?.trajectory || null;
    if (!trajectory) throw new Error('Task completion did not return a recoverable server receipt.');
  }
  const failureCategory = receipt.commandResults.find((result) => result.commandId.startsWith('provider.'))?.failureCategory ?? null;
  return { ok: true, taskId: task.taskId, receipt: summary, trajectory, failureCategory };
  });
  } catch (error) {
    if (error instanceof Error && error.message === 'Timed out waiting for the workspace skill activation lock.') {
      await fabric.postTaskEvent(task.taskId, 'failed', {
        phase: 'coordination',
        code: 'skill_activation_lock_timeout',
      }).catch(() => undefined);
    }
    throw error;
  } finally {
    clearInterval(waitingHeartbeat);
    await Promise.allSettled(waitingHeartbeats);
  }
}

async function runOneTask(flags: Map<string, string | boolean>): Promise<Output> {
  const policyPath = resolve(required(flags, 'policy'));
  const requestedWorkspaceId = typeof flags.get('workspace-id') === 'string' ? String(flags.get('workspace-id')) : undefined;
  const records = await registry();
  const config = await readDeviceConfig();
  const selectedWorkspace = requestedWorkspaceId
    ? records.find(item => item.workspaceId === requestedWorkspaceId
      && resolve(item.path, '.dharma', 'approved-policy.json') === policyPath)
    : config
      ? selectDeviceWorkspace(records, {
        organizationId: config.organizationId, deviceId: config.deviceId, path: dirname(dirname(policyPath)),
      })
      : null;
  if (!selectedWorkspace) throw new Error('Task policy must be the canonical policy of one registered workspace.');
  const studyTaskId = studyTaskIdFromFlags(flags, selectedWorkspace.workspaceId);
  const policy = await loadVerifiedWorkspacePolicy(policyPath, selectedWorkspace.workspaceId);
  const fabric = await client();
  const recoveredTaskTrajectories = studyTaskId ? [] : await finalizeRecoveredSignedTaskTrajectories(
    fabric, policy,
  );
  const result = await executeOneTask(fabric, Number(flags.get('lease-seconds') || 120),
    studyTaskId ? { taskId: studyTaskId, workspaceId: selectedWorkspace.workspaceId } : undefined);
  return recoveredTaskTrajectories.length ? { ...result, recoveredTaskTrajectories } : result;
}

export function nativeSkillDirectory(
  provider: ProviderId,
  env: NodeJS.ProcessEnv = process.env,
  home = homedir(),
) {
  if (provider === 'codex') return resolve(env.CODEX_HOME || resolve(home, '.codex'), 'skills');
  if (provider === 'claude') return resolve(env.CLAUDE_CONFIG_DIR || resolve(home, '.claude'), 'skills');
  if (provider === 'hermes') return resolve(env.HERMES_HOME || resolve(home, '.hermes'), 'skills');
  return resolve(env.AGY_CONFIG_DIR || resolve(home, '.gemini', 'antigravity-cli'), 'plugins', 'dharma-agent-fabric', 'skills');
}

export async function requiredSkillFilesForTask(
  task: Pick<TaskEnvelope, 'workspaceId' | 'requiredSkills' | 'target'>,
  workspace: string,
  options: { env?: NodeJS.ProcessEnv; home?: string } = {},
) {
  if (task.target.provider !== 'claude' || !task.requiredSkills?.length) return [];
  const root = await nativeSkillDirectoryForWorkspace({
    provider: 'claude', workspaceId: task.workspaceId, workspace, ...options,
  }).catch(() => null);
  if (!root) return [];
  const active = resolve(root, '.dharma-managed', 'workspaces', task.workspaceId, 'active');
  const files = await Promise.all(task.requiredSkills.map(skill => signedActiveSkillFile(active, skill)));
  return files.filter(file => file !== null);
}

// The native copy is mutable and carries an ownership marker, so only the
// receipt-pinned active tree can be checked against the signed content hash.
// A skill that fails the check is left out, and the task runner then fails the task.
async function signedActiveSkillFile(active: string, required: { skillId: string; contentHash: string }) {
  let staging: string | null = null;
  try {
    const bundle = JSON.parse(await readFile(resolve(active, 'AUTHORIZATION.json'), 'utf8')) as SkillBundle;
    const signed = bundle.skills.find(skill => skill.skillId === required.skillId);
    if (!signed) return null;
    const directory = resolve(active, required.skillId);
    // contentHash covers the directory name, and a remediation skill is signed
    // under its source directory, not its skill id, so hash a copy with that name.
    const signedName = basename(signed.path);
    let tree = directory;
    if (signedName !== required.skillId) {
      staging = await mkdtemp(resolve(tmpdir(), 'dharma-skill-hash-'));
      tree = resolve(staging, signedName);
      await cp(directory, tree, { recursive: true });
    }
    const actual = await contentHash(tree, currentBootstrapHostScope());
    return actual === required.contentHash ? { skillId: required.skillId, path: resolve(directory, 'SKILL.md') } : null;
  } catch {
    return null;
  } finally {
    if (staging) await rm(staging, { recursive: true, force: true }).catch(() => undefined);
  }
}

function projectNativeSkillDirectory(provider: ProviderId, workspace: string) {
  return provider === 'codex' ? resolve(workspace, '.agents', 'skills')
    : provider === 'claude' ? resolve(workspace, '.claude', 'skills') : null;
}

async function assertProjectSkillPathHasNoLinks(projectRoot: string) {
  for (const path of [dirname(projectRoot), projectRoot, resolve(projectRoot, 'dharma-agent-fabric')]) {
    try {
      const metadata = await lstat(path);
      if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
        throw new Error('Repository-native skill path must not contain a link or non-directory.');
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
}

function activeBundlePointerPath(root: string, workspaceId: string) {
  return resolve(root, '.dharma-managed', 'workspaces', workspaceId, 'ACTIVE_BUNDLE');
}

async function activeBundleIsClearBaseline(root: string, workspaceId: string) {
  try {
    const manifest = JSON.parse(await readFile(resolve(root, '.dharma-managed', 'workspaces', workspaceId,
      'active', 'BUNDLE.json'), 'utf8')) as { skillIds?: unknown };
    return Array.isArray(manifest.skillIds) && manifest.skillIds.length === 0;
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

const escapeGitExcludePattern = (value: string) => value.replace(/[*?[\\]/g, '\\$&');

// A project skill root sits inside the repository's working tree. The installed skill folders and the
// managed state, which holds signed receipts with organization, device and workspace identifiers, are
// kept out of commits through the repository's local exclude file. Git never commits or shares that
// file, and it leaves skills the repository already tracks in the same folder untouched.
export async function excludeProjectSkillStateFromGit(input: {
  workspace: string;
  nativeSkillDirectory: string;
  skillIds: readonly string[];
}) {
  const excludePath = await gitValue(input.workspace, ['rev-parse', '--git-path', 'info/exclude']);
  if (!excludePath) return;
  const prefix = await gitValue(input.workspace, ['rev-parse', '--show-prefix']) ?? '';
  const root = posix.join('/', escapeGitExcludePattern(prefix),
    escapeGitExcludePattern(relative(input.workspace, input.nativeSkillDirectory).split(/[\\/]/).join('/')));
  const entries = [`${root}/.dharma-managed/`, `${root}/.dharma-activation-*`,
    ...input.skillIds.map(skillId => `${root}/${escapeGitExcludePattern(skillId)}/`)];
  const path = resolve(input.workspace, excludePath);
  let existing = '';
  try { existing = await readFile(path, 'utf8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const present = new Set(existing.split(/\r?\n/).map(line => line.trim()));
  const missing = [...new Set(entries)].filter(entry => !present.has(entry));
  if (!missing.length) return;
  const header = '# Dharma Agent Fabric managed skill state';
  const lines = [...(present.has(header) ? [] : [header]), ...missing];
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${existing && !existing.endsWith('\n') ? '\n' : ''}${lines.join('\n')}\n`, { flag: 'a' });
}

// `skills sync --install-scope project` installs into the workspace's own skill root, so the skill
// is visible only to sessions in that workspace. Later syncs and the relay find it there through the
// protected anchor. The user root must not keep active skills for the workspace, or the server would
// record them as replaced while they stay visible to every session.
export async function projectSkillInstallDirectory(input: {
  provider: ProviderId;
  workspaceId: string;
  workspace: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
}) {
  const projectRoot = projectNativeSkillDirectory(input.provider, input.workspace);
  if (!projectRoot) throw new Error('The project install scope supports only codex and claude.');
  await assertProjectSkillPathHasNoLinks(projectRoot);
  const userRoot = nativeSkillDirectory(input.provider, input.env, input.home);
  if (resolve(userRoot) !== resolve(projectRoot)
    && await pathExistsOrThrow(activeBundlePointerPath(userRoot, input.workspaceId))
    && !await activeBundleIsClearBaseline(userRoot, input.workspaceId)) {
    throw new Error('The user skill root still holds active skills for this workspace. Roll the workspace back to a clear bundle before a project install.');
  }
  return projectRoot;
}

// The server checks a receipt's previous bundle against the bundle it last accepted for this
// endpoint. A skill root with no active pointer has no local ancestor, so the protected anchor names
// it. It is named only when a visible user or project root holds the anchored bundle and receipt and
// that root is a clear baseline; otherwise the server would record skills as replaced while they stay
// active somewhere, so this fails closed. With no anchor, the endpoint has no known previous bundle
// only if no other native root is active for the workspace; otherwise this also fails closed.
export async function endpointAncestorBundleId(input: {
  provider: ProviderId;
  workspaceId: string;
  workspace?: string;
  destination: string;
  anchor: { bundleId: string; receiptHash: string } | null;
  env?: NodeJS.ProcessEnv;
  home?: string;
}): Promise<string | null> {
  if (await pathExistsOrThrow(activeBundlePointerPath(input.destination, input.workspaceId))) return null;
  const roots = [nativeSkillDirectory(input.provider, input.env, input.home),
    input.workspace ? projectNativeSkillDirectory(input.provider, input.workspace) : null]
    .filter((root): root is string => root !== null && resolve(root) !== resolve(input.destination));
  if (input.anchor) {
    const anchored = await nativeSkillRootMatchingAuthorization({ roots, workspaceId: input.workspaceId,
      bundleId: input.anchor.bundleId, receiptHash: input.anchor.receiptHash });
    if (!anchored) {
      throw new Error('The endpoint anchored previous bundle is not active in a visible skill root. Use supported skill recovery.');
    }
    if (!await activeBundleIsClearBaseline(anchored, input.workspaceId)) {
      throw new Error('The endpoint anchored previous bundle still holds active skills in another skill root. Roll the workspace back to a clear bundle first.');
    }
    return input.anchor.bundleId;
  }
  for (const root of roots) {
    if (await pathExistsOrThrow(activeBundlePointerPath(root, input.workspaceId))) {
      throw new Error('The skill root holds no active bundle and the endpoint previous bundle is not anchored in secure storage. Use supported skill recovery.');
    }
  }
  return null;
}

export async function nativeSkillDirectoryForWorkspace(input: {
  provider: ProviderId;
  workspaceId: string;
  workspace?: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
}) {
  const globalRoot = nativeSkillDirectory(input.provider, input.env, input.home);
  const globalPointer = resolve(globalRoot, '.dharma-managed', 'workspaces', input.workspaceId, 'ACTIVE_BUNDLE');
  const globalActive = await pathExists(globalPointer);
  const registered = (await registry()).find((item) => item.workspaceId === input.workspaceId);
  const workspace = input.workspace || registered?.path;
  if (!workspace) return globalRoot;
  const projectRoot = projectNativeSkillDirectory(input.provider, workspace);
  if (projectRoot) {
    await assertProjectSkillPathHasNoLinks(projectRoot);
    const projectPointer = resolve(projectRoot, '.dharma-managed', 'workspaces', input.workspaceId, 'ACTIVE_BUNDLE');
    const projectActive = await pathExists(projectPointer);
    if (globalActive && projectActive && registered?.repositoryAgentId) {
      const config = await readDeviceConfig();
      if (config?.organizationId === registered.organizationId) {
        const anchor = await loadActiveSkillAuthorizationAnchor({
          config, workspaceId: input.workspaceId, organizationAgentId: registered.repositoryAgentId,
          provider: input.provider, fresh: true,
          hostScope: currentBootstrapHostScope(),
        });
        if (anchor) {
          const matching = await nativeSkillRootMatchingAuthorization({
            roots: [projectRoot, globalRoot], workspaceId: input.workspaceId,
            bundleId: anchor.bundleId, receiptHash: anchor.receiptHash,
          });
          if (!matching) throw new Error('Neither native skill root matches the protected active authorization. Use supported skill recovery.');
          return matching;
        }
      }
    }
    if (globalActive) return globalRoot;
    if (projectActive) return projectRoot;
  }
  if (globalActive) return globalRoot;
  const markerPath = resolve(globalRoot, 'dharma-agent-fabric', '.dharma-agent-fabric.json');
  if (!await pathExists(markerPath)) return globalRoot;
  const marker = JSON.parse(await readFile(markerPath, 'utf8')) as { workspaceId?: unknown };
  if (marker.workspaceId === input.workspaceId) return globalRoot;
  // Providers without a project-native directory retain the global root, where
  // signed ownership checks reject incompatible activation without hiding other providers' readiness.
  if (!projectRoot) return globalRoot;
  return projectRoot;
}

export async function nativeSkillRootMatchingAuthorization(input: {
  roots: readonly string[];
  workspaceId: string;
  bundleId: string;
  receiptHash: string;
}): Promise<string | null> {
  for (const root of input.roots) {
    try {
      const managed = resolve(root, '.dharma-managed', 'workspaces', input.workspaceId);
      const [pointer, receiptBytes] = await Promise.all([
        readFile(resolve(managed, 'ACTIVE_BUNDLE'), 'utf8'),
        readFile(resolve(managed, 'active', 'INSTALL_RECEIPT.json'), 'utf8'),
      ]);
      const receipt = JSON.parse(receiptBytes) as { bundleId?: unknown; receiptHash?: unknown };
      if (pointer.trim() === input.bundleId
        && receipt.bundleId === input.bundleId
        && receipt.receiptHash === input.receiptHash) return root;
    } catch (error) {
      if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return null;
}

function claudeReadOnlyCommandRules() {
  const launcher = './.dharma/bin/dharma';
  return [
    'Bash(git rev-parse --is-inside-work-tree)',
    'Bash(git remote get-url origin)',
    'Bash(node --version)',
    `Bash(${launcher} --version)`,
    `Bash(${launcher} --help)`,
    `Bash(${launcher} status --diagnostic)`,
    `Bash(${launcher} repositories status --repo . --json)`,
    `Bash(${launcher} providers list)`,
    `Bash(${launcher} skills verify --provider claude --workspace .)`,
    `Bash(${launcher} evidence preview --workspace . --provider claude --policy .dharma/approved-policy.json --maximum-sessions 20)`,
    `Bash(${launcher} relay probe)`,
    `Bash(${launcher} organization status --json)`,
    `Bash(${launcher} agents list --json)`,
    `Bash(${launcher} experiments list --json)`,
    `Bash(${launcher} failures list --json)`,
    `Bash(${launcher} remediations list --json)`,
    `Bash(${launcher} skills list --json)`,
    `Bash(${launcher} usage list --json)`,
  ];
}

export async function installClaudeReadOnlyProjectPermissions(workspaceInput: string) {
  const workspace = await realpath(workspaceInput);
  const settingsPath = resolve(workspace, '.claude', 'settings.local.json');
  let settings: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(await readFile(settingsPath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Claude project settings must be a JSON object.');
    }
    settings = parsed as Record<string, unknown>;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const existingPermissions = settings.permissions;
  if (existingPermissions !== undefined
    && (!existingPermissions || typeof existingPermissions !== 'object' || Array.isArray(existingPermissions))) {
    throw new Error('Claude project permissions must be a JSON object.');
  }
  const permissions = (existingPermissions || {}) as Record<string, unknown>;
  if (permissions.allow !== undefined
    && (!Array.isArray(permissions.allow) || permissions.allow.some((rule) => typeof rule !== 'string'))) {
    throw new Error('Claude project permission allow rules must be a string array.');
  }
  const existingAllow = (permissions.allow || []) as string[];
  const requiredAllow = claudeReadOnlyCommandRules();
  const allow = [...new Set([...existingAllow, ...requiredAllow])];
  await writeJsonAtomic(settingsPath, {
    ...settings,
    permissions: { ...permissions, allow },
  });
  return {
    path: '.claude/settings.local.json',
    addedRules: requiredAllow.filter((rule) => !existingAllow.includes(rule)).length,
    totalRules: allow.length,
    scope: 'read_only_agent_fabric_completion',
  };
}

type HermesSkillExecutor = (
  executable: string,
  argv: string[],
  options: { timeout: number; env: NodeJS.ProcessEnv; cwd: string },
) => Promise<{ stdout?: string | Buffer }>;

export async function trustHermesProject(input: {
  workspace: string;
  env?: NodeJS.ProcessEnv;
  execute?: HermesSkillExecutor;
}) {
  const workspace = await realpath(input.workspace);
  const execute = input.execute || ((executable, argv, options) => execFileAsync(executable, argv, { ...options, windowsHide: true }));
  await execute('hermes', ['skills', 'trust', workspace], {
    timeout: 30_000,
    env: providerProcessEnvironment(input.env),
    cwd: workspace,
  });
  return { workspace, trusted: true };
}

export async function installNativeAgentFabricBootstrap(input: {
  provider: ProviderId;
  workspace: string;
  workspaceId: string;
  organizationId: string;
  hqUrl: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  executeHermes?: HermesSkillExecutor;
}) {
  const root = await nativeSkillDirectoryForWorkspace({
    provider: input.provider, workspaceId: input.workspaceId, workspace: input.workspace,
    env: input.env, home: input.home,
  });
  const skillRoot = resolve(root, 'dharma-agent-fabric');
  const marker = resolve(skillRoot, '.dharma-agent-fabric-bootstrap.json');
  const ownershipPath = resolve(skillRoot, '.dharma-agent-fabric.json');
  let signed = false;
  let installerManaged = false;
  if (await pathExists(ownershipPath)) {
    const ownership = JSON.parse(await readFile(ownershipPath, 'utf8')) as Record<string, unknown>;
    signed = ownership.workspaceId === input.workspaceId
      && ownership.skillId === 'dharma-agent-fabric' && typeof ownership.bundleId === 'string';
    installerManaged = ownership.workspaceId === input.workspaceId
      && ownership.managedBy === 'dharma-agent-fabric' && Object.keys(ownership).length === 2;
  }
  if (await pathExists(skillRoot) && !await pathExists(marker) && !signed && !installerManaged) {
    throw new Error(`Refusing to replace an unmanaged ${input.provider} skill at ${skillRoot}.`);
  }
  const projectPermissions = input.provider === 'claude'
    ? await installClaudeReadOnlyProjectPermissions(input.workspace)
    : null;
  if (signed) {
    if (!await pathExists(resolve(skillRoot, 'SKILL.md'))) throw new Error('Signed native skill is missing its instructions.');
    return { provider: input.provider, nativeSkillDirectory: root,
      skillPath: resolve(skillRoot, 'SKILL.md'), activation: 'next_session' as const,
      verified: true, projectPermissions };
  }
  const operatingContract = await loadAgentFabricOnboardingContract();
  const skill = `---
name: dharma-agent-fabric
description: Connect the current repository to Dharma Agent Fabric for signed tasks, bounded evidence, and verified skill releases.
---

${operatingContract.markdown}
`;
  await mkdir(skillRoot, { recursive: true, mode: 0o700 });
  await writeFile(resolve(skillRoot, 'SKILL.md'), skill, { mode: 0o600 });
  await writeFile(marker, `${JSON.stringify({
    schema: 'dharma.native-skill-bootstrap/v2',
    managedBy: 'dharma-agent-fabric',
    provider: input.provider,
    hqUrl: input.hqUrl,
    operatingContractSha256: operatingContract.sha256,
    installedAt: new Date().toISOString(),
  }, null, 2)}\n`, { mode: 0o600 });
  if (input.provider === 'agy') await activateAgyPlugin({ env: input.env, home: input.home });
  if (input.provider === 'hermes') {
    await trustHermesProject({
      workspace: input.workspace,
      env: input.env,
      execute: input.executeHermes,
    });
  }
  return {
    provider: input.provider,
    nativeSkillDirectory: root,
    skillPath: resolve(skillRoot, 'SKILL.md'),
    activation: input.provider === 'agy' ? 'manual_invocation_required' : 'next_session',
    verified: await pathExists(resolve(skillRoot, 'SKILL.md')) && await pathExists(marker),
    projectPermissions,
  };
}

type NativeBootstrapCapability = { provider: string; skillInstall: string };
type NativeBootstrapInstaller = typeof installNativeAgentFabricBootstrap;

export async function installAvailableNativeAgentFabricBootstraps(input: {
  providers: NativeBootstrapCapability[];
  workspace: string;
  workspaceId: string;
  organizationId: string;
  hqUrl: string;
  install?: NativeBootstrapInstaller;
}) {
  const install = input.install || installNativeAgentFabricBootstrap;
  const installed: Awaited<ReturnType<NativeBootstrapInstaller>>[] = [];
  const failures: Array<{ provider: string; code: 'native_skill_install_failed'; message: string }> = [];
  for (const capability of input.providers) {
    if (capability.skillInstall === 'unavailable') continue;
    try {
      installed.push(await install({
        provider: capability.provider as ProviderId,
        workspace: input.workspace,
        workspaceId: input.workspaceId,
        organizationId: input.organizationId,
        hqUrl: input.hqUrl,
      }));
    } catch (error) {
      failures.push({
        provider: capability.provider,
        code: 'native_skill_install_failed',
        message: error instanceof Error ? error.message : 'Native skill installation failed.',
      });
    }
  }
  return { installed, failures };
}

export async function verifyAgentFabricSkillInstallation(input: {
  provider: ProviderId;
  workspace: string;
  env?: NodeJS.ProcessEnv;
  home?: string;
  listAgyPlugins?: (
    executable: string,
    argv: string[],
    options: { timeout: number; env: NodeJS.ProcessEnv },
  ) => Promise<{ stdout: string | Buffer }>;
  listHermesSkills?: HermesSkillExecutor;
}) {
  const workspace = await realpath(input.workspace);
  const repositorySkillPath = resolve(workspace, '.agents', 'skills', 'dharma-agent-fabric', 'SKILL.md');
  const connectionPath = resolve(workspace, '.dharma', 'agent-fabric.json');
  const repositoryInstalled = await pathExists(repositorySkillPath) && await pathExists(connectionPath);
  let workspaceId: string | undefined;
  let organizationAgentId: string | undefined;
  try {
    const connection = JSON.parse(await readFile(connectionPath, 'utf8')) as { workspaceId?: unknown };
    if (typeof connection.workspaceId === 'string') {
      workspaceId = connection.workspaceId;
      organizationAgentId = (await registry()).find((item) => item.workspaceId === workspaceId)?.repositoryAgentId || undefined;
    }
  } catch {}
  const nativeRoot = workspaceId
    ? await nativeSkillDirectoryForWorkspace({ provider: input.provider, workspaceId, workspace, env: input.env, home: input.home })
    : nativeSkillDirectory(input.provider, input.env, input.home);
  const nativeSkillPath = resolve(nativeRoot, 'dharma-agent-fabric', 'SKILL.md');
  const nativeBootstrapMarkerPath = resolve(nativeRoot, 'dharma-agent-fabric', '.dharma-agent-fabric-bootstrap.json');
  const nativeSignedMarkerPath = resolve(nativeRoot, 'dharma-agent-fabric', '.dharma-agent-fabric.json');
  let bootstrapManaged = false;
  if (await pathExists(nativeSkillPath) && await pathExists(nativeBootstrapMarkerPath)) {
    try {
      const marker = JSON.parse(await readFile(nativeBootstrapMarkerPath, 'utf8')) as Record<string, unknown>;
      bootstrapManaged = marker.managedBy === 'dharma-agent-fabric'
        && marker.provider === input.provider
        && ['dharma.native-skill-bootstrap/v1', 'dharma.native-skill-bootstrap/v2'].includes(String(marker.schema));
    } catch {}
  }
  let signedMarkerBundleId: string | null = null;
  if (workspaceId && await pathExists(nativeSkillPath) && await pathExists(nativeSignedMarkerPath)) {
    try {
      const marker = JSON.parse(await readFile(nativeSignedMarkerPath, 'utf8')) as Record<string, unknown>;
      if (marker.skillId === 'dharma-agent-fabric'
        && marker.workspaceId === workspaceId
        && typeof marker.bundleId === 'string'
        && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(marker.bundleId)) {
        signedMarkerBundleId = marker.bundleId;
      }
    } catch {}
  }
  const nativeManaged = bootstrapManaged || Boolean(signedMarkerBundleId);
  const nativeInstalled = nativeManaged;
  let nativeDiscovered = ['agy', 'hermes'].includes(input.provider) ? false : nativeInstalled;
  if (input.provider === 'agy' && nativeInstalled) {
    try {
      const listAgyPlugins = input.listAgyPlugins
        || ((executable: string, argv: string[], options: { timeout: number; env: NodeJS.ProcessEnv }) => (
          execFileAsync(executable, argv, { ...options, windowsHide: true })
        ));
      const { stdout } = await listAgyPlugins('agy', ['plugin', 'list'], {
        timeout: 30_000,
        env: providerProcessEnvironment(input.env),
      });
      const list = JSON.parse(String(stdout)) as { imports?: unknown };
      nativeDiscovered = Array.isArray(list.imports) && list.imports.some((item) => {
        if (!item || typeof item !== 'object') return false;
        const plugin = item as Record<string, unknown>;
        return plugin.name === 'dharma-agent-fabric'
          && Array.isArray(plugin.components)
          && plugin.components.includes('skills');
      });
    } catch {}
  }
  if (input.provider === 'hermes' && nativeInstalled) {
    try {
      const listHermesSkills = input.listHermesSkills
        || ((executable: string, argv: string[], options: { timeout: number; env: NodeJS.ProcessEnv; cwd: string }) => (
          execFileAsync(executable, argv, { ...options, windowsHide: true })
        ));
      const { stdout } = await listHermesSkills('hermes', ['skills', 'list', '--source', 'local', '--enabled-only'], {
        timeout: 30_000,
        env: providerProcessEnvironment(input.env),
        cwd: workspace,
      });
      nativeDiscovered = /\bdharma-agent-fabric\b/.test(String(stdout || ''));
    } catch {}
  }
  const bootstrapReady = repositoryInstalled && nativeInstalled && nativeDiscovered;
  const config = await readDeviceConfig();
  const activeAuthorization = workspaceId && organizationAgentId && config
    ? await activeSkillAuthorization(input.provider, workspaceId, organizationAgentId, config)
    : null;
  const activeBundleId = activeAuthorization?.bundleId ?? null;
  let activationAttested = !['agy', 'hermes'].includes(input.provider) ? nativeInstalled : false;
  if (['agy', 'hermes'].includes(input.provider) && activeBundleId && workspaceId) {
    try {
      const receipt = JSON.parse(await readFile(resolve(
        nativeRoot,
        '.dharma-managed',
        'workspaces',
        workspaceId,
        'active',
        'INSTALL_RECEIPT.json',
      ), 'utf8')) as { checks?: unknown };
      activationAttested = Array.isArray(receipt.checks) && receipt.checks.some((item) => (
        item && typeof item === 'object'
        && (item as Record<string, unknown>).name === `provider:${input.provider}:activation`
        && (item as Record<string, unknown>).status === 'pass'
      ));
    } catch {}
  }
  const signedOwnershipMatchesActive = !signedMarkerBundleId || signedMarkerBundleId === activeBundleId;
  const signedLifecycleReady = bootstrapReady
    && activationAttested
    && Boolean(activeBundleId)
    && signedOwnershipMatchesActive;
  return {
    provider: input.provider,
    ready: bootstrapReady,
    verificationScope: signedLifecycleReady ? 'signed_lifecycle' : 'generic_bootstrap',
    bootstrapReady,
    signedLifecycleReady,
    repositoryInstalled,
    nativeInstalled,
    nativeManaged,
    nativeDiscovered,
    activationAttested,
    repositorySkillPath,
    connectionPath,
    nativeSkillPath,
    workspaceId: workspaceId || null,
    activeBundleId,
    activeBundleHash: activeAuthorization?.bundleHash ?? null,
    signedMarkerBundleId,
    activation: input.provider === 'agy' ? (activationAttested ? 'attested' : 'manual_invocation_required') : 'next_session',
    nextAction: input.provider === 'agy' && bootstrapReady && !activationAttested
        ? 'The Agy bootstrap is installed and discoverable. A signed remediation bundle must include and pass the content-bound activation challenge before full lifecycle support is reported.'
      : input.provider === 'hermes' && bootstrapReady && !activationAttested
        ? 'The Hermes bootstrap is installed, the project is trusted, and the skill is discoverable. A signed remediation bundle must pass Hermes discovery before full lifecycle support is reported.'
      : bootstrapReady
        ? `Start a new ${input.provider} session from ${workspace} and invoke the dharma-agent-fabric skill.`
      : 'Run dharma onboard again from the repository root.',
  };
}

export async function attestHermesSkillBundleActivation(input: {
  bundle: SkillBundle;
  workspace: string;
  nativeSkillDirectory?: string;
  env?: NodeJS.ProcessEnv;
  execute?: HermesSkillExecutor;
}) {
  if (input.bundle.skills.length === 0) {
    return {
      name: 'provider:hermes:activation',
      status: 'unavailable' as const,
      details: 'The signed bundle contains no Hermes skill content to discover.',
    };
  }
  const workspace = await realpath(input.workspace);
  const execute = input.execute || ((executable, argv, options) => execFileAsync(executable, argv, { ...options, windowsHide: true }));
  await trustHermesProject({ workspace, env: input.env, execute });
  let stdout: string | Buffer | undefined;
  try {
    ({ stdout } = await execute('hermes', ['skills', 'list', '--source', 'local', '--enabled-only'], {
      timeout: 30_000,
      env: {
        ...providerProcessEnvironment(input.env),
        // Hermes renders a Rich table even when stdout is not a TTY. Give it
        // enough width to preserve signed skill IDs for exact attestation.
        COLUMNS: '1000',
      },
      cwd: workspace,
    }));
  } catch (error) {
    return {
      name: 'provider:hermes:activation',
      status: 'fail' as const,
      details: error instanceof Error ? `Hermes skill discovery failed: ${error.message}`.slice(0, 1_000) : 'Hermes skill discovery failed.',
    };
  }
  const listing = String(stdout || '');
  const nativeRoot = input.nativeSkillDirectory || nativeSkillDirectory('hermes', input.env);
  const discoveryNames = await Promise.all(input.bundle.skills.map(async (skill) => {
    try {
      const content = await readFile(resolve(nativeRoot, skill.skillId, 'SKILL.md'), 'utf8');
      const frontmatter = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1] || '';
      const nameLine = frontmatter.match(/(?:^|\r?\n)name:\s*(?:"([^"]+)"|'([^']+)'|([^\r\n#]+))/);
      const declaredName = (nameLine?.[1] || nameLine?.[2] || nameLine?.[3] || '').trim();
      if (/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(declaredName)) {
        return { skillId: skill.skillId, names: [skill.skillId, declaredName] };
      }
    } catch {}
    return { skillId: skill.skillId, names: [skill.skillId] };
  }));
  const missing = discoveryNames
    .filter(({ names }) => !names.some((name) => listing.includes(name)))
    .map(({ skillId }) => skillId);
  if (missing.length) {
    return {
      name: 'provider:hermes:activation',
      status: 'fail' as const,
      details: `Hermes did not discover the installed signed skill${missing.length === 1 ? '' : 's'}: ${missing.join(', ')}`,
    };
  }
  return {
    name: 'provider:hermes:activation',
    status: 'pass' as const,
    details: `Hermes discovered ${input.bundle.skills.length} installed signed skill${input.bundle.skills.length === 1 ? '' : 's'} in the trusted workspace.`,
  };
}

type AgyPluginExecutor = (
  executable: string,
  argv: string[],
  options: { timeout: number; env: NodeJS.ProcessEnv },
) => Promise<unknown>;

// What the mcp_config.json repair did, for the provider:agy:activation check details.
export type AgyMcpConfigRepair = {
  status: 'none' | 'unchanged' | 'repaired' | 'skipped' | 'failed';
  details: string | null;
};

export async function activateAgyPlugin(input: {
  env?: NodeJS.ProcessEnv;
  home?: string;
  execute?: AgyPluginExecutor;
  rename?: (from: string, to: string) => Promise<void>;
  sleep?: (milliseconds: number) => Promise<void>;
  platform?: NodeJS.Platform;
} = {}): Promise<{ mcpConfigRepair: AgyMcpConfigRepair }> {
  await ensureAgyReadOnlyAttestationPermission({ env: input.env, home: input.home });
  const root = resolve(nativeSkillDirectory('agy', input.env, input.home), '..');
  const execute = input.execute || ((executable, argv, options) => execFileAsync(executable, argv, { ...options, windowsHide: true }));
  const options = { timeout: 30_000, env: providerProcessEnvironment(input.env) };
  await mkdir(root, { recursive: true, mode: 0o700 });
  const manifest = resolve(root, 'plugin.json');
  try { await access(manifest); }
  catch { await writeFile(manifest, `${JSON.stringify({ name: 'dharma-agent-fabric' }, null, 2)}\n`, { mode: 0o600 }); }
  const mcpConfigRepair = await repairAgyPluginMcpServers(root, {
    rename: input.rename,
    sleep: input.sleep,
    platform: input.platform,
  });
  try {
    await execute('agy', ['plugin', 'validate', root], options);
    await execute('agy', ['plugin', 'install', root], options);
    await execute('agy', ['plugin', 'enable', 'dharma-agent-fabric'], options);
  } catch (error) {
    // Name the repair first: the activation check keeps only the first 1,000 characters.
    if (mcpConfigRepair.details && error instanceof Error) throw new Error(`${mcpConfigRepair.details} ${error.message}`);
    throw error;
  }
  return { mcpConfigRepair };
}

// Agy reads plugin MCP servers from mcp_config.json. Some Agy releases reject a server
// that has neither `command` (stdio) nor `serverUrl` (HTTP), so a Claude-style `url`
// fails `agy plugin validate` and with it the whole activation. Agy 1.5.26 reads `url`
// and `serverUrl` and only warns about Claude's `type` and `note`, so a repaired server
// gets `serverUrl`, keeps `url` and every other field, and loses `type: "http"` and
// `note`. The repair is best effort: a file it cannot read, parse or save stays as it
// is, `agy plugin validate` decides whether the plugin is valid, and the outcome goes
// into the provider:agy:activation check details.
async function repairAgyPluginMcpServers(root: string, renameDependencies: DemoStateRenameDependencies): Promise<AgyMcpConfigRepair> {
  await removeStaleAgyMcpConfigTemporaryFiles(root);
  const path = resolve(root, 'mcp_config.json');
  const skipped = (reason: string): AgyMcpConfigRepair => ({
    status: 'skipped',
    details: `Agy plugin mcp_config.json repair skipped: ${reason}; Agy validation judged the file as it is.`,
  });
  let text: string;
  try { text = await readFile(path, 'utf8'); }
  catch (error) {
    const code = fileErrorCode(error);
    return code === 'ENOENT' ? { status: 'none', details: null } : skipped(`the file could not be read (${code})`);
  }
  let config: unknown;
  try { config = parseAgyJsonc(text); }
  catch { return skipped('the file is not valid JSON or JSONC'); }
  if (!config || typeof config !== 'object' || Array.isArray(config)) return skipped('the file is not a JSON object');
  const servers = (config as { mcpServers?: unknown }).mcpServers;
  if (servers === undefined) return { status: 'unchanged', details: null };
  if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return skipped('mcpServers is not an object');
  const repairedNames: string[] = [];
  const repaired = Object.fromEntries(Object.entries(servers).map(([name, server]) => {
    if (!server || typeof server !== 'object' || Array.isArray(server)) return [name, server];
    const fields = server as Record<string, unknown>;
    if (typeof fields.url !== 'string' || 'command' in fields || 'serverUrl' in fields) return [name, server];
    // Agy has no SSE transport; leave any other `type` for validation to report.
    if (fields.type !== undefined && fields.type !== 'http') return [name, server];
    const { type: _type, note: _note, ...rest } = fields;
    repairedNames.push(name);
    return [name, { ...rest, serverUrl: fields.url }];
  }));
  if (repairedNames.length === 0) return { status: 'unchanged', details: null };
  const temporary = resolve(root, `.mcp_config.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify({ ...config, mcpServers: repaired }, null, 2)}\n`, { mode: 0o600 });
    // Defender or the search indexer can hold the file for a moment on Windows.
    await renameDemoStateFile(temporary, path, renameDependencies);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => {});
    return {
      status: 'failed',
      details: `Agy plugin mcp_config.json repair failed: ${fileErrorCode(error)}; Agy validation ran on the original file.`,
    };
  }
  return {
    status: 'repaired',
    details: `Agy plugin mcp_config.json repair added serverUrl to ${repairedNames.join(', ').slice(0, 200)}.`,
  };
}

// A temporary file from an interrupted repair is not part of the plugin.
async function removeStaleAgyMcpConfigTemporaryFiles(root: string) {
  let names: string[];
  try { names = await readdir(root); }
  catch { return; }
  await Promise.all(names
    .filter((name) => /^\.mcp_config\.[^\\/]+\.tmp$/.test(name))
    .map((name) => rm(resolve(root, name), { force: true }).catch(() => {})));
}

// Only the error code: a file system message would carry local paths into the check details.
function fileErrorCode(error: unknown) {
  const code = error && typeof error === 'object' ? (error as NodeJS.ErrnoException).code : undefined;
  return typeof code === 'string' && /^[A-Z0-9_]{1,32}$/.test(code) ? code : 'unknown error';
}

// Agy accepts mcp_config.json with a UTF-8 byte order mark, comments and trailing commas.
function parseAgyJsonc(text: string): unknown {
  const source = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  try { return JSON.parse(source); } catch { /* read it as JSONC below */ }
  let output = '';
  for (let index = 0; index < source.length; index += 1) {
    const char = source.charAt(index);
    const next = source.charAt(index + 1);
    if (char === '"') {
      let end = index + 1;
      while (end < source.length && source.charAt(end) !== '"') end += source.charAt(end) === '\\' ? 2 : 1;
      output += source.slice(index, end + 1);
      index = end;
    } else if (char === '/' && next === '/') {
      const end = source.indexOf('\n', index);
      index = end < 0 ? source.length : end - 1;
    } else if (char === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2);
      if (end < 0) throw new SyntaxError('Unterminated comment in JSONC.');
      index = end + 1;
    } else {
      if (char === '}' || char === ']') {
        const trimmed = output.trimEnd();
        if (trimmed.endsWith(',')) output = trimmed.slice(0, -1);
      }
      output += char;
    }
  }
  return JSON.parse(output);
}

const AGY_ATTESTATION_PERMISSION = 'command(git status)';
const AGY_ACTIVATION_TOKEN = /^Dharma activation token: `(sha256:[a-f0-9]{64})`$/m;

export async function ensureAgyReadOnlyAttestationPermission(input: {
  env?: NodeJS.ProcessEnv;
  home?: string;
} = {}) {
  const configRoot = resolve(
    input.env?.AGY_CONFIG_DIR || resolve(input.home || homedir(), '.gemini', 'antigravity-cli'),
  );
  const settingsPath = resolve(configRoot, 'settings.json');
  await mkdir(configRoot, { recursive: true, mode: 0o700 });
  let settings: Record<string, unknown> = {};
  if (await pathExists(settingsPath)) {
    const parsed = JSON.parse(await readFile(settingsPath, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Agy settings must be a JSON object before Dharma can add its read-only preflight permission.');
    }
    settings = parsed as Record<string, unknown>;
  }
  const permissions = settings.permissions && typeof settings.permissions === 'object' && !Array.isArray(settings.permissions)
    ? settings.permissions as Record<string, unknown>
    : {};
  const current = permissions.allow;
  if (current !== undefined && (!Array.isArray(current) || current.some((item) => typeof item !== 'string'))) {
    throw new Error('Agy permissions.allow must be a string array.');
  }
  const allow = [...new Set([...(Array.isArray(current) ? current : []), AGY_ATTESTATION_PERMISSION])];
  if (Array.isArray(current) && current.length === allow.length) {
    return { changed: false, settingsPath, permission: AGY_ATTESTATION_PERMISSION };
  }
  const updated = { ...settings, permissions: { ...permissions, allow } };
  const temporary = resolve(configRoot, `.settings.${randomUUID()}.tmp`);
  await writeFile(temporary, `${JSON.stringify(updated, null, 2)}\n`, { mode: 0o600 });
  await rename(temporary, settingsPath);
  return { changed: true, settingsPath, permission: AGY_ATTESTATION_PERMISSION };
}

type AgyAttestationExecutor = (
  executable: string,
  argv: string[],
  options: { timeout: number; env: NodeJS.ProcessEnv; cwd: string },
) => Promise<{ stdout: string | Buffer }>;

function parseAgyStructuredResponse(stdout: string | Buffer): Record<string, unknown> | null {
  try {
    const outer = JSON.parse(String(stdout)) as Record<string, unknown>;
    if (outer.status !== 'SUCCESS' || typeof outer.response !== 'string') return null;
    const match = outer.response.match(/\{[\s\S]*\}/);
    if (!match) return null;
    const value = JSON.parse(match[0]) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export async function attestAgySkillActivation(input: {
  skillId: string;
  skillPath: string;
  workspace: string;
  challenge?: string;
  env?: NodeJS.ProcessEnv;
  execute?: AgyAttestationExecutor;
}) {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(input.skillId)) {
    throw new Error('Agy activation skill identifier is invalid.');
  }
  const skill = await readFile(input.skillPath, 'utf8');
  const token = skill.match(AGY_ACTIVATION_TOKEN)?.[1];
  if (!token) {
    return {
      name: 'provider:agy:activation',
      status: 'unavailable' as const,
      details: `Signed skill ${input.skillId} does not contain a Dharma activation token.`,
    };
  }
  const challenge = input.challenge || randomUUID();
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(challenge)) throw new Error('Agy activation challenge is invalid.');
  const schema = JSON.stringify({
    type: 'object',
    additionalProperties: false,
    required: ['challenge', 'activationToken'],
    properties: {
      challenge: { type: 'string' },
      activationToken: { type: 'string' },
    },
  });
  // Agy 1.6 shows its model only the name and the place of the skill, so the model has to open that one file.
  const prompt = `/${input.skillId}\nDharma activation attestation. If the text of the skill ${input.skillId} is not in this conversation, read only its SKILL.md from your list of installed skills. Use no other tool and read no other file. If the skill is not in your list, leave activationToken empty. Return only JSON with fields challenge and activationToken. Challenge: ${challenge}`;
  const execute = input.execute || ((executable, argv, options) => execFileAsync(executable, argv, { ...options, windowsHide: true }));
  // A fixed name stops working when Agy drops that model; its own default does not.
  const model = input.env?.DHARMA_AGY_ATTEST_MODEL;
  let stdout: string | Buffer;
  try {
    ({ stdout } = await execute('agy', [
      '--new-project',
      '--print', prompt,
      '--output-format', 'json',
      '--json-schema', schema,
      ...(model ? ['--model', model] : []),
      '--mode', 'plan',
      '--sandbox',
      '--print-timeout', '180s',
    ], {
      timeout: 210_000,
      env: providerProcessEnvironment(input.env),
      cwd: await realpath(input.workspace),
    }));
  } catch (error) {
    return {
      name: 'provider:agy:activation',
      status: 'fail' as const,
      details: error instanceof Error ? `Agy activation process failed: ${error.message}`.slice(0, 1_000) : 'Agy activation process failed.',
    };
  }
  const response = parseAgyStructuredResponse(stdout);
  if (!response || response.challenge !== challenge) {
    return {
      name: 'provider:agy:activation',
      status: 'fail' as const,
      details: 'Agy did not return the fresh activation challenge.',
    };
  }
  if (response.activationToken !== token) {
    return {
      name: 'provider:agy:activation',
      status: 'fail' as const,
      details: 'Agy returned an activation token that does not match the installed signed skill.',
    };
  }
  return {
    name: 'provider:agy:activation',
    status: 'pass' as const,
    details: `Agy loaded ${input.skillId} and returned a fresh content-bound challenge.`,
  };
}

export async function attestAgySkillBundleActivation(input: {
  bundle: SkillBundle;
  nativeSkillDirectory: string;
  workspace: string;
  activate?: () => Promise<{ mcpConfigRepair: AgyMcpConfigRepair }>;
  execute?: AgyAttestationExecutor;
}) {
  if (input.bundle.skills.length === 0) {
    return {
      name: 'provider:agy:activation',
      status: 'unavailable' as const,
      details: 'The signed bundle contains no Agy skill content to attest.',
    };
  }
  const { mcpConfigRepair } = await (input.activate || (() => activateAgyPlugin()))();
  for (const skill of input.bundle.skills) {
    const check = await attestAgySkillActivation({
      skillId: skill.skillId,
      skillPath: resolve(input.nativeSkillDirectory, skill.skillId, 'SKILL.md'),
      workspace: input.workspace,
      execute: input.execute,
    });
    if (check.status !== 'pass') return withAgyMcpConfigRepairDetails(check, mcpConfigRepair);
  }
  return withAgyMcpConfigRepairDetails({
    name: 'provider:agy:activation',
    status: 'pass' as const,
    details: `Agy loaded ${input.bundle.skills.length} signed skill${input.bundle.skills.length === 1 ? '' : 's'} with fresh content-bound challenges.`,
  }, mcpConfigRepair);
}

function withAgyMcpConfigRepairDetails<T extends { details: string }>(check: T, repair: AgyMcpConfigRepair): T {
  if (!repair.details) return check;
  const note = repair.details.slice(0, 400);
  return { ...check, details: `${check.details.slice(0, 1_000 - note.length - 1)} ${note}` };
}

function containedInlinePath(root: string, value: string) {
  if (!value || value.includes('\\') || isAbsolute(value)) throw new Error('Inline skill file path is invalid.');
  const segments = value.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..')) throw new Error('Inline skill file path is invalid.');
  const candidate = resolve(root, ...segments);
  const route = relative(resolve(root), candidate);
  if (route === '..' || route.startsWith('../') || route.startsWith('..\\') || isAbsolute(route)) {
    throw new Error('Inline skill file path escapes its skill root.');
  }
  return candidate;
}

export async function materializeInlineSkillFiles(bundle: SkillBundle, sourceRoot: string, assertCurrent: () => void = () => {}) {
  assertCurrent();
  if (bundle.operation === 'clear') return false;
  const inline = bundle.skills.map((skill) => skill.files);
  if (inline.every((files) => files === undefined)) return false;
  if (!inline.every((files) => Array.isArray(files) && files.length > 0 && files.length <= 32)) {
    throw new Error('Every skill in an inline bundle must contain 1-32 signed files.');
  }
  let totalBytes = 0;
  for (const skill of bundle.skills) {
    const skillRoot = containedInlinePath(sourceRoot, skill.path);
    const seen = new Set<string>();
    for (const file of skill.files || []) {
      if (!file || typeof file.path !== 'string' || typeof file.contentBase64 !== 'string' || typeof file.sha256 !== 'string') {
        throw new Error('Inline skill file metadata is invalid.');
      }
      if (seen.has(file.path)) throw new Error('Inline skill bundle contains duplicate file paths.');
      seen.add(file.path);
      if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(file.contentBase64)) {
        throw new Error('Inline skill file encoding is invalid.');
      }
      const content = Buffer.from(file.contentBase64, 'base64');
      totalBytes += content.length;
      if (totalBytes > 1_048_576) throw new Error('Inline skill bundle exceeds the 1 MiB limit.');
      const digest = `sha256:${createHash('sha256').update(content).digest('hex')}`;
      if (digest !== file.sha256) throw new Error(`Inline skill file hash mismatch: ${file.path}`);
      const destination = containedInlinePath(skillRoot, file.path);
      assertCurrent();
      await mkdir(dirname(destination), { recursive: true, mode: 0o700 });
      assertCurrent();
      await writeFile(destination, content, { mode: 0o600 });
      assertCurrent();
    }
  }
  return true;
}

export function validateSkillBundleSources(bundle: SkillBundle) {
  if (bundle.operation === 'clear') return { inlineRequired: false, singleSource: true };
  for (const skill of bundle.skills) {
    if (!/^[a-f0-9]{40,64}$/i.test(skill.commit)) {
      throw new Error('Every skill bundle source must pin one full Git commit.');
    }
    if (!/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\.git)?$/.test(skill.repository)) {
      throw new Error('Every skill bundle source must pin one credential-free GitHub repository.');
    }
  }
  const commits = new Set(bundle.skills.map((skill) => skill.commit));
  const repositories = new Set(bundle.skills.map((skill) => skill.repository));
  const singleSource = commits.size === 1 && repositories.size === 1;
  if (!singleSource && !bundle.skills.every((skill) => Array.isArray(skill.files) && skill.files.length > 0)) {
    throw new Error('Multi-source skill bundles require signed inline files for every skill.');
  }
  return { inlineRequired: !singleSource, singleSource };
}

export async function recoverLegacySkillBundleIdAfterAuthorizationFailure(input: {
  nativeSkillDirectory: string;
  workspaceId: string;
  authorizationError: unknown;
}): Promise<string> {
  const legacyBundleId = await getLegacySkillBundleIdForUpgrade({
    hostScope: currentBootstrapHostScope(),
    nativeSkillDirectory: input.nativeSkillDirectory,
    workspaceId: input.workspaceId,
  });
  if (!legacyBundleId) throw input.authorizationError;
  return legacyBundleId;
}

export async function installedBundleIdForSkillPollAfterAuthorizationFailure(input: {
  nativeSkillDirectory: string;
  workspaceId: string;
  authorizationError: unknown;
}): Promise<string> {
  return recoverLegacySkillBundleIdAfterAuthorizationFailure(input);
}

export async function loadSkillSynchronizationPolicy(
  policyPath: string,
  workspaceId: string,
  secureStore?: SecureSecretStore,
) {
  const workspace = (await registry()).find((item) => item.workspaceId === workspaceId);
  if (!workspace) throw new Error('Skill workspace is not registered locally.');
  const [providedPath, canonicalPath] = await Promise.all([
    canonicalFilesystemPath(resolve(policyPath)),
    canonicalFilesystemPath(resolve(workspace.path, '.dharma', 'approved-policy.json')),
  ]);
  if (providedPath !== canonicalPath) {
    throw new Error('Skill synchronization requires the canonical registered workspace policy path.');
  }
  const policy = await loadOrganizationPolicy(policyPath);
  const config = await readDeviceConfig();
  if (!config || config.organizationId !== workspace.organizationId || policy.organizationId !== workspace.organizationId
    || workspace.status !== 'active') {
    throw new Error('Skill policy does not match the enrolled organization and workspace.');
  }
  verifyServerAuthorizedPolicy({ policy, publicKeyEd25519: config.serverPublicKeyEd25519,
    organizationId: config.organizationId, workspaceId });
  await assertWorkspaceAuthorizationCurrent(workspaceId, policy.serverAuthorization!);
  const enrollment = await loadDeviceEnrollmentAnchor({ config, store: secureStore, hostScope: currentBootstrapHostScope() });
  await assertWorkspaceAuthorizationCurrent(workspaceId, policy.serverAuthorization!);
  verifyServerAuthorizedPolicy({ policy, publicKeyEd25519: enrollment.serverPublicKeyEd25519,
    organizationId: config.organizationId, workspaceId });
  return { workspace, policy, config, enrollment };
}

export function parseSkillRolloutResponse(response: unknown, organizationId: string): { id: string; bundle: unknown; repositoryPackage?: unknown } | null {
  if (!response || typeof response !== 'object' || Array.isArray(response)) throw new Error('Skill rollout response is invalid.');
  const value = response as Record<string, unknown>;
  if (value.ok !== true || value.organizationId !== organizationId || !Object.hasOwn(value, 'rollout')) {
    throw new Error('Skill rollout response does not match the authenticated organization contract.');
  }
  const rollout = value.rollout;
  if (rollout === null) return null;
  if (!rollout || typeof rollout !== 'object' || Array.isArray(rollout)) throw new Error('Skill rollout response is invalid.');
  const candidate = rollout as Record<string, unknown>;
  if (typeof candidate.id !== 'string' || !candidate.id.trim() || !candidate.bundle
    || typeof candidate.bundle !== 'object' || Array.isArray(candidate.bundle)) throw new Error('Skill rollout response is invalid.');
  return rollout as { id: string; bundle: unknown; repositoryPackage?: unknown };
}

export async function prepareSkillUpdate(input: {
  workspaceId: string; provider: ProviderId; policyPath: string;
  fabric?: AgentFabricClient; store?: SecureSecretStore;
  automatic?: boolean; assertRunning?: () => void;
  installScope?: 'project';
  /** The lesson beside the repository package, which has a place and a protected record of its own. */
  skillSlot?: 'lesson';
}) {
  const { workspaceId, provider, policyPath, skillSlot } = input;
  const assertRunning = input.assertRunning || (() => {});
  assertRunning();
  const context = await loadSkillSynchronizationPolicy(policyPath, workspaceId, input.store);
  const { workspace, policy, config } = context;
  assertRunning();
  const visibleDirectory = input.installScope === 'project'
    ? await projectSkillInstallDirectory({ provider, workspaceId, workspace: workspace.path })
    : await nativeSkillDirectoryForWorkspace({ provider, workspaceId, workspace: workspace.path });
  const destination = skillSlot ? lessonPlaceDirectory(dharmaHome(), workspaceId, provider) : visibleDirectory;
  const fabric = input.fabric || await client();
  assertRunning();
  let activeBundleId: string | null;
  let legacyBaselineMigrationRequested = false;
  if (input.automatic) {
    activeBundleId = (await loadActiveSkillAuthorizationAnchor({ config, workspaceId,
      organizationAgentId: String(workspace.repositoryAgentId || ''), provider, skillSlot, store: input.store, fresh: true,
      hostScope: currentBootstrapHostScope() }))?.bundleId ?? null;
    assertRunning();
  } else {
  try {
    activeBundleId = (await activeSkillAuthorization(
      provider, workspaceId, String(workspace.repositoryAgentId || ''), config, destination,
    ))?.bundleId ?? null;
  } catch (error) {
    if (error instanceof Error && error.message === 'Skill bundle has expired.') {
      activeBundleId = (await expiredSkillAuthorizationForReplacement(
        provider, workspaceId, String(workspace.repositoryAgentId || ''), config, destination,
      ))?.bundleId ?? null;
    } else {
      activeBundleId = await installedBundleIdForSkillPollAfterAuthorizationFailure({
        nativeSkillDirectory: destination,
        workspaceId,
        authorizationError: error,
      });
      legacyBaselineMigrationRequested = true;
    }
  }
  if (activeBundleId === null) {
    const anchor = await loadActiveSkillAuthorizationAnchor({ config, workspaceId,
      organizationAgentId: String(workspace.repositoryAgentId || ''), provider, store: input.store, fresh: true,
      hostScope: currentBootstrapHostScope() });
    activeBundleId = await endpointAncestorBundleId({ provider, workspaceId, workspace: workspace.path, destination,
      anchor });
  }
  }
  const pollRequest = {
    workspaceId,
    provider,
    installedBundleId: activeBundleId,
    legacyBaselineMigrationRequested,
    repositoryPackageProtocol: 'dharma.repository-package-envelope/v1',
    ...(skillSlot ? { skillSlot } : {}),
  };
  assertRunning();
  const response = await fabric.pollSkill(pollRequest);
  assertRunning();
  // A server that does not know the lesson place answers with the release for the package place.
  if (skillSlot && (response as { skillSlot?: unknown } | null)?.skillSlot !== skillSlot) return null;
  const rollout = parseSkillRolloutResponse(response, config.organizationId);
  if (!rollout) return null;
  let bundle = rollout.bundle as SkillBundle;
  if (bundle.organizationId !== policy.organizationId || !Array.isArray(bundle.skills)
    || (bundle.operation === 'install' && bundle.skills.length === 0)
    || (bundle.operation === 'clear' && bundle.skills.length !== 0)) {
    throw new Error('Skill bundle does not match local organization policy.');
  }
  if (skillSlot && (rollout.repositoryPackage !== undefined || bundle.skills.some(skill => skill.skillId === 'dharma-agent-fabric'))) {
    throw new Error('A repository package cannot be installed as a lesson.');
  }
  const sources = validateSkillBundleSources(bundle);
  const commits = [...new Set(bundle.skills.map((skill) => skill.commit))];
  const repositories = [...new Set(bundle.skills.map((skill) => skill.repository))];
  const serverPublicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: config.serverPublicKeyEd25519 }, format: 'jwk' });
  verifySkillBundle(bundle, serverPublicKey);
  for (const [selectors, value] of [[bundle.targetSelectors.organizationAgentIds, String(workspace.repositoryAgentId || '')],
    [bundle.targetSelectors.deviceIds, config.deviceId], [bundle.targetSelectors.workspaceIds, workspaceId],
    [bundle.targetSelectors.providers, provider]] as const) {
    if (selectors.length && !selectors.includes(value as never)) throw new Error('Skill bundle does not target this enrolled endpoint.');
  }
  let repositoryDelivery: Awaited<ReturnType<typeof receiveRepositoryPackageDelivery>> | undefined;
  if (rollout.repositoryPackage !== undefined) {
    if (workspace.organizationId !== config.organizationId || policy.organizationId !== config.organizationId
      || !workspace.repositoryBindingId || !workspace.repositoryAgentId) {
      throw new Error('Repository delivery requires the enrolled organization and complete repository binding.');
    }
    const query = new URLSearchParams({ rolloutId: rollout.id, workspaceId, provider });
    const packageRoute = `/agent-fabric/skills/${encodeURIComponent(bundle.bundleId)}/repository-package`;
    const readPackagePart = async (route: string, field: 'index' | 'chunk') => {
      assertRunning();
      const part = await fabric.signedGet(route);
      assertRunning();
      if (part.ok !== true || part.organizationId !== config.organizationId || !Object.hasOwn(part, field)) {
        throw new Error('Repository delivery response does not match the authenticated route contract.');
      }
      return part[field];
    };
    repositoryDelivery = await receiveRepositoryPackageDelivery({
      envelope: rollout.repositoryPackage, bundle, serverPublicKey,
      scope: { organizationId: config.organizationId, repositoryBindingId: workspace.repositoryBindingId,
        repositoryAgentId: workspace.repositoryAgentId, deviceId: config.deviceId, workspaceId, provider },
      fetchIndex: () => readPackagePart(`${packageRoute}/index?${query}`, 'index'),
      fetchChunk: (fileIndex, chunkIndex) => readPackagePart(`${packageRoute}/chunks?${query}&fileIndex=${fileIndex}&chunkIndex=${chunkIndex}`, 'chunk'),
    });
    assertRunning();
    bundle = repositoryDelivery.bundle;
  }
  const assertCurrent = () => {
    assertRunning();
    verifyServerAuthorizedPolicy({ policy, publicKeyEd25519: config.serverPublicKeyEd25519,
      organizationId: config.organizationId, workspaceId });
    verifySkillBundle(bundle, serverPublicKey);
    repositoryDelivery?.assertCurrent();
  };
  assertCurrent();
  const sourceParent = input.automatic ? skillPreparationScopeRoot(dharmaHome(), workspaceId, provider)
    : resolve(dharmaHome(), 'relay', 'skill-sources');
  await mkdir(sourceParent, { recursive: true, mode: 0o700 });
  assertCurrent();
  const sourceRoot = await mkdtemp(resolve(sourceParent, 'attempt-'));
  try {
  assertCurrent();
  if (repositoryDelivery) {
    for (const file of repositoryDelivery.files) {
      assertCurrent();
      const target = containedInlinePath(sourceRoot, file.path);
      await mkdir(dirname(target), { recursive: true, mode: 0o700 });
      assertCurrent();
      await writeFile(target, Buffer.from(file.contentBase64, 'base64'), { mode: 0o600, flag: 'wx' });
      assertCurrent();
    }
  }
  const materializedInline = repositoryDelivery ? false : await materializeInlineSkillFiles(bundle, sourceRoot, assertCurrent);
  assertCurrent();
  if (bundle.operation === 'install' && !materializedInline && !repositoryDelivery) {
    if (!sources.singleSource) throw new Error('Multi-source skill bundles require signed inline files for every skill.');
    if (input.automatic) throw new Error('Automatic preparation requires bounded inline files or an authenticated complete repository package.');
    await rm(sourceRoot, { recursive: true, force: true });
    assertCurrent();
    await execFileAsync('git', ['clone', '--filter=blob:none', '--no-checkout', repositories[0]!, sourceRoot], { timeout: 120_000, windowsHide: true });
    assertCurrent();
    await execFileAsync('git', ['-C', sourceRoot, 'fetch', '--no-tags', '--depth=1', 'origin', commits[0]!], { timeout: 120_000, windowsHide: true });
    assertCurrent();
    await execFileAsync('git', ['-C', sourceRoot, 'checkout', '--detach', commits[0]!], { timeout: 30_000, windowsHide: true });
    assertCurrent();
  }
  for (const skill of bundle.skills) {
    const actual = await contentHash(containedInlinePath(sourceRoot, skill.path), currentBootstrapHostScope());
    assertCurrent();
    if (actual !== skill.contentHash) throw new Error('Prepared skill tree does not match the signed content hash.');
  }
  const current = await loadSkillSynchronizationPolicy(policyPath, workspaceId, input.store);
  assertCurrent();
  if (canonicalize(current) !== canonicalize(context)) throw new Error('Skill preparation scope or policy changed; retry with current authorization.');
  const projectRoot = projectNativeSkillDirectory(provider, workspace.path);
  if (projectRoot && resolve(projectRoot) === resolve(visibleDirectory)) {
    await excludeProjectSkillStateFromGit({ workspace: workspace.path, nativeSkillDirectory: visibleDirectory,
      skillIds: bundle.skills.map(skill => skill.skillId) });
    assertCurrent();
  }
  return { workspace, policy, config, destination, fabric, rollout, bundle, sourceRoot, repositoryDelivery, assertCurrent };
  } catch (error) {
    await rm(sourceRoot, { recursive: true, force: true });
    throw error;
  }
}

async function activatePreparedSkillUpdate(input: {
  prepared: NonNullable<Awaited<ReturnType<typeof prepareSkillUpdate>>>;
  workspaceId: string;
  provider: ProviderId;
  policyPath: string;
  flags: Map<string, string | boolean>;
}): Promise<{ ok: true; rolloutId: string; bundleId: string; status: string; changed: true }> {
  const { prepared, workspaceId, provider, policyPath, flags } = input;
  const { workspace, policy, config, destination, fabric, rollout, bundle, sourceRoot, repositoryDelivery } = prepared;
  try {
    const organizationApprovalId = organizationApprovalIdFor(bundle,
      typeof flags.get('approval-id') === 'string' ? String(flags.get('approval-id')) : undefined);
    const smokeCommandId = typeof flags.get('smoke-command') === 'string' ? String(flags.get('smoke-command')) : undefined;
    if ((bundle.riskClass === 'R3' || bundle.riskClass === 'R4') && !organizationApprovalId) {
      throw new SkillActivationError('approval_required',
        `${bundle.riskClass} skill bundles require organization approval; run dharma skills sync with --approval-id.`);
    }
    const previousAnchor = await loadActiveSkillAuthorizationAnchor({
      config,
      workspaceId,
      organizationAgentId: String(workspace.repositoryAgentId || ''),
      provider,
      hostScope: currentBootstrapHostScope(),
    });
    const endpointPreviousBundleId = await endpointAncestorBundleId({ provider, workspaceId, workspace: workspace.path,
      destination, anchor: previousAnchor });
    const identity = await enrolledDeviceIdentity(config);
    const devicePrivateKey = createPrivateKey({ key: identity.privateJwk, format: 'jwk' });
    repositoryDelivery?.assertCurrent();
    const current = await loadSkillSynchronizationPolicy(policyPath, workspaceId);
    if (canonicalize(current.policy) !== canonicalize(policy)
      || canonicalize(current.workspace) !== canonicalize(workspace)
      || canonicalize(current.config) !== canonicalize(config)) {
      throw new Error('Skill synchronization scope or policy changed before activation; retry with current authorization.');
    }
    repositoryDelivery?.assertCurrent();
    const receipt = await installSkillBundle({
      hostScope: currentBootstrapHostScope(),
      bundle,
      sourceDirectory: sourceRoot,
      nativeSkillDirectory: destination,
      // A smoke check runs through a launcher that gives it the explicit command environment.
      policy: smokeCommandId ? smokeCommandPolicy(policy, smokeCommandId) : policy,
      serverPublicKey: createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: config.serverPublicKeyEd25519 }, format: 'jwk' }),
      devicePrivateKey,
      deviceId: config.deviceId,
      organizationAgentId: String(workspace.repositoryAgentId || ''),
      workspaceId,
      provider,
      smokeCommandId,
      organizationApprovalId,
      ...(provider === 'agy' ? {
        providerActivationCheck: () => attestAgySkillBundleActivation({
          bundle,
          nativeSkillDirectory: destination,
          workspace: workspace.path,
        }),
      } : provider === 'hermes' ? {
        providerActivationCheck: () => attestHermesSkillBundleActivation({
          bundle,
          workspace: workspace.path,
          nativeSkillDirectory: destination,
        }),
      } : {}),
    });
    const restoreAnchor = async () => {
      if (previousAnchor) {
        await saveActiveSkillAuthorizationAnchor({
          config,
          workspaceId,
          organizationAgentId: previousAnchor.organizationAgentId,
          provider,
          bundleId: previousAnchor.bundleId,
          receiptHash: previousAnchor.receiptHash,
          activatedAt: previousAnchor.activatedAt,
          expiresAt: previousAnchor.expiresAt,
          hostScope: currentBootstrapHostScope(),
        });
      } else {
        await deleteActiveSkillAuthorizationAnchor({ config, workspaceId, provider, hostScope: currentBootstrapHostScope() });
      }
    };
    const recoverLocalInstallation = async (error: unknown): Promise<never> => {
      const recoveryErrors: unknown[] = [];
      try {
        await rollbackUnconfirmedSkillBundle({
          hostScope: currentBootstrapHostScope(),
          nativeSkillDirectory: destination,
          workspaceId,
          receipt,
        });
      } catch (rollbackError) {
        recoveryErrors.push(rollbackError);
      }
      try {
        await restoreAnchor();
      } catch (anchorError) {
        recoveryErrors.push(anchorError);
      }
      if (recoveryErrors.length) {
        throw new AggregateError([error, ...recoveryErrors], 'Skill installation failed and local recovery was incomplete.');
      }
      throw error;
    };
    // The posted and anchored receipt names the endpoint's ancestor; local restore keeps `receipt`.
    let signedReceipt = receipt;
    try {
      const reanchor = () => reanchorFirstInstallReceipt({ receipt, endpointPreviousBundleId,
        nativeSkillDirectory: destination, workspaceId, devicePrivateKey });
      const hostScope = currentBootstrapHostScope();
      signedReceipt = hostScope ? await hostScope.step(reanchor) : await reanchor();
      if (signedReceipt.status === 'active') {
        await saveActiveSkillAuthorizationAnchor({
          config,
          workspaceId,
          organizationAgentId: String(workspace.repositoryAgentId || ''),
          provider,
          bundleId: signedReceipt.bundleId,
          receiptHash: signedReceipt.receiptHash,
          activatedAt: signedReceipt.completedAt,
          expiresAt: bundle.expiresAt ?? null,
          hostScope: currentBootstrapHostScope(),
        });
      }
    } catch (error) {
      await recoverLocalInstallation(error);
    }
    try {
      await fabric.postInstallReceipt(bundle.bundleId, rollout.id, signedReceipt);
    } catch (error) {
      if (isDefinitiveAgentFabricRejection(error)) await recoverLocalInstallation(error);
      throw error;
    }
    return { ok: true, rolloutId: rollout.id, bundleId: bundle.bundleId, status: receipt.status, changed: true };
  } finally {
    await rm(sourceRoot, { recursive: true, force: true });
  }
}

function skillInstallScope(flags: Map<string, string | boolean>, provider: ProviderId): 'project' | undefined {
  if (!flags.has('install-scope')) return undefined;
  if (flags.get('install-scope') !== 'project') throw new Error('Skill install scope must be project.');
  if (!projectNativeSkillDirectory(provider, '.')) throw new Error('The project install scope supports only codex and claude.');
  return 'project';
}

export async function skillSync(flags: Map<string, string | boolean>, dryRunStore?: SecureSecretStore): Promise<Output> {
  if (flags.has('dry-run') && flags.has('apply')) {
    throw new Error('Skill sync cannot combine --dry-run and --apply.');
  }
  const workspaceId = required(flags, 'workspace-id');
  const providerValue = required(flags, 'provider');
  if (!isLocalProviderId(providerValue)) throw new Error('Skill provider must be codex, claude, agy, or hermes.');
  const provider = providerValue as ProviderId;
  const installScope = skillInstallScope(flags, provider);
  if (flags.has('dry-run')) {
    await loadSkillSynchronizationPolicy(required(flags, 'policy'), workspaceId, dryRunStore);
    return { ok: true, dryRun: true, changed: false, workspaceId, provider,
      networkPerformed: false, installedBundleChanged: false, rolloutReadiness: 'not_checked' };
  }
  return withWorkspaceSkillActivationLock(workspaceId, provider, async () => {
    const policyPath = required(flags, 'policy');
    const prepared = await prepareSkillUpdate({ workspaceId, provider, policyPath, installScope });
    if (!prepared) return { ok: true, rollout: null, changed: false };
    return activatePreparedSkillUpdate({ prepared, workspaceId, provider, policyPath, flags });
  });
}

/**
 * Installs, replaces or takes away the lesson beside the repository package, and returns the release that it installed.
 * Without a package the lesson arrives as the only release, so only a computer that holds a package or a lesson asks.
 */
export async function synchronizeLesson(input: { workspace: WorkspaceRecord; provider: ProviderId; policyPath: string;
  fabric: AgentFabricClient; store?: SecureSecretStore }): Promise<string | null> {
  const { provider, policyPath, fabric, store } = input;
  const workspaceId = input.workspace.workspaceId;
  if (provider !== 'codex' && provider !== 'claude') return null;
  const shared = await nativeSkillDirectoryForWorkspace({ provider, workspaceId, workspace: input.workspace.path });
  const place = { place: lessonPlaceDirectory(dharmaHome(), workspaceId, provider), directory: shared, workspaceId, provider,
    organizationAgentId: String(input.workspace.repositoryAgentId || ''), store,
    postReceipt: (rolloutId: string, receipt: InstallReceipt) => fabric.postInstallReceipt(receipt.bundleId, rolloutId, receipt) };
  const enrolled = await pathExists(unconfirmedLessonPath(place.place)) ? await readDeviceConfig() : null;
  const confirmed = enrolled && await settleLesson({ ...place, config: enrolled });
  if (!await pathExists(resolve(shared, '.dharma-managed', 'workspaces', workspaceId, 'active', 'dharma-agent-fabric'))
    && !await pathExists(activeBundlePointerPath(place.place, workspaceId))) return confirmed;
  const prepared = await prepareSkillUpdate({ workspaceId, provider, policyPath, fabric, store, automatic: true, skillSlot: 'lesson' });
  if (!prepared) {
    await showLessons(place);
    return confirmed;
  }
  const { bundle, config } = prepared;
  try {
    const identity = await enrolledDeviceIdentity(config, store);
    prepared.assertCurrent();
    await installLesson({ ...place, config, bundle, rolloutId: prepared.rollout.id, sourceDirectory: prepared.sourceRoot, policy: prepared.policy,
      organizationApprovalId: organizationApprovalIdFor(bundle),
      serverPublicKey: createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: config.serverPublicKeyEd25519 }, format: 'jwk' }),
      devicePrivateKey: createPrivateKey({ key: identity.privateJwk, format: 'jwk' }) });
    return bundle.bundleId;
  } finally {
    await rm(prepared.sourceRoot, { recursive: true, force: true });
  }
}

async function installedRepositoryKnowledge(workspace: WorkspaceRecord, selectedProvider?: ProviderId) {
  const config = await readDeviceConfig();
  if (!config || config.organizationId !== workspace.organizationId || !workspace.repositoryBindingId || !workspace.repositoryAgentId) {
    throw new Error('Installed repository knowledge requires current enrolled workspace scope.');
  }
  const identity = await enrolledDeviceIdentity(config);
  const enrollment = await loadDeviceEnrollmentAnchor({ config, hostScope: currentBootstrapHostScope() });
  if (identity.publicKeyEd25519 !== enrollment.devicePublicKeyEd25519) throw new Error('Installed knowledge device identity mismatch.');
  const organizationAgentId = workspace.repositoryAgentId;
  return selectInstalledRepositoryKnowledge({ organizationId: config.organizationId,
    repositoryBindingId: workspace.repositoryBindingId, repositoryAgentId: organizationAgentId,
    loadProvider: async provider => {
      if (selectedProvider && provider !== selectedProvider) return null;
      const root = await nativeSkillDirectoryForWorkspace({
        provider, workspaceId: workspace.workspaceId, workspace: workspace.path,
      });
      if (!await pathExistsOrThrow(resolve(root, '.dharma-managed/workspaces', workspace.workspaceId, 'ACTIVE_BUNDLE'))) return null;
      const anchorInput = { config, workspaceId: workspace.workspaceId, organizationAgentId, provider,
        hostScope: currentBootstrapHostScope() };
      const active = await loadActiveSkillAuthorizationAnchor(anchorInput);
      if (!active) throw new Error('Installed knowledge release lacks a protected authorization anchor.');
      const read = (expectedReceiptHash: string) => readVerifiedRepositoryKnowledge({
        hostScope: currentBootstrapHostScope(),
        nativeSkillDirectory: root, workspaceId: workspace.workspaceId, provider,
        organizationId: config.organizationId, organizationAgentId, deviceId: config.deviceId,
        serverPublicKey: createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: enrollment.serverPublicKeyEd25519 }, format: 'jwk' }),
        devicePublicKey: createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: identity.publicKeyEd25519 }, format: 'jwk' }), expectedReceiptHash,
      });
      try { return await read(active.receiptHash); }
      catch (error) {
        if (!(error instanceof Error) || error.message !== 'Active bundle receipt is not the current protected authorization.') throw error;
        const refreshed = await loadActiveSkillAuthorizationAnchor({ ...anchorInput, fresh: true });
        if (!refreshed) throw error;
        return read(refreshed.receiptHash);
      }
    } });
}

// A fresh preparation or the relay's cached one: both install through activatePreparedSkillUpdate.
type PreparedSkillUpdate = NonNullable<Awaited<ReturnType<typeof prepareSkillUpdate>>>
  | NonNullable<Awaited<ReturnType<typeof takeCachedSkillUpdate>>>;

/** Setup's own activation result, in the record the relay keeps, so `dharma status` and the wait read it. */
async function recordSetupSkillActivation(workspaceId: string, provider: ProviderId,
  result: Omit<SkillActivationResult, 'at'>) {
  const previous = await readRelaySkillActivationState(dharmaHome(), workspaceId);
  const at = new Date().toISOString();
  await writeJsonAtomic(relaySkillActivationPath(dharmaHome(), workspaceId), {
    schema: 'dharma.relay-skill-activation/v1', workspaceId, updatedAt: at,
    counters: previous?.counters ?? { preparationsCompleted: 0, preparationFailures: 0, activationsCompleted: 0, activationFailures: 0 },
    providers: { ...previous?.providers,
      [provider]: nextSkillActivationResult(previous?.providers[provider], { at, ...result }) },
  });
}

async function takeCachedSkillUpdate(input: {
  workspaceId: string;
  provider: ProviderId;
  policyPath: string;
  fabric: AgentFabricClient;
}) {
  const context = await loadSkillSynchronizationPolicy(input.policyPath, input.workspaceId);
  const { workspace, policy, config } = context;
  if (!workspace.repositoryAgentId) return null;
  const cached = await takeSkillPreparationCache({ home: dharmaHome(), workspaceId: input.workspaceId,
    provider: input.provider, organizationId: config.organizationId, deviceId: config.deviceId,
    repositoryAgentId: workspace.repositoryAgentId, repositoryBindingId: workspace.repositoryBindingId ?? null,
    policyHash: sha256(canonicalize(policy)), assertCurrent: () => {
      verifyServerAuthorizedPolicy({ policy, publicKeyEd25519: config.serverPublicKeyEd25519,
        organizationId: config.organizationId, workspaceId: input.workspaceId });
    } });
  if (!cached) return null;
  try {
    const bundle = cached.record.bundle as SkillBundle;
    const serverPublicKey = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: config.serverPublicKeyEd25519 }, format: 'jwk' });
    verifySkillBundle(bundle, serverPublicKey);
    for (const skill of bundle.skills) {
      if (await contentHash(containedInlinePath(cached.sourceRoot, skill.path), currentBootstrapHostScope()) !== skill.contentHash) {
        throw new Error('Cached skill tree does not match the signed content hash.');
      }
    }
    return { workspace, policy, config, destination: await nativeSkillDirectoryForWorkspace({
      provider: input.provider, workspaceId: input.workspaceId, workspace: workspace.path,
    }), fabric: input.fabric,
      rollout: { id: String(cached.record.rolloutId), bundle }, bundle, sourceRoot: cached.sourceRoot,
      repositoryDelivery: undefined, assertCurrent: () => verifySkillBundle(bundle, serverPublicKey) };
  } catch (error) {
    await rm(cached.sourceRoot, { recursive: true, force: true });
    throw error;
  }
}

function relayChildFailurePath() { return resolve(dharmaHome(), 'relay', 'last-child-failure.json'); }

// The relay process stays up while its repository loop fails, so relay.pid alone reads as healthy.
async function currentSessionOpenFailure() {
  const read = (path: string) => readFile(path, 'utf8')
    .then(value => JSON.parse(value) as Record<string, unknown>).catch(() => null);
  const relay = resolve(dharmaHome(), 'relay');
  const config = await read(configPath());
  const pid = await readFile(resolve(relay, 'relay.pid'), 'utf8').then(value => Number(value.trim())).catch(() => 0);
  const pidState = await stat(resolve(relay, 'relay.pid')).catch(() => null);
  // Session open is device-wide, so a later success in any workspace ends the failure.
  let failure: ReturnType<typeof currentRepositoryRelayFailure> = null, latestSuccess = 0;
  for (const workspaceId of await readdir(resolve(relay, 'repositories')).catch(() => [] as string[])) {
    if (!UUID_PATTERN.test(workspaceId)) continue;
    const repository = resolve(relay, 'repositories', workspaceId);
    for (const name of ['last-successful-poll.json', 'last-session-open.json']) {
      const at = repositoryRelayTimestampMs((await read(resolve(repository, name)))?.at);
      if (at !== null && at > latestSuccess) latestSuccess = at;
    }
    const current = currentRepositoryRelayFailure({ receipt: await read(resolve(repository, 'last-failure.json')),
      organizationId: String(config?.organizationId), deviceId: String(config?.deviceId), workspaceId, pid,
      relayPidMtimeMs: pidState?.mtimeMs ?? null, relayPidCtimeMs: pidState?.ctimeMs ?? null, lastSuccessfulPollAt: null });
    // The workspace policy check before session open reads the same enrollment anchor; only its known codes count here.
    const opening = current?.stage === 'session_open' || (current?.stage === 'policy_verification' && Boolean(current.failureCode));
    if (current && opening && (!failure || Date.parse(String(current.at)) > Date.parse(String(failure.at)))) {
      failure = current;
    }
  }
  if (!failure || !(Date.parse(String(failure.at)) > latestSuccess)) return null;
  const remedy = await relayOpenFailureRemedyForHost(failure.failureCode);
  return { code: failure.failureCode ?? 'repository_relay_failed',
    at: failure.at, stage: failure.stage, category: failure.category, ...(remedy ? { remedy } : {}) };
}

// Each failed loop of the running relay, per workspace, from the bounded failure-history.json (#514).
async function currentRepositoryRelayFailureHistories() {
  const read = (path: string) => readFile(path, 'utf8').then(value => JSON.parse(value) as unknown).catch(() => null);
  const relay = resolve(dharmaHome(), 'relay');
  const config = await read(configPath()) as Record<string, unknown> | null;
  const pid = await readFile(resolve(relay, 'relay.pid'), 'utf8').then(value => Number(value.trim())).catch(() => 0);
  const pidState = await stat(resolve(relay, 'relay.pid')).catch(() => null);
  const histories = new Map<string, RepositoryRelayFailureHistory>();
  for (const workspaceId of await readdir(resolve(relay, 'repositories')).catch(() => [] as string[])) {
    if (!UUID_PATTERN.test(workspaceId)) continue;
    const history = currentRepositoryRelayFailureHistory({
      record: await read(resolve(relay, 'repositories', workspaceId, 'failure-history.json')),
      organizationId: String(config?.organizationId), deviceId: String(config?.deviceId), workspaceId, pid,
      relayPidMtimeMs: pidState?.mtimeMs ?? null, relayPidCtimeMs: pidState?.ctimeMs ?? null });
    if (history) histories.set(workspaceId, history);
  }
  return histories;
}

// One failed loop leaves the latest-failure receipt and adds the failure to the bounded workspace history.
async function recordRepositoryRelayFailure(event: RepositoryRelayObservation, binding: { organizationId: string;
  deviceId: string; pid: number; relayPidMtimeMs: number; relayPidCtimeMs: number }) {
  const workspaceId = event.workspaceId!;
  const repository = resolve(dharmaHome(), 'relay', 'repositories', workspaceId);
  // The receipt keeps the time of the stage line it records.
  await writeJsonAtomic(resolve(repository, 'last-failure.json'), repositoryRelayFailureReceipt(event, binding, event.at));
  const previous = await readFile(resolve(repository, 'failure-history.json'), 'utf8')
    .then(value => JSON.parse(value) as unknown).catch(() => null);
  const history = appendRepositoryRelayFailureHistory(previous, event, { ...binding, workspaceId });
  if (history) await writeJsonAtomic(resolve(repository, 'failure-history.json'), history);
}

async function relayStart(flags: Map<string, string | boolean>,
  startup: { workspaceId: string | null; leased: boolean } = { workspaceId: null, leased: false }): Promise<Output> {
  const anchor = resolve(required(flags, 'policy'));
  relaySessionCaptureSettings(flags);
  const config = await readDeviceConfig();
  if (!config) throw new Error('Relay requires current enrollment.');
  const declared = await loadOrganizationPolicy(anchor);
  const rows = await registry();
  const selected = rows.find(row => row.workspaceId === declared.serverAuthorization?.workspaceId
    && row.organizationId === config.organizationId && resolve(row.path, '.dharma', 'approved-policy.json') === anchor);
  if (!selected) throw new Error('Relay policy must be the canonical policy of one registered workspace.');
  startup.workspaceId = selected.workspaceId;
  const authorized = await selectRepositoryRelayRegistrations(rows, config, loadOrganizationPolicy);
  if (!authorized.some(row => row.workspaceId === selected.workspaceId && row.policyPath === anchor)) {
    throw new Error('Relay policy is not registered to this enrolled device.');
  }
  // A replay state ahead of this file, or an expired authorization, does not stop the
  // start: the workspace loop renews it and verifies again before any work runs.
  await loadVerifiedWorkspacePolicyUnlessReplayAhead(anchor, selected.workspaceId);
  const release = await acquireRelayProcessLease();
  startup.leased = true;
  // One start line that says whether this host can run registered commands. Each task that
  // names them is probed again before it runs; this line is for the operator only.
  process.stderr.write(`${registeredCommandSandboxLogLine(
    await detectRegisteredCommandSandbox({ relayStateDirectory: resolve(dharmaHome(), 'relay') }))}\n`);
  const controller = new AbortController();
  const stop = () => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  const serialized = serializeRelayWork();
  const pace: RelayPace = { emptyTaskPoll: null, taskRunning: false };
  let updateReady = false;
  try {
    if (flags.has('once')) return await relayWorkspaceLoop(flags, controller.signal, serialized);
    const updates = checkForRelayCliUpdates({ signal: controller.signal, policyPath: anchor, config, exclusive: serialized,
      handOver: () => { updateReady = true; controller.abort(); } }).catch(() => undefined);
    const relayPidState = stat(resolve(dharmaHome(), 'relay', 'relay.pid'))
      .then(value => ({ relayPidMtimeMs: value.mtimeMs, relayPidCtimeMs: value.ctimeMs }))
      .catch(() => null);
    const diagnosticWriters = new Map<string, ReturnType<typeof serializeRelayWork>>();
    // A loop failure, or an evidence failure the loop isolated, goes to that workspace's failure history.
    const recordRelayFailure = async (event: RepositoryRelayObservation) => {
      if (event.code !== 'repository_relay_failed' || !event.workspaceId || !UUID_PATTERN.test(event.workspaceId)) return;
      const pidState = await relayPidState;
      if (!pidState) return;
      let writer = diagnosticWriters.get(event.workspaceId);
      if (!writer) {
        writer = serializeRelayWork();
        diagnosticWriters.set(event.workspaceId, writer);
      }
      await writer(() => recordRepositoryRelayFailure(event, { organizationId: config.organizationId,
        deviceId: config.deviceId, pid: process.pid, ...pidState }));
    };
    await runRegisteredRepositoryRelays({ signal: controller.signal,
      credentialEpoch: () => relayCredentialEpoch(dharmaHome()), list: async () => {
      const currentConfig = await readDeviceConfig();
      if (currentConfig?.organizationId !== config.organizationId || currentConfig.deviceId !== config.deviceId) {
        throw new Error('Relay enrollment changed.');
      }
      const records = JSON.parse(await readFile(workspaceRegistryPath(), 'utf8')) as WorkspaceRecord[];
      if (!Array.isArray(records)) throw new Error('Invalid workspace registry.');
      return selectRepositoryRelayRegistrations(records, config, loadOrganizationPolicy);
    }, run: (row, signal) => relayWorkspaceLoop(new Map([...flags, ['policy', row.policyPath]]), signal, serialized, recordRelayFailure, pace),
    observe: async event => {
      process.stderr.write(`${JSON.stringify({ event: 'repository_relay', ...event })}\n`);
      await recordRelayFailure(event);
    } });
    controller.abort();
    await updates;
    return { ok: true, stopped: true, ...(updateReady ? { updateReady } : {}) };
  } finally {
    controller.abort();
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    await release();
  }
}

// A failure before the lease has no relay.pid or per-repository receipt to report it.
async function relayStartWithFailureReceipt(flags: Map<string, string | boolean>): Promise<Output> {
  const startup = { workspaceId: null as string | null, leased: false };
  try { return await relayStart(flags, startup); }
  catch (error) {
    if (!startup.leased) {
      await writeJsonAtomic(relayChildFailurePath(), relayStartFailureReceipt({ error, pid: process.pid,
        version: VERSION, workspaceId: startup.workspaceId })).catch(() => undefined);
    }
    throw error;
  }
}

/** What the workspace loops of one relay process share. Every loop asks for the tasks of the whole device. */
interface RelayPace {
  /** The last task poll that found no task, on the `performance.now()` clock. */
  emptyTaskPoll: { at: number; workspaceId: string } | null;
  taskRunning: boolean;
}

async function relayWorkspaceLoop(flags: Map<string, string | boolean>, signal: AbortSignal,
  serialized: ReturnType<typeof serializeRelayWork>,
  recordStageFailure?: (event: RepositoryRelayObservation) => Promise<void>,
  pace: RelayPace = { emptyTaskPoll: null, taskRunning: false }): Promise<Output> {
  signal.throwIfAborted();
  const policyPath = resolve(required(flags, 'policy'));
  const declaredPolicy = await loadOrganizationPolicy(policyPath);
  const declaredWorkspaceId = declaredPolicy.serverAuthorization?.workspaceId;
  const selectedWorkspace = declaredWorkspaceId
    ? (await registry()).find(item => item.workspaceId === declaredWorkspaceId
      && item.organizationId === declaredPolicy.organizationId)
    : null;
  if (!selectedWorkspace) throw new Error('Relay policy must be the canonical policy of one registered workspace.');
  if (resolve(selectedWorkspace.path, '.dharma', 'approved-policy.json') !== policyPath) {
    throw new Error('Relay policy must be the canonical policy of one registered workspace.');
  }
  let canonicalWorkspace: WorkspaceRecord = selectedWorkspace;
  const verifiedPolicy = await withRepositoryRelayStage('policy_verification',
    () => loadVerifiedWorkspacePolicyUnlessReplayAhead(policyPath, canonicalWorkspace.workspaceId));
  signal.throwIfAborted();
  const fabric = await withRepositoryRelayStage('session_open', async () => {
    const telemetry = await relayAutostartReport();
    return retrySigningControlBusy(() => client(telemetry, `relay:${canonicalWorkspace.workspaceId}`), { signal });
  });
  // The first poll receipt can follow a long task, so status needs this earlier success.
  await writeJsonAtomic(resolve(dharmaHome(), 'relay', 'repositories', canonicalWorkspace.workspaceId,
    'last-session-open.json'), { at: new Date().toISOString() }).catch(() => undefined);
  // A kill or a denied restore between the two authorization writes leaves the replay
  // state ahead of the file. One fresh server authorization repairs the pair: it takes
  // the same signature and anti-rollback checks as any sync, and the file is verified
  // again afterwards, so nothing older than the last accepted authorization can run.
  let policy = verifiedPolicy ?? await withRepositoryRelayStage('policy_verification',
    () => renewWorkspacePolicyAuthorizationForRelay(policyPath, canonicalWorkspace.workspaceId, fabric));
  const leaseSeconds = Number(flags.get('lease-seconds') || 120);
  const pollMs = Math.min(Math.max(Number(flags.get('poll-seconds') || 3), 1), 60) * 1_000;
  const sessionCapture = relaySessionCaptureSettings(flags);
  let nextSessionCaptureAt = 0;
  let sessionSegmentsSynced = 0;
  let sessionCaptureFailures = 0;
  let sessionCaptureOverruns = 0;
  let stopping = signal.aborted;
  let stopPreparation: (() => void) | undefined;
  const stop = () => { stopping = true; stopPreparation?.(); };
  let tasksCompleted = 0;
  let lastProviderFailureCategory: string | null = null;
  let taskTrajectoriesRecovered = 0;
  let evidenceResponsesCompleted = 0;
  let trajectorySyncsCompleted = 0;
  let nextPolicyRefreshAt = 0;
  const pollReceiptMs = 30_000;
  let lastPollReceiptAt = 0;
  let evidencePolicyFresh = false;
  let nextEvidenceSyncAt = 0;
  // Evidence requests are rare and stay open for minutes; an empty answer is asked again after this time.
  const idleEvidencePollMs = 60_000;
  let nextEvidencePollAt = 0;
  const repositorySourceWatcher = new RepositorySourceWatcher();
  const blockedRepositorySourceRetry = new BlockedRepositorySourceRetry();
  let repositorySourceBaselineAvailable = true;
  const publishedLocalSnapshot = ({ repositoryPackage }: WorkspaceRecord) => repositoryPackage?.publishedLocalSnapshotHash
    || (repositoryPackage?.state === 'published' && repositoryPackage.snapshotHash === repositoryPackage.localBaselineSnapshotHash
      ? repositoryPackage.snapshotHash : null);
  let publishedLocalSnapshotHash = publishedLocalSnapshot(canonicalWorkspace);
  if (canonicalWorkspace.accessMode !== 'knowledge_only' && canonicalWorkspace.repositoryPackage
    && canonicalWorkspace.repositoryBindingId && canonicalWorkspace.repositoryAgentId) {
    try {
      const recovered = await recoverPublishedLocalSourceBaseline({
        workspace: canonicalWorkspace.path, organizationId: canonicalWorkspace.organizationId,
        workspaceId: canonicalWorkspace.workspaceId, repositoryBindingId: canonicalWorkspace.repositoryBindingId,
        repositoryAgentId: canonicalWorkspace.repositoryAgentId, record: canonicalWorkspace.repositoryPackage,
      });
      if (recovered && recovered !== publishedLocalSnapshotHash) {
        publishedLocalSnapshotHash = recovered;
        canonicalWorkspace = { ...canonicalWorkspace, repositoryPackage: {
          ...canonicalWorkspace.repositoryPackage, localBaselineSnapshotHash: recovered,
          publishedLocalSnapshotHash: recovered,
        } };
        await saveWorkspaceRecord(canonicalWorkspace);
      }
    } catch { repositorySourceBaselineAvailable = false; }
  }
  try {
    const comparisonBaselineHash = canonicalWorkspace.repositoryPackage
      ? repositorySourceComparisonBaseline(canonicalWorkspace.repositoryPackage, publishedLocalSnapshotHash) : null;
    if (comparisonBaselineHash) {
      await readRepositoryPackageSnapshot(canonicalWorkspace.path, comparisonBaselineHash);
      const localHash = canonicalWorkspace.repositoryPackage?.localBaselineSnapshotHash;
      if (localHash && (localHash === comparisonBaselineHash
        || canonicalWorkspace.repositoryPackage?.pendingLocalSnapshotHash === localHash)) {
        await seedRepositorySourceWatcher({ workspace: canonicalWorkspace.path,
          organizationId: canonicalWorkspace.organizationId, workspaceId: canonicalWorkspace.workspaceId,
          repositoryBindingId: canonicalWorkspace.repositoryBindingId!,
          repositoryAgentId: canonicalWorkspace.repositoryAgentId!,
          publishedHash: comparisonBaselineHash,
          localHash,
          watcher: repositorySourceWatcher });
      }
    }
  } catch { repositorySourceBaselineAvailable = false; }
  let nextRefusalReasonAt = 0;
  let nextRepositorySourceScanAt = 0;
  let repositorySourceCandidates = 0;
  let repositorySourceFailures = 0;
  let repositorySourceState = 'not_scanned';
  let sourceScanFlight: Promise<void> | null = null;
  let sourceScanReady: { cycle: Awaited<ReturnType<typeof scanRepositorySourceChanges>> }
    | { state: 'awaiting_signed_baseline' } | { error: unknown } | null = null;
  const vault = await withRepositoryRelayStage('vault_open', () => openBootstrapVault({
    root: resolve(dharmaHome(), 'vault'),
    rawLocalDays: rawLocalRetentionDays(policy),
  }));
  if (signal.aborted) await vault.close();
  signal.throwIfAborted();
  signal.addEventListener('abort', stop, { once: true });
  if (signal.aborted) stop();
  let skillPreparationsCompleted = 0;
  let skillPreparationFailures = 0;
  let skillActivationsCompleted = 0;
  let skillActivationFailures = 0;
  const skillActivationFailuresByProvider: Partial<Record<ProviderId, number>> = {};
  // Seed from the record setup and `dharma status` read, so a relay restart does not erase the last reason.
  const skillActivationResults: Partial<Record<ProviderId, SkillActivationResult>> = {
    ...(await readRelaySkillActivationState(dharmaHome(), canonicalWorkspace.workspaceId))?.providers };
  let nextSkillActivationAt = 0;
  let nextLessonAt = 0;
  const skillPreparationPump = startSkillPreparationPump({
    // An idle loop already asks for skills once a minute below; only a running task keeps it from doing so.
    due: () => pace.taskRunning,
    prepare: async assertRunning => {
      await prepareProvidersIndependently(providerAdapters, assertRunning, async adapter => {
        assertRunning();
        const capability = (await relayProviderCapability(adapter)).capability;
        assertRunning();
        if (capability.skillInstall === 'unavailable' || !isLocalProviderId(adapter.providerId)) return;
        const provider = adapter.providerId;
        await withSkillPreparationTransaction({ home: dharmaHome(), workspaceId: canonicalWorkspace.workspaceId,
          provider, assertCurrent: assertRunning }, async () => {
          const prepared = await prepareSkillUpdate({ workspaceId: canonicalWorkspace.workspaceId,
            provider, policyPath, fabric, automatic: true, assertRunning });
          if (!prepared) { assertRunning(); return; }
          let retained = false;
          try {
            prepared.assertCurrent();
            const repositoryAgentId = prepared.workspace.repositoryAgentId;
            if (!repositoryAgentId) throw new Error('Preparation cache requires an enrolled repository agent.');
            const pendingRecord = await serializeSkillPreparationRecord({
              schema: 'dharma.skill-preparation/v1', organizationId: prepared.config.organizationId,
              deviceId: prepared.config.deviceId, workspaceId: prepared.workspace.workspaceId,
              repositoryAgentId,
              repositoryBindingId: prepared.workspace.repositoryBindingId ?? null, provider,
              policyHash: sha256(canonicalize(prepared.policy)), rolloutId: prepared.rollout.id,
              bundle: prepared.bundle, repositoryPackage: prepared.repositoryDelivery
                ? { envelope: prepared.repositoryDelivery.envelope, index: prepared.repositoryDelivery.index } : null,
              preparedAt: new Date().toISOString(), activationAuthorized: false,
            });
            prepared.assertCurrent();
            await writeFile(resolve(prepared.sourceRoot, 'PREPARED.json'), pendingRecord, { mode: 0o600, flag: 'wx' });
            prepared.assertCurrent();
            await publishSkillPreparationCache({ home: dharmaHome(), workspaceId: canonicalWorkspace.workspaceId,
              provider, sourceRoot: prepared.sourceRoot, recordBytes: pendingRecord, assertCurrent: prepared.assertCurrent,
              expected: { organizationId: prepared.config.organizationId, deviceId: prepared.config.deviceId,
                repositoryAgentId,
                repositoryBindingId: prepared.workspace.repositoryBindingId ?? null,
                policyHash: sha256(canonicalize(prepared.policy)), rolloutId: prepared.rollout.id,
                bundleId: prepared.bundle.bundleId, bundleHash: prepared.bundle.bundleHash },
              onCommitted: () => { retained = true; } });
            skillPreparationsCompleted += 1;
          } finally {
            if (!retained) await rm(prepared.sourceRoot, { recursive: true, force: true });
          }
        });
      }, () => { skillPreparationFailures += 1; });
    },
    onError: () => { skillPreparationFailures += 1; },
  });
  stopPreparation = skillPreparationPump.requestStop;
  if (stopping) stopPreparation();
  const applyReadySourceScan = async () => {
    if (!sourceScanReady) return;
    const ready = sourceScanReady;
    sourceScanReady = null;
    sourceScanFlight = null;
    if ('error' in ready) {
      const failure = repositorySourceScanFailure(ready.error);
      repositorySourceWatcher.invalidate();
      if (failure.state === 'blocked') repositorySourceFailures += 1;
      else if (repositorySourceState !== failure.state) {
        process.stderr.write(`${JSON.stringify({ event: 'relay_repository_reinitialization_required',
          workspaceId: canonicalWorkspace.workspaceId,
          nextAction: `Stop the relay, then run dharma repositories restore --workspace-id ${canonicalWorkspace.workspaceId} --dry-run and review the plan.` })}\n`);
      }
      repositorySourceState = failure.state;
      nextRepositorySourceScanAt = performance.now() + failure.retryMs;
      return;
    }
    if ('state' in ready) {
      repositorySourceState = ready.state;
      nextRepositorySourceScanAt = performance.now() + 15_000;
      return;
    }
    const sourceCycle = ready.cycle;
    repositorySourceState = sourceCycle.state;
    if (sourceCycle.localMutation) {
      repositorySourceCandidates += 1;
      if (canonicalWorkspace.repositoryPackage && sourceCycle.persisted) {
        canonicalWorkspace.repositoryPackage.localBaselineSnapshotHash = sourceCycle.persisted.snapshotHash;
        if (sourceCycle.state === 'source_already_published') {
          canonicalWorkspace.repositoryPackage.publishedLocalSnapshotHash = sourceCycle.persisted.snapshotHash;
          canonicalWorkspace.repositoryPackage.pendingLocalSnapshotHash = null;
          canonicalWorkspace.repositoryPackage.pendingLocalOperationId = null;
          publishedLocalSnapshotHash = sourceCycle.persisted.snapshotHash;
        } else if (sourceCycle.candidate) {
          const receipt = sourceCycle.candidate;
          if (typeof receipt.candidateId === 'string' && typeof receipt.operationId === 'string'
            && typeof receipt.snapshotHash === 'string' && sourceCycle.submittedManifestHash) {
            Object.assign(canonicalWorkspace.repositoryPackage, {
              state: receipt.state, candidateId: receipt.candidateId, operationId: receipt.operationId,
              snapshotHash: receipt.snapshotHash, sourceManifestHash: sourceCycle.submittedManifestHash,
              releaseId: typeof receipt.releaseId === 'string' ? receipt.releaseId : null,
              consolidationMode: 'repository_update',
            });
          }
          if (receipt.state === 'published') {
            canonicalWorkspace.repositoryPackage.publishedLocalSnapshotHash = sourceCycle.persisted.snapshotHash;
            canonicalWorkspace.repositoryPackage.pendingLocalSnapshotHash = null;
            canonicalWorkspace.repositoryPackage.pendingLocalOperationId = null;
            publishedLocalSnapshotHash = sourceCycle.persisted.snapshotHash;
          } else if ((receipt.state === 'accepted' || receipt.state === 'processing')
            && typeof receipt.operationId === 'string') {
            canonicalWorkspace.repositoryPackage.pendingLocalSnapshotHash = sourceCycle.persisted.snapshotHash;
            canonicalWorkspace.repositoryPackage.pendingLocalOperationId = receipt.operationId;
          } else if (receipt.state === 'blocked') {
            canonicalWorkspace.repositoryPackage.localBaselineSnapshotHash = publishedLocalSnapshotHash;
            repositorySourceWatcher.invalidate();
          }
        }
        await saveWorkspaceRecord(canonicalWorkspace);
      }
    }
    nextRepositorySourceScanAt = performance.now() + (sourceCycle.state === 'debouncing' ? 15_000 : 60_000);
  };
  const consumeSourceScan = async () => {
    try { await applyReadySourceScan(); } catch {
      repositorySourceWatcher.invalidate();
      repositorySourceFailures += 1;
      repositorySourceState = 'blocked';
      nextRepositorySourceScanAt = performance.now() + 60_000;
    }
  };
  try {
    signal.throwIfAborted();
    const recoveredTaskTrajectories = await withRepositoryRelayStage('trajectory_recovery',
      () => deferUnavailableRelayRetention(async () => finalizeRecoveredSignedTaskTrajectories(fabric, policy)));
    if (recoveredTaskTrajectories.state === 'completed') {
      taskTrajectoriesRecovered += recoveredTaskTrajectories.value.length;
    }
    do {
      if (stopping) break;
      await consumeSourceScan();
      if (Date.now() >= nextPolicyRefreshAt) {
        ({ policy, fresh: evidencePolicyFresh } = await refreshRunningRelayWorkspacePolicy({
          fabric, workspace: canonicalWorkspace, policyPath, held: policy }));
        nextPolicyRefreshAt = Date.now() + 60_000;
      }
      if (!sourceScanFlight) {
        // Setup can bind this repository and send its package after this loop started. Before that package exists,
        // the held record stays: the first package is setup's to send, not the source scan's.
        const registered = (await registry().catch(() => [])).find(item => item.workspaceId === canonicalWorkspace.workspaceId
          && item.organizationId === canonicalWorkspace.organizationId && item.path === canonicalWorkspace.path);
        if (registered?.repositoryPackage?.candidateId && canonicalize(registered) !== canonicalize(canonicalWorkspace)) {
          canonicalWorkspace = registered;
          publishedLocalSnapshotHash = publishedLocalSnapshot(registered);
        }
      }
      if (canonicalWorkspace.accessMode !== 'knowledge_only' && !sourceScanFlight
        && canonicalWorkspace.repositoryBindingId && canonicalWorkspace.repositoryAgentId) {
        try {
          // Setup and older versions can leave a refusal without its reason. It is asked for at most once a minute.
          const held = canonicalWorkspace.repositoryPackage;
          const refusalReasonMissing = held?.state === 'blocked' && held.candidateRefusal?.candidateId !== held.candidateId
            && performance.now() >= nextRefusalReasonAt;
          if (refusalReasonMissing) nextRefusalReasonAt = performance.now() + 60_000;
          const current = await pollRepositoryCandidate({ transport: fabric, refusalReasonMissing,
            outboxRoot: resolve(dharmaHome(), 'relay', 'repository-candidates'),
            scope: { organizationId: canonicalWorkspace.organizationId, workspaceId: canonicalWorkspace.workspaceId,
              repositoryBindingId: canonicalWorkspace.repositoryBindingId,
              repositoryAgentId: canonicalWorkspace.repositoryAgentId } });
          if (current && canonicalWorkspace.repositoryPackage) {
            if (current.candidateId !== canonicalWorkspace.repositoryPackage.candidateId
              || current.operationId !== canonicalWorkspace.repositoryPackage.operationId) {
              throw new Error('Repository candidate status changed identity while polling.');
            }
            const baseline = advanceRepositorySourceBaseline(canonicalWorkspace.repositoryPackage, current);
            const invalidateSourceWatcher = repositorySourcePollInvalidatesWatcher(canonicalWorkspace.repositoryPackage, current);
            const previousWorkspace = canonicalWorkspace;
            const updatedWorkspace = { ...canonicalWorkspace, repositoryPackage: { ...canonicalWorkspace.repositoryPackage,
              state: current.state, candidateId: current.candidateId, operationId: current.operationId,
              snapshotHash: current.snapshotHash, releaseId: current.releaseId,
              ...baseline,
              ...(current.errorCode ? { candidateRefusal: { candidateId: current.candidateId, errorCode: current.errorCode } } : {}),
              generation: current.state === 'published' ? Math.max(1, canonicalWorkspace.repositoryPackage.generation) : canonicalWorkspace.repositoryPackage.generation } };
            await saveWorkspaceRecord(updatedWorkspace, { expected: previousWorkspace,
              afterSave: async saved => {
                // The registry is committed even if the following marker fails.
                // Keep the next poll's CAS anchored to that saved state.
                canonicalWorkspace = saved;
                publishedLocalSnapshotHash = baseline.publishedLocalSnapshotHash;
                if (invalidateSourceWatcher) repositorySourceWatcher.invalidate();
                await checkpointRepositoryRestorationRegistry({
                  scope: { organizationId: saved.organizationId, workspaceId: saved.workspaceId,
                    repositoryBindingId: saved.repositoryBindingId!, repositoryAgentId: saved.repositoryAgentId! },
                  repositoryPackage: saved.repositoryPackage!, outboxRoot: resolve(dharmaHome(), 'relay', 'repository-candidates') });
              } });
          }
        } catch { repositorySourceFailures += 1; }
      }
      let evidenceRequestId: string | undefined;
      if (evidencePolicyFresh && !stopping && Date.now() >= nextEvidenceSyncAt) {
        // A failed evidence pass is logged and retried after a back-off; the task poll below still runs.
        const isolated = await isolateRelayEvidenceStage(() => withRepositoryRelayStage('evidence_sync', async () => {
          const synced = await withRepositoryRelayStage('pending_capsule_sync', () =>
            deferUnavailableRelayRetention(() => syncPendingRetentionCapsules(
              vault, fabric, policy, canonicalWorkspace.workspaceId)));
          if (synced.state === 'deferred') return synced;
          // A knowledge-only workspace answers no evidence requests, but its own tasks can leave sessions in the queue.
          if (canonicalWorkspace.accessMode === 'knowledge_only' || performance.now() < nextEvidencePollAt) {
            return { state: 'completed' as const, value: { synced: synced.value, evidenceRequestId: undefined } };
          }
          const evidence = await withRepositoryRelayStage('evidence_request', () =>
            deferUnavailableRelayRetention(() => processEvidenceRequest(fabric, policy, canonicalWorkspace.workspaceId)));
          if (evidence.state === 'deferred') return evidence;
          const requestId = typeof evidence.value.requestId === 'string' ? evidence.value.requestId : undefined;
          nextEvidencePollAt = requestId ? 0 : performance.now() + idleEvidencePollMs;
          return { state: 'completed' as const, value: { synced: synced.value, evidenceRequestId: requestId } };
        }), { signal, report: failure => {
          process.stderr.write(`${JSON.stringify({ event: 'relay_evidence_sync_failed',
            workspaceId: canonicalWorkspace.workspaceId, ...failure })}\n`);
        }, workspaceId: canonicalWorkspace.workspaceId, record: recordStageFailure });
        const evidenceCycle = isolated.state === 'completed' ? isolated.value : null;
        if (!evidenceCycle) {
          // Tasks keep polling every pass; evidence is tried again after a minute.
          nextEvidenceSyncAt = Date.now() + 60_000;
        } else if (evidenceCycle.state === 'deferred') {
          evidencePolicyFresh = false;
        } else {
          trajectorySyncsCompleted += evidenceCycle.value.synced;
          evidenceRequestId = evidenceCycle.value.evidenceRequestId;
          if (evidenceRequestId) evidenceResponsesCompleted += 1;
        }
      }
      // Opt-in (`--capture-sessions`): on its timer, new long sessions in this
      // workspace become segmented trajectories without a manual command.
      if (sessionCapture.enabled && canonicalWorkspace.accessMode !== 'knowledge_only' && evidencePolicyFresh
        && !stopping && Date.now() >= nextSessionCaptureAt) {
        nextSessionCaptureAt = Date.now() + sessionCapture.intervalMs;
        try {
          // HQ answers in this tick's own refresh; a refusal is logged and the relay keeps running.
          policy = await refreshWorkspacePolicyForSessionSegmentUpload(policyPath, canonicalWorkspace.workspaceId, fabric);
          const blocked = relaySessionCaptureBlocked(sessionCapture, policy);
          if (blocked) throw new Error(blocked);
          // Re-read on every tick, so sessions listed after a preview are picked up.
          const sessionIds = sessionCapture.sessionIdsFile
            ? await readSessionAllowlist(new Map([['session-ids-file', sessionCapture.sessionIdsFile]])) : null;
          const tick = await runRelaySessionCaptureTick({
            workspaceId: canonicalWorkspace.workspaceId, providers: sessionCapture.providers, exclusive: serialized,
            // Segments left queued by an earlier tick are sent only under this tick's answer.
            syncPending: () => syncPendingRetentionCapsules(vault, fabric, policy, canonicalWorkspace.workspaceId,
              { sessionSegmentUpload: 'available' }),
            capture: (provider, deadline, storeLock) => captureWorkspaceSessionSegments({
              workspace: canonicalWorkspace, organizationId: fabric.config.organizationId, deviceId: fabric.config.deviceId,
              policy, provider, sessionIds, since: new Date(Date.now() - sessionCapture.lookbackHours * 3_600_000),
              maximumSessions: 50, idleMinutes: sessionCapture.idleMinutes, sourceClass: 'provider_discovery',
              deadline, vault, fabric: fabric as SegmentCaptureFabric, storeLock,
            }),
            stopping: () => stopping,
            log: (line) => process.stderr.write(`${JSON.stringify(line)}\n`),
          });
          sessionSegmentsSynced += tick.segmentsSynced;
          sessionCaptureFailures += tick.failures;
          sessionCaptureOverruns += tick.overruns;
          if (tick.continueNow) nextSessionCaptureAt = 0;
        } catch (error) {
          sessionCaptureFailures += 1;
          process.stderr.write(`${JSON.stringify({ event: 'relay_session_capture_failed', workspaceId: canonicalWorkspace.workspaceId,
            ...sessionFailureDetail(error) })}\n`);
        }
      }
      let taskPolled = false;
      const result = await withRepositoryRelayStage('task_poll', () => serialized(async () => {
        if (stopping) return { taskId: null };
        // Another loop's empty poll answers for this one too, except when this workspace's own poll receipt is due:
        // setup and status read its age. A loop whose own policy refresh fails also polls itself, because only a
        // failed task poll restarts it with a new device session.
        const empty = pace.emptyTaskPoll;
        if (empty && empty.workspaceId !== canonicalWorkspace.workspaceId && performance.now() - empty.at < pollMs
          && evidencePolicyFresh && Date.now() - lastPollReceiptAt < pollReceiptMs) return { taskId: null };
        taskPolled = true;
        try {
          const outcome = await executeOneTask(fabric, leaseSeconds, undefined, () => { pace.taskRunning = true; });
          pace.emptyTaskPoll = outcome.taskId ? null : { at: performance.now(), workspaceId: canonicalWorkspace.workspaceId };
          return outcome;
        } finally { pace.taskRunning = false; }
      }));
      if (taskPolled && !stopping && Date.now() - lastPollReceiptAt >= pollReceiptMs) {
        const observation = {
          at: new Date().toISOString(), workspaceId: canonicalWorkspace.workspaceId, version: VERSION, pid: process.pid,
        };
        await writeJsonAtomic(resolve(dharmaHome(), 'relay', 'repositories', canonicalWorkspace.workspaceId,
          'last-successful-poll.json'), observation);
        const binding = await readFile(resolve(dharmaHome(), 'relay', 'supervisor-workspace.json'), 'utf8')
          .then(value => JSON.parse(value)).catch(() => null);
        if (!binding || binding.workspaceId === canonicalWorkspace.workspaceId) {
          await writeJsonAtomic(resolve(dharmaHome(), 'relay', 'last-successful-poll.json'), observation);
        }
        lastPollReceiptAt = Date.now();
      }
      if (result.taskId) tasksCompleted += 1;
      if (typeof result.failureCategory === 'string') lastProviderFailureCategory = result.failureCategory;
      if (!stopping && !result.taskId && performance.now() >= nextSkillActivationAt) {
        for (const adapter of providerAdapters) {
          let activating: NonNullable<Awaited<ReturnType<typeof prepareSkillUpdate>>> | null = null;
          const record = (result: Omit<SkillActivationResult, 'at' | 'rolloutId' | 'bundleId'>,
            installed?: Awaited<ReturnType<typeof activeSkillBundle>>) => {
            if (!isLocalProviderId(adapter.providerId)) return;
            skillActivationResults[adapter.providerId] = nextSkillActivationResult(skillActivationResults[adapter.providerId],
              { at: new Date().toISOString(), rolloutId: activating?.rollout.id ?? null,
                bundleId: activating?.bundle.bundleId ?? null, ...result }, installed);
          };
          try {
            // Setup refuses a provider whose first executable on PATH is unsafe; the relay never runs it either.
            const probed = await relayProviderCapability(adapter);
            if (probed.unsafePath) { record({ outcome: 'failed', errorCode: PROVIDER_UNSAFE_PATH }); continue; }
            const capability = probed.capability;
            if (capability.skillInstall === 'unavailable' || !isLocalProviderId(adapter.providerId)) continue;
            const provider = adapter.providerId;
            await withWorkspaceSkillActivationLock(canonicalWorkspace.workspaceId, provider, async () => {
              await withSkillPreparationTransaction({ home: dharmaHome(), workspaceId: canonicalWorkspace.workspaceId,
                provider, assertCurrent: () => { if (stopping) throw new Error('Relay is stopping.'); } }, async () => {
                const cached = await takeCachedSkillUpdate({ workspaceId: canonicalWorkspace.workspaceId,
                  provider, policyPath, fabric })
                  // A cached bundle that setup already activated is discarded, not installed again.
                  .then(entry => withoutActiveSkillUpdate(entry, {
                    activeBundleId: async () => (await activeSkillBundle(canonicalWorkspace, provider))?.bundleId ?? null,
                    discard: stale => rm(stale.sourceRoot, { recursive: true, force: true }) }));
                const prepared = cached || await prepareSkillUpdate({ workspaceId: canonicalWorkspace.workspaceId,
                  provider, policyPath, fabric, automatic: true });
                if (!prepared) return;
                if (!cached) skillPreparationsCompleted += 1;
                activating = prepared;
                const activated = await activatePreparedSkillUpdate({ prepared, workspaceId: canonicalWorkspace.workspaceId,
                  provider, policyPath, flags: new Map() });
                requireActiveSkillInstall(activated.status);
                skillActivationsCompleted += 1;
              });
            });
            // An empty poll after a failure clears it only once the provider's active bundle shows a current install.
            const installed = !activating && skillActivationResults[provider]?.outcome === 'failed'
              ? await activeSkillBundle(canonicalWorkspace, provider) : null;
            record({ outcome: activating ? 'activated' : 'no_rollout', errorCode: null }, installed);
          } catch (error) {
            skillActivationFailures += 1;
            skillActivationFailuresByProvider[adapter.providerId] = (skillActivationFailuresByProvider[adapter.providerId] || 0) + 1;
            const stage: SkillActivationStage = activating ? 'activation' : 'preparation';
            record({ outcome: 'failed', errorCode: skillActivationErrorCode(error, stage) });
          }
        }
        // Setup's readiness wait and `dharma status` read this; a write failure must not stop the relay.
        await writeJsonAtomic(relaySkillActivationPath(dharmaHome(), canonicalWorkspace.workspaceId), {
          schema: 'dharma.relay-skill-activation/v1', workspaceId: canonicalWorkspace.workspaceId,
          updatedAt: new Date().toISOString(),
          counters: { preparationsCompleted: skillPreparationsCompleted, preparationFailures: skillPreparationFailures,
            activationsCompleted: skillActivationsCompleted, activationFailures: skillActivationFailures },
          providers: skillActivationResults,
        }).catch(() => {});
        nextSkillActivationAt = performance.now() + 60_000;
      }
      // After the package, so that a lesson which the package has just replaced can take its own place.
      if (!stopping && !result.taskId && performance.now() >= nextLessonAt) {
        const workspaceId = canonicalWorkspace.workspaceId;
        for (const adapter of providerAdapters) {
          if (stopping) break;
          const provider = adapter.providerId;
          try {
            await withWorkspaceSkillActivationLock(workspaceId, provider, () => withSkillPreparationTransaction({ home: dharmaHome(),
              workspaceId, provider, assertCurrent: () => { if (stopping) throw new Error('Relay is stopping.'); } },
            () => synchronizeLesson({ workspace: canonicalWorkspace, provider, policyPath, fabric })));
          } catch (error) {
            process.stderr.write(`${JSON.stringify({ event: 'relay_lesson_failed', workspaceId, provider,
              errorCode: skillActivationErrorCode(error, 'activation') })}\n`);
          }
        }
        nextLessonAt = performance.now() + 300_000;
      }
      if (canonicalWorkspace.accessMode !== 'knowledge_only' && !stopping && !sourceScanFlight
        && performance.now() >= nextRepositorySourceScanAt) {
        const sourceWorkspace = canonicalWorkspace;
        sourceScanFlight = (async () => {
          try {
            const sourceBaselineHash = sourceWorkspace.repositoryPackage
              ? repositorySourceComparisonBaseline(sourceWorkspace.repositoryPackage, publishedLocalSnapshotHash) : null;
            if (!repositorySourceBaselineAvailable) {
              throw new Error('Repository source baseline is unavailable; refusing an unanchored update.');
            }
            if (!sourceWorkspace.repositoryBindingId || !sourceWorkspace.repositoryAgentId) {
              throw new Error('Repository source synchronization requires a complete repository binding.');
            }
            const installedKnowledge = await installedRepositoryKnowledge(sourceWorkspace);
            if (!installedKnowledge && (sourceWorkspace.repositoryPackage?.generation ?? 0) > 0) {
              sourceScanReady = { state: 'awaiting_signed_baseline' };
            } else {
              if (sourceWorkspace.repositoryPackage?.state === 'blocked' && sourceWorkspace.repositoryPackage.snapshotHash) {
                const blocked = await readRepositorySourceBaselineSnapshot(sourceWorkspace.path,
                  sourceWorkspace.repositoryPackage.snapshotHash);
                if (blockedRepositorySourceRetry.consider(sourceWorkspace.repositoryPackage.candidateId ?? '',
                  blocked.manifest.knowledge, installedKnowledge)) repositorySourceWatcher.invalidate();
              }
              const sourceCycle = await scanRepositorySourceChanges({
                workspace: sourceWorkspace.path, organizationId: sourceWorkspace.organizationId,
                workspaceId: sourceWorkspace.workspaceId, repositoryBindingId: sourceWorkspace.repositoryBindingId,
                repositoryAgentId: sourceWorkspace.repositoryAgentId, transport: fabric, watcher: repositorySourceWatcher,
                loadRetainedKnowledge: () => installedRepositoryKnowledge(sourceWorkspace),
                loadPublishedLocalBaseline: () => sourceBaselineHash
                  ? readRepositoryPackageSnapshot(sourceWorkspace.path, sourceBaselineHash) : Promise.resolve(null),
                loadResolution: () => readActiveRepositorySourceResolution(sourceWorkspace.path),
                submitCandidate: (snapshot, expectedLatestSourceFingerprint) => synchronizeRepositoryCandidate({ transport: fabric,
                  outboxRoot: resolve(dharmaHome(), 'relay', 'repository-candidates'),
                  scope: { organizationId: sourceWorkspace.organizationId,
                    workspaceId: sourceWorkspace.workspaceId,
                    repositoryBindingId: sourceWorkspace.repositoryBindingId!,
                    repositoryAgentId: sourceWorkspace.repositoryAgentId! },
                  snapshot, initialRepository: false, expectedLatestSourceFingerprint }),
              });
              sourceScanReady = { cycle: sourceCycle };
            }
          } catch (error) { sourceScanReady = { error }; }
        })();
      }
      if (flags.has('once')) break;
      if (!result.taskId && !evidenceRequestId) await waitForRelayRefresh(pollMs, signal);
    } while (!stopping);
  } finally {
    if (sourceScanFlight) await sourceScanFlight;
    await consumeSourceScan();
    await skillPreparationPump.stop();
    await vault.close();
    signal.removeEventListener('abort', stop);
  }
  return {
    ok: true, stopped: true, tasksCompleted, taskTrajectoriesRecovered,
    lastProviderFailureCategory,
    evidenceResponsesCompleted, trajectorySyncsCompleted,
    ...(sessionCapture.enabled ? { sessionSegmentsSynced, sessionCaptureFailures, sessionCaptureOverruns } : {}),
    repositorySourceCandidates, repositorySourceFailures, repositorySourceState,
    skillPreparationsCompleted, skillPreparationFailures, skillActivationsCompleted, skillActivationFailures,
    skillActivationFailuresByProvider,
    sharedRepositoryReady: await repositorySharedReady(canonicalWorkspace),
  };
}

export async function run(argv: string[]): Promise<Output> {
  // Windows looks a program name up in the working directory, here often a repository, before PATH. Node reads this
  // from its own environment at every start of a program.
  if (process.platform === 'win32') process.env.NoDefaultCurrentDirectoryInExePath = '1';
  const { positional, flags, repeated } = parseCliOptions(argv);
  const [command, subcommand] = positional;
  const setupScope = currentBootstrapHostScope();
  if (setupScope) {
    // An admitted native callback keeps its original authority through the
    // official dispatcher. Closed descendants never use the legacy route.
    const prepared = await inspectCodexBootstrapHostPreparation(setupScope);
    if (command !== 'bootstrap' || positional.length !== 1 || flags.size !== prepared.flags.size
      || [...repeated.values()].some(values => values.length !== 1)
      || [...prepared.flags].some(([key, value]) => flags.get(key) !== value)) {
      throw new Error('codex_setup_host_command_mismatch');
    }
    if (!prepared.flags.has('dry-run')) await originalCodexSetupSessionSender(setupScope);
    return setupScope.step(() => bootstrap(flags, setupScope));
  }
  if (command === 'setup' && subcommand === 'codex') {
    if (positional.length !== 2 || [...repeated.values()].some(values => values.length !== 1)) {
      throw new Error('codex_setup_ingress_options_invalid');
    }
    return codexPortalSetup(flags);
  }
  if (command === 'relay' && subcommand === 'container-entrypoint') {
    if (positional.length === 2 && flags.size === 1 && flags.get('dry-run') === true) {
      return { ok: true, stage: 'container_entrypoint_plan', started: false,
        requiresNonRootLinuxEntrypoint: true, supportsDirectPid1: true, supportsVerifiedDockerInitChild: true, requiresCanonicalCliEntrypoint: true,
        requiresExplicitPrivateDharmaHome: true, requiresPrivateSecretService: true,
        requiresNormalRecipientEnrollment: true, restartCoverage: 'container-entrypoint-only',
        changesHostStartup: false };
    }
    const inspection = flags.size === 1 && flags.get('inspect-startup') === true;
    if ((!inspection && flags.size) || positional.length !== 2
      || [...repeated.values()].some(values => values.length !== 1)) {
      throw new Error('container_entrypoint_options_forbidden: use the owned runtime configuration, without grant or policy arguments.');
    }
    if (process.platform !== 'linux' || process.pid !== 1 && process.ppid !== 1 || !process.getuid?.()
      || !process.env.DHARMA_HOME || !isAbsolute(process.env.DHARMA_HOME)) {
      throw new Error('container_entrypoint_requires_pid1: a non-root Linux PID1 or verified Docker-init direct child with an explicit private DHARMA_HOME is required.');
    }
    if (inspection) return inspectOwnedContainerStartup({ home: dharmaHome() });
    const controller = new AbortController();
    const stop = () => controller.abort();
    process.on('SIGTERM', stop); process.on('SIGINT', stop);
    try { return { ok: true, ...await runOwnedContainerEntrypoint({ home: dharmaHome(), signal: controller.signal }) }; }
    finally { process.removeListener('SIGTERM', stop); process.removeListener('SIGINT', stop); }
  }
  // Before help and version: the command takes only --json, so --help and --version are refused (docs/22).
  if (command === 'relay' && subcommand === 'sandbox') {
    if (positional[2] !== 'status') throw new Error('Use dharma relay sandbox status [--json].');
    // Read-only: the relay's own probe, once, on the relay state directory; no enrollment is read.
    assertRelaySandboxStatusOptions(positional, flags, repeated);
    const status = await readRelaySandboxStatus({ relayStateDirectory: resolve(dharmaHome(), 'relay'),
      probe: detectRegisteredCommandSandbox });
    return flags.has('json') ? status : formatRelaySandboxStatus(status);
  }
  if (flags.has('help') || command === 'help') return USAGE;
  if (flags.has('version') || command === 'version') return { version: VERSION };
  if (command === 'approvals') {
    // The local approval guard's call: signed with this device's identity, fail closed (approvalGuardCheck.ts).
    const parsed = parseApprovalCommand(positional, flags, repeated,
      flags.get('target-stdin') === true ? await readHookStdin(process.stdin) : undefined);
    return runApprovalCommand(parsed, { relayVersion: VERSION,
      openClient: () => openDeviceApprovalClient({ configPath: configPath(), statePath: protocolStatePath() }) });
  }
  if(command==='signing-recovery'){
    if(positional.length!==1||[...repeated.values()].some(values=>values.length!==1)
      ||[...flags.keys()].some(key=>!['name','workspace-id','operation-id','apply','json'].includes(key))
      ||flags.has('apply')&&flags.get('apply')!==true)throw Error('device_signing_maintenance_options_invalid');
    const home=dharmaHome(),name=required(flags,'name'),workspaceId=required(flags,'workspace-id');
    const controller=new AbortController(),stop=()=>controller.abort();
    process.once('SIGTERM',stop);process.once('SIGINT',stop);
    const execute=(legacyBoundary?:LegacySigningMaintenanceBoundary)=>runDeviceSigningMaintenanceController({home,configPath:configPath(),name,workspaceId,
      operationId:typeof flags.get('operation-id')==='string'?String(flags.get('operation-id')):undefined,apply:flags.get('apply')===true,
      readWorkspace:async()=>{
        const selected=(await registry()).find(value=>value.workspaceId===workspaceId);
        return selected&&selected.repositoryBindingId&&selected.repositoryRemoteHash?{organizationId:selected.organizationId,workspaceId:selected.workspaceId,
          repositoryBindingId:selected.repositoryBindingId,repositoryRemoteHash:selected.repositoryRemoteHash,path:selected.path}:null;
      },processState:legacyBoundary?async()=>{await legacyBoundary.assertHeld();return 'stopped';}:()=>deviceTrustMaintenanceProcessState(home,name),
      legacyBoundary,
      openVault:()=>openBootstrapVault({root:resolve(home,'vault')}),signal:controller.signal,frames:process.stdin,
      emit:value=>process.stdout.write(JSON.stringify(value)+'\n')});
    try{return await (flags.get('apply')===true
      ?withLegacySigningMaintenanceBoundary({home,name,signal:controller.signal,assertManagedCohort:async()=>{
        const selected=(await registry()).find(value=>value.workspaceId===workspaceId);
        if(!selected)throw Error('device_signing_maintenance_scope_unavailable');
        return assertSigningMaintenanceManagedCohort(home,selected.path);
      }},execute):execute());
    }finally{controller.abort();process.removeListener('SIGTERM',stop);process.removeListener('SIGINT',stop);}
  }
  if (command === 'demo' && ['connect', 'status', 'role', 'peers', 'ask', 'reply', 'inbox', 'ack', 'resume',
    'package', 'package-status', 'watch', 'watch-enable', 'watch-status', 'watch-disable',
    'signing-client-proof', 'signing-owner-proof', 'transport-connect']
    .includes(String(subcommand))) {
    const hqUrl = normalizeHqUrl(portalUrl(flags));
    const organizationId = required(flags, 'organization-id');
    const repositoryId = required(flags, 'repository-id');
    const normalizedRepository = required(flags, 'normalized-repository');
    const knowledgeOnly = flags.has('knowledge-only');
    if (knowledgeOnly && !flags.has('workspace')) {
      throw new Error('Demo knowledge-only setup requires an explicit private --workspace outside Git.');
    }
    const workspace = await realpath(String(flags.get('workspace') || '.'));
    const root = await gitValue(workspace, ['rev-parse', '--show-toplevel']);
    if (knowledgeOnly) {
      if (root) throw new Error('Demo knowledge-only workspace must be outside every Git checkout.');
    } else {
      if (!root) throw new Error('Demo device setup must run inside the exact Git repository.');
      const remote = await gitValue(workspace, ['config', '--get', 'remote.origin.url']);
      if (!remote || normalizeGitRemoteIdentity(remote) !== normalizedRepository) {
        throw new Error('Local Git remote does not match the private Demo repository binding.');
      }
    }
    const watchControl = ['watch-enable', 'watch-status', 'watch-disable'].includes(String(subcommand));
    const signingProof = ['signing-client-proof', 'signing-owner-proof'].includes(String(subcommand));
    if (signingProof && subcommand === 'signing-owner-proof' && flags.has('submit')) {
      throw new Error('Owner signing approval requires explicit browser confirmation.');
    }
    if (watchControl && !knowledgeOnly && await realpath(root!) !== workspace) {
      throw new Error('Demo watch setup must select the exact Git repository root.');
    }
    let transportOrigin: string | null = null;
    if (subcommand === 'transport-connect') {
      transportOrigin = required(flags, 'transport-origin');
      try {
        const target = new URL(transportOrigin);
        if (transportOrigin.length > 2048 || target.protocol !== 'https:' || target.origin !== transportOrigin || transportOrigin === hqUrl) throw new Error();
      } catch { throw new Error('Demo transport recovery target_invalid. Use the exact reviewed HTTPS origin.'); }
    }
    if (flags.has('dry-run')) return { ok: true, stage: transportOrigin ? 'demo_transport_plan' : signingProof ? 'demo_signing_proof_plan'
      : watchControl ? 'demo_watch_plan' : 'demo_device_plan',
      organizationId, repositoryId, normalizedRepository, workspaceVerified: true,
      ...(knowledgeOnly ? { workspaceMode: 'knowledge_only' } : {}),
      repositoryPackageState: 'not_connected', ...(transportOrigin ? { transportOrigin } : {}) };
    const grant = subcommand === 'connect' ? required(flags, 'grant') : null;
    const scope = {
      hqUrl, organizationId, repositoryId, normalizedRepository,
      installationId: await loadOrCreateInstallationId(), stateRoot: dharmaHome(),
    };
    if (signingProof) {
      const context = await readDemoSigningUpgradeContext(resolve(required(flags, 'review-context')));
      if (flags.has('submit')) return withDemoDeviceLock(scope, async () =>
        submitDemoSigningUpgradeProof(scope, context, await createDemoDeviceTransport(scope)));
      return withDemoDeviceLock(scope, () => prepareDemoSigningUpgradeProof(scope, context,
        subcommand === 'signing-owner-proof' ? 'owner' : 'client'));
    }
    if (watchControl) {
      const existing = (await listDemoWatchRegistrations(dharmaHome()))
        .find(row => row.hqUrl === hqUrl && row.organizationId === organizationId && row.repositoryId === repositoryId);
      const requestedProvider = String(flags.get('provider') || 'auto').trim().toLowerCase();
      const provider = requestedProvider !== 'auto' ? requestedProvider : existing?.provider
        ?? (subcommand === 'watch-enable' ? await detectBootstrapProvider(workspace) : 'codex');
      if (!isLocalProviderId(provider)) throw new Error('Demo watch provider must be auto, codex, claude, agy, or hermes.');
      const registration: DemoWatchRegistration = { schema: 'dharma.demo-watch/v1',
        hqUrl, organizationId, repositoryId, normalizedRepository, provider, workspace,
        ...(knowledgeOnly ? { knowledgeOnly: true as const } : {}) };
      const input = { home: dharmaHome(), registration, version: VERSION };
      const deps: DemoWatchControlDependencies = {
        verify: async () => { await withDemoDeviceLock(scope, async () =>
          verifyDemoDevice(scope, await createDemoDeviceTransport(scope))); },
        exclusive: operation => withRelayStartupMutation(operation),
        prepareStartup: async () => {
          const launcher = await installStableRepositoryLauncher(workspace, [provider]);
          await enableRelayAutostart({ home: dharmaHome(), workspace, policy: null, version: VERSION,
            launcher: resolve(workspace, process.platform === 'win32' ? launcher.windows : launcher.shell) });
        },
        start: async () => { await startRelayAutostart({ home: dharmaHome() }); },
        autostart: async () => (await relayAutostartStatus({ home: dharmaHome() })).state,
        supervisor: () => inspectDemoWatchSupervisor(dharmaHome(), VERSION, async () => {
          const supervisor = await relaySupervisorProcessState();
          return supervisor === 'stopped' && await relayProcessState() !== 'stopped' ? 'unknown' : supervisor;
        }),
      };
      return subcommand === 'watch-enable' ? enableDemoWatch(input, deps)
        : subcommand === 'watch-disable' ? disableDemoWatch(input, deps) : demoWatchStatus(input, deps);
    }
    if (['package', 'package-status', 'watch'].includes(String(subcommand))) {
      const requestedProvider = String(flags.get('provider') || 'auto').trim().toLowerCase();
      const provider = subcommand === 'package-status' && requestedProvider === 'auto' ? 'codex'
        : requestedProvider === 'auto'
        ? await detectBootstrapProvider(workspace) : requestedProvider;
      if (!isLocalProviderId(provider)) {
        throw new Error('Demo package provider must be auto, codex, claude, agy, or hermes.');
      }
      const demoNativeSkillDirectory = provider === 'codex' ? resolve(workspace, '.agents', 'skills')
        : provider === 'claude' ? resolve(workspace, '.claude', 'skills')
          : nativeSkillDirectory(provider);
      const cycle = () => withDemoDeviceLock(scope, async () => demoRepositoryPackage({ scope, workspace,
        statusOnly: subcommand === 'package-status', provider,
        knowledgeOnly,
        nativeSkillDirectory: demoNativeSkillDirectory }, await createDemoDeviceTransport(scope)));
      if (subcommand !== 'watch') return cycle();
      const rawInterval = flags.get('interval-ms');
      const intervalMs = rawInterval === undefined ? 60_000 : Number(rawInterval);
      const controller = new AbortController();
      const stop = () => controller.abort();
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
      try {
        return await runDemoWatch({ cycle, intervalMs, once: flags.has('once'),
          signal: controller.signal,
          onCycle: result => process.stderr.write(`${JSON.stringify({ stage: result.stage,
            sourceState: result.sourceSync?.state ?? null })}\n`),
          onFailure: code => process.stderr.write(`${JSON.stringify({ stage: 'demo_watch_failure', code })}\n`),
        });
      } finally {
        process.removeListener('SIGINT', stop);
        process.removeListener('SIGTERM', stop);
      }
    }
    return withDemoDeviceLock(scope, async () => {
      if (subcommand === 'connect') {
        const connected = await connectDemoDevice({
            ...scope, grant: grant!,
            deviceName: String(flags.get('device-name') || `${process.env.USER || process.env.USERNAME || 'developer'} device`),
            platform: await platform(),
          }, { onApprovalRequired: async (url) => {
            if (!flags.has('no-browser')) await openVerificationUri(url);
            process.stderr.write(`Approve this exact Demo device in your signed-in Dharma session: ${url}\n`);
          } });
        const { configPath: _configPath, ...receipt } = connected;
        return receipt;
      }
      const deps = await createDemoDeviceTransport(scope);
      if (transportOrigin) return deps.connectTransport(transportOrigin);
      if (subcommand === 'status') return demoDeviceAndPackageStatus(scope, workspace, deps);
      let action: DemoPeerAction | null = null;
      if (subcommand === 'role') {
        const categories = repeated.get('category') || [];
        if (categories.some((category) => typeof category !== 'string')) {
          throw new Error('Each --category requires a value.');
        }
        action = { kind: 'role', role: required(flags, 'role'),
          categories: categories as string[] };
      }
      if (subcommand === 'peers') action = { kind: 'peers' };
      if (subcommand === 'ask') action = { kind: 'ask',
        recipientDeviceId: required(flags, 'recipient-device-id'),
        content: required(flags, 'content') };
      if (subcommand === 'reply') action = { kind: 'reply',
        recipientDeviceId: required(flags, 'recipient-device-id'),
        questionId: required(flags, 'question-id'), content: required(flags, 'content') };
      if (subcommand === 'inbox') action = { kind: 'inbox' };
      if (subcommand === 'ack') action = { kind: 'ack', messageId: required(flags, 'message-id') };
      return performDemoPeerAction(scope, action, deps);
    });
  }
  if (command === 'bootstrap') return bootstrap(flags);
  if (command === 'sessions') return namedSessionCommand(String(subcommand), flags);
  if (command === 'msg') return sessionMessageCommand(String(subcommand), flags, sessionMessagingHost());
  if (command === 'hook') {
    // Run by the Claude plugin 1.0.7-preview hooks; an empty result prints nothing.
    // `session-start --session-id <uuid>` is the hand-run recovery that the hook and `sessions attach` print.
    if (subcommand !== 'claude' || !['session-start', 'inbox'].includes(String(positional[2])) || positional.length !== 3
      || [...flags].some(([key, value]) => !(key === 'dry-run' && value === true)
        && !(key === 'session-id' && typeof value === 'string' && positional[2] === 'session-start'))) {
      throw new Error('claude_hook_command_invalid');
    }
    const sessionId = flags.get('session-id');
    return claudeHookCommand(String(positional[2]), { host: sessionMessagingHost(), stdin: () => readHookStdin(process.stdin),
      dryRun: flags.get('dry-run') === true, ...(typeof sessionId === 'string' ? { sessionId } : {}) });
  }
  if (command === 'onboard') return onboard(flags);
  if (command === 'login') return login(flags);
  if (command === 'providers' && subcommand === 'list') return {
    providers: await receiptAwareProviderCapabilities(await Promise.all(providerAdapters.map((adapter) => adapter.capability()))),
  };
  if (command === 'repositories' && subcommand === 'discover') {
    return repositoriesDiscover(flags, positional.slice(2), repeated.get('root') || []);
  }
  if (command === 'repositories' && subcommand === 'connect') {
    return repositoriesConnect(
      flags,
      positional.slice(2),
      repeated.get('repo') || [],
      repeated.get('repository-key') || [],
      repeated.get('provider') || [],
    );
  }
  if (command === 'repositories' && subcommand === 'list') return repositoriesList(flags);
  if (command === 'repositories' && subcommand === 'recover-installer') return repositoryInstallerRecoveryCommand(flags);
  if (command === 'repositories' && subcommand === 'snapshot') {
    return repositorySnapshotCommand(flags, repeated.get('approved-output') || []);
  }
  if (command === 'repositories' && subcommand === 'source-resolve') {
    if (positional.length !== 2 || [...repeated.values()].some(values => values.length !== 1)) {
      throw new Error('repository_source_resolution_option_invalid');
    }
    return repositorySourceResolutionCommand(flags);
  }
  if (command === 'repositories' && subcommand === 'restore') {
    if (positional.length !== 2 || [...repeated.values()].some(values => values.length !== 1)) {
      throw new Error('repository_source_restoration_option_invalid');
    }
    return repositoryRestoreCommand(flags);
  }
  if (command === 'repositories' && ['role-register', 'role-discover', 'ask', 'reply'].includes(String(subcommand))) {
    const action = subcommand === 'role-register' ? 'register' : subcommand === 'role-discover' ? 'discover' : subcommand;
    return repositoryRoleCommand(action as 'register' | 'discover' | 'ask' | 'reply', flags);
  }
  if (command === 'repositories' && subcommand === 'status') {
    const listed = await repositoriesList(flags) as Record<string, unknown>;
    return {
      ...listed,
      relay: await relayProcessState(),
      providers: await receiptAwareProviderCapabilities(await Promise.all(providerAdapters.map((adapter) => adapter.capability()))),
    };
  }
  if (command === 'workspace' && subcommand === 'add') return workspaceAdd(flags, positional.slice(2));
  if (command === 'workspace' && subcommand === 'recover-registry') return workspaceRecoverRegistry(flags);
  if (command === 'workspace' && subcommand === 'sync') return workspaceSync(flags, positional.slice(2));
  if (command === 'capture' || (command === 'evidence' && subcommand === 'capture')) return capture(flags);
  if (command === 'evidence' && subcommand === 'capture-batch') return capture(flags, true);
  if (command === 'evidence' && subcommand === 'capture-segments') return captureSegments(flags);
  if (command === 'evidence' && subcommand === 'preview') return evidencePreview(flags);
  if (command === 'evidence' && subcommand === 'sync') return evidenceSync(flags);
  if (command === 'evidence' && subcommand === 'run-request') return runOneEvidenceRequest(flags);
  if (command === 'status') {
    const relay = await relayProcessState();
    const supervisor = await relaySupervisorProcessState();
    const autostart = await relayAutostartStatus({ home: dharmaHome() });
    const lastPoll = await readFile(resolve(dharmaHome(), 'relay', 'last-successful-poll.json'), 'utf8')
      .then(value => JSON.parse(value) as { at?: string; workspaceId?: string; version?: string }).catch(() => null);
    const binding = await readFile(resolve(dharmaHome(), 'relay', 'supervisor-workspace.json'), 'utf8')
      .then(value => JSON.parse(value) as { pid?: number; workspaceId?: string }).catch(() => null);
    const supervisorPid = await readFile(resolve(dharmaHome(), 'relay', 'supervisor.pid'), 'utf8')
      .then(value => Number(value.trim())).catch(() => 0);
    const acknowledgedWorkspace = supervisor === 'running' && binding?.pid === supervisorPid
      && Boolean(binding?.workspaceId) && lastPoll?.workspaceId === binding?.workspaceId
      && lastPoll?.version === VERSION;
    const lastSuccessfulPollAt = acknowledgedWorkspace && typeof lastPoll?.at === 'string' ? lastPoll.at : null;
    const pollAge = lastSuccessfulPollAt ? Date.now() - Date.parse(lastSuccessfulPollAt) : NaN;
    const sessionOpenFailure = relay === 'running' ? await currentSessionOpenFailure() : null;
    const childFailure = !sessionOpenFailure && relay !== 'running' && supervisor === 'running'
      ? currentRelayChildFailure(await readFile(relayChildFailurePath(), 'utf8')
        .then(value => JSON.parse(value) as unknown).catch(() => null), supervisorPid) : null;
    const childRemedy = childFailure ? await relayOpenFailureRemedyForHost(childFailure.code) : undefined;
    const relayFailure = sessionOpenFailure ?? (childFailure ? { ...childFailure, ...(childRemedy ? { remedy: childRemedy } : {}) } : null);
    // A device that was off past its signing trust fails with a code that names no next step.
    const trustExpired = relayFailure !== null && !('remedy' in relayFailure) && await readFile(configPath(), 'utf8')
      .then(value => Date.parse((JSON.parse(value) as DeviceConfig).serverSigningKeyset?.expiresAt ?? '') <= Date.now()).catch(() => false);
    const lastFailure = trustExpired
      ? { ...relayFailure, remedy: relayOpenFailureRemedy('connection_trust_requires_recovery') } : relayFailure;
    // #514: a later success hides lastFailure, so name each workspace that failed in the last 24 hours.
    const failureHistories = relay === 'running' ? await currentRepositoryRelayFailureHistories()
      : new Map<string, RepositoryRelayFailureHistory>();
    const recentRelayFailures = [...failureHistories].flatMap(([workspaceId, history]) => {
      const recent = recentRepositoryRelayFailure(history);
      const remedy = repositoryRelayFailureRemedy(recent?.latest.failureCode, workspaceId);
      return recent ? [{ workspaceId, ...recent, ...(remedy ? { remedy } : {}) }] : [];
    }).sort((a, b) => Date.parse(b.latest.at) - Date.parse(a.latest.at) || a.workspaceId.localeCompare(b.workspaceId));
    const reconnect = {
      state: relay !== 'running' ? (supervisor === 'running' ? (lastFailure ? 'failing' : 'restarting') : 'stopped')
        : sessionOpenFailure ? 'failing'
        : !Number.isFinite(pollAge) ? 'awaiting_acknowledgement'
          : pollAge <= 300_000 && pollAge >= 0 ? 'acknowledged_recently' : 'stale',
      lastSuccessfulPollAt,
      ...(lastFailure ? { lastFailure } : {}),
    };
    try {
      const config = JSON.parse(await readFile(configPath(), 'utf8')) as DeviceConfig;
      const cliUpdate = await readCliUpdate();
      const status: Record<string, unknown> = { version: VERSION, enrolled: true, relay, supervisor, autostart, reconnect,
        ...(cliUpdate ? { cliUpdate } : {}),
        ...(recentRelayFailures.length ? { recentRelayFailures } : {}) };
      // Each codex_queue name attached here: its relay watcher's state, wake mode and last delivery.
      try {
        const attachments = (await listSessionAttachments(dharmaHome())).filter(item => item.delivery === 'codex_queue');
        if (attachments.length) {
          status.sessionWatchers = await Promise.all(attachments.map(item => codexQueueWatcherView(dharmaHome(), item)));
        }
      } catch { status.sessionWatchers = { state: 'unavailable' }; }
      if (flags.has('verbose') || flags.has('diagnostic')) {
        const relayPid = await readFile(resolve(dharmaHome(), 'relay', 'relay.pid'), 'utf8')
          .then(value => Number(value.trim())).catch(() => 0);
        const relayPidState = relay === 'running'
          ? await stat(resolve(dharmaHome(), 'relay', 'relay.pid'))
            .then(value => ({ relayPidMtimeMs: value.mtimeMs, relayPidCtimeMs: value.ctimeMs })).catch(() => null)
          : null;
        try {
          const registryRead = await readWorkspaceRegistry<WorkspaceRecord>(workspaceRegistryPath());
          status.workspaceRegistry = { state: registryRead.state, count: registryRead.records.length };
          if (registryRead.state === 'absent') {
            status.repositoryRelays = { state: 'unavailable', repositories: [], reason: 'workspace_registry_missing' };
          } else {
            const registered = await selectRepositoryRelayRegistrations(registryRead.records, config, loadOrganizationPolicy);
            const observations = [];
            for (const row of registered) {
              const observation = await readFile(resolve(dharmaHome(), 'relay', 'repositories', row.workspaceId,
                'last-successful-poll.json'), 'utf8').then(value => JSON.parse(value)).catch(() => null);
              const lastSuccessfulPollAt = typeof observation?.at === 'string' ? observation.at : null;
              const failure = await readFile(resolve(dharmaHome(), 'relay', 'repositories', row.workspaceId,
                'last-failure.json'), 'utf8').then(value => JSON.parse(value)).catch(() => null);
              const opened = await readFile(resolve(dharmaHome(), 'relay', 'repositories', row.workspaceId,
                'last-session-open.json'), 'utf8').then(value => JSON.parse(value)).catch(() => null);
              const lastSuccess = [lastSuccessfulPollAt, opened?.at].filter(value => repositoryRelayTimestampMs(value) !== null)
                .sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null;
              const lastFailure = currentRepositoryRelayFailure({ receipt: failure,
                organizationId: config.organizationId, deviceId: config.deviceId,
                workspaceId: row.workspaceId, pid: relayPid, relayPidMtimeMs: relayPidState?.relayPidMtimeMs ?? null,
                relayPidCtimeMs: relayPidState?.relayPidCtimeMs ?? null, lastSuccessfulPollAt: lastSuccess });
              const failureHistory = failureHistories.get(row.workspaceId);
              const skillActivation = await readRelaySkillActivationState(dharmaHome(), row.workspaceId);
              // The record keeps only codes; name the PATH entry the relay refuses, and the fix, from this host.
              const providerPathRemedies: Record<string, { path: string; remedy: string }> = {};
              for (const [provider, result] of Object.entries(skillActivation?.providers ?? {})) {
                if (isLocalProviderId(provider) && result?.errorCode === PROVIDER_UNSAFE_PATH) {
                  const remedy = await relayProviderUnsafePathRemedy(provider);
                  if (remedy) providerPathRemedies[provider] = remedy;
                }
              }
              observations.push({ workspaceId: row.workspaceId,
                state: relay === 'running' && repositoryRelayObservationReady({ observation,
                  workspaceId: row.workspaceId, version: VERSION, pid: relayPid }) ? 'acknowledged_recently' : 'pending',
                lastSuccessfulPollAt, ...(lastFailure ? { lastFailure } : {}),
                skillActivation, ...(Object.keys(providerPathRemedies).length ? { providerPathRemedies } : {}),
                ...(failureHistory ? { failureHistory: { count: failureHistory.count, since: failureHistory.since,
                  recent: [...failureHistory.entries].reverse() } } : {}) });
            }
            status.repositoryRelays = { state: 'observed', repositories: observations };
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : '';
          const reason = ['workspace_registry_read_failed', 'workspace_registry_invalid'].includes(message)
            ? message : 'repository_relay_state_unavailable';
          if (!status.workspaceRegistry) status.workspaceRegistry = { state: 'unavailable', reason };
          status.repositoryRelays = { state: 'unavailable', repositories: [], reason };
        }
      }
      if (flags.has('verbose') || flags.has('diagnostic')) {
        Object.assign(status, { home: dharmaHome(), organizationId: config.organizationId, deviceId: config.deviceId });
      }
      return status;
    } catch {
      const status: Record<string, unknown> = { version: VERSION, enrolled: false, relay, supervisor, autostart, reconnect };
      if (flags.has('verbose') || flags.has('diagnostic')) status.home = dharmaHome();
      return status;
    }
  }
  if (command === 'assistant') return runAssistantCommand(subcommand, flags);
  if (command === 'evaluations') {
    const result = await runManagedEvaluationCommand(subcommand, flags);
    if (result) return result;
  }
  if ([
    'organization', 'agents', 'experiments', 'failures', 'remediations', 'handoffs', 'usage',
  ].includes(String(command)) || (
    ['tasks', 'skills'].includes(String(command))
    && ['list', 'dispatch', 'release', 'rollout', 'rollback'].includes(String(subcommand))
  )) {
    const result = await runOrganizationCommand(command, subcommand, flags);
    if (result) return result;
  }
  if (command === 'tasks' && subcommand === 'run-once') return runOneTask(flags);
  if (command === 'relay' && subcommand === 'probe') return probeRelayConnection();
  if (command === 'relay' && subcommand === 'stop') return relayStop();
  if (command === 'relay' && subcommand === 'upgrade') return relayUpgrade(flags);
  if (command === 'relay' && subcommand === 'autostart') {
    if (positional[2] === 'status') return relayAutostartStatus({ home: dharmaHome() });
    if(positional[2]==='pause'){
      if([...flags.keys()].some(k=>!['apply','dry-run','json'].includes(k))
        ||[...flags.values()].some(v=>v!==true)||flags.has('apply')&&flags.has('dry-run'))throw Error('relay_pause_options_invalid');
      return withRelayStartupMutation(async()=>{
        const registration=await inspectOwnedRelayAutostart({home:dharmaHome()});
        if(registration.backend!=='container-entrypoint')throw Error('relay_pause_container_required');
        if(!flags.has('apply'))return{ok:true,planned:true,state:'pause_planned',backend:registration.backend};
        await stopRelayAutostart({home:dharmaHome()});await assertRelayAutostartPaused({home:dharmaHome()});
        return{ok:true,planned:false,state:'paused',backend:registration.backend,registrationPreserved:true};
      });
    }
    if (positional[2] === 'disable') return withRelayStartupMutation(() => disableRelayAutostart({ home: dharmaHome() }));
    throw new Error('Use dharma relay autostart status, pause or disable.');
  }
  if (command === 'relay' && subcommand === 'supervise') return superviseUpdatingRelay(flags);
  if (command === 'relay' && subcommand === 'start') return relayStartWithFailureReceipt(flags);
  if (command === 'skills' && subcommand === 'sync') return skillSync(flags);
  if (command === 'skills' && subcommand === 'status') {
    const providerValue = required(flags, 'provider');
    if (!isLocalProviderId(providerValue)) throw new Error('Skill provider must be codex, claude, agy, or hermes.');
    const workspaceId = required(flags, 'workspace-id');
    const config = JSON.parse(await readFile(configPath(), 'utf8')) as DeviceConfig;
    const workspace = (await registry()).find((item) => item.workspaceId === workspaceId);
    if (!workspace) throw new Error('Skill workspace is not registered locally.');
    const root = await nativeSkillDirectoryForWorkspace({
      provider: providerValue as ProviderId, workspaceId, workspace: workspace.path,
    });
    return {
      provider: providerValue,
      workspaceId,
      activeBundleId: (await activeSkillAuthorization(
        providerValue as ProviderId, workspaceId, String(workspace.repositoryAgentId || ''), config,
      ))?.bundleId ?? null,
      nativeSkillDirectory: root,
    };
  }
  if (command === 'skills' && subcommand === 'verify') {
    const providerValue = required(flags, 'provider');
    if (!isLocalProviderId(providerValue)) throw new Error('Skill provider must be codex, claude, agy, or hermes.');
    const result = await verifyAgentFabricSkillInstallation({
      provider: providerValue as ProviderId,
      workspace: String(flags.get('workspace') || '.'),
    });
    if (!result.ready) throw new Error(`Agent Fabric skill verification failed: ${JSON.stringify(result)}`);
    return result;
  }
  throw new Error(USAGE);
}

if (isDirectExecution(process.argv[1], import.meta.url)) {
  captureCredentialEnvironment();
  const argv = process.argv.slice(2);
  run(argv).then((value) => {
    print(value);
    process.exitCode = commandExitCode(argv, value);
    // A hook ends once its output is written: a pending relay socket (up to 90 s) must not keep it alive.
    if (argv[0] === 'hook' || argv[0] === 'approvals') process.stdout.write('', () => process.exit());
  }).catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = 2;
  });
}
