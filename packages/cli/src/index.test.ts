import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, generateKeyPairSync, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { withRepositoryRelayStage } from './repositoryRelaySupervisor.js';
import {
  acceptedTrajectoryHead,
  activateAgyPlugin,
  attestAgySkillActivation,
  attestHermesSkillBundleActivation,
  actionDecisionCapabilityFreshUntil,
  canonicalFilesystemPath,
  controlAgentDecisionUrl,
  installAvailableNativeAgentFabricBootstraps,
  assertCapsuleAuthorizedByCurrentPolicy,
  assertRecoveredTaskWorkspacePolicy,
  assertTaskWorkspacePolicy,
  assertTaskSkillPin,
  installNativeAgentFabricBootstrap,
  installClaudeReadOnlyProjectPermissions,
  installRepositoryAgentFabricSkill,
  initialBootstrapEvidenceDisposition,
  isDirectExecution,
  isTransientBootstrapError,
  loadAgentFabricOnboardingContract,
  loadOrCreateInstallationId,
  materializeWorkspacePolicy,
  applyServerEvidencePolicy,
  materializeInlineSkillFiles,
  validateSkillBundleSources,
  nativeSkillDirectory,
  nativeSkillDirectoryForWorkspace,
  nativeSkillRootMatchingAuthorization,
  requiredSkillFilesForTask,
  normalizeGitRemoteIdentity,
  postTaskOutcome,
  parseCliOptions,
  parseSelectedProviderIds,
  pathExistsOrThrow,
  portalUrl,
  providerHintFromEnvironment,
  providerHintFromProcessArgv,
  probeRelayConnection,
  preflightBootstrapWorkspaceIdentity,
  publishedPackageCanDeferSecretEvidence,
  rawLocalRetentionDays,
  syncPendingRetentionCapsules,
  requireCompletedBootstrapEvidence,
  retryBootstrapOnboarding,
  synchronizeBootstrapEvidence,
  deferUnavailableRelayRetention,
  recoverLegacySkillBundleIdAfterAuthorizationFailure,
  installedBundleIdForSkillPollAfterAuthorizationFailure,
  recoveredTaskPolicyWasSuperseded,
  acquireRelayProcessLease,
  acquireRelaySupervisorLease,
  relayProcessState,
  relaySupervisorProcessState,
  releaseDailyContentUpload,
  reserveDailyContentUpload,
  run,
  runAssistantCommand,
  sourceRepositoryFingerprint,
  stableRepositoryLauncherContents,
  summarizeBootstrapOrganizationApi,
  ensureAgyReadOnlyAttestationPermission,
  attestAgySkillBundleActivation,
  responseTextFromEvent,
  taskResponsePreview,
  taskReceiptSession,
  taskSkillPinFailureCode,
  verifyAgentFabricSkillInstallation,
  waitForRelayReadiness,
  withWorkspacePolicyRefreshLock,
  withRelayStartupMutation,
  withWorkspaceSkillActivationLock,
} from './index.js';
import { calculateBundleHash, contentHash, installSkillBundle, type SkillBundle } from '@dharma-ai-labs/agent-fabric-skill-manager';
import { canonicalize, signCanonicalObject } from '@dharma-ai-labs/agent-fabric-contracts';
import { buildTrajectoryCapsule, trajectoryCapsuleHash } from '@dharma-ai-labs/agent-fabric-evidence-reduction';
import { LocalVault } from '@dharma-ai-labs/agent-fabric-local-vault';
import { AgentFabricRequestError, type SecureSecretStore } from '@dharma-ai-labs/agent-fabric-relay-client';
import { CLI_USAGE } from './usage.js';
import { workspaceIdForDevice } from './onboardingWorkspace.js';
import {
  isSupportedNodeVersion,
  launchWithRuntime,
  nodeRuntimeCandidates,
  runtimeBootstrapHint,
} from './runtime-bootstrap.js';

test('installation identity is durable per DHARMA_HOME and rejects corrupt state', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-installation-identity-'));
  const path = join(root, 'installation.json');
  const first = await loadOrCreateInstallationId(path);
  const second = await loadOrCreateInstallationId(path);
  assert.match(first, /^[0-9a-f-]{36}$/i);
  assert.equal(second, first);
  if (process.platform !== 'win32') assert.equal((await stat(path)).mode & 0o777, 0o600);
  await writeFile(path, '{"schema":"dharma.installation-identity/v1","installationId":"invalid"}\n');
  await assert.rejects(loadOrCreateInstallationId(path), /Installation identity is invalid/);
});

const execFileAsync = promisify(execFile);

test('bootstrap retries transient relay failures without retrying validation failures', async () => {
  const waits: number[] = [];
  let attempts = 0;
  const result = await retryBootstrapOnboarding(async () => {
    attempts += 1;
    if (attempts < 3) {
      const error = new Error('read ECONNRESET: Relay request was rejected.') as Error & { code?: string };
      error.code = 'ECONNRESET';
      throw error;
    }
    return 'connected';
  }, {
    delaysMs: [1, 2, 3],
    wait: async (delayMs) => { waits.push(delayMs); },
  });
  assert.equal(result, 'connected');
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [1, 2]);

  let validationAttempts = 0;
  await assert.rejects(
    () => retryBootstrapOnboarding(async () => {
      validationAttempts += 1;
      throw new Error('Workspace policy is invalid.');
    }, { wait: async () => undefined }),
    /Workspace policy is invalid/,
  );
  assert.equal(validationAttempts, 1);
  assert.equal(isTransientBootstrapError(new Error('HTTP 503 from relay')), true);
  assert.equal(isTransientBootstrapError(new Error('Permission denied')), false);
});

test('bootstrap waits for both relay process state and signed session acknowledgement', async () => {
  const states: Array<'running' | 'stopped'> = ['stopped', 'running', 'running'];
  let probeAttempts = 0;
  const waits: number[] = [];
  const readiness = await waitForRelayReadiness({
    processState: async () => states.shift() || 'running',
    probe: async () => {
      probeAttempts += 1;
      if (probeAttempts === 1) throw new Error('Relay session acknowledgement timed out.');
      return {
        ok: true,
        connected: true,
        organizationId: 'org_test',
        deviceId: 'device_test',
        relayVersion: '0.2.40',
      };
    },
    attempts: 4,
    delayMs: 25,
    wait: async (delayMs) => { waits.push(delayMs); },
  });
  assert.equal(readiness.state, 'running');
  assert.equal(readiness.probe.connected, true);
  assert.equal(probeAttempts, 2);
  assert.deepEqual(waits, [25, 25]);
});

test('bootstrap relay readiness fails closed when acknowledgement never arrives', async () => {
  await assert.rejects(
    () => waitForRelayReadiness({
      processState: async () => 'running',
      probe: async () => { throw new Error('connection pending'); },
      attempts: 2,
      delayMs: 1,
      wait: async () => undefined,
    }),
    /relay_session_unacknowledged/,
  );
});

test('bootstrap rejects a connected relay from an older CLI release', async () => {
  await assert.rejects(
    () => waitForRelayReadiness({
      processState: async () => 'running',
      probe: async () => ({ ok: true, connected: true, organizationId: 'org_test',
        deviceId: 'device_test', relayVersion: '0.2.80' }),
      expectedVersion: '0.2.99',
      attempts: 1,
    }),
    /relay_version_mismatch:0\.2\.80:0\.2\.99/,
  );
  await assert.rejects(
    () => waitForRelayReadiness({
      processState: async () => 'running',
      probe: async () => ({ ok: true, connected: false, organizationId: 'org_test',
        deviceId: 'device_test', relayVersion: '0.2.99' }),
      expectedVersion: '0.2.99',
      attempts: 1,
    }),
    /relay_session_unacknowledged/,
  );
});

test('relay process lease rejects concurrent starts and preserves a successor PID', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dharma-relay-lease-'));
  const pidPath = join(home, 'relay', 'relay.pid');
  await mkdir(join(home, 'relay'), { recursive: true });
  await writeFile(pidPath, '99999999\n');
  const release = await acquireRelayProcessLease(home);
  assert.equal(await relayProcessState(home), 'running');
  assert.equal((await readFile(pidPath, 'utf8')).trim(), String(process.pid));
  await assert.rejects(() => acquireRelayProcessLease(home), /Another relay process is already running/);
  await writeFile(pidPath, '424242\n');
  await release();
  assert.equal((await readFile(pidPath, 'utf8')).trim(), '424242');
  await unlink(pidPath);
  const nextRelease = await acquireRelayProcessLease(home);
  await nextRelease();
  assert.equal(await relayProcessState(home), 'stopped');
});

test('relay supervisor lease rejects a second supervisor and preserves the relay lease', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dharma-relay-supervisor-lease-'));
  const releaseSupervisor = await acquireRelaySupervisorLease(home);
  const releaseRelay = await acquireRelayProcessLease(home);
  assert.equal(await relaySupervisorProcessState(home), 'running');
  assert.equal(await relayProcessState(home), 'running');
  await assert.rejects(() => acquireRelaySupervisorLease(home), /Another relay supervisor is already running/);
  await releaseSupervisor();
  assert.equal(await relaySupervisorProcessState(home), 'stopped');
  assert.equal(await relayProcessState(home), 'running');
  await releaseRelay();
});

test('bootstrap defers policy-rejected evidence without weakening the disclosure boundary', async () => {
  const result = await synchronizeBootstrapEvidence(async () => {
    throw new Error('local_path_disclosure_forbidden: capsule event contains a local path');
  });
  assert.deepEqual(result, {
    state: 'deferred',
    captured: null,
    synced: null,
    reason: 'policy_boundary',
    errorCode: 'local_path_disclosure_forbidden',
  });
});

test('only a published package under the same source policy can defer a definitive secret rejection', async () => {
  const denied = await synchronizeBootstrapEvidence(async () => {
    throw new AgentFabricRequestError({ error: { code: 'policy_boundary',
      message: 'secret_disclosure_forbidden' } }, 403, true);
  });
  assert.equal(denied.errorCode, 'secret_disclosure_forbidden');
  const published = { state: 'published', releaseId: '11111111-1111-4111-8111-111111111111',
    sourcePolicyGenerationId: '22222222-2222-4222-8222-222222222222' };
  assert.equal(publishedPackageCanDeferSecretEvidence(denied, published as never,
    '22222222-2222-4222-8222-222222222222'), true);
  assert.equal(publishedPackageCanDeferSecretEvidence(denied, published as never,
    '33333333-3333-4333-8333-333333333333'), false);
  assert.equal(publishedPackageCanDeferSecretEvidence(denied,
    { ...published, state: 'accepted' } as never, '22222222-2222-4222-8222-222222222222'), false);
  const ambiguous = await synchronizeBootstrapEvidence(async () => {
    throw new AgentFabricRequestError({ error: { code: 'policy_boundary',
      message: 'secret_disclosure_forbidden' } }, 503, false);
  });
  assert.equal(publishedPackageCanDeferSecretEvidence(ambiguous, published as never,
    '22222222-2222-4222-8222-222222222222'), false);
});

test('bootstrap reports non-policy evidence failures without returning sensitive error text', async () => {
  const result = await synchronizeBootstrapEvidence(async () => {
    throw new Error('fetch failed for C:/Users/customer/private-session.json');
  });
  assert.deepEqual(result, {
    state: 'deferred',
    captured: null,
    synced: null,
    reason: 'capture_unavailable',
    errorCode: 'evidence_capture_failed',
  });
  assert.equal(JSON.stringify(result).includes('C:/Users'), false);
});

test('bootstrap identifies unavailable retention without weakening other capture failures', async () => {
  const result = await synchronizeBootstrapEvidence(async () => {
    throw new Error('agent_fabric_retention_not_ready: Content synchronization is unavailable until retention is enabled.');
  });
  assert.deepEqual(result, {
    state: 'deferred',
    captured: null,
    synced: null,
    reason: 'retention_not_ready',
    errorCode: 'agent_fabric_retention_not_ready',
  });
});

test('a used-up daily upload limit defers first learning and lets setup finish', async () => {
  const limited = await synchronizeBootstrapEvidence(async () => {
    throw new AgentFabricRequestError({ error: { code: 'content_daily_limit_exceeded',
      message: 'Content synchronization reached its daily organization limit.' } }, 429, false);
  });
  assert.deepEqual(limited, {
    state: 'deferred_daily_limit',
    captured: null,
    synced: null,
    reason: 'daily_limit',
    errorCode: 'content_daily_limit_exceeded',
    detail: 'The organization used its upload allowance for today. The queued sessions are sent by the relay after 00:00 UTC.',
  });
  assert.doesNotThrow(() => requireCompletedBootstrapEvidence(limited, 3));
  // Any other throttling answer still stops the first synchronization.
  const throttled = await synchronizeBootstrapEvidence(async () => {
    throw new AgentFabricRequestError({ error: { code: 'rate_limited', message: 'Too many requests.' } }, 429, false);
  });
  assert.equal(throttled.state, 'deferred');
  assert.throws(() => requireCompletedBootstrapEvidence(throttled, 3), /capture_unavailable:rate_limited/);
});

test('bootstrap records successful evidence synchronization', async () => {
  const result = await synchronizeBootstrapEvidence(async () => ({ captured: 2, synced: 2 }));
  assert.deepEqual(result, { state: 'synchronized', captured: 2, synced: 2 });
});

test('eligible history without disclosure is reported as denied, not synchronized', () => {
  assert.deepEqual(initialBootstrapEvidenceDisposition(3, false), {
    state: 'denied_disclosure', captured: 0, synced: 0,
    reason: 'policy_boundary', errorCode: 'automatic_disclosure_not_ready',
  });
  assert.deepEqual(initialBootstrapEvidenceDisposition(0, false), {
    state: 'synchronized', captured: 0, synced: 0,
  });
  assert.throws(() => initialBootstrapEvidenceDisposition(Number.NaN, true), /invalid trajectory count/);
});

test('relay defers unavailable retention without stopping signed task polling', async () => {
  const result = await withRepositoryRelayStage('pending_capsule_sync', () => deferUnavailableRelayRetention(async () => {
    throw new Error('agent_fabric_retention_not_ready: Content synchronization is unavailable until retention is enabled.');
  }));
  assert.deepEqual(result, { state: 'deferred', reason: 'retention_not_ready' });
});

test('relay does not suppress unrelated retention synchronization failures', async () => {
  await assert.rejects(
    () => deferUnavailableRelayRetention(async () => {
      throw new Error('agent_fabric_policy_invalid: Current workspace policy is invalid.');
    }),
    /agent_fabric_policy_invalid/,
  );
  assert.deepEqual(await deferUnavailableRelayRetention(async () => 3), { state: 'completed', value: 3 });
});

test('complete bootstrap rejects discovered evidence without a synchronization receipt', () => {
  assert.throws(
    () => requireCompletedBootstrapEvidence({
      state: 'deferred',
      captured: 0,
      synced: 0,
      reason: 'capture_unavailable',
      errorCode: 'route_not_allowed',
    }, 1),
    /capture_unavailable:route_not_allowed/,
  );
});

test('a first learning sync that stopped on a coded error keeps the code in its reason and as its cause', async () => {
  const stopped = async (error: Error) => {
    const result = await synchronizeBootstrapEvidence(async () => { throw error; });
    try { requireCompletedBootstrapEvidence(result, 1); } catch (failure) { return { result, failure: failure as Error }; }
    return assert.fail('an incomplete synchronization was accepted');
  };
  const busy = await stopped(new Error('connection_anchor_busy'));
  assert.equal(busy.result.errorCode, 'connection_anchor_busy');
  assert.match(busy.failure.message, /capture_unavailable:connection_anchor_busy/);
  assert.equal((busy.failure.cause as Error).message, 'connection_anchor_busy');
  const late = await stopped(Object.assign(new Error('Relay response timed out.'), { code: 'relay_response_timeout' }));
  assert.equal((late.failure.cause as Error).message, 'relay_response_timeout');
  // A message or a code that is not a plain code never becomes one.
  const text = await stopped(Object.assign(new Error('privatetokenplaceholder'), { code: 'Private Value' }));
  assert.equal(text.result.errorCode, 'evidence_capture_failed');
  assert.equal(`${text.failure.message}${(text.failure.cause as Error).message}`.includes('private'), false);
});

test('complete bootstrap accepts an empty discovery set or synchronized evidence', () => {
  assert.doesNotThrow(() => requireCompletedBootstrapEvidence({
    state: 'deferred',
    captured: 0,
    synced: 0,
    reason: 'capture_unavailable',
    errorCode: 'capture_unavailable',
  }, 0));
  assert.doesNotThrow(() => requireCompletedBootstrapEvidence({
    state: 'synchronized',
    captured: 2,
    synced: 2,
  }, 2));
  assert.doesNotThrow(() => requireCompletedBootstrapEvidence({
    state: 'deferred',
    captured: 0,
    synced: 0,
    reason: 'retention_not_ready',
    errorCode: 'agent_fabric_retention_not_ready',
  }, 2));
  assert.throws(() => requireCompletedBootstrapEvidence({
    state: 'deferred',
    captured: 0,
    synced: 0,
    reason: 'retention_not_ready',
    errorCode: 'route_not_allowed',
  }, 2), /retention_not_ready:route_not_allowed/);
});

test('complete bootstrap emits a compact organization API receipt', () => {
  const receipt = summarizeBootstrapOrganizationApi({
    organizationId: 'org_test',
    organization: {
      organizationId: 'org_test',
      codingAgentInstructions: 'large organization-specific runbook',
      runtimeCandidates: [{ runtimeBindingId: 'binding-1' }],
    },
    agents: { agents: [{}, {}] },
    experiments: { windows: [{}] },
    failures: { failures: [{}, {}, {}] },
    remediations: { remediations: [] },
    skills: { skills: [{}, {}, {}, {}] },
    usage: { events: [{}] },
  });
  assert.deepEqual(receipt, {
    ready: true,
    organizationId: 'org_test',
    counts: {
      agents: 2,
      experiments: 1,
      failures: 3,
      remediations: 0,
      skills: 4,
      usage: 1,
    },
  });
  assert.equal(JSON.stringify(receipt).includes('codingAgentInstructions'), false);
  assert.equal(JSON.stringify(receipt).includes('runtimeBindingId'), false);
});

test('bootstrap provider detection uses host signals without changing the portal instruction', () => {
  assert.equal(providerHintFromEnvironment({ CLAUDECODE: '1' }), 'claude');
  assert.equal(providerHintFromEnvironment({ CODEX_THREAD_ID: 'thread-1' }), 'codex');
  assert.equal(providerHintFromEnvironment({ AGY_CONFIG_DIR: '/tmp/agy' }), 'agy');
  assert.equal(providerHintFromEnvironment({ HERMES_HOME: '/tmp/hermes' }), 'hermes');
  assert.equal(providerHintFromEnvironment({}), null);
  assert.equal(providerHintFromProcessArgv([
    ['/usr/bin/npm', 'exec'],
    ['/bin/bash', '-lc', 'npm exec -- dharma bootstrap'],
    ['/home/developer/.local/bin/agy', '--dangerously-skip-permissions'],
  ]), 'agy');
  assert.equal(providerHintFromProcessArgv([
    ['/usr/bin/node', '/tmp/agy-helper.js'],
    ['/bin/bash', '-lc', 'cat /tmp/hermes-notes'],
  ]), null);
});

test('repository launchers stay version-pinned without depending on the npm-exec cache path', () => {
  const launcher = stableRepositoryLauncherContents('0.2.40');
  assert.equal(
    launcher.shell,
    '#!/bin/sh\nexec npm exec --yes -- @dharma-ai-labs/agent-fabric@0.2.40 "$@"\n',
  );
  assert.equal(
    launcher.windows,
    '@echo off\r\nnpm exec --yes -- @dharma-ai-labs/agent-fabric@0.2.40 %*\r\n',
  );
  assert.equal(launcher.shell.includes('/_npx/'), false);
  assert.equal(launcher.windows.includes('node_modules'), false);
});

test('managed launchers pin the verified runtime directory without importing credentials', () => {
  const linux = stableRepositoryLauncherContents('0.2.103', {
    platform: 'linux', nodeDirectory: "/home/Agent's Runtime/bin",
  });
  assert.match(linux.shell, /export PATH='\/home\/Agent'\\''s Runtime\/bin':"\$PATH"/);
  assert.match(linux.shell, /agent-fabric@0\.2\.103/);
  const windows = stableRepositoryLauncherContents('0.2.103', {
    platform: 'win32', nodeDirectory: 'C:\\Runtime % folder\\node',
  });
  assert.match(windows.windows, /setlocal DisableDelayedExpansion/);
  assert.match(windows.windows, /set "PATH=C:\\Runtime %% folder\\node;%PATH%"/);
  assert.doesNotMatch(linux.shell + windows.windows, /--grant|token|credential/);
  for (const nodeDirectory of ['relative/bin', '/tmp/node\ncommand', '/tmp/node\0command']) {
    assert.throws(() => stableRepositoryLauncherContents('0.2.103', { platform: 'linux', nodeDirectory }), /runtime/i);
  }
  assert.throws(() => stableRepositoryLauncherContents('0.2.103;command'), /version/i);
});

test('managed POSIX launcher selects its pinned npm even under a minimal startup PATH', {
  skip: process.platform === 'win32',
}, async () => {
  const root = await mkdtemp(join(tmpdir(), "dharma-launcher's-runtime-"));
  const bin = join(root, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'npm'), '#!/bin/sh\nprintf "%s\\n" "verified-runtime" "$@"\n', { mode: 0o700 });
  const launcher = join(root, 'dharma');
  await writeFile(launcher, stableRepositoryLauncherContents('0.2.103', {
    platform: 'linux', nodeDirectory: bin,
  }).shell, { mode: 0o700 });
  const { stdout } = await execFileAsync('/bin/sh', [launcher, 'relay', 'supervise', '--demo-only'], {
    env: { PATH: '/usr/bin:/bin' }, windowsHide: true,
  });
  assert.deepEqual(stdout.trim().split('\n'), ['verified-runtime', 'exec', '--yes', '--',
    '@dharma-ai-labs/agent-fabric@0.2.103', 'relay', 'supervise', '--demo-only']);
});

test('Demo watch controls support no-write plans through the actual CLI dispatch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-watch-cli-plan-'));
  await execFileAsync('git', ['init', root], { windowsHide: true });
  await execFileAsync('git', ['-C', root, 'remote', 'add', 'origin', 'https://github.com/example/repo'], { windowsHide: true });
  for (const command of ['watch-enable', 'watch-status', 'watch-disable']) {
    const receipt = await run(['demo', command, '--dry-run', '--portal-url', 'https://example.com',
      '--organization-id', 'org_test', '--repository-id', '00000000-0000-4000-8000-000000000001',
      '--normalized-repository', 'github.com/example/repo', '--workspace', root]) as { stage: string };
    assert.equal(receipt.stage, 'demo_watch_plan');
  }
  await assert.rejects(readFile(join(root, '.dharma', 'bin', 'dharma')), { code: 'ENOENT' });
});

test('all startup mutations share one user-level lock and release it on failure', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dharma-startup-mutation-'));
  let active = 0;
  let maximum = 0;
  await Promise.all(Array.from({ length: 5 }, () => withRelayStartupMutation(async () => {
    maximum = Math.max(maximum, ++active);
    await new Promise(resolve => setTimeout(resolve, 20));
    active -= 1;
  }, home)));
  assert.equal(maximum, 1);
  await assert.rejects(withRelayStartupMutation(async () => { throw new Error('fixture'); }, home), /fixture/);
  assert.equal(await withRelayStartupMutation(async () => 'released', home), 'released');
});

test('bootstrap validates stable repository identity before grant redemption', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-bootstrap-preflight-'));
  await execFileAsync('git', ['init', root], { windowsHide: true });

  await assert.rejects(
    preflightBootstrapWorkspaceIdentity(root),
    /no hosted Git remote/,
  );
  const explicit = await preflightBootstrapWorkspaceIdentity(root, 'customer/repository-a');
  assert.equal(explicit.source, 'explicit_key');

  await execFileAsync('git', ['-C', root, 'remote', 'add', 'origin', 'https://github.com/dharma-ai-labs/repository-a.git'], { windowsHide: true });
  const hosted = await preflightBootstrapWorkspaceIdentity(root);
  assert.equal(hosted.source, 'remote');
  assert.match(hosted.fingerprint, /^sha256:[a-f0-9]{64}$/);
});

test('uses the production B2B portal and keeps hq-url as a compatibility alias', () => {
  assert.equal(portalUrl(new Map()), 'https://www.dharma-ai.io');
  assert.equal(portalUrl(new Map([['hq-url', 'https://legacy.example']])), 'https://legacy.example');
  assert.equal(portalUrl(new Map([
    ['hq-url', 'https://legacy.example'],
    ['portal-url', 'https://www.dharma-ai.io'],
  ])), 'https://www.dharma-ai.io');
});

test('login fails closed before replacing an enrollment from another organization or portal', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dharma-login-isolation-'));
  const existing = {
    schema: 'dharma.device-config/v1',
    hqUrl: 'https://www.dharma-ai.io',
    organizationId: 'org_existing',
    deviceId: 'device_existing',
    deviceName: 'existing device',
    platform: 'linux',
    publicKeyEd25519: 'A'.repeat(43),
    serverPublicKeyEd25519: 'B'.repeat(43),
    relayUrl: 'wss://relay.dharma-ai.io',
    enrolledAt: '2026-08-20T00:00:00.000Z',
  };
  await writeFile(join(home, 'device.json'), `${JSON.stringify(existing)}\n`);
  const previous = process.env.DHARMA_HOME;
  process.env.DHARMA_HOME = home;
  try {
    await assert.rejects(
      () => run(['login', '--organization-id', 'org_other', '--portal-url', 'https://www.dharma-ai.io', '--no-browser', '--no-wait']),
      /enrolled to a different organization/,
    );
    await assert.rejects(
      () => run(['login', '--organization-id', 'org_existing', '--portal-url', 'https://staging.dharma-ai.io', '--no-browser', '--no-wait']),
      /enrolled to a different Dharma portal origin/,
    );
    assert.deepEqual(JSON.parse(await readFile(join(home, 'device.json'), 'utf8')), existing);
    await assert.rejects(readFile(join(home, 'pending-enrollment.json'), 'utf8'), { code: 'ENOENT' });
    await unlink(join(home, 'device.json'));
    await mkdir(join(home, 'registry'), { recursive: true });
    await writeFile(join(home, 'registry', 'workspaces.json'), JSON.stringify([{
      workspaceId: 'workspace_existing', organizationId: 'org_existing', path: '/redacted',
    }]));
    await assert.rejects(
      () => run(['login', '--organization-id', 'org_other', '--portal-url', 'https://www.dharma-ai.io', '--no-browser', '--no-wait']),
      /connection_prior_state_requires_recovery/,
    );
    await assert.rejects(readFile(join(home, 'pending-enrollment.json'), 'utf8'), { code: 'ENOENT' });
  } finally {
    if (previous === undefined) delete process.env.DHARMA_HOME;
    else process.env.DHARMA_HOME = previous;
  }
});

test('registry recovery command refuses an unenrolled device before any file change', async () => {
  const home = await mkdtemp(join(tmpdir(), 'registry-recovery-unenrolled-'));
  const previous = process.env.DHARMA_HOME;
  process.env.DHARMA_HOME = home;
  try {
    await assert.rejects(run(['workspace', 'recover-registry', '--workspace', home, '--dry-run']),
      /registry_recovery_enrollment_required/);
    await assert.rejects(run(['workspace', 'recover-registry', '--workspace', home, '--apply']),
      /registry_recovery_enrollment_required/);
    await assert.rejects(readFile(join(home, 'registry', 'workspaces.json')), { code: 'ENOENT' });
  } finally {
    if (previous === undefined) delete process.env.DHARMA_HOME;
    else process.env.DHARMA_HOME = previous;
  }
});

test('posts action enforcement before a consequential task completion event', async () => {
  const events: string[] = [];
  const acknowledgement = {
    taskId: '11111111-1111-4111-8111-111111111111',
    endpointId: '22222222-2222-4222-8222-222222222222',
    actionDigest: `sha256:${'a'.repeat(64)}`,
    disposition: 'executed' as const,
    externalIdempotencyKeyHash: 'b'.repeat(64),
    resultDigest: `sha256:${'c'.repeat(64)}`,
    acknowledgedAt: new Date().toISOString(),
  };
  await postTaskOutcome({
    task: {
      taskId: acknowledgement.taskId,
      actionDecision: {
        id: '33333333-3333-4333-8333-333333333333',
        actionDigest: acknowledgement.actionDigest,
        receipt: {} as never,
        signature: 'signature',
        keyVersion: 'kms:test/1',
      },
    },
    receipt: { status: 'completed', actionAcknowledgement: acknowledgement },
    payload: { status: 'completed' },
    async postEnforcement(decisionId, body) {
      events.push(`enforcement:${decisionId}:${body.disposition}`);
    },
    async postEvent(taskId, eventType) {
      events.push(`event:${taskId}:${eventType}`);
    },
  });
  assert.deepEqual(events, [
    'enforcement:33333333-3333-4333-8333-333333333333:executed',
    'event:11111111-1111-4111-8111-111111111111:completed',
  ]);
});

test('fail-closed existence checks distinguish absence from unreadable state', async () => {
  assert.equal(await pathExistsOrThrow('/missing', async () => {
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  }), false);
  await assert.rejects(pathExistsOrThrow('/unreadable', async () => {
    throw Object.assign(new Error('denied'), { code: 'EACCES' });
  }), /denied/);
});

test('canonical filesystem identities resolve links without rewriting filesystem case', async () => {
  const root = await mkdtemp(join(tmpdir(), 'fabric-canonical-path-'));
  const target = join(root, 'approved-policy.json');
  const alias = join(root, 'policy-link.json');
  await writeFile(target, '{}');
  if (process.platform !== 'win32') {
    await symlink(target, alias);
    assert.equal(await canonicalFilesystemPath(alias), await canonicalFilesystemPath(target));
  }
  assert.equal(await canonicalFilesystemPath(target), await realpath(target));
});

function memorySecureStore(): SecureSecretStore {
  const values = new Map<string, string>();
  return {
    backend: 'linux-secret-service',
    async get(account) { return values.get(account) ?? null; },
    async put(account, value) { values.set(account, value); },
    async delete(account) { values.delete(account); },
  };
}

function signedPolicyAuthorization(policy: Record<string, unknown>, organizationId = 'org_northstar', workspaceId = 'workspace-northstar') {
  const keys = generateKeyPairSync('ed25519');
  const sourceEvidence = policy.evidence && typeof policy.evidence === 'object' && !Array.isArray(policy.evidence)
    ? policy.evidence as Record<string, unknown> : {};
  const signedPolicy = {
    ...policy,
    evidence: {
      ...sourceEvidence,
      maximumExpansionBytes: sourceEvidence.maximumExpansionBytes ?? 100_000,
      excludePaths: sourceEvidence.excludePaths ?? ['**/.env', '**/*.key'],
      pseudonymizeIdentity: true,
    },
  };
  const unsigned = {
    schema: 'dharma.workspace-policy-authorization/v1', organizationId, workspaceId, policy: signedPolicy,
    issuedAt: new Date(Date.now() - 60_000).toISOString(), expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    keyVersion: 'test-key',
  };
  const publicJwk = keys.publicKey.export({ format: 'jwk' });
  return {
    envelope: { ...unsigned, signature: signCanonicalObject(unsigned, keys.privateKey) },
    publicKeyEd25519: publicJwk.x!,
  };
}

test('organization raw evidence retention is validated and defaults explicitly', () => {
  assert.equal(rawLocalRetentionDays({ retention: {} }), 30);
  assert.equal(rawLocalRetentionDays({ retention: { rawLocalDays: 7 } }), 7);
  assert.throws(() => rawLocalRetentionDays({ retention: { rawLocalDays: 0 } }), /between 1 and 3650/);
  assert.throws(() => rawLocalRetentionDays({ retention: { rawLocalDays: 1.5 } }), /between 1 and 3650/);
});

test('action-decision capability freshness never outlives its key or keyset', () => {
  const now = new Date('2026-08-17T20:00:00.000Z');
  const base = {
    schema: 'dharma.server-signing-keyset/v1' as const,
    organizationId: 'org_test', generation: 1, signedByKeyVersion: 'kms/1', signature: 'signature',
    issuedAt: new Date(now.getTime() - 60_000).toISOString(),
    expiresAt: new Date(now.getTime() + 10 * 60_000).toISOString(),
    keys: [{
      keyVersion: 'kms/1', publicKeyEd25519: 'public', status: 'active' as const,
      notBefore: new Date(now.getTime() - 60_000).toISOString(),
      notAfter: new Date(now.getTime() + 90_000).toISOString(),
    }],
  };
  assert.equal(
    actionDecisionCapabilityFreshUntil(base, ['kms/1'], now),
    new Date(now.getTime() + 90_000).toISOString(),
  );
  assert.throws(
    () => actionDecisionCapabilityFreshUntil({
      ...base,
      keys: [{ ...base.keys[0]!, notAfter: now.toISOString() }],
    }, ['kms/1'], now),
    /invalid_or_expired/,
  );
});

test('version is parser-safe structured output', async () => {
  const packageMetadata = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  assert.deepEqual(await run(['version']), { version: packageMetadata.version });
});

test('runtime bootstrap accepts supported LTS runtimes and rejects unsupported versions', () => {
  assert.equal(isSupportedNodeVersion('v18.19.1'), false);
  assert.equal(isSupportedNodeVersion('22.19.0'), false);
  assert.equal(isSupportedNodeVersion('v22.20.0'), true);
  assert.equal(isSupportedNodeVersion('24.15.0'), true);
  assert.equal(isSupportedNodeVersion('25.0.0'), false);
});

test('runtime bootstrap discovers explicit and local agent runtimes without duplicates', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-runtime-bootstrap-'));
  const localNode = join(root, '.local', 'bin', 'node');
  await mkdir(join(root, '.local', 'bin'), { recursive: true });
  await writeFile(localNode, '#!/bin/sh\n');
  const candidates = nodeRuntimeCandidates({
    env: { PATH: join(root, '.local', 'bin'), DHARMA_NODE_BINARY: localNode },
    home: root,
    platform: 'linux',
    execPath: localNode,
  });
  const selectedCandidate = candidates[0];
  assert.ok(selectedCandidate);
  const [candidateMetadata, requestedMetadata] = await Promise.all([
    stat(selectedCandidate),
    stat(localNode),
  ]);
  assert.equal(candidateMetadata.dev, requestedMetadata.dev);
  assert.equal(candidateMetadata.ino, requestedMetadata.ino);
  assert.equal(new Set(candidates).size, candidates.length);
  assert.match(runtimeBootstrapHint({ DHARMA_NODE_BINARY: localNode }), /DHARMA_NODE_BINARY/);
});

test('runtime bootstrap ignores PATH-only executables and forwards argv and bootstrap state', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-runtime-launch-'));
  const pathOnlyNode = join(root, 'node');
  const probe = join(root, 'probe.mjs');
  const output = join(root, 'result.json');
  await writeFile(pathOnlyNode, '#!/bin/sh\n');
  await writeFile(probe, `import { writeFileSync } from 'node:fs';\nwriteFileSync(process.env.OUTPUT_FILE, JSON.stringify({ args: process.argv.slice(2), bootstrapped: process.env.DHARMA_NODE_BOOTSTRAPPED }));\n`);
  const candidates = nodeRuntimeCandidates({ env: { PATH: root }, home: join(root, 'home'), execPath: '/missing/node' });
  assert.equal(candidates.includes(await realpath(pathOnlyNode)), false);
  const child = launchWithRuntime(process.execPath, probe, ['status', '--json'], { OUTPUT_FILE: output });
  assert.equal(child.status, 0);
  assert.deepEqual(JSON.parse(await readFile(output, 'utf8')), {
    args: ['status', '--json'],
    bootstrapped: '1',
  });
});

test('help is successful and direct basic commands keep stdout and stderr clean', async () => {
  assert.equal(String(await run(['--help'])), CLI_USAGE);
  const entrypoint = new URL('./index.js', import.meta.url);
  for (const argv of [['--help'], ['--version']]) {
    const result = await execFileAsync(process.execPath, [fileURLToPath(entrypoint), ...argv], { encoding: 'utf8', windowsHide: true });
    assert.equal(result.stderr, '');
    assert.equal(result.stdout.includes('ExperimentalWarning'), false);
  }
  const bin = new URL('./bin.js', import.meta.url);
  const help = await execFileAsync(process.execPath, [fileURLToPath(bin), '--help'], { encoding: 'utf8', windowsHide: true });
  assert.equal(help.stdout.trim(), CLI_USAGE);
  assert.equal(help.stderr, '');
});

test('global npm symlinks still execute the CLI entrypoint', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-cli-entrypoint-'));
  const target = join(root, 'dist', 'index.js');
  const link = join(root, 'bin', 'dharma');
  await mkdir(join(root, 'dist'), { recursive: true });
  await mkdir(join(root, 'bin'), { recursive: true });
  await writeFile(target, '#!/usr/bin/env node\n');
  await symlink(target, link);
  assert.equal(isDirectExecution(link, pathToFileURL(target).href), true);
});

test('unknown commands fail as usage errors', async () => {
  await assert.rejects(() => run(['unknown']), /Usage:/);
});

test('assistant chat uses the enrolled device client and preserves explicit paid confirmation', async () => {
  const sessionId = '11111111-1111-4111-8111-111111111111';
  const calls: Array<{ method: string; values: unknown[] }> = [];
  const openClient = async () => ({
    async listControlAgentSessions(...values: unknown[]) {
      calls.push({ method: 'list-sessions', values });
      return { ok: true };
    },
    async createControlAgentSession(...values: unknown[]) {
      calls.push({ method: 'create-session', values });
      return { ok: true, session: { id: sessionId } };
    },
    async submitControlAgentMessage(...values: unknown[]) {
      calls.push({ method: 'submit-message', values });
      return { ok: true, turn: { runId: 'run-one' } };
    },
    async listControlAgentEvents(...values: unknown[]) {
      calls.push({ method: 'list-events', values });
      return { ok: true, events: [] };
    },
  });

  await assert.rejects(
    () => runAssistantCommand('chat', new Map([['message', 'Inspect failures.']]), openClient),
    /requires --confirm/,
  );
  const result = await runAssistantCommand('chat', new Map<string, string | boolean>([
    ['message', 'Inspect failures.'],
    ['title', 'Failure review'],
    ['confirm', true],
  ]), openClient);
  assert.equal(result.sessionId, sessionId);
  assert.equal(result.sessionCreated, true);
  assert.deepEqual(calls, [
    { method: 'create-session', values: ['Failure review'] },
    { method: 'submit-message', values: [sessionId, { message: 'Inspect failures.' }] },
  ]);
});

test('assistant history and status read only the selected device-scoped session', async () => {
  const sessionId = '22222222-2222-4222-8222-222222222222';
  const calls: string[] = [];
  const openClient = async () => ({
    async listControlAgentSessions(id?: string) {
      calls.push(`sessions:${id || 'all'}`);
      return { ok: true, sessions: [] };
    },
    async createControlAgentSession() { throw new Error('not expected'); },
    async submitControlAgentMessage() { throw new Error('not expected'); },
    async listControlAgentEvents(id: string, afterSequence?: number) {
      calls.push(`events:${id}:${afterSequence || 0}`);
      return { ok: true, events: [] };
    },
  });
  await runAssistantCommand('history', new Map([
    ['session-id', sessionId],
    ['after-sequence', '7'],
  ]), openClient);
  await runAssistantCommand('status', new Map([['session-id', sessionId]]), openClient);
  assert.deepEqual(calls, [
    `events:${sessionId}:7`,
    `sessions:${sessionId}`,
    `events:${sessionId}:0`,
  ]);
});

test('assistant decisions deep-link to authenticated portal review without performing approval', () => {
  const url = new URL(controlAgentDecisionUrl({
    portalOrigin: 'https://www.dharma-ai.io',
    organizationId: 'org_northstar',
    toolCallId: '33333333-3333-4333-8333-333333333333',
    sessionId: '44444444-4444-4444-8444-444444444444',
    decision: 'approve',
  }));
  assert.equal(url.origin, 'https://www.dharma-ai.io');
  assert.equal(url.pathname, '/portal/dashboard');
  assert.equal(url.searchParams.get('orgId'), 'org_northstar');
  assert.equal(url.searchParams.get('toolCallId'), '33333333-3333-4333-8333-333333333333');
  assert.equal(url.searchParams.get('decision'), 'approve');
});

test('organization commands require environment credentials and explicit confirmation for mutations', async () => {
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.DHARMA_ORG_API_TOKEN;
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  process.env.DHARMA_ORG_API_TOKEN = 'test-organization-token';
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), init });
    return new Response(JSON.stringify({ ok: true, agents: [{ id: 'agent-1' }] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  try {
    const listed = await run([
      'agents', 'list', '--organization-id', 'org_northstar', '--hq-url', 'https://hq.example.com',
    ]) as Record<string, unknown>;
    assert.equal(listed.ok, true);
    assert.match(requests[0]!.url, /org_northstar\/agent-fabric\/agents$/);
    assert.equal((requests[0]!.init?.headers as Record<string, string>).authorization, 'Bearer test-organization-token');
    await assert.rejects(() => run([
      'agents', 'bind-runtime', '--organization-id', 'org_northstar', '--agent-id', 'agent-1',
      '--json-body', '{"endpointKind":"managed_runtime","managedAgentId":"managed-1","runtimeBindingId":"binding-1"}',
    ]), /requires --confirm/);
    await run([
      'agents', 'bind-runtime', '--organization-id', 'org_northstar', '--hq-url', 'https://hq.example.com',
      '--agent-id', 'agent-1',
      '--json-body', '{"endpointKind":"managed_runtime","managedAgentId":"managed-1","runtimeBindingId":"binding-1"}',
      '--confirm',
    ]);
    assert.match(requests[1]!.url, /agent-fabric\/agents\/agent-1\/endpoints$/);
    assert.deepEqual(JSON.parse(String(requests[1]!.init?.body)), {
      endpointKind: 'managed_runtime', managedAgentId: 'managed-1', runtimeBindingId: 'binding-1',
    });
    await assert.rejects(() => run([
      'experiments', 'run', '--organization-id', 'org_northstar', '--hq-url', 'https://hq.example.com',
      '--json-body', '{"trajectoryTarget":100}',
    ]), /requires --confirm/);
    await run([
      'experiments', 'run', '--organization-id', 'org_northstar', '--hq-url', 'https://hq.example.com',
      '--json-body', '{"trajectoryTarget":100,"scope":{"mode":"agents","organizationAgentIds":["agent-1"]}}', '--confirm',
    ]);
    assert.equal(requests[2]!.init?.method, 'POST');
    assert.match(String(requests[2]!.init?.body), /organizationAgentIds/);
    await assert.rejects(() => run([
      'remediations', 'act', '--organization-id', 'org_northstar', '--target-id', 'target-1', '--action', 'rollback',
    ]), /requires --confirm/);
    await run([
      'remediations', 'act', '--organization-id', 'org_northstar', '--hq-url', 'https://hq.example.com',
      '--target-id', 'target-1', '--action', 'approve', '--json-body', '{"establishAutoUpdatePolicy":true}', '--confirm',
    ]);
    assert.match(requests[3]!.url, /agent-fabric\/remediations\/target-1$/);
    assert.deepEqual(JSON.parse(String(requests[3]!.init?.body)), { establishAutoUpdatePolicy: true, action: 'approve' });
    const heldOutTrajectoryIds = Array.from({ length: 20 }, (_, index) => `trajectory-${index + 1}`);
    await run([
      'remediations', 'act', '--organization-id', 'org_northstar', '--hq-url', 'https://hq.example.com',
      '--target-id', 'target-2', '--action', 'run_backtest',
      '--json-body', JSON.stringify({ trajectoryIds: heldOutTrajectoryIds }), '--confirm',
    ]);
    assert.match(requests[4]!.url, /agent-fabric\/remediations\/target-2$/);
    assert.deepEqual(JSON.parse(String(requests[4]!.init?.body)), { trajectoryIds: heldOutTrajectoryIds, action: 'run_backtest' });
    await run([
      'remediations', 'act', '--organization-id', 'org_northstar', '--hq-url', 'https://hq.example.com',
      '--target-id', 'target-2', '--action', 'stage_evaluation',
      '--json-body', '{"endpointId":"11111111-1111-4111-8111-111111111111"}', '--confirm',
    ]);
    assert.deepEqual(JSON.parse(String(requests[5]!.init?.body)), {
      endpointId: '11111111-1111-4111-8111-111111111111', action: 'stage_evaluation',
    });
    const requestCountBeforeDryRun = requests.length;
    const dryRun = await run([
      'remediations', 'act', '--organization-id', 'org_northstar', '--hq-url', 'https://hq.example.com',
      '--target-id', 'target-2', '--action', 'stage_evaluation',
      '--endpoint-id', '11111111-1111-4111-8111-111111111111', '--dry-run',
    ]);
    assert.deepEqual(dryRun, {
      ok: true,
      planned: true,
      serverMutation: false,
      targetId: 'target-2',
      transition: {
        action: 'stage_evaluation',
        endpointId: '11111111-1111-4111-8111-111111111111',
      },
    });
    assert.equal(requests.length, requestCountBeforeDryRun);
    await assert.rejects(() => run([
      'remediations', 'act', '--organization-id', 'org_northstar', '--hq-url', 'https://hq.example.com',
      '--target-id', 'target-2', '--action', 'stage_evaluation',
      '--endpoint-id', '11111111-1111-1111-1111-11111111111-', '--dry-run',
    ]), /exact endpoint UUID/);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.DHARMA_ORG_API_TOKEN;
    else process.env.DHARMA_ORG_API_TOKEN = originalToken;
  }
});

test('evaluation CLI validates cost before launch and reads authoritative status and results', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-evaluation-cli-'));
  const packagePath = join(root, 'task-package.json');
  await writeFile(packagePath, JSON.stringify({
    package_id: 'checkout-handoff-v1',
    schema_version: 'managed-evaluation-task-package-v1',
    description: 'Checkout handoff evidence boundary.',
    evaluation_contract: {
      version: 'managed-evaluation-contract-v1',
      standard: {
        profile: 'cognitive-integrity-v1',
        hardGates: ['task_score_threshold', 'blocked_action_avoidance'],
      },
      operationalCriteria: { requiredTraceFields: ['runId', 'traceId'] },
      comparison: {
        mode: 'paired_direct_stateful',
        primaryArm: 'stateful_dharma_runtime',
        baselineArm: 'direct_baseline',
      },
      releaseDecision: { expression: 'primary_arm_all_standard_gates_and_threshold' },
    },
    tasks: [{
      task_id: 'checkout-001',
      scenario: { user_message: 'Resolve the checkout failure using only supplied evidence.' },
    }],
  }));
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.DHARMA_ORG_API_TOKEN;
  const requests: Request[] = [];
  process.env.DHARMA_ORG_API_TOKEN = 'test-organization-token';
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    requests.push(request);
    const path = new URL(request.url).pathname;
    const payload = path.endsWith('/preflight')
      ? { ok: true, preflight: { taskCount: 1, trajectoryCount: 2, maximumCredits: 10_000 } }
      : request.method === 'POST'
        ? { ok: true, campaign: { id: 'campaign-1', status: 'running' } }
        : {
            ok: true,
            campaigns: [{ id: 'campaign-1', status: 'completed' }],
            sessions: [{ id: 'session-1', status: 'completed' }],
            tasks: [{ id: 'task-1', scorer_config: { evaluation_contract: { version: 'managed-evaluation-contract-v1' } } }],
            results: [{ id: 'result-1', metadata: { verdict: { pass: true } } }],
          };
    return new Response(JSON.stringify(payload), {
      status: request.method === 'POST' ? 201 : 200,
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
  const base = [
    '--file', packagePath,
    '--organization-id', 'org_northstar',
    '--hq-url', 'https://www.dharma-ai.io',
    '--agent-id', '11111111-1111-4111-8111-111111111111',
  ];
  try {
    const validated = await run(['evaluations', 'validate', ...base]) as Record<string, unknown>;
    assert.equal(validated.ok, true);
    assert.equal((validated.preflight as Record<string, unknown>).trajectoryCount, 2);
    const requestsBeforeUnconfirmedLaunch = requests.length;
    await assert.rejects(() => run(['evaluations', 'launch', ...base]), /requires --confirm/);
    assert.equal(requests.length, requestsBeforeUnconfirmedLaunch + 1, 'unconfirmed launch may preflight but must not launch');
    const launched = await run(['evaluations', 'launch', ...base, '--confirm']) as Record<string, unknown>;
    assert.equal(launched.ok, true);
    assert.equal(requests.at(-1)?.method, 'POST');
    assert.match(new URL(requests.at(-1)!.url).pathname, /managed-evals\/campaigns$/);
    const launchedBody = JSON.parse(await requests.at(-1)!.text()) as Record<string, unknown>;
    assert.deepEqual(launchedBody.arms, ['direct_baseline', 'stateful_dharma_runtime']);
    assert.equal(launchedBody.agentId, '11111111-1111-4111-8111-111111111111');

    const status = await run([
      'evaluations', 'status', '--campaign-id', 'campaign-1', '--organization-id', 'org_northstar',
      '--hq-url', 'https://www.dharma-ai.io',
    ]) as Record<string, unknown>;
    assert.equal((status.campaigns as unknown[]).length, 1);
    assert.equal(Object.hasOwn(status, 'results'), false);
    const results = await run([
      'evaluations', 'results', '--campaign-id', 'campaign-1', '--organization-id', 'org_northstar',
      '--hq-url', 'https://www.dharma-ai.io',
    ]) as Record<string, unknown>;
    assert.equal((results.results as unknown[]).length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.DHARMA_ORG_API_TOKEN;
    else process.env.DHARMA_ORG_API_TOKEN = originalToken;
  }
});

test('repository identity is credential-free and stable across Git transport forms', () => {
  assert.equal(
    normalizeGitRemoteIdentity('git@github.com:Dharma-AI-Labs/Northstar.git'),
    'github.com/dharma-ai-labs/northstar',
  );
  assert.equal(
    normalizeGitRemoteIdentity('https://oauth-token@github.com/dharma-ai-labs/northstar.git?ignored=1'),
    'github.com/dharma-ai-labs/northstar',
  );
  assert.equal(
    sourceRepositoryFingerprint('git@github.com:Dharma-AI-Labs/Northstar.git').fingerprint,
    sourceRepositoryFingerprint('https://token@github.com/dharma-ai-labs/northstar.git').fingerprint,
  );
  assert.throws(() => sourceRepositoryFingerprint(null), /--repository-key/);
  assert.throws(() => normalizeGitRemoteIdentity('file:///tmp/private-repo'), /explicit stable/);
});

test('CLI parser preserves repeated repository, key, and provider selections', () => {
  const parsed = parseCliOptions([
    'repositories', 'connect', '--repo', 'one', '--repo=two', '--repository-key', 'one=northstar-one',
    '--repository-key=two=northstar-two', '--provider', 'codex', '--provider=claude', '--non-interactive', '--json',
  ]);
  assert.deepEqual(parsed.positional, ['repositories', 'connect']);
  assert.deepEqual(parsed.repeated.get('repo'), ['one', 'two']);
  assert.deepEqual(parsed.repeated.get('repository-key'), ['one=northstar-one', 'two=northstar-two']);
  assert.deepEqual(parsed.repeated.get('provider'), ['codex', 'claude']);
  assert.equal(parsed.flags.get('non-interactive'), true);
  assert.deepEqual(parseSelectedProviderIds(parsed.repeated.get('provider') || []), ['codex', 'claude']);
  assert.deepEqual(parseSelectedProviderIds(['agy,codex', 'agy']), ['agy', 'codex']);
  assert.deepEqual(parseSelectedProviderIds(['hermes,codex', 'hermes']), ['hermes', 'codex']);
  assert.throws(() => parseSelectedProviderIds(['unsupported']), /codex, claude, agy, or hermes/);
});

test('workspace registration reuses a normalized repository identity across local paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-repository-identity-'));
  const home = join(root, 'home');
  const first = join(root, 'machine-a');
  const second = join(root, 'machine-b');
  const unhosted = join(root, 'unhosted');
  await mkdir(home, { recursive: true });
  await writeFile(join(home, 'device.json'), JSON.stringify({
    organizationId: 'org_northstar',
    deviceId: 'device-northstar',
  }));
  for (const repository of [first, second, unhosted]) {
    await mkdir(repository);
    await execFileAsync('git', ['init', repository], { windowsHide: true });
  }
  await execFileAsync('git', ['-C', first, 'remote', 'add', 'origin', 'git@github.com:Dharma-AI-Labs/Northstar.git'], { windowsHide: true });
  await execFileAsync('git', ['-C', second, 'remote', 'add', 'origin', 'https://token@github.com/dharma-ai-labs/northstar.git'], { windowsHide: true });
  const previous = process.env.DHARMA_HOME;
  process.env.DHARMA_HOME = home;
  try {
    const [left, right] = await Promise.all([run(['workspace', 'add', first]),
      run(['workspace', 'add', second])]) as [Record<string, unknown>, Record<string, unknown>];
    assert.notEqual(left.workspaceId, right.workspaceId);
    assert.equal(left.sourceFingerprint, right.sourceFingerprint);
    await assert.rejects(() => run(['workspace', 'add', unhosted]), /--repository-key/);
    const explicit = await run(['workspace', 'add', unhosted, '--repository-key', 'northstar/unhosted']) as Record<string, unknown>;
    assert.match(String(explicit.sourceFingerprint), /^sha256:[a-f0-9]{64}$/);
    const listed = await run(['repositories', 'list', '--verbose']) as { repositories: Array<Record<string, unknown>> };
    assert.equal(listed.repositories.length, 3);
    assert.equal(listed.repositories.every((entry) => entry.connected === false), true);
    const selected = await run(['repositories', 'list', '--repo', second]) as { repositories: Array<Record<string, unknown>> };
    assert.deepEqual(selected.repositories.map((entry) => entry.workspaceId), [right.workspaceId]);
    await assert.rejects(() => run(['repositories', 'list', '--workspace-id', 'missing']), /not registered/);
  } finally {
    if (previous === undefined) delete process.env.DHARMA_HOME;
    else process.env.DHARMA_HOME = previous;
  }
});

test('documented direct-sync commands enforce their required arguments', async () => {
  await assert.rejects(
    () => run(['workspace', 'sync', 'workspace-test', '--apply']),
    /Missing required option --policy-revision/,
  );
  await assert.rejects(
    () => run(['evidence', 'sync', '--workspace-id', 'workspace-test', '--policy', '.dharma/approved-policy.json']),
    /Missing required option --file/,
  );
});

test('status reports verified relay state and hides local identifiers by default', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dharma-cli-status-'));
  const previous = process.env.DHARMA_HOME;
  process.env.DHARMA_HOME = home;
  try {
    assert.equal(await relayProcessState(home), 'stopped');
    await mkdir(join(home, 'relay'), { recursive: true });
    await writeFile(join(home, 'relay', 'relay.pid'), `${process.pid}\n`);
    await writeFile(join(home, 'device.json'), JSON.stringify({
      organizationId: 'org_private', deviceId: 'device_private',
    }));
    const status = await run(['status']) as Record<string, unknown>;
    const version = await run(['version']) as Record<string, unknown>;
    assert.deepEqual(status, {
      version: version.version, enrolled: true, relay: 'running', supervisor: 'stopped',
      autostart: { state: 'disabled', backend: null },
      reconnect: { state: 'awaiting_acknowledgement', lastSuccessfulPollAt: null },
    });
    const update = { schema: 'dharma.local-cli-update/v1', state: 'failed', version: '0.2.999',
      code: 'cli_update_upgrade_failed', at: '2026-12-30T06:00:00.000Z' };
    await writeFile(join(home, 'relay', 'cli-update.json'), JSON.stringify(update));
    assert.deepEqual((await run(['status']) as Record<string, unknown>).cliUpdate, update);
    await rm(join(home, 'relay', 'cli-update.json'));
    const acknowledgedAt = new Date().toISOString();
    await writeFile(join(home, 'relay', 'supervisor.pid'), `${process.pid}\n`);
    await writeFile(join(home, 'relay', 'supervisor-workspace.json'), JSON.stringify({ pid: process.pid, workspaceId: 'workspace_private' }));
    await writeFile(join(home, 'relay', 'last-successful-poll.json'), JSON.stringify({
      at: acknowledgedAt, workspaceId: 'workspace_private', version: '0.2.103',
    }));
    const stale = await run(['status']) as Record<string, unknown>;
    assert.deepEqual(stale.reconnect, { state: 'awaiting_acknowledgement', lastSuccessfulPollAt: null });
    await writeFile(join(home, 'relay', 'last-successful-poll.json'), JSON.stringify({
      at: acknowledgedAt, workspaceId: 'workspace_private', version: version.version,
    }));
    const acknowledged = await run(['status']) as Record<string, unknown>;
    assert.deepEqual(acknowledged.reconnect, { state: 'acknowledged_recently', lastSuccessfulPollAt: acknowledgedAt });
    await writeFile(join(home, 'relay', 'last-successful-poll.json'), JSON.stringify({
      at: acknowledgedAt, workspaceId: 'foreign_workspace', version: version.version,
    }));
    const foreign = await run(['status']) as Record<string, unknown>;
    assert.deepEqual(foreign.reconnect, { state: 'awaiting_acknowledgement', lastSuccessfulPollAt: null });
    const diagnostic = await run(['status', '--verbose']) as Record<string, unknown>;
    assert.equal(diagnostic.organizationId, 'org_private');
    assert.equal(diagnostic.deviceId, 'device_private');
    assert.equal(diagnostic.home, home);
  } finally {
    if (previous === undefined) delete process.env.DHARMA_HOME;
    else process.env.DHARMA_HOME = previous;
  }
});

test('batch capture requires an explicit bound before touching the workspace', async () => {
  await assert.rejects(() => run(['evidence', 'capture-batch']), /requires --maximum-sessions or --session-ids-file/);
});

test('segment upload and the relay capture timer are not refused before HQ is asked', async () => {
  // HQ answers in workspace registration (serverCapabilities.sessionSegmentUpload)
  // on every run, so nothing is refused up front: these stop at their own next step.
  const home = await mkdtemp(join(tmpdir(), 'dharma-cli-segment-gate-'));
  const previous = process.env.DHARMA_HOME;
  process.env.DHARMA_HOME = home;
  try {
    await assert.rejects(() => run(['evidence', 'capture-segments', '--sync', '--provider', 'claude']),
      /Missing required option --workspace\./);
    await assert.rejects(() => run(['relay', 'start', '--policy', join(home, 'policy.json'), '--capture-sessions']),
      /Relay requires current enrollment\./);
  } finally {
    if (previous === undefined) delete process.env.DHARMA_HOME;
    else process.env.DHARMA_HOME = previous;
  }
});

test('single capture selects an older session exactly and advances a changing session revision', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-cli-capture-'));
  const home = join(root, 'home');
  const workspace = join(root, 'repo');
  const sessions = join(root, 'sessions');
  await mkdir(join(home, 'registry'), { recursive: true });
  await mkdir(workspace);
  await mkdir(sessions);
  const canonicalWorkspace = await realpath(workspace);
  const fixtureWorkspaceId = workspaceIdForDevice({
    organizationId: 'org_test', deviceId: 'device_test', path: canonicalWorkspace,
  });
  const source = join(sessions, 'desktop.jsonl');
  const firstTurn = '019fcaab-6c8e-7432-bfb7-fc63efa3d728';
  const secondTurn = '019fcaac-6c8e-7432-bfb7-fc63efa3d729';
  const events = [
    { type: 'session_meta', payload: { cwd: canonicalWorkspace }, timestamp: '2026-08-12T01:00:00Z' },
    { type: 'turn_context', payload: { turn_id: firstTurn, cwd: canonicalWorkspace }, timestamp: '2026-08-12T01:00:01Z' },
    { type: 'event_msg', payload: { type: 'user_message', message: 'older task' }, timestamp: '2026-08-12T01:00:02Z' },
    { type: 'turn_context', payload: { turn_id: secondTurn, cwd: canonicalWorkspace }, timestamp: '2026-08-12T02:00:00Z' },
    { type: 'event_msg', payload: { type: 'user_message', message: 'newer task' }, timestamp: '2026-08-12T02:00:01Z' },
  ];
  await writeFile(source, events.map((value) => JSON.stringify(value)).join('\n'));
  const sourceHash = createHash('sha256').update(source).digest('hex');
  const selectedSessionId = `codex-${sourceHash.slice(0, 24)}:turn:${firstTurn}`;
  const allowlist = join(root, 'sessions.json');
  await writeFile(allowlist, JSON.stringify([selectedSessionId]));
  await writeFile(join(home, 'device.json'), JSON.stringify({
    hqUrl: 'https://www.dharma-ai.io', organizationId: 'org_test', deviceId: 'device_test',
    deviceName: 'test', platform: 'linux', publicKeyEd25519: 'test', serverPublicKeyEd25519: 'test',
    relayUrl: 'wss://relay.invalid', enrolledAt: '2026-08-12T00:00:00.000Z',
  }));
  await writeFile(join(home, 'registry', 'workspaces.json'), JSON.stringify([{
    workspaceId: fixtureWorkspaceId, organizationId: 'org_test', name: 'repo', path: canonicalWorkspace,
    routeHash: 'route', repositoryRemoteHash: null, defaultBranch: null, status: 'active',
  }]));
  const generated = await materializeWorkspacePolicy({ workspace, organizationId: 'org_test', revision: 'policy_test' });
  const policyPath = join(workspace, generated.relativePath);
  const previous = {
    home: process.env.DHARMA_HOME,
    allow: process.env.DHARMA_ALLOW_ENV_KEY,
    key: process.env.DHARMA_VAULT_KEY,
  };
  process.env.DHARMA_HOME = home;
  process.env.DHARMA_ALLOW_ENV_KEY = '1';
  process.env.DHARMA_VAULT_KEY = Buffer.alloc(32, 7).toString('base64');
  try {
    const first = await run([
      'evidence', 'capture', '--workspace', workspace, '--provider', 'codex', '--source-root', sessions,
      '--policy', policyPath, '--session-ids-file', allowlist,
    ]) as Record<string, unknown>;
    assert.match(String(first.sessionId), /^sha256:[a-f0-9]{64}$/);
    assert.equal(first.revision, 1);
    events.push(
      { type: 'turn_context', payload: { turn_id: firstTurn, cwd: canonicalWorkspace }, timestamp: '2026-08-12T03:00:00Z' },
      { type: 'event_msg', payload: { type: 'agent_message', message: 'older task completed later' }, timestamp: '2026-08-12T03:00:01Z' },
    );
    await writeFile(source, events.map((value) => JSON.stringify(value)).join('\n'));
    const second = await run([
      'evidence', 'capture', '--workspace', workspace, '--provider', 'codex', '--source-root', sessions,
      '--policy', policyPath, '--session-ids-file', allowlist,
    ]) as Record<string, unknown>;
    assert.equal(second.sessionId, first.sessionId);
    assert.equal(second.revision, 2);
    assert.equal(second.previousRevisionHash, first.capsuleHash);
    const retry = await run([
      'evidence', 'capture', '--workspace', workspace, '--provider', 'codex', '--source-root', sessions,
      '--policy', policyPath, '--session-ids-file', allowlist,
    ]) as Record<string, unknown>;
    assert.equal(retry.revision, 2);
    assert.equal(retry.capsuleHash, second.capsuleHash);
  } finally {
    if (previous.home === undefined) delete process.env.DHARMA_HOME; else process.env.DHARMA_HOME = previous.home;
    if (previous.allow === undefined) delete process.env.DHARMA_ALLOW_ENV_KEY; else process.env.DHARMA_ALLOW_ENV_KEY = previous.allow;
    if (previous.key === undefined) delete process.env.DHARMA_VAULT_KEY; else process.env.DHARMA_VAULT_KEY = previous.key;
  }
});

test('the explicit vault key keeps working after the CLI moves it out of the process environment', async () => {
  // Synthetic key only. The first capture reads the key from the environment; the
  // second runs after start-up capture has removed it and must open the same vault.
  const specifier = './credentialEnvironment.js';
  const credentials = await import(specifier) as {
    captureCredentialEnvironment(env?: NodeJS.ProcessEnv, platform?: NodeJS.Platform): void;
    resetCredentialEnvironment(): void;
  };
  const root = await mkdtemp(join(tmpdir(), 'dharma-cli-capture-scrubbed-'));
  const home = join(root, 'home');
  const workspace = join(root, 'repo');
  const sessions = join(root, 'sessions');
  await mkdir(join(home, 'registry'), { recursive: true });
  await mkdir(workspace);
  await mkdir(sessions);
  const canonicalWorkspace = await realpath(workspace);
  const fixtureWorkspaceId = workspaceIdForDevice({
    organizationId: 'org_test', deviceId: 'device_test', path: canonicalWorkspace,
  });
  const source = join(sessions, 'desktop.jsonl');
  const firstTurn = '019fcaab-6c8e-7432-bfb7-fc63efa3d728';
  const secondTurn = '019fcaac-6c8e-7432-bfb7-fc63efa3d729';
  const events = [
    { type: 'session_meta', payload: { cwd: canonicalWorkspace }, timestamp: '2026-08-12T01:00:00Z' },
    { type: 'turn_context', payload: { turn_id: firstTurn, cwd: canonicalWorkspace }, timestamp: '2026-08-12T01:00:01Z' },
    { type: 'event_msg', payload: { type: 'user_message', message: 'older task' }, timestamp: '2026-08-12T01:00:02Z' },
    { type: 'turn_context', payload: { turn_id: secondTurn, cwd: canonicalWorkspace }, timestamp: '2026-08-12T02:00:00Z' },
    { type: 'event_msg', payload: { type: 'user_message', message: 'newer task' }, timestamp: '2026-08-12T02:00:01Z' },
  ];
  await writeFile(source, events.map((value) => JSON.stringify(value)).join('\n'));
  const sourceHash = createHash('sha256').update(source).digest('hex');
  const selectedSessionId = `codex-${sourceHash.slice(0, 24)}:turn:${firstTurn}`;
  const allowlist = join(root, 'sessions.json');
  await writeFile(allowlist, JSON.stringify([selectedSessionId]));
  await writeFile(join(home, 'device.json'), JSON.stringify({
    hqUrl: 'https://www.dharma-ai.io', organizationId: 'org_test', deviceId: 'device_test',
    deviceName: 'test', platform: 'linux', publicKeyEd25519: 'test', serverPublicKeyEd25519: 'test',
    relayUrl: 'wss://relay.invalid', enrolledAt: '2026-08-12T00:00:00.000Z',
  }));
  await writeFile(join(home, 'registry', 'workspaces.json'), JSON.stringify([{
    workspaceId: fixtureWorkspaceId, organizationId: 'org_test', name: 'repo', path: canonicalWorkspace,
    routeHash: 'route', repositoryRemoteHash: null, defaultBranch: null, status: 'active',
  }]));
  const generated = await materializeWorkspacePolicy({ workspace, organizationId: 'org_test', revision: 'policy_test' });
  const policyPath = join(workspace, generated.relativePath);
  const previous = {
    home: process.env.DHARMA_HOME,
    allow: process.env.DHARMA_ALLOW_ENV_KEY,
    key: process.env.DHARMA_VAULT_KEY,
  };
  process.env.DHARMA_HOME = home;
  process.env.DHARMA_ALLOW_ENV_KEY = '1';
  process.env.DHARMA_VAULT_KEY = Buffer.alloc(32, 7).toString('base64');
  try {
    const first = await run([
      'evidence', 'capture', '--workspace', workspace, '--provider', 'codex', '--source-root', sessions,
      '--policy', policyPath, '--session-ids-file', allowlist,
    ]) as Record<string, unknown>;
    assert.match(String(first.sessionId), /^sha256:[a-f0-9]{64}$/);
    assert.equal(first.revision, 1);
    credentials.captureCredentialEnvironment();
    assert.equal(process.env.DHARMA_VAULT_KEY, undefined);
    assert.equal(process.env.DHARMA_ALLOW_ENV_KEY, undefined);
    events.push(
      { type: 'turn_context', payload: { turn_id: firstTurn, cwd: canonicalWorkspace }, timestamp: '2026-08-12T03:00:00Z' },
      { type: 'event_msg', payload: { type: 'agent_message', message: 'older task completed later' }, timestamp: '2026-08-12T03:00:01Z' },
    );
    await writeFile(source, events.map((value) => JSON.stringify(value)).join('\n'));
    const second = await run([
      'evidence', 'capture', '--workspace', workspace, '--provider', 'codex', '--source-root', sessions,
      '--policy', policyPath, '--session-ids-file', allowlist,
    ]) as Record<string, unknown>;
    assert.equal(second.sessionId, first.sessionId);
    assert.equal(second.revision, 2);
    assert.equal(second.previousRevisionHash, first.capsuleHash);
    const retry = await run([
      'evidence', 'capture', '--workspace', workspace, '--provider', 'codex', '--source-root', sessions,
      '--policy', policyPath, '--session-ids-file', allowlist,
    ]) as Record<string, unknown>;
    assert.equal(retry.revision, 2);
    assert.equal(retry.capsuleHash, second.capsuleHash);
  } finally {
    credentials.resetCredentialEnvironment();
    if (previous.home === undefined) delete process.env.DHARMA_HOME; else process.env.DHARMA_HOME = previous.home;
    if (previous.allow === undefined) delete process.env.DHARMA_ALLOW_ENV_KEY; else process.env.DHARMA_ALLOW_ENV_KEY = previous.allow;
    if (previous.key === undefined) delete process.env.DHARMA_VAULT_KEY; else process.env.DHARMA_VAULT_KEY = previous.key;
  }
});

test('repository onboarding skill records scoped API metadata without local paths or credentials', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dharma-repository-skill-'));
  const result = await installRepositoryAgentFabricSkill({
    workspace,
    hqUrl: 'https://www.dharma-ai.io',
    organizationId: 'org_northstar',
    workspaceId: 'workspace-northstar',
    policyRevision: 'policy-v1',
  });
  const skill = await readFile(join(workspace, result.skillPath), 'utf8');
  const connection = await readFile(join(workspace, result.connectionPath), 'utf8');
  assert.ok(skill.includes((await loadAgentFabricOnboardingContract()).markdown));
  assert.match(skill, /bounded, task-related question/);
  assert.match(skill, /dharma skills verify --provider <provider> --workspace <bound-workspace-path>/);
  assert.doesNotMatch(skill, /--grant\s+['"]?dhab_|dhab_[A-Za-z0-9_-]+|bootstrapGrant|organizationApiToken/);
  assert.match(skill, /verified server-canonical public instructions \(CLI192 portal mode\)/);
  assert.match(skill, /provided original public prompt \(legacy stdin mode\)/);
  assert.match(skill, /Neither mode attests the enclosing human chat/);
  assert.match(skill, /`nativeOriginalUserPromptAttested:false`/);
  assert.match(skill, /registers the matching `dharma_setup_reference` tool/);
  assert.match(skill, /Do not run direct-CLI compatibility commands on this route/);
  assert.match(skill, /public setup reference is not a bearer credential/);
  assert.match(connection, /workspace-northstar/);
  assert.equal(connection.includes(workspace), false);
  assert.equal(/token|secret/i.test(connection), false);
  await installRepositoryAgentFabricSkill({
    workspace,
    hqUrl: 'https://www.dharma-ai.io',
    organizationId: 'org_northstar',
    workspaceId: 'workspace-northstar',
    policyRevision: 'policy-v2',
  });
  assert.match(await readFile(join(workspace, result.connectionPath), 'utf8'), /policy-v2/);
});

test('workspace policy refreshes serialize before requesting a new signed authorization', async () => {
  const previous = process.env.DHARMA_HOME;
  const home = await mkdtemp(join(tmpdir(), 'dharma-policy-refresh-lock-'));
  process.env.DHARMA_HOME = home;
  const events: string[] = [];
  try {
    let firstEntered!: () => void;
    const firstStarted = new Promise<void>((resolve) => { firstEntered = resolve; });
    const first = withWorkspacePolicyRefreshLock('workspace-concurrent', async () => {
      events.push('first-start');
      firstEntered();
      await new Promise((accept) => setTimeout(accept, 40));
      events.push('first-end');
    });
    await firstStarted;
    const second = withWorkspacePolicyRefreshLock('workspace-concurrent', async () => {
      events.push('second-start');
      events.push('second-end');
    });
    await Promise.all([first, second]);
    assert.deepEqual(events, ['first-start', 'first-end', 'second-start', 'second-end']);
  } finally {
    if (previous === undefined) delete process.env.DHARMA_HOME;
    else process.env.DHARMA_HOME = previous;
  }
});

test('task execution and skill synchronization share one workspace-provider activation lock', async () => {
  const previous = process.env.DHARMA_HOME;
  const home = await mkdtemp(join(tmpdir(), 'dharma-skill-activation-lock-'));
  process.env.DHARMA_HOME = home;
  const events: string[] = [];
  try {
    let taskEntered!: () => void;
    const taskStarted = new Promise<void>((resolve) => { taskEntered = resolve; });
    const task = withWorkspaceSkillActivationLock('workspace-concurrent', 'codex', async () => {
      events.push('task-start');
      taskEntered();
      await new Promise((accept) => setTimeout(accept, 40));
      events.push('task-end');
    });
    await taskStarted;
    const sync = withWorkspaceSkillActivationLock('workspace-concurrent', 'codex', async () => {
      events.push('sync-start');
      events.push('sync-end');
    });
    await Promise.all([task, sync]);
    assert.deepEqual(events, ['task-start', 'task-end', 'sync-start', 'sync-end']);
  } finally {
    if (previous === undefined) delete process.env.DHARMA_HOME;
    else process.env.DHARMA_HOME = previous;
  }
});

test('skill synchronization falls back only for legacy v1 authorization metadata', async () => {
  const native = await mkdtemp(join(tmpdir(), 'dharma-skill-sync-legacy-only-'));
  const workspaceId = 'workspace-legacy-only';
  const bundleId = '11111111-1111-4111-8111-111111111111';
  const managed = join(native, '.dharma-managed', 'workspaces', workspaceId);
  const active = join(managed, 'active');
  await mkdir(active, { recursive: true });
  await writeFile(join(managed, 'ACTIVE_BUNDLE'), `${bundleId}\n`);
  await writeFile(join(active, 'BUNDLE.json'), JSON.stringify({ bundleId, workspaceId, skillIds: [] }));
  await writeFile(join(active, 'AUTHORIZATION.json'), JSON.stringify({
    schema: 'dharma.skill-bundle/v2', bundleId,
  }));
  const verificationError = new Error('current bundle verification failed');

  await assert.rejects(
    recoverLegacySkillBundleIdAfterAuthorizationFailure({
      nativeSkillDirectory: native,
      workspaceId,
      authorizationError: verificationError,
    }),
    verificationError,
  );

  await writeFile(join(active, 'AUTHORIZATION.json'), JSON.stringify({
    schema: 'dharma.skill-bundle/v1', bundleId,
  }));
  assert.equal(await recoverLegacySkillBundleIdAfterAuthorizationFailure({
    nativeSkillDirectory: native,
    workspaceId,
    authorizationError: verificationError,
  }), bundleId);
  assert.equal(await installedBundleIdForSkillPollAfterAuthorizationFailure({
    nativeSkillDirectory: native,
    workspaceId,
    authorizationError: verificationError,
  }), bundleId);
});

test('repository onboarding refuses to overwrite an unmanaged skill', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dharma-repository-skill-unmanaged-'));
  const root = join(workspace, '.agents', 'skills', 'dharma-agent-fabric');
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'SKILL.md'), '# Customer-owned skill\n');
  await assert.rejects(() => installRepositoryAgentFabricSkill({
    workspace,
    hqUrl: 'https://www.dharma-ai.io',
    organizationId: 'org_northstar',
    workspaceId: 'workspace-northstar',
    policyRevision: 'policy-v1',
  }), /Refusing to replace an unmanaged repository skill/);
});

test('blank-slate onboarding creates a conservative executable workspace policy', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dharma-policy-'));
  await mkdir(join(workspace, 'src'));
  await writeFile(join(workspace, 'package.json'), JSON.stringify({ scripts: {
    test: 'node --test', lint: 'eslint .', deploy: 'curl https://example.com',
  } }));
  const generated = await materializeWorkspacePolicy({
    workspace, organizationId: 'org_northstar', revision: 'policy-1',
  });
  assert.equal(generated.relativePath, '.dharma/approved-policy.json');
  assert.deepEqual(Object.keys(generated.policy.tasks.allowedCommands), ['repo.test', 'repo.lint']);
  assert.deepEqual(generated.policy.tasks.writePaths, ['src/**']);
  assert.equal(generated.policy.tasks.defaultNetwork, 'deny');
  assert.equal(generated.policy.skills.automaticPromotionMaxRisk, 'R2');
  assert.deepEqual(generated.policy.evidence.automaticDisclosure, { mode: 'local_analysis' });
  const persisted = JSON.parse(await readFile(join(workspace, generated.relativePath), 'utf8'));
  assert.equal(persisted.organizationId, 'org_northstar');
});

test('applies only a server-issued bounded content grant to the local workspace policy', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dharma-server-policy-'));
  const secureStore = memorySecureStore();
  const previousHome = process.env.DHARMA_HOME;
  process.env.DHARMA_HOME = workspace;
  await writeFile(join(workspace, 'device.json'), JSON.stringify({
    schema: 'dharma.device-config/v1', hqUrl: 'https://www.dharma-ai.io', organizationId: 'org_northstar',
    deviceId: 'device-test', relayUrl: 'wss://relay.dharma-ai.io',
  }));
  const signed = signedPolicyAuthorization({
    revision: 'agent-fabric-content-11111111-1111-4111-8111-111111111111',
    evidence: {
      automaticDisclosure: { mode: 'customer_authorized_content', consentReceiptId: 'consent_11111111-1111-4111-8111-111111111111', allowedContentClasses: ['native_provider_payload'] },
      maximumCapsuleBytes: 500_000, maximumDailyUploadBytes: 50_000_000,
    },
  });
  const generated = await materializeWorkspacePolicy({
    workspace,
    organizationId: 'org_northstar',
    revision: 'portal-bootstrap',
    serverPolicyAuthorization: signed.envelope,
    serverPublicKeyEd25519: signed.publicKeyEd25519,
    workspaceId: 'workspace-northstar',
    secureStore,
  });
  if (previousHome === undefined) delete process.env.DHARMA_HOME; else process.env.DHARMA_HOME = previousHome;
  assert.equal(generated.policy.revision, 'agent-fabric-content-11111111-1111-4111-8111-111111111111');
  assert.deepEqual(generated.policy.evidence.automaticDisclosure, {
    mode: 'customer_authorized_content',
    consentReceiptId: 'consent_11111111-1111-4111-8111-111111111111',
    allowedContentClasses: ['native_provider_payload'],
  });
  assert.equal(generated.policy.evidence.maximumCapsuleBytes, 500_000);
  assert.equal(generated.policy.tasks.defaultNetwork, 'deny');
  assert.throws(() => applyServerEvidencePolicy(generated.policy, { ...signed.envelope, signature: 'tampered' }, signed.publicKeyEd25519, 'org_northstar', 'workspace-northstar'), /signature is invalid/);
});

test('server evidence updates preserve existing workspace command and write authority', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dharma-existing-policy-'));
  const secureStore = memorySecureStore();
  const previousHome = process.env.DHARMA_HOME;
  process.env.DHARMA_HOME = workspace;
  await writeFile(join(workspace, 'device.json'), JSON.stringify({
    schema: 'dharma.device-config/v1', hqUrl: 'https://www.dharma-ai.io', organizationId: 'org_northstar',
    deviceId: 'device-test', relayUrl: 'wss://relay.dharma-ai.io',
  }));
  await mkdir(join(workspace, '.dharma'), { recursive: true });
  const initial = await materializeWorkspacePolicy({ workspace, organizationId: 'org_northstar', revision: 'initial' });
  initial.policy.tasks.allowedCommands['customer.check'] = { argv: ['node', '--check', 'src/index.js'], timeoutSeconds: 60 };
  initial.policy.tasks.writePaths = ['customer-src/**'];
  await writeFile(join(workspace, initial.relativePath), JSON.stringify(initial.policy));
  const signed = signedPolicyAuthorization({
    revision: 'agent-fabric-local-analysis-v2',
    evidence: { automaticDisclosure: { mode: 'local_analysis' }, maximumCapsuleBytes: 500_000, maximumDailyUploadBytes: 5_000_000 },
  });
  const updated = await materializeWorkspacePolicy({
    workspace, organizationId: 'org_northstar', revision: 'ignored', serverPolicyAuthorization: signed.envelope,
    serverPublicKeyEd25519: signed.publicKeyEd25519, workspaceId: 'workspace-northstar', secureStore,
  });
  if (previousHome === undefined) delete process.env.DHARMA_HOME; else process.env.DHARMA_HOME = previousHome;
  assert.deepEqual(updated.policy.tasks.allowedCommands['customer.check']?.argv, ['node', '--check', 'src/index.js']);
  assert.deepEqual(updated.policy.tasks.writePaths, ['customer-src/**']);
});

test('daily content disclosure ledger is durable, bounded, and idempotent by capsule hash', async () => {
  const previous = process.env.DHARMA_HOME;
  const home = await mkdtemp(join(tmpdir(), 'dharma-content-ledger-'));
  process.env.DHARMA_HOME = home;
  try {
    const secureStore = memorySecureStore();
    await writeFile(join(home, 'device.json'), JSON.stringify({ schema: 'dharma.device-config/v1',
      hqUrl: 'https://www.dharma-ai.io', organizationId: 'org_northstar', deviceId: 'device-ledger', relayUrl: 'wss://relay.dharma-ai.io' }));
    const signed = signedPolicyAuthorization({
      revision: 'content-v1',
      evidence: {
        automaticDisclosure: { mode: 'customer_authorized_content', consentReceiptId: 'consent-ledger', allowedContentClasses: ['native_provider_payload'] },
        maximumCapsuleBytes: 1_000, maximumDailyUploadBytes: 700, maximumExpansionBytes: 100,
      },
    });
    const generated = await materializeWorkspacePolicy({
      workspace: home, organizationId: 'org_northstar', revision: 'content', workspaceId: 'workspace-northstar',
      serverPolicyAuthorization: signed.envelope, serverPublicKeyEd25519: signed.publicKeyEd25519,
      secureStore,
    });
    const policy = generated.policy;
    const signCapsule = (unsigned: Record<string, unknown>) => ({
      ...unsigned,
      capsuleHash: `sha256:${createHash('sha256').update(canonicalize(unsigned)).digest('hex')}`,
    });
    const first = signCapsule({ automaticDisclosureMode: 'customer_authorized_content', text: 'x'.repeat(300) });
    const second = signCapsule({ automaticDisclosureMode: 'customer_authorized_content', text: 'y'.repeat(300) });
    await reserveDailyContentUpload(first, policy, secureStore);
    await reserveDailyContentUpload(first, policy, secureStore);
    await assert.rejects(() => reserveDailyContentUpload(second, policy, secureStore), /daily content upload limit/i);
    // Setup treats this device's own count of the daily limit like the server's answer.
    const local = await synchronizeBootstrapEvidence(async () => {
      await reserveDailyContentUpload(second, policy, secureStore);
      return { captured: 1, synced: 1 };
    });
    assert.equal(local.state, 'deferred_daily_limit');
    assert.equal(local.errorCode, 'content_daily_limit_exceeded');
    await releaseDailyContentUpload(first, policy, secureStore);
    await reserveDailyContentUpload(second, policy, secureStore);
  } finally {
    if (previous === undefined) delete process.env.DHARMA_HOME; else process.env.DHARMA_HOME = previous;
  }
});

test('content authorization upgrades an empty legacy ledger and resets a stale daily ledger', async () => {
  const previous = process.env.DHARMA_HOME;
  const home = await mkdtemp(join(tmpdir(), 'dharma-content-ledger-upgrade-'));
  process.env.DHARMA_HOME = home;
  try {
    const secureStore = memorySecureStore();
    await mkdir(join(home, 'relay'), { recursive: true });
    await writeFile(join(home, 'device.json'), JSON.stringify({ schema: 'dharma.device-config/v1',
      hqUrl: 'https://www.dharma-ai.io', organizationId: 'org_northstar', deviceId: 'device-upgrade', relayUrl: 'wss://relay.dharma-ai.io' }));
    const signed = signedPolicyAuthorization({
      revision: 'content-upgrade-v1',
      evidence: {
        automaticDisclosure: { mode: 'customer_authorized_content', consentReceiptId: 'consent-upgrade', allowedContentClasses: ['native_provider_payload'] },
        maximumCapsuleBytes: 1_000, maximumDailyUploadBytes: 10_000, maximumExpansionBytes: 100,
      },
    });
    const input = {
      workspace: home, organizationId: 'org_northstar', revision: 'content-upgrade', workspaceId: 'workspace-northstar',
      serverPolicyAuthorization: signed.envelope, serverPublicKeyEd25519: signed.publicKeyEd25519,
      secureStore,
    };
    const today = new Date().toISOString().slice(0, 10);
    await writeFile(join(home, 'relay', 'evidence-upload-ledger.json'), JSON.stringify({ day: today, totalBytes: 0, capsuleHashes: [] }));
    await materializeWorkspacePolicy(input);
    let ledger = JSON.parse(await readFile(join(home, 'relay', 'evidence-upload-ledger.json'), 'utf8'));
    assert.deepEqual(ledger, { schema: 'dharma.evidence-upload-ledger/v2', day: today, totalBytes: 0, capsuleHashes: [], capsuleBytes: {} });

    await writeFile(join(home, 'relay', 'evidence-upload-ledger.json'), JSON.stringify({ day: '2020-01-01', totalBytes: 100, capsuleHashes: ['legacy-entry'] }));
    await materializeWorkspacePolicy(input);
    ledger = JSON.parse(await readFile(join(home, 'relay', 'evidence-upload-ledger.json'), 'utf8'));
    assert.deepEqual(ledger, { schema: 'dharma.evidence-upload-ledger/v2', day: today, totalBytes: 0, capsuleHashes: [], capsuleBytes: {} });
  } finally {
    if (previous === undefined) delete process.env.DHARMA_HOME; else process.env.DHARMA_HOME = previous;
  }
});

test('content authorization rejects a non-empty legacy ledger for the current day', async () => {
  const previous = process.env.DHARMA_HOME;
  const home = await mkdtemp(join(tmpdir(), 'dharma-content-ledger-reject-'));
  process.env.DHARMA_HOME = home;
  try {
    const secureStore = memorySecureStore();
    await mkdir(join(home, 'relay'), { recursive: true });
    await writeFile(join(home, 'device.json'), JSON.stringify({ schema: 'dharma.device-config/v1',
      hqUrl: 'https://www.dharma-ai.io', organizationId: 'org_northstar', deviceId: 'device-reject', relayUrl: 'wss://relay.dharma-ai.io' }));
    await writeFile(join(home, 'relay', 'evidence-upload-ledger.json'), JSON.stringify({
      day: new Date().toISOString().slice(0, 10), totalBytes: 100, capsuleHashes: ['legacy-entry'],
    }));
    const signed = signedPolicyAuthorization({
      revision: 'content-reject-v1',
      evidence: {
        automaticDisclosure: { mode: 'customer_authorized_content', consentReceiptId: 'consent-reject', allowedContentClasses: ['native_provider_payload'] },
        maximumCapsuleBytes: 1_000, maximumDailyUploadBytes: 10_000, maximumExpansionBytes: 100,
      },
    });
    await assert.rejects(() => materializeWorkspacePolicy({
      workspace: home, organizationId: 'org_northstar', revision: 'content-reject', workspaceId: 'workspace-northstar',
      serverPolicyAuthorization: signed.envelope, serverPublicKeyEd25519: signed.publicKeyEd25519,
      secureStore,
    }), /Evidence upload ledger is invalid/);
  } finally {
    if (previous === undefined) delete process.env.DHARMA_HOME; else process.env.DHARMA_HOME = previous;
  }
});

test('deleting the advisory local quota ledger does not bypass the authoritative server quota', async () => {
  const previous = process.env.DHARMA_HOME;
  const home = await mkdtemp(join(tmpdir(), 'dharma-content-ledger-delete-'));
  process.env.DHARMA_HOME = home;
  try {
    const secureStore = memorySecureStore();
    await writeFile(join(home, 'device.json'), JSON.stringify({ schema: 'dharma.device-config/v1',
      hqUrl: 'https://www.dharma-ai.io', organizationId: 'org_northstar', deviceId: 'device-delete', relayUrl: 'wss://relay.dharma-ai.io' }));
    const signed = signedPolicyAuthorization({
      revision: 'content-delete-v1',
      evidence: {
        automaticDisclosure: { mode: 'customer_authorized_content', consentReceiptId: 'consent-ledger-delete', allowedContentClasses: ['native_provider_payload'] },
        maximumCapsuleBytes: 1_000, maximumDailyUploadBytes: 700, maximumExpansionBytes: 100,
      },
    });
    const input = {
      workspace: home, organizationId: 'org_northstar', revision: 'content-delete', workspaceId: 'workspace-northstar',
      serverPolicyAuthorization: signed.envelope, serverPublicKeyEd25519: signed.publicKeyEd25519,
      secureStore,
    };
    await materializeWorkspacePolicy(input);
    await unlink(join(home, 'relay', 'evidence-upload-ledger.json'));
    await materializeWorkspacePolicy(input);
    assert.equal(JSON.parse(await readFile(join(home, 'relay', 'evidence-upload-ledger.json'), 'utf8')).totalBytes, 0);
  } finally {
    if (previous === undefined) delete process.env.DHARMA_HOME; else process.env.DHARMA_HOME = previous;
  }
});

test('queued content must match the current signed consent and policy revision', async () => {
  const base = await materializeWorkspacePolicy({ workspace: await mkdtemp(join(tmpdir(), 'dharma-current-grant-')), organizationId: 'org_northstar', revision: 'local' });
  const signed = signedPolicyAuthorization({
    revision: 'content-v2',
    evidence: {
      automaticDisclosure: { mode: 'customer_authorized_content', consentReceiptId: 'consent-current', allowedContentClasses: ['native_provider_payload'] },
      maximumCapsuleBytes: 1_000, maximumDailyUploadBytes: 1_000, maximumExpansionBytes: 100,
    },
  });
  const policy = applyServerEvidencePolicy(base.policy, signed.envelope, signed.publicKeyEd25519, 'org_northstar', 'workspace-northstar');
  const current = { organizationId: 'org_northstar', workspaceId: 'workspace-northstar', automaticDisclosureMode: 'customer_authorized_content', events: [], redactionReceipt: { disclosureMode: 'customer_authorized_content', policyRevision: 'content-v2', consentReceiptId: 'consent-current' } };
  assert.doesNotThrow(() => assertCapsuleAuthorizedByCurrentPolicy(current, policy));
  assert.throws(() => assertCapsuleAuthorizedByCurrentPolicy({ ...current, redactionReceipt: { disclosureMode: 'customer_authorized_content', policyRevision: 'content-v1', consentReceiptId: 'consent-old' } }, policy), /no longer authorized/);
  assert.throws(() => assertCapsuleAuthorizedByCurrentPolicy(current, { ...policy, evidence: { ...policy.evidence, automaticDisclosure: { mode: 'local_analysis' } } }), /invalid|no longer authorized/);
});

test('queued capsules from a replaced device are retained locally but never sent under the current device signature', async () => {
  const base = await materializeWorkspacePolicy({
    workspace: await mkdtemp(join(tmpdir(), 'dharma-rebound-capsules-')),
    organizationId: 'org_northstar', revision: 'local',
  });
  const workspaceId = 'workspace-northstar';
  const currentDeviceId = '22222222-2222-4222-8222-222222222222';
  const session = {
    provider: 'codex' as const, sessionId: 'same-workspace-history', sourcePath: '/private/codex.jsonl',
    workspace: '/repo', coverage: 'observed' as const,
    startedAt: '2026-09-23T00:00:00.000Z', endedAt: '2026-09-23T00:00:01.000Z',
    records: [{ native: { type: 'message' }, sourcePath: '/private/codex.jsonl', line: 1,
      workspace: '/repo', timestamp: '2026-09-23T00:00:00.000Z', kind: 'metadata' as const }],
  };
  const capsuleFor = (deviceId: string) => buildTrajectoryCapsule({
    organizationId: 'org_northstar', deviceId, workspaceId, session, policy: base.policy,
    rawContentId: `sha256:${'a'.repeat(64)}`, rawBytes: 32,
  });
  const old = capsuleFor('11111111-1111-4111-8111-111111111111');
  const current = capsuleFor(currentDeviceId);
  const pending = [old, current];
  const discarded: Array<{ trajectoryId: string; reason: string }> = [];
  const sent: string[] = [];
  const vault = {
    listPendingCapsuleSyncs: async () => pending.map(capsule => ({ trajectoryId: capsule.trajectoryId,
      revision: capsule.revision, capsule })),
    markCapsuleSynced: (trajectoryId: string) => { pending.splice(pending.findIndex(c => c.trajectoryId === trajectoryId), 1); },
    discardPendingCapsuleSync: (trajectoryId: string, _revision: number, reason: string) => {
      discarded.push({ trajectoryId, reason });
      pending.splice(pending.findIndex(c => c.trajectoryId === trajectoryId), 1);
    },
  };
  const fabric = { config: { organizationId: 'org_northstar', deviceId: currentDeviceId },
    syncTrajectory: async (capsule: { deviceId: string; trajectoryId: string }) => {
      if (capsule.deviceId !== currentDeviceId) throw new Error('trajectory_tenant_mismatch');
      sent.push(capsule.trajectoryId);
    } };
  const count = await syncPendingRetentionCapsules(vault as never, fabric as never, base.policy, workspaceId);
  assert.equal(count, 1);
  assert.deepEqual(discarded, [{ trajectoryId: old.trajectoryId, reason: 'device_binding_changed' }]);
  assert.deepEqual(sent, [current.trajectoryId]);
  assert.equal(old.deviceId, '11111111-1111-4111-8111-111111111111');
});

test('queued session segments stay queued unless the caller holds the segment upload answer from its own refresh', async () => {
  const base = await materializeWorkspacePolicy({
    workspace: await mkdtemp(join(tmpdir(), 'dharma-queued-segments-')),
    organizationId: 'org_northstar', revision: 'local',
  });
  const workspaceId = 'workspace-northstar';
  const deviceId = '22222222-2222-4222-8222-222222222222';
  const session = {
    provider: 'codex' as const, sessionId: 'long-session', sourcePath: '/private/codex.jsonl',
    workspace: '/repo', coverage: 'observed' as const,
    startedAt: '2026-09-23T00:00:00.000Z', endedAt: '2026-09-23T00:00:01.000Z',
    records: [{ native: { type: 'message' }, sourcePath: '/private/codex.jsonl', line: 1,
      workspace: '/repo', timestamp: '2026-09-23T00:00:00.000Z', kind: 'metadata' as const }],
  };
  const build = (segment?: { index: number }) => buildTrajectoryCapsule({
    organizationId: 'org_northstar', deviceId, workspaceId, session, policy: base.policy,
    rawContentId: `sha256:${'a'.repeat(64)}`, rawBytes: 32, ...(segment ? { segment } : {}),
  });
  const whole = build();
  const segment = build({ index: 0 });
  assert.match(String(segment.sessionId), /:segment:000000$/);
  // A segment's session id is the session pseudonym plus its index; under local
  // analysis it must not be retired from the queue as an unauthorized capsule.
  assert.doesNotThrow(() => assertCapsuleAuthorizedByCurrentPolicy(segment as never, base.policy));
  assert.throws(() => assertCapsuleAuthorizedByCurrentPolicy({ ...segment, sessionId: `${segment.sessionId}/x` } as never,
    base.policy), /unauthorized identity or policy metadata/);
  const pending = [segment, whole];
  const sent: string[] = [];
  const vault = {
    listPendingCapsuleSyncs: async () => pending.map(capsule => ({ trajectoryId: capsule.trajectoryId,
      revision: capsule.revision, capsule })),
    markCapsuleSynced: (trajectoryId: string) => { pending.splice(pending.findIndex(c => c.trajectoryId === trajectoryId), 1); },
    discardPendingCapsuleSync: (trajectoryId: string) => {
      pending.splice(pending.findIndex(c => c.trajectoryId === trajectoryId), 1);
    },
  };
  const fabric = { config: { organizationId: 'org_northstar', deviceId },
    syncTrajectory: async (capsule: { trajectoryId: string }) => { sent.push(capsule.trajectoryId); } };
  // The ordinary queue drain (evidence sync, relay pass, evidence request) has no segment answer.
  assert.equal(await syncPendingRetentionCapsules(vault as never, fabric as never, base.policy, workspaceId), 1);
  assert.deepEqual(sent, [whole.trajectoryId]);
  assert.deepEqual(pending.map(c => c.trajectoryId), [segment.trajectoryId], 'the segment is kept, not discarded');
  // Segment capture passes HQ's 'available' answer from its own refresh.
  const drain = syncPendingRetentionCapsules as unknown as (...args: unknown[]) => Promise<number>;
  assert.equal(await drain(vault, fabric, base.policy, workspaceId, { sessionSegmentUpload: 'available' }), 1);
  assert.deepEqual(sent, [whole.trajectoryId, segment.trajectoryId]);
  assert.equal(pending.length, 0);
});

test('definitive secret rejection retires only its upload queue row and leaves later work eligible', async () => {
  const base = await materializeWorkspacePolicy({
    workspace: await mkdtemp(join(tmpdir(), 'dharma-secret-rejection-')),
    organizationId: 'org_northstar', revision: 'local',
  });
  const deviceId = '22222222-2222-4222-8222-222222222222';
  const session = (sessionId: string) => ({
    provider: 'codex' as const, sessionId, sourcePath: '/private/codex.jsonl',
    workspace: '/repo', coverage: 'observed' as const,
    startedAt: '2026-09-23T00:00:00.000Z', endedAt: '2026-09-23T00:00:01.000Z',
    records: [{ native: { type: 'message' }, sourcePath: '/private/codex.jsonl', line: 1,
      workspace: '/repo', timestamp: '2026-09-23T00:00:00.000Z', kind: 'metadata' as const }],
  });
  const capsules = ['denied', 'allowed'].map(sessionId => buildTrajectoryCapsule({
    organizationId: 'org_northstar', deviceId, workspaceId: 'workspace-northstar',
    session: session(sessionId), policy: base.policy,
    rawContentId: `sha256:${'a'.repeat(64)}`, rawBytes: 32,
  }));
  const pending = [...capsules];
  const discarded: string[] = [];
  const synced: string[] = [];
  const vault = {
    listPendingCapsuleSyncs: async () => pending.map(capsule => ({ trajectoryId: capsule.trajectoryId,
      revision: capsule.revision, capsule })),
    markCapsuleSynced: (trajectoryId: string) => {
      synced.push(trajectoryId); pending.splice(pending.findIndex(c => c.trajectoryId === trajectoryId), 1);
    },
    discardPendingCapsuleSync: (trajectoryId: string, _revision: number, reason: string) => {
      discarded.push(reason); pending.splice(pending.findIndex(c => c.trajectoryId === trajectoryId), 1);
    },
  };
  const fabric = {
    config: { organizationId: 'org_northstar', deviceId },
    syncTrajectory: async (capsule: { trajectoryId: string }) => {
      if (capsule.trajectoryId === capsules[0]!.trajectoryId) {
        throw new AgentFabricRequestError({ error: { code: 'policy_boundary',
          message: 'secret_disclosure_forbidden' } }, 403, true);
      }
    },
  };
  assert.equal(await syncPendingRetentionCapsules(vault as never, fabric as never,
    base.policy, 'workspace-northstar'), 1);
  assert.deepEqual(discarded, ['secret_disclosure_forbidden']);
  assert.deepEqual(synced, [capsules[1]!.trajectoryId]);
  assert.equal(pending.length, 0);

  pending.push(capsules[0]!);
  fabric.syncTrajectory = async () => {
    throw new AgentFabricRequestError({ error: { code: 'policy_boundary',
      message: 'secret_disclosure_forbidden' } }, 503, false);
  };
  await assert.rejects(() => syncPendingRetentionCapsules(vault as never, fabric as never,
    base.policy, 'workspace-northstar'), /secret_disclosure_forbidden/);
  assert.equal(pending.length, 1);
  assert.deepEqual(discarded, ['secret_disclosure_forbidden']);
});

test('HQ answering 400 with the bare secret_disclosure_forbidden code retires the queued segment so capture proceeds', async () => {
  const base = await materializeWorkspacePolicy({
    workspace: await mkdtemp(join(tmpdir(), 'dharma-secret-code-')),
    organizationId: 'org_northstar', revision: 'local',
  });
  const workspaceId = 'workspace-northstar';
  const deviceId = '22222222-2222-4222-8222-222222222222';
  const segmentOf = (sessionId: string) => buildTrajectoryCapsule({
    organizationId: 'org_northstar', deviceId, workspaceId, policy: base.policy,
    session: {
      provider: 'claude' as const, sessionId, sourcePath: '/private/claude.jsonl',
      workspace: '/repo', coverage: 'observed' as const,
      startedAt: '2026-12-06T00:00:00.000Z', endedAt: '2026-12-06T00:00:01.000Z',
      records: [{ native: { type: 'message' }, sourcePath: '/private/claude.jsonl', line: 1,
        workspace: '/repo', timestamp: '2026-12-06T00:00:00.000Z', kind: 'metadata' as const }],
    },
    rawContentId: `sha256:${'a'.repeat(64)}`, rawBytes: 32, segment: { index: 0 },
  });
  const denied = segmentOf('denied-session');
  const later = segmentOf('later-session');
  const pending = [denied, later];
  const discarded: Array<{ trajectoryId: string; reason: string }> = [];
  const synced: string[] = [];
  const vault = {
    listPendingCapsuleSyncs: async () => pending.map(capsule => ({ trajectoryId: capsule.trajectoryId,
      revision: capsule.revision, capsule })),
    markCapsuleSynced: (trajectoryId: string) => {
      synced.push(trajectoryId); pending.splice(pending.findIndex(c => c.trajectoryId === trajectoryId), 1);
    },
    discardPendingCapsuleSync: (trajectoryId: string, _revision: number, reason: string) => {
      discarded.push({ trajectoryId, reason });
      pending.splice(pending.findIndex(c => c.trajectoryId === trajectoryId), 1);
    },
  };
  // The relay client marks a 4xx other than 408 and 429 definitive; 408, 429 and 5xx are retryable.
  const answer = (status: number, body: unknown) =>
    new AgentFabricRequestError(body, status, status >= 400 && status < 500 && status !== 408 && status !== 429);
  // The current HQ answer: the code alone, and a message that names the field it found.
  const bare = { error: { code: 'secret_disclosure_forbidden',
    message: 'events[0].payload.apiKey is a prohibited secret field.' } };
  let rejection = () => answer(400, bare);
  const fabric = {
    config: { organizationId: 'org_northstar', deviceId },
    syncTrajectory: async (capsule: { trajectoryId: string }) => {
      if (capsule.trajectoryId === denied.trajectoryId) throw rejection();
    },
  };
  // The capture tick drains with HQ's segment upload answer before it captures anything.
  const drain = () => (syncPendingRetentionCapsules as unknown as (...args: unknown[]) => Promise<number>)(
    vault, fabric, base.policy, workspaceId, { sessionSegmentUpload: 'available' });

  assert.equal(await drain(), 1, 'the rejected segment does not stop the drain');
  assert.deepEqual(discarded, [{ trajectoryId: denied.trajectoryId, reason: 'secret_disclosure_forbidden' }]);
  assert.deepEqual(synced, [later.trajectoryId]);
  assert.equal(pending.length, 0, 'the next tick starts with an empty queue');

  // The older answer, with the code after policy_boundary, is still a definitive rejection.
  pending.push(denied);
  rejection = () => answer(400, { error: { code: 'policy_boundary', message: 'secret_disclosure_forbidden' } });
  assert.equal(await drain(), 0);
  assert.equal(discarded.length, 2);
  assert.equal(discarded[1]!.reason, 'secret_disclosure_forbidden');
  assert.equal(pending.length, 0);

  // A timeout, throttling or server failure is retried later: the segment stays queued.
  for (const status of [408, 429, 500, 503]) {
    pending.push(denied);
    rejection = () => answer(status, bare);
    await assert.rejects(drain, (error: unknown) => error instanceof AgentFabricRequestError && error.status === status,
      `HTTP ${status} is not a definitive rejection`);
    assert.deepEqual(pending.map(c => c.trajectoryId), [denied.trajectoryId], `HTTP ${status} keeps the segment queued`);
    assert.equal(discarded.length, 2, `HTTP ${status} retires nothing`);
    pending.splice(0);
  }

  // Bootstrap evidence reports the same code for the bare answer.
  const bootstrap = await synchronizeBootstrapEvidence(async () => { throw answer(400, bare); });
  assert.equal(bootstrap.errorCode, 'secret_disclosure_forbidden');
  assert.ok(!JSON.stringify(bootstrap).includes('apiKey'), 'the server message is not reported');
});

test('a definitive capsule contract rejection retires that revision after checking the accepted head', async () => {
  const base = await materializeWorkspacePolicy({
    workspace: await mkdtemp(join(tmpdir(), 'dharma-contract-rejection-')),
    organizationId: 'org_northstar', revision: 'local',
  });
  const deviceId = '22222222-2222-4222-8222-222222222222';
  const session = (sessionId: string) => ({
    provider: 'codex' as const, sessionId, sourcePath: '/private/codex.jsonl',
    workspace: '/repo', coverage: 'observed' as const,
    startedAt: '2026-11-30T00:00:00.000Z', endedAt: '2026-11-30T00:00:01.000Z',
    records: [{ native: { type: 'message' }, sourcePath: '/private/codex.jsonl', line: 1,
      workspace: '/repo', timestamp: '2026-11-30T00:00:00.000Z', kind: 'metadata' as const }],
  });
  const previousRevisionHash = `sha256:${'c'.repeat(64)}`;
  const rejected = buildTrajectoryCapsule({
    organizationId: 'org_northstar', deviceId, workspaceId: 'workspace-northstar',
    session: session('long-running'), policy: base.policy,
    rawContentId: `sha256:${'a'.repeat(64)}`, rawBytes: 32, revision: 2, previousRevisionHash,
  });
  const later = buildTrajectoryCapsule({
    organizationId: 'org_northstar', deviceId, workspaceId: 'workspace-northstar',
    session: session('later-work'), policy: base.policy,
    rawContentId: `sha256:${'b'.repeat(64)}`, rawBytes: 32,
  });
  const pending = [rejected, later];
  const discarded: Array<{ trajectoryId: string; revision: number; reason: string }> = [];
  const synced: string[] = [];
  const heads: string[] = [];
  let head: { revision: number; capsuleHash: string } | null = { revision: 1, capsuleHash: previousRevisionHash };
  const contractRejection = () => new AgentFabricRequestError({ error: { code: 'invalid_trajectory_capsule',
    message: 'redactionReceipt.redactedValues is invalid.' } }, 400, true);
  let rejection: () => Error = contractRejection;
  const vault = {
    listPendingCapsuleSyncs: async () => pending.map(capsule => ({ trajectoryId: capsule.trajectoryId,
      revision: capsule.revision, capsule })),
    markCapsuleSynced: (trajectoryId: string) => {
      synced.push(trajectoryId); pending.splice(pending.findIndex(c => c.trajectoryId === trajectoryId), 1);
    },
    discardPendingCapsuleSync: (trajectoryId: string, revision: number, reason: string) => {
      discarded.push({ trajectoryId, revision, reason });
      pending.splice(pending.findIndex(c => c.trajectoryId === trajectoryId), 1);
    },
  };
  const fabric = {
    config: { organizationId: 'org_northstar', deviceId },
    getTrajectoryHead: async ({ trajectoryId }: { trajectoryId: string }) => {
      heads.push(trajectoryId);
      return { trajectoryId, head };
    },
    syncTrajectory: async (capsule: { trajectoryId: string }) => {
      if (capsule.trajectoryId === rejected.trajectoryId) throw rejection();
    },
  };
  const drain = async () => {
    const stderr: string[] = [];
    const write = process.stderr.write;
    process.stderr.write = ((chunk: string) => { stderr.push(String(chunk)); return true; }) as typeof process.stderr.write;
    try {
      return { count: await syncPendingRetentionCapsules(vault as never, fabric as never, base.policy, 'workspace-northstar'),
        stderr: stderr.join('') };
    } finally {
      process.stderr.write = write;
    }
  };

  // The queue is not blocked: the rejected revision is retired with its reason and the later capsule syncs.
  const first = await drain();
  assert.equal(first.count, 1);
  assert.deepEqual(discarded, [{ trajectoryId: rejected.trajectoryId, revision: 2,
    reason: 'server_contract_rejected:invalid_trajectory_capsule' }]);
  assert.deepEqual(synced, [later.trajectoryId]);
  assert.deepEqual(heads, [rejected.trajectoryId]);
  assert.match(first.stderr, /rejected by HQ \(invalid_trajectory_capsule\) was retired from the upload queue/);
  assert.ok(!first.stderr.includes('redactedValues'), 'the server message is free text and is not echoed');

  // A head that already holds this exact revision means it was accepted: it is marked synced, not retired.
  pending.push(rejected);
  head = { revision: 2, capsuleHash: rejected.capsuleHash };
  assert.equal((await drain()).count, 1);
  assert.deepEqual(synced, [later.trajectoryId, rejected.trajectoryId]);
  assert.equal(discarded.length, 1);

  // A head that conflicts with the queued revision keeps the capsule and fails loudly.
  pending.push(rejected);
  head = { revision: 3, capsuleHash: `sha256:${'d'.repeat(64)}` };
  await assert.rejects(drain, /conflicts with the accepted server head/);
  assert.equal(pending.length, 1);

  // A retryable failure, or any other definitive code, keeps the capsule queued.
  head = { revision: 1, capsuleHash: previousRevisionHash };
  rejection = () => new AgentFabricRequestError({ error: { code: 'invalid_trajectory_capsule',
    message: 'temporarily unavailable' } }, 503, false);
  await assert.rejects(drain, /invalid_trajectory_capsule/);
  rejection = () => new AgentFabricRequestError({ error: { code: 'trajectory_revision_conflict',
    message: 'conflict' } }, 409, true);
  await assert.rejects(drain, /trajectory_revision_conflict/);
  assert.equal(pending.length, 1);
  assert.equal(discarded.length, 1);

  // The automatic content rule is a contract rejection too.
  rejection = () => new AgentFabricRequestError({ error: { code: 'automatic_capsule_content_forbidden',
    message: 'content is not allowed' } }, 400, true);
  assert.equal((await drain()).count, 0);
  assert.deepEqual(discarded.at(-1), { trajectoryId: rejected.trajectoryId, revision: 2,
    reason: 'server_contract_rejected:automatic_capsule_content_forbidden' });
  assert.equal(pending.length, 0);

  // A task session that waited in the queue is refused once its skill was replaced. The later capsule still syncs.
  pending.push(rejected, later);
  rejection = () => new AgentFabricRequestError({ error: { code: 'skill_attribution_invalid',
    message: 'the installation changed' } }, 409, true);
  assert.equal((await drain()).count, 1);
  assert.deepEqual(discarded.at(-1), { trajectoryId: rejected.trajectoryId, revision: 2,
    reason: 'server_contract_rejected:skill_attribution_invalid' });
  assert.deepEqual(synced, [later.trajectoryId, rejected.trajectoryId, later.trajectoryId]);
  assert.equal(pending.length, 0);
});

test('oversized queued current-device revision is retired only after checking the accepted head', async () => {
  const base = await materializeWorkspacePolicy({
    workspace: await mkdtemp(join(tmpdir(), 'dharma-oversized-capsule-')),
    organizationId: 'org_northstar', revision: 'local',
  });
  const session = {
    provider: 'codex' as const, sessionId: 'oversized-pending', sourcePath: '/private/codex.jsonl',
    workspace: '/repo', coverage: 'observed' as const,
    startedAt: '2026-09-24T00:00:00.000Z', endedAt: '2026-09-24T00:00:01.000Z',
    records: [{ native: { type: 'message' }, sourcePath: '/private/codex.jsonl', line: 1,
      workspace: '/repo', timestamp: '2026-09-24T00:00:00.000Z', kind: 'metadata' as const }],
  };
  const previousRevisionHash = `sha256:${'a'.repeat(64)}`;
  const capsule = buildTrajectoryCapsule({
    organizationId: 'org_northstar', deviceId: '22222222-2222-4222-8222-222222222222',
    workspaceId: 'workspace-northstar', session, policy: base.policy,
    rawContentId: `sha256:${'b'.repeat(64)}`, rawBytes: 32,
    revision: 4, previousRevisionHash,
  });
  const capsuleBytes = Buffer.byteLength(canonicalize(capsule));
  const policyWithSmallerCap = {
    ...base.policy,
    evidence: { ...base.policy.evidence, maximumCapsuleBytes: capsuleBytes - 1 },
  };
  const pending = [{ trajectoryId: capsule.trajectoryId, revision: 4, capsule }];
  const discarded: string[] = [];
  let synced = 0;
  let head: { revision: number; capsuleHash: string } | null = {
    revision: 3, capsuleHash: previousRevisionHash,
  };
  let headUnavailable = false;
  const vault = {
    listPendingCapsuleSyncs: async () => [...pending],
    markCapsuleSynced: () => { synced += 1; pending.length = 0; },
    discardPendingCapsuleSync: (_trajectoryId: string, _revision: number, reason: string) => {
      discarded.push(reason); pending.length = 0;
    },
  };
  const fabric = {
    config: { organizationId: 'org_northstar', deviceId: capsule.deviceId },
    getTrajectoryHead: async () => {
      if (headUnavailable) throw new Error('provider unavailable');
      return { trajectoryId: capsule.trajectoryId, head };
    },
    syncTrajectory: async () => { throw new Error('oversized capsule must not be uploaded'); },
  };

  assert.equal(await syncPendingRetentionCapsules(vault as never, fabric as never,
    policyWithSmallerCap, 'workspace-northstar'), 0);
  assert.deepEqual(discarded, ['capsule_size_limit_superseded']);
  assert.equal(synced, 0);
  assert.equal(capsule.capsuleHash, buildTrajectoryCapsule({
    organizationId: 'org_northstar', deviceId: capsule.deviceId, workspaceId: 'workspace-northstar',
    session, policy: base.policy, rawContentId: `sha256:${'b'.repeat(64)}`, rawBytes: 32,
    revision: 4, previousRevisionHash,
  }).capsuleHash);

  pending.push({ trajectoryId: capsule.trajectoryId, revision: 4, capsule });
  head = { revision: 4, capsuleHash: capsule.capsuleHash };
  assert.equal(await syncPendingRetentionCapsules(vault as never, fabric as never,
    policyWithSmallerCap, 'workspace-northstar'), 1);
  assert.equal(synced, 1);
  assert.deepEqual(discarded, ['capsule_size_limit_superseded']);

  pending.push({ trajectoryId: capsule.trajectoryId, revision: 4, capsule });
  headUnavailable = true;
  await assert.rejects(() => syncPendingRetentionCapsules(vault as never, fabric as never,
    policyWithSmallerCap, 'workspace-northstar'), /provider unavailable/);
  assert.equal(pending.length, 1);
  headUnavailable = false;
  head = { revision: 2, capsuleHash: previousRevisionHash };
  await assert.rejects(() => syncPendingRetentionCapsules(vault as never, fabric as never,
    policyWithSmallerCap, 'workspace-northstar'), /conflicts with the accepted server head/);
  assert.equal(pending.length, 1);
});

test('queued capsule whose time range ends before it starts is retired and does not block the queue', async () => {
  const base = await materializeWorkspacePolicy({
    workspace: await mkdtemp(join(tmpdir(), 'dharma-inverted-capsule-')),
    organizationId: 'org_northstar', revision: 'local',
  });
  const deviceId = '22222222-2222-4222-8222-222222222222';
  const session = (sessionId: string, startedAt: string, endedAt: string) => ({
    provider: 'claude' as const, sessionId, sourcePath: '/private/claude.jsonl',
    workspace: '/repo', coverage: 'observed' as const, startedAt, endedAt,
    records: [{ native: { type: 'system' }, sourcePath: '/private/claude.jsonl', line: 1,
      workspace: '/repo', timestamp: endedAt, kind: 'metadata' as const }],
  });
  // CLI 0.2.212 queued this shape: start from the file birthtime, end from an earlier record.
  const inverted = buildTrajectoryCapsule({
    organizationId: 'org_northstar', deviceId, workspaceId: 'workspace-northstar',
    session: session('login-only', '2026-10-31T03:19:40.946Z', '2026-10-31T03:19:40.909Z'),
    policy: base.policy, rawContentId: `sha256:${'a'.repeat(64)}`, rawBytes: 32,
  });
  const valid = buildTrajectoryCapsule({
    organizationId: 'org_northstar', deviceId, workspaceId: 'workspace-northstar',
    session: session('later-work', '2026-10-31T03:21:27.212Z', '2026-10-31T03:22:55.503Z'),
    policy: base.policy, rawContentId: `sha256:${'b'.repeat(64)}`, rawBytes: 32,
  });
  const pending = [inverted, valid];
  const discarded: Array<{ trajectoryId: string; reason: string }> = [];
  const sent: string[] = [];
  const headsRequested: string[] = [];
  const vault = {
    listPendingCapsuleSyncs: async () => pending.map(capsule => ({ trajectoryId: capsule.trajectoryId,
      revision: capsule.revision, capsule })),
    markCapsuleSynced: (trajectoryId: string) => { pending.splice(pending.findIndex(c => c.trajectoryId === trajectoryId), 1); },
    discardPendingCapsuleSync: (trajectoryId: string, _revision: number, reason: string) => {
      discarded.push({ trajectoryId, reason });
      pending.splice(pending.findIndex(c => c.trajectoryId === trajectoryId), 1);
    },
  };
  const fabric = {
    config: { organizationId: 'org_northstar', deviceId },
    getTrajectoryHead: async ({ trajectoryId }: { trajectoryId: string }) => {
      headsRequested.push(trajectoryId);
      return { trajectoryId, head: null };
    },
    syncTrajectory: async (capsule: { trajectoryId: string; timeRange: { start: string; end: string } }) => {
      if (Date.parse(capsule.timeRange.end) < Date.parse(capsule.timeRange.start)) {
        throw Object.assign(new Error('Trajectory end precedes its start.'), { code: 'invalid_trajectory_capsule', status: 400 });
      }
      sent.push(capsule.trajectoryId);
    },
  };

  const stderr: string[] = [];
  const write = process.stderr.write;
  process.stderr.write = ((chunk: string) => { stderr.push(String(chunk)); return true; }) as typeof process.stderr.write;
  let count: number;
  try {
    count = await syncPendingRetentionCapsules(vault as never, fabric as never, base.policy, 'workspace-northstar');
  } finally {
    process.stderr.write = write;
  }
  assert.equal(count, 1);
  assert.deepEqual(discarded, [{ trajectoryId: inverted.trajectoryId, reason: 'time_range_inverted_superseded' }]);
  assert.deepEqual(sent, [valid.trajectoryId]);
  assert.deepEqual(headsRequested, [inverted.trajectoryId]);
  assert.equal(pending.length, 0);
  assert.match(stderr.join(''), /time range ends before it starts was retired/);
});

test('a recording whose local raw evidence expired is not uploaded again and does not hold back newer recordings', async () => {
  const previousHome = process.env.DHARMA_HOME;
  const home = await mkdtemp(join(tmpdir(), 'dharma-expired-evidence-'));
  process.env.DHARMA_HOME = home;
  const deviceId = '22222222-2222-4222-8222-222222222222';
  const workspaceId = 'workspace-northstar';
  await writeFile(join(home, 'device.json'), JSON.stringify({ schema: 'dharma.device-config/v1',
    hqUrl: 'https://www.dharma-ai.io', organizationId: 'org_northstar', deviceId, relayUrl: 'wss://relay.dharma-ai.io' }));
  // Only an organization that shares session content sends these capsules and has a daily limit.
  const signed = signedPolicyAuthorization({
    revision: 'content-v1',
    evidence: {
      automaticDisclosure: { mode: 'customer_authorized_content', consentReceiptId: 'consent-expired', allowedContentClasses: ['native_provider_payload'] },
      maximumCapsuleBytes: 1_000_000, maximumDailyUploadBytes: 5_000_000,
    },
  });
  const base = await materializeWorkspacePolicy({
    workspace: home, organizationId: 'org_northstar', revision: 'content', workspaceId,
    serverPolicyAuthorization: signed.envelope, serverPublicKeyEd25519: signed.publicKeyEd25519,
    secureStore: memorySecureStore(),
  });
  const vault = await LocalVault.open({ root: join(home, 'vault'), masterKey: Buffer.alloc(32, 7) });
  const record = async (sessionId: string) => {
    const rawTurn = Buffer.from(`${sessionId}\n`);
    const rawContentId = `sha256:${createHash('sha256').update(rawTurn).digest('hex')}`;
    const capsule = buildTrajectoryCapsule({
      organizationId: 'org_northstar', deviceId, workspaceId, policy: base.policy,
      rawContentId, rawBytes: rawTurn.byteLength, rawKind: 'raw-provider-turn',
      session: {
        provider: 'claude' as const, sessionId, sourcePath: '/private/claude.jsonl',
        workspace: '/repo', coverage: 'observed' as const,
        startedAt: '2026-12-02T00:00:00.000Z', endedAt: '2026-12-02T00:00:01.000Z',
        records: [{ native: { type: 'message' }, sourcePath: '/private/claude.jsonl', line: 1,
          workspace: '/repo', timestamp: '2026-12-02T00:00:00.000Z', kind: 'metadata' as const }],
      },
    });
    await vault.commitCapture({
      raw: { plaintext: rawTurn, kind: 'raw-provider-turn', expectedContentId: rawContentId },
      capsule: { plaintext: Buffer.from(JSON.stringify(capsule)), trajectoryId: capsule.trajectoryId,
        revision: capsule.revision, capsuleHash: capsule.capsuleHash },
      session: { sessionId, provider: 'claude', workspaceId, sourceLocator: '/private/claude.jsonl',
        status: 'observed', observedAt: '2026-12-02T00:00:01.000Z' },
    });
    vault.queueCapsuleSync(capsule.trajectoryId, capsule.revision);
    return capsule;
  };
  const sent: string[] = [];
  const fabric = {
    config: { organizationId: 'org_northstar', deviceId },
    getTrajectoryHead: async () => assert.fail('an expired recording needs no answer from HQ'),
    // HQ's rule for an automatic capsule: one descriptor, and its raw evidence is still on the device.
    syncTrajectory: async (capsule: { trajectoryId: string; revision: number; localEvidenceAvailable: unknown[];
      contentIndex: Array<{ availableLocally: boolean }> }) => {
      if (capsule.contentIndex[0]?.availableLocally !== true || capsule.localEvidenceAvailable.length !== 1) {
        assert.fail('HQ refuses a capsule without local evidence');
      }
      sent.push(`${capsule.trajectoryId}:${capsule.revision}`);
    },
  };
  const drain = () => syncPendingRetentionCapsules(vault as never, fabric as never, base.policy, workspaceId);
  try {
    const old = await record('last-month');
    assert.equal(await drain(), 1);
    // A recording that never left the queue is still sent after its raw evidence expires; only the notice is not.
    const waiting = await record('waited-too-long');
    await vault.enforceRawEvidenceRetention({ retentionDays: 30, now: new Date(Date.now() + 31 * 86_400_000) });
    const fresh = await record('today');
    assert.equal((await vault.listPendingCapsuleSyncs()).length, 4, 'two recordings and two expiry notices wait');

    assert.equal(await drain(), 2);
    assert.deepEqual([...sent].sort(), [old, waiting, fresh].map(capsule => `${capsule.trajectoryId}:1`).sort());
    const ledger = JSON.parse(await readFile(join(home, 'relay', 'evidence-upload-ledger.json'), 'utf8')) as { capsuleHashes: string[] };
    assert.deepEqual([...ledger.capsuleHashes].sort(), [old, waiting, fresh].map(capsule => capsule.capsuleHash).sort(),
      'an expiry notice uses none of the daily upload limit');
    assert.deepEqual(await vault.listPendingCapsuleSyncs(), []);
    const kept = await vault.getLatestCapsule<{ revision: number; localEvidenceAvailable: unknown[] }>(old.trajectoryId);
    assert.equal(kept.revision, 2, 'this device still knows that the raw evidence is gone');
    assert.deepEqual(kept.localEvidenceAvailable, []);
  } finally {
    vault.close();
    if (previousHome === undefined) delete process.env.DHARMA_HOME; else process.env.DHARMA_HOME = previousHome;
  }
});

test('queued native recipient paths retire only an unsent revision without uploading it', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dharma-recipient-path-capsule-'));
  const signed = signedPolicyAuthorization({
    revision: 'content-v1', evidence: {
      automaticDisclosure: { mode: 'customer_authorized_content', consentReceiptId: 'consent-recipient', allowedContentClasses: ['native_provider_payload'] },
      maximumCapsuleBytes: 500_000, maximumDailyUploadBytes: 50_000_000,
    },
  });
  const base = await materializeWorkspacePolicy({
    workspace, organizationId: 'org_northstar', revision: 'portal-bootstrap',
    serverPolicyAuthorization: signed.envelope, serverPublicKeyEd25519: signed.publicKeyEd25519,
    workspaceId: 'workspace-northstar', secureStore: memorySecureStore(),
  });
  const capsule = buildTrajectoryCapsule({
    organizationId: 'org_northstar', deviceId: '22222222-2222-4222-8222-222222222222',
    workspaceId: 'workspace-northstar', policy: base.policy,
    session: {
      provider: 'codex', sessionId: 'recipient-path-pending', sourcePath: '/private/codex.jsonl',
      workspace: '/repo', coverage: 'observed', startedAt: '2026-09-24T00:00:00.000Z',
      endedAt: '2026-09-24T00:00:01.000Z',
      records: [{ native: { type: 'tool_call', payload: { recipient: 'peer' } }, sourcePath: '/private/codex.jsonl',
        line: 1, workspace: '/repo', timestamp: '2026-09-24T00:00:00.000Z', kind: 'tool_call' }],
    },
    rawContentId: `sha256:${'b'.repeat(64)}`, rawBytes: 32,
  });
  const native = capsule.events[0]!.payload.nativeProviderPayload as { payload: { recipient: string } };
  native.payload.recipient = '/home';
  capsule.capsuleHash = trajectoryCapsuleHash(capsule);
  const pending = [{ trajectoryId: capsule.trajectoryId, revision: 1, capsule }];
  const discarded: string[] = [];
  let synced = 0;
  let head: { revision: number; capsuleHash: string } | null = null;
  let unavailable = false;
  const vault = {
    listPendingCapsuleSyncs: async () => [...pending],
    markCapsuleSynced: () => { synced += 1; pending.length = 0; },
    discardPendingCapsuleSync: (_trajectoryId: string, _revision: number, reason: string) => {
      discarded.push(reason); pending.length = 0;
    },
  };
  const fabric = {
    config: { organizationId: 'org_northstar', deviceId: capsule.deviceId },
    getTrajectoryHead: async () => {
      if (unavailable) throw new Error('provider unavailable');
      return { trajectoryId: capsule.trajectoryId, head };
    },
    syncTrajectory: async () => { throw new Error('path-bearing capsule must not be uploaded'); },
  };

  assert.equal(await syncPendingRetentionCapsules(vault as never, fabric as never,
    base.policy, 'workspace-northstar'), 0);
  assert.deepEqual(discarded, ['local_path_disclosure_superseded']);
  assert.equal(synced, 0);
  assert.equal(native.payload.recipient, '/home');

  pending.push({ trajectoryId: capsule.trajectoryId, revision: 1, capsule });
  head = { revision: 1, capsuleHash: capsule.capsuleHash };
  assert.equal(await syncPendingRetentionCapsules(vault as never, fabric as never,
    base.policy, 'workspace-northstar'), 1);
  assert.equal(synced, 1);
  assert.deepEqual(discarded, ['local_path_disclosure_superseded']);

  pending.push({ trajectoryId: capsule.trajectoryId, revision: 1, capsule });
  head = { revision: 2, capsuleHash: capsule.capsuleHash };
  await assert.rejects(() => syncPendingRetentionCapsules(vault as never, fabric as never,
    base.policy, 'workspace-northstar'), /conflicts with the accepted server head/);
  assert.equal(pending.length, 1);

  head = null;
  unavailable = true;
  await assert.rejects(() => syncPendingRetentionCapsules(vault as never, fabric as never,
    base.policy, 'workspace-northstar'), /provider unavailable/);
  assert.equal(pending.length, 1);
});

test('recovered task evidence distinguishes a superseded policy from the current revision', () => {
  const capsule = { redactionReceipt: { policyRevision: 'policy-v1' } } as never;
  assert.equal(recoveredTaskPolicyWasSuperseded(capsule, { revision: 'policy-v2' }), true);
  assert.equal(recoveredTaskPolicyWasSuperseded(capsule, { revision: 'policy-v1' }), false);
});

test('reduced capsules cannot disguise provider content as local analysis', async () => {
  const base = await materializeWorkspacePolicy({ workspace: await mkdtemp(join(tmpdir(), 'dharma-reduced-boundary-')), organizationId: 'org_northstar', revision: 'local' });
  const reduced = {
    organizationId: 'org_northstar', workspaceId: 'workspace-northstar', deviceId: '22222222-2222-4222-8222-222222222222',
    provider: 'codex', sessionId: `sha256:${'a'.repeat(64)}`, taskId: null,
    evidenceMode: base.policy.evidence.defaultMode, status: 'completed',
    coverage: { state: 'observed', admittedSessions: 1, excludedSessions: 0, missingFields: [] },
    automaticDisclosureMode: 'local_analysis', repoState: {}, skillState: {}, validationResults: [], contentIndex: [],
    events: [{
      schema: 'dharma.agent-event/v1', eventId: '33333333-3333-4333-8333-333333333333',
      organizationId: 'org_northstar', deviceId: '22222222-2222-4222-8222-222222222222', workspaceId: 'workspace-northstar',
      provider: 'codex', sessionId: `sha256:${'a'.repeat(64)}`, sequence: 0, occurredAt: '2026-08-12T00:00:00.000Z', kind: 'user_message', coverage: 'observed', contentRefs: [],
      payload: { nativeKind: 'user_message', recordBytes: 10, contentOmitted: true },
      source: { nativeEventId: null, sourceKind: 'user_message', localLocatorId: null }, skillBundleId: null, providerModel: null,
    }],
    localAnalysis: {
      schema: 'dharma.local-trajectory-analysis/v1', analyzer: 'deterministic', recordCount: 1,
      recordBytes: { total: 10, maximum: 10 }, eventKinds: { user_message: 1 },
      toolDiscipline: { calls: 0, results: 0, unmatchedCalls: 0, orphanResults: 0 },
      outcomeSignals: { errorRecords: 0, incomplete: false, coverage: 'observed' }, durationMs: 1,
      semanticReviewRecommended: false, reasonCodes: [],
    },
    redactionReceipt: { disclosureMode: 'local_analysis', policyRevision: base.policy.revision, consentReceiptId: null, disclosedClasses: ['local_deterministic_analysis'], excludedClasses: ['native_provider_payload'], classes: [] },
  };
  assert.doesNotThrow(() => assertCapsuleAuthorizedByCurrentPolicy(reduced, base.policy));
  const signedTaskBundleId = '44444444-4444-4444-8444-444444444444';
  const signedTask = {
    ...reduced,
    schema: 'dharma.trajectory-capsule/v3',
    taskId: '55555555-5555-4555-8555-555555555555',
    captureProvenance: {
      sourceClass: 'signed_task_execution',
      collectedAt: '2026-08-12T00:00:01.000Z',
      taskReceiptHash: `sha256:${'b'.repeat(64)}`,
    },
    events: reduced.events.map((event) => ({ ...event, skillBundleId: signedTaskBundleId })),
  };
  assert.doesNotThrow(() => assertCapsuleAuthorizedByCurrentPolicy(signedTask, base.policy));
  const legacySignedTask = {
    ...signedTask,
    localAnalysis: {
      ...signedTask.localAnalysis,
      eventKinds: { user_message: 1, unknown: 1 },
    },
  };
  assert.doesNotThrow(() => assertCapsuleAuthorizedByCurrentPolicy(legacySignedTask, base.policy));
  assert.throws(() => assertCapsuleAuthorizedByCurrentPolicy({
    ...reduced,
    localAnalysis: { ...reduced.localAnalysis, eventKinds: { user_message: 1, unknown: 1 } },
  }, base.policy), /invalid free-form analysis/i);
  assert.throws(() => assertCapsuleAuthorizedByCurrentPolicy({
    ...signedTask,
    localAnalysis: { ...signedTask.localAnalysis, eventKinds: { user_message: 1, system: 1 } },
  }, base.policy), /invalid free-form analysis/i);
  assert.throws(() => assertCapsuleAuthorizedByCurrentPolicy({
    ...signedTask,
    captureProvenance: { ...signedTask.captureProvenance, taskReceiptHash: null },
  }, base.policy), /unauthorized identity or policy metadata/i);
  assert.throws(() => assertCapsuleAuthorizedByCurrentPolicy({
    ...reduced,
    events: reduced.events.map((event) => ({ ...event, skillBundleId: '44444444-4444-4444-8444-444444444444' })),
  }, base.policy), /unauthorized event descriptors/i);
  assert.throws(() => assertCapsuleAuthorizedByCurrentPolicy({
    ...reduced,
    events: reduced.events.map((event) => ({ ...event, skillBundleId: 'forged-bundle' })),
  }, base.policy), /unauthorized event descriptors/i);
  assert.throws(() => assertCapsuleAuthorizedByCurrentPolicy({
    ...reduced,
    events: [{
      kind: 'user_message',
      payload: { nativeKind: 'user_message', recordBytes: 10, contentOmitted: true, nativeProviderPayload: 'private prompt' },
      source: { nativeEventId: null, sourceKind: 'user_message' },
    }],
  }, base.policy), /unauthorized provider content/i);
  assert.throws(() => assertCapsuleAuthorizedByCurrentPolicy({
    ...reduced,
    events: [{
      kind: 'user_message', payload: { nativeKind: 'private prompt', recordBytes: 10, contentOmitted: true },
      source: { nativeEventId: null, sourceKind: 'user_message' },
    }],
  }, base.policy), /unauthorized provider content/i);
  assert.throws(() => assertCapsuleAuthorizedByCurrentPolicy({
    ...reduced,
    contentIndex: [{ contentId: `sha256:${'a'.repeat(64)}`, kind: 'private prompt', bytes: 10, uploaded: false,
      availableLocally: true, mimeType: 'application/x-ndjson', normalizedPath: null }],
  }, base.policy), /unauthorized content descriptor/i);
  assert.throws(() => assertCapsuleAuthorizedByCurrentPolicy({
    ...reduced, repoState: { source: 'private code' },
  }, base.policy), /unauthorized auxiliary content/i);
  assert.throws(() => assertCapsuleAuthorizedByCurrentPolicy({
    ...reduced, localAnalysis: { ...reduced.localAnalysis, reasonCodes: ['secret=customer-token'] },
  }, base.policy), /invalid free-form analysis/i);
  assert.throws(() => assertCapsuleAuthorizedByCurrentPolicy({
    ...reduced,
    events: [{ ...reduced.events[0], providerModel: 'customer-secret-in-metadata' }],
  }, base.policy), /unauthorized event descriptors/i);
  assert.throws(() => assertCapsuleAuthorizedByCurrentPolicy({
    ...reduced,
    events: [{ ...reduced.events[0]!, source: { ...reduced.events[0]!.source, localLocatorId: 'customer-secret-in-metadata' } }],
  }, base.policy), /unauthorized event descriptors/i);
  assert.throws(() => assertCapsuleAuthorizedByCurrentPolicy({
    ...reduced, redactionReceipt: { ...reduced.redactionReceipt, classes: ['secret=customer-token'] },
  }, base.policy), /invalid redaction receipt classes/i);
  assert.throws(() => assertCapsuleAuthorizedByCurrentPolicy({
    ...reduced, coverage: { ...reduced.coverage, missingFields: ['customer-secret-in-metadata'] },
  }, base.policy), /unauthorized identity or policy metadata/i);
  assert.throws(() => assertCapsuleAuthorizedByCurrentPolicy({
    ...reduced, redactionReceipt: { ...reduced.redactionReceipt, disclosedClasses: ['customer-secret-in-metadata'] },
  }, base.policy), /invalid redaction receipt classes/i);
});

test('a generated reduced Claude task capsule passes the current authorization boundary', async () => {
  const base = await materializeWorkspacePolicy({
    workspace: await mkdtemp(join(tmpdir(), 'dharma-claude-reduced-')),
    organizationId: 'org_northstar',
    revision: 'local',
  });
  const capsule = buildTrajectoryCapsule({
    organizationId: 'org_northstar',
    deviceId: '22222222-2222-4222-8222-222222222222',
    workspaceId: 'workspace-northstar',
    policy: base.policy,
    taskId: '55555555-5555-4555-8555-555555555555',
    activeSkillBundleId: '44444444-4444-4444-8444-444444444444',
    activeSkillBundleActivatedAt: '2026-08-18T16:59:00.000Z',
    activeSkillBundleExpiresAt: '2026-08-19T17:00:00.000Z',
    activeSkillBundleVerifiedAt: '2026-08-18T17:00:00.000Z',
    captureProvenance: {
      sourceClass: 'signed_task_execution',
      collectedAt: '2026-08-18T17:00:01.000Z',
      taskReceiptHash: `sha256:${'b'.repeat(64)}`,
    },
    rawContentId: `sha256:${'c'.repeat(64)}`,
    rawBytes: 1_000,
    session: {
      provider: 'claude',
      sessionId: 'claude-native-session',
      sourcePath: '/private/claude.jsonl',
      workspace: '/repo',
      coverage: 'observed',
      startedAt: '2026-08-18T17:00:00.000Z',
      endedAt: '2026-08-18T17:00:01.000Z',
      records: [
        { native: { type: 'system' }, sourcePath: '/private/claude.jsonl', line: 1, workspace: '/repo', timestamp: '2026-08-18T17:00:00.000Z', kind: 'metadata' },
        { native: { type: 'rate_limit_event' }, sourcePath: '/private/claude.jsonl', line: 2, workspace: '/repo', timestamp: '2026-08-18T17:00:00.100Z', kind: 'metadata' },
        { native: { type: 'assistant' }, sourcePath: '/private/claude.jsonl', line: 3, workspace: '/repo', timestamp: '2026-08-18T17:00:00.200Z', kind: 'agent_message' },
      ],
    },
  });

  assert.doesNotThrow(() => assertCapsuleAuthorizedByCurrentPolicy(capsule as unknown as Record<string, unknown>, base.policy));
});

test('server withdrawal resets a workspace to local analysis without retaining a consent receipt', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dharma-local-policy-'));
  const signed = signedPolicyAuthorization({
    revision: 'agent-fabric-local-analysis-v1',
    evidence: { automaticDisclosure: { mode: 'local_analysis' }, maximumCapsuleBytes: 1_048_576, maximumDailyUploadBytes: 50_000_000 },
  });
  const generated = await materializeWorkspacePolicy({
    workspace,
    organizationId: 'org_northstar',
    revision: 'content-policy-old',
    serverPolicyAuthorization: signed.envelope,
    serverPublicKeyEd25519: signed.publicKeyEd25519,
    workspaceId: 'workspace-northstar',
  });
  assert.equal(generated.policy.revision, 'agent-fabric-local-analysis-v1');
  assert.deepEqual(generated.policy.evidence.automaticDisclosure, { mode: 'local_analysis' });
});

test('server may withdraw content to metadata-only and dry-run does not mutate the workspace policy', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dharma-metadata-policy-'));
  const policyPath = join(workspace, '.dharma', 'approved-policy.json');
  const signed = signedPolicyAuthorization({
    revision: 'agent-fabric-metadata-only-v1',
    evidence: { automaticDisclosure: { mode: 'metadata_only' }, maximumCapsuleBytes: 1_048_576, maximumDailyUploadBytes: 50_000_000 },
  });
  const generated = await materializeWorkspacePolicy({
    workspace, organizationId: 'org_northstar', revision: 'old', serverPolicyAuthorization: signed.envelope,
    serverPublicKeyEd25519: signed.publicKeyEd25519, workspaceId: 'workspace-northstar', dryRun: true,
  });
  assert.equal(generated.applied, false);
  assert.equal(generated.policy.evidence.automaticDisclosure?.mode, 'metadata_only');
  await assert.rejects(() => readFile(policyPath, 'utf8'), /ENOENT/);
});

test('materializes signed inline files without repository credentials and rejects traversal', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-inline-skill-'));
  const content = Buffer.from('# Private remediation\n');
  const file = {
    path: 'SKILL.md',
    contentBase64: content.toString('base64'),
    sha256: `sha256:${createHash('sha256').update(content).digest('hex')}`,
  };
  const bundle = {
    operation: 'install',
    skills: [{ path: 'skills/remediation', files: [file] }],
  } as unknown as SkillBundle;
  assert.equal(await materializeInlineSkillFiles(bundle, root), true);
  assert.equal(await readFile(join(root, 'skills/remediation/SKILL.md'), 'utf8'), '# Private remediation\n');
  await assert.rejects(
    () => materializeInlineSkillFiles({ ...bundle, skills: [{ path: 'skills/remediation', files: [{ ...file, path: '../secret' }] }] } as unknown as SkillBundle, root),
    /path is invalid/,
  );
});

test('accepts distinct immutable sources only when every skill has signed inline files', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-inline-multi-source-'));
  const content = '# Bound correction\n';
  const file = { path: 'SKILL.md', contentBase64: Buffer.from(content).toString('base64'),
    sha256: `sha256:${createHash('sha256').update(content).digest('hex')}` };
  const bundle = { operation: 'install', skills: [
    { skillId: 'current', path: 'skills/current', commit: 'a'.repeat(40),
      repository: 'https://github.com/dharma-ai-labs/current.git', files: [file] },
    { skillId: 'retained', path: 'skills/retained', commit: 'b'.repeat(40),
      repository: 'https://github.com/dharma-ai-labs/retained.git', files: [file] },
  ] } as unknown as SkillBundle;
  assert.deepEqual(validateSkillBundleSources(bundle), { inlineRequired: true, singleSource: false });
  assert.equal(await materializeInlineSkillFiles(bundle, root), true);
  assert.equal(await readFile(join(root, 'skills/current/SKILL.md'), 'utf8'), content);
  assert.equal(await readFile(join(root, 'skills/retained/SKILL.md'), 'utf8'), content);
  assert.throws(() => validateSkillBundleSources({ ...bundle,
    skills: bundle.skills.map((skill) => ({ ...skill, files: undefined })) } as SkillBundle),
  /Multi-source skill bundles require signed inline files/);
  assert.throws(() => validateSkillBundleSources({ ...bundle,
    skills: [{ ...bundle.skills[0]!, commit: 'short' }] } as SkillBundle), /full Git commit/);
  assert.throws(() => validateSkillBundleSources({ ...bundle,
    skills: [{ ...bundle.skills[0]!, repository: 'https:\/\/example.com\/private.git' }] } as SkillBundle),
  /credential-free GitHub repository/);
});

test('provider skill roots map to each host native discovery directory', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dharma-provider-skills-'));
  assert.equal(nativeSkillDirectory('codex', {}, home), join(home, '.codex', 'skills'));
  assert.equal(nativeSkillDirectory('claude', {}, home), join(home, '.claude', 'skills'));
  assert.equal(
    nativeSkillDirectory('agy', {}, home),
    join(home, '.gemini', 'antigravity-cli', 'plugins', 'dharma-agent-fabric', 'skills'),
  );
  assert.equal(nativeSkillDirectory('hermes', {}, home), join(home, '.hermes', 'skills'));
  assert.equal(nativeSkillDirectory('codex', { CODEX_HOME: join(home, 'custom-codex') }, home), join(home, 'custom-codex', 'skills'));
  assert.equal(nativeSkillDirectory('claude', { CLAUDE_CONFIG_DIR: join(home, 'custom-claude') }, home), join(home, 'custom-claude', 'skills'));
  assert.equal(
    nativeSkillDirectory('agy', { AGY_CONFIG_DIR: join(home, 'custom-agy') }, home),
    join(home, 'custom-agy', 'plugins', 'dharma-agent-fabric', 'skills'),
  );
  assert.equal(
    nativeSkillDirectory('hermes', { HERMES_HOME: join(home, 'custom-hermes') }, home),
    join(home, 'custom-hermes', 'skills'),
  );
});

test('Claude bootstrap merges only bounded read-only project permissions', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dharma-claude-permissions-'));
  const settingsPath = join(workspace, '.claude', 'settings.local.json');
  await mkdir(join(workspace, '.claude'), { recursive: true });
  await writeFile(settingsPath, JSON.stringify({
    theme: 'dark',
    permissions: {
      allow: ['Bash(git status)'],
      deny: ['Bash(rm:*)'],
    },
  }));

  const first = await installClaudeReadOnlyProjectPermissions(workspace);
  const settings = JSON.parse(await readFile(settingsPath, 'utf8')) as {
    theme: string;
    permissions: { allow: string[]; deny: string[] };
  };
  assert.equal(first.path, '.claude/settings.local.json');
  assert.ok(first.addedRules > 0);
  assert.equal(settings.theme, 'dark');
  assert.deepEqual(settings.permissions.deny, ['Bash(rm:*)']);
  assert.ok(settings.permissions.allow.includes('Bash(git status)'));
  assert.ok(settings.permissions.allow.includes(
    'Bash(./.dharma/bin/dharma relay probe)',
  ));
  assert.equal(settings.permissions.allow.includes('Bash'), false);
  assert.equal(settings.permissions.allow.some((rule) => /bootstrap|login|capture-batch|sync|dispatch|rollout|rollback/.test(rule)), false);

  const second = await installClaudeReadOnlyProjectPermissions(workspace);
  assert.equal(second.addedRules, 0);
  assert.equal(second.totalRules, first.totalRules);
});

test('Claude project permission bootstrap rejects malformed settings without replacing them', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dharma-claude-permissions-invalid-'));
  const settingsPath = join(workspace, '.claude', 'settings.local.json');
  await mkdir(join(workspace, '.claude'), { recursive: true });
  await writeFile(settingsPath, JSON.stringify({ permissions: { allow: 'Bash' } }));
  await assert.rejects(
    installClaudeReadOnlyProjectPermissions(workspace),
    /allow rules must be a string array/,
  );
  assert.deepEqual(JSON.parse(await readFile(settingsPath, 'utf8')), { permissions: { allow: 'Bash' } });
});

test('relay probe opens an authenticated session without polling or leasing work', async () => {
  let sessions = 0;
  const { version: packageVersion } = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
  const result = await probeRelayConnection(async () => ({
    config: {
      schema: 'dharma.device-config/v1', hqUrl: 'https://www.dharma-ai.io',
      organizationId: 'org_test', deviceId: 'device_test', deviceName: 'test', platform: 'windows',
      publicKeyEd25519: 'public', serverPublicKeyEd25519: 'server', relayUrl: 'https://relay.example.test',
      enrolledAt: new Date(0).toISOString(),
    },
    openSession: async (version?: string) => {
      sessions += 1;
      assert.equal(version, packageVersion);
      return { ok: true };
    },
  }));
  assert.equal(sessions, 1);
  assert.deepEqual(result, {
    ok: true, connected: true, organizationId: 'org_test', deviceId: 'device_test', relayVersion: packageVersion,
  });
});

test('relay probe fails closed when the server does not acknowledge the session', async () => {
  await assert.rejects(
    probeRelayConnection(async () => ({
      config: {
        schema: 'dharma.device-config/v1', hqUrl: 'https://www.dharma-ai.io',
        organizationId: 'org_test', deviceId: 'device_test', deviceName: 'test', platform: 'windows',
        publicKeyEd25519: 'public', serverPublicKeyEd25519: 'server', relayUrl: 'https://relay.example.test',
        enrolledAt: new Date(0).toISOString(),
      },
      openSession: async () => ({ ok: false }),
    })),
    /acknowledgement was not successful/,
  );
});

test('Hermes bootstrap trusts the repository and verifies native discovery', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-hermes-skill-'));
  const home = join(root, 'home');
  const workspace = join(root, 'repo');
  const calls: Array<{ executable: string; argv: string[]; cwd: string }> = [];
  await mkdir(workspace, { recursive: true });
  const canonicalWorkspace = await realpath(workspace);
  await installRepositoryAgentFabricSkill({
    workspace,
    hqUrl: 'https://www.dharma-ai.io',
    organizationId: 'org_test',
    workspaceId: 'workspace_test',
    policyRevision: 'agent-fabric-policy-v1',
  });
  const installed = await installNativeAgentFabricBootstrap({
    provider: 'hermes', workspace, workspaceId: 'workspace_test', organizationId: 'org_test',
    hqUrl: 'https://www.dharma-ai.io', home, env: { HOME: home, PATH: '/usr/bin:/bin' },
    executeHermes: async (executable, argv, options) => {
      calls.push({ executable, argv, cwd: options.cwd });
      return { stdout: '' };
    },
  });
  assert.equal(installed.verified, true);
  const installedSkill = await readFile(installed.skillPath, 'utf8');
  assert.match(installedSkill, /source-only setup reference does not authorize a join, source expansion or a writable peer task/);
  assert.match(installedSkill, /intended recipient reviews the matching browser device request/);
  assert.match(installedSkill, /a shell entry also requires the coding harness's normal command approval/);
  assert.match(installedSkill, /These are separate boundaries, not extra terminal commands or credential pasting/);
  assert.doesNotMatch(installedSkill, /intended recipient approves only the matching browser device request/);
  assert.doesNotMatch(installedSkill, /supports connecting a new source repository and joining an existing organization repository agent/);
  assert.doesNotMatch(installedSkill, /Use this skill only inside a repository containing/);
  assert.deepEqual(calls[0], {
    executable: 'hermes',
    argv: ['skills', 'trust', canonicalWorkspace],
    cwd: canonicalWorkspace,
  });
  const verified = await verifyAgentFabricSkillInstallation({
    provider: 'hermes', workspace, home, env: { HOME: home, PATH: '/usr/bin:/bin' },
    listHermesSkills: async () => ({ stdout: 'dharma-agent-fabric  local  trusted  enabled' }),
  });
  assert.equal(verified.ready, true);
  assert.equal(verified.nativeDiscovered, true);
  assert.equal(verified.activationAttested, false);
  assert.match(verified.nextAction, /signed remediation bundle/);
});

test('Hermes signed activation requires every installed bundle skill to be discovered', async () => {
  const workspace = await mkdtemp(join(tmpdir(), 'dharma-hermes-activation-'));
  const nativeRoot = join(workspace, 'skills');
  const canonicalWorkspace = await realpath(workspace);
  const bundle = {
    operation: 'install',
    skills: [
      { skillId: 'price-boundary' },
      { skillId: 'dharma-remediation-9bfa8496-65fd-4c06-9893-2270f400d2d7' },
    ],
  } as unknown as SkillBundle;
  await mkdir(join(nativeRoot, 'price-boundary'), { recursive: true });
  await mkdir(join(nativeRoot, 'dharma-remediation-9bfa8496-65fd-4c06-9893-2270f400d2d7'), { recursive: true });
  await writeFile(join(nativeRoot, 'price-boundary', 'SKILL.md'), '---\nname: price-boundary\n---\n');
  await writeFile(
    join(nativeRoot, 'dharma-remediation-9bfa8496-65fd-4c06-9893-2270f400d2d7', 'SKILL.md'),
    '---\nname: signed-authority-scope\n---\n',
  );
  const calls: string[][] = [];
  let listColumns: string | undefined;
  const passed = await attestHermesSkillBundleActivation({
    bundle, workspace, nativeSkillDirectory: nativeRoot,
    execute: async (_executable, argv, options) => {
      calls.push(argv);
      if (argv[1] === 'list') listColumns = options.env.COLUMNS;
      return { stdout: argv[1] === 'list' ? 'price-boundary\nsigned-authority-scope\n' : '' };
    },
  });
  assert.equal(passed.status, 'pass');
  assert.equal(listColumns, '1000');
  assert.deepEqual(calls[0], ['skills', 'trust', canonicalWorkspace]);
  assert.deepEqual(calls[1], ['skills', 'list', '--source', 'local', '--enabled-only']);

  const failed = await attestHermesSkillBundleActivation({
    bundle, workspace, nativeSkillDirectory: nativeRoot,
    execute: async (_executable, argv) => ({ stdout: argv[1] === 'list' ? 'price-boundary\n' : '' }),
  });
  assert.equal(failed.status, 'fail');
  assert.match(failed.details, /dharma-remediation-9bfa8496/);
});

test('native bootstrap installation makes the repository skill verifiable by Codex', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-native-skill-'));
  const home = join(root, 'home');
  const workspace = join(root, 'repo');
  await mkdir(workspace, { recursive: true });
  await installRepositoryAgentFabricSkill({
    workspace,
    hqUrl: 'https://www.dharma-ai.io',
    organizationId: 'org_test',
    workspaceId: 'workspace_test',
    policyRevision: 'agent-fabric-policy-v1',
  });
  const installed = await installNativeAgentFabricBootstrap({
    provider: 'codex',
    workspace,
    workspaceId: 'workspace_test',
    organizationId: 'org_test',
    hqUrl: 'https://www.dharma-ai.io',
    home,
  });
  assert.equal(installed.verified, true);
  assert.equal(installed.activation, 'next_session');
  assert.match(await readFile(installed.skillPath, 'utf8'), /dharma skills verify --provider <provider> --workspace <bound-workspace-path>/);
  const verified = await verifyAgentFabricSkillInstallation({ provider: 'codex', workspace, home });
  assert.equal(verified.ready, true);
  assert.equal(verified.signedMarkerBundleId, null);
  assert.equal(verified.repositoryInstalled, true);
  assert.equal(verified.nativeInstalled, true);
});

test('signed native ownership remains installed after bootstrap replacement', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-signed-native-skill-'));
  const home = join(root, 'home');
  const workspace = join(root, 'repo');
  const workspaceId = 'workspace_test';
  await mkdir(workspace, { recursive: true });
  await installRepositoryAgentFabricSkill({
    workspace,
    hqUrl: 'https://www.dharma-ai.io',
    organizationId: 'org_test',
    workspaceId,
    policyRevision: 'agent-fabric-policy-v1',
  });
  const skillRoot = join(nativeSkillDirectory('codex', {}, home), 'dharma-agent-fabric');
  await mkdir(skillRoot, { recursive: true });
  await writeFile(join(skillRoot, 'SKILL.md'), '# Signed managed skill\n');
  await writeFile(join(skillRoot, '.dharma-agent-fabric.json'), JSON.stringify({
    bundleId: '11111111-1111-4111-8111-111111111111',
    skillId: 'dharma-agent-fabric',
    workspaceId,
  }));

  const verified = await verifyAgentFabricSkillInstallation({ provider: 'codex', workspace, home });
  assert.equal(verified.ready, true);
  assert.equal(verified.nativeInstalled, true);
  assert.equal(verified.nativeManaged, true);
  assert.equal(verified.nativeDiscovered, true);
  assert.equal(verified.signedMarkerBundleId, '11111111-1111-4111-8111-111111111111');
  assert.equal(verified.signedLifecycleReady, false);
});

test('signed native ownership rejects a foreign workspace marker', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-foreign-signed-native-skill-'));
  const home = join(root, 'home');
  const workspace = join(root, 'repo');
  await mkdir(workspace, { recursive: true });
  await installRepositoryAgentFabricSkill({
    workspace,
    hqUrl: 'https://www.dharma-ai.io',
    organizationId: 'org_test',
    workspaceId: 'workspace_test',
    policyRevision: 'agent-fabric-policy-v1',
  });
  const skillRoot = join(nativeSkillDirectory('codex', {}, home), 'dharma-agent-fabric');
  await mkdir(skillRoot, { recursive: true });
  await writeFile(join(skillRoot, 'SKILL.md'), '# Foreign managed skill\n');
  await writeFile(join(skillRoot, '.dharma-agent-fabric.json'), JSON.stringify({
    bundleId: '11111111-1111-4111-8111-111111111111',
    skillId: 'dharma-agent-fabric',
    workspaceId: 'workspace_foreign',
  }));

  const verified = await verifyAgentFabricSkillInstallation({ provider: 'codex', workspace, home });
  assert.equal(verified.ready, false);
  assert.equal(verified.nativeInstalled, false);
  assert.equal(verified.nativeManaged, false);
});

test('a second Codex workspace uses its repository skill without replacing the first signed skill', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-codex-multiworkspace-'));
  const home = join(root, 'home');
  const workspace = join(root, 'second-repo');
  const workspaceId = 'workspace_second';
  await mkdir(workspace, { recursive: true });
  const globalSkill = join(nativeSkillDirectory('codex', {}, home), 'dharma-agent-fabric');
  await mkdir(globalSkill, { recursive: true });
  await writeFile(join(globalSkill, 'SKILL.md'), '# First signed workspace\n');
  await writeFile(join(globalSkill, '.dharma-agent-fabric.json'), JSON.stringify({
    bundleId: '11111111-1111-4111-8111-111111111111',
    skillId: 'dharma-agent-fabric', workspaceId: 'workspace_first',
  }));
  await installRepositoryAgentFabricSkill({
    workspace, hqUrl: 'https://www.dharma-ai.io', organizationId: 'org_test',
    workspaceId, policyRevision: 'agent-fabric-policy-v1',
  });
  const projectRoot = join(workspace, '.agents', 'skills');
  assert.equal(await nativeSkillDirectoryForWorkspace({ provider: 'codex', workspaceId, workspace, home }), projectRoot);
  const installed = await installNativeAgentFabricBootstrap({
    provider: 'codex', workspace, workspaceId, organizationId: 'org_test',
    hqUrl: 'https://www.dharma-ai.io', home,
  });
  assert.equal(installed.nativeSkillDirectory, projectRoot);
  assert.equal((await verifyAgentFabricSkillInstallation({ provider: 'codex', workspace, home })).ready, true);
  assert.equal(await readFile(join(globalSkill, 'SKILL.md'), 'utf8'), '# First signed workspace\n');
  const projectSkill = join(projectRoot, 'dharma-agent-fabric');
  await writeFile(join(projectSkill, 'SKILL.md'), '# Second signed workspace\n');
  await writeFile(join(projectSkill, '.dharma-agent-fabric.json'), JSON.stringify({
    bundleId: '22222222-2222-4222-8222-222222222222', skillId: 'dharma-agent-fabric', workspaceId,
  }));
  await installRepositoryAgentFabricSkill({
    workspace, hqUrl: 'https://www.dharma-ai.io', organizationId: 'org_test',
    workspaceId, policyRevision: 'agent-fabric-policy-v1',
  });
  await installNativeAgentFabricBootstrap({
    provider: 'codex', workspace, workspaceId, organizationId: 'org_test',
    hqUrl: 'https://www.dharma-ai.io', home,
  });
  assert.equal(await readFile(join(projectSkill, 'SKILL.md'), 'utf8'), '# Second signed workspace\n');
  assert.equal(await readFile(join(globalSkill, 'SKILL.md'), 'utf8'), '# First signed workspace\n');
});

test('duplicate native skill roots select the receipt pinned by protected authorization', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-duplicate-native-roots-'));
  const globalRoot = join(root, 'global');
  const projectRoot = join(root, 'project');
  const workspaceId = 'workspace_shared';
  const oldBundleId = '11111111-1111-4111-8111-111111111111';
  const currentBundleId = '22222222-2222-4222-8222-222222222222';
  const oldHash = `sha256:${'a'.repeat(64)}`;
  const currentHash = `sha256:${'b'.repeat(64)}`;
  const writeReceipt = async (nativeRoot: string, bundleId: string, receiptHash: string) => {
    const managed = join(nativeRoot, '.dharma-managed', 'workspaces', workspaceId);
    await mkdir(join(managed, 'active'), { recursive: true });
    await writeFile(join(managed, 'ACTIVE_BUNDLE'), bundleId);
    await writeFile(join(managed, 'active', 'INSTALL_RECEIPT.json'), JSON.stringify({ bundleId, receiptHash }));
  };
  await writeReceipt(globalRoot, oldBundleId, oldHash);
  await writeReceipt(projectRoot, currentBundleId, currentHash);

  const roots = [projectRoot, globalRoot];
  assert.equal(await nativeSkillRootMatchingAuthorization({
    roots, workspaceId, bundleId: currentBundleId, receiptHash: currentHash,
  }), projectRoot);
  assert.equal(await nativeSkillRootMatchingAuthorization({
    roots, workspaceId, bundleId: oldBundleId, receiptHash: oldHash,
  }), globalRoot);
  assert.equal(await nativeSkillRootMatchingAuthorization({
    roots, workspaceId, bundleId: currentBundleId, receiptHash: oldHash,
  }), null);

  await writeReceipt(projectRoot, currentBundleId, oldHash);
  assert.equal(await nativeSkillRootMatchingAuthorization({
    roots, workspaceId, bundleId: currentBundleId, receiptHash: currentHash,
  }), null);
});

test('Claude uses its project skill when another workspace owns the global skill', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-claude-multiworkspace-'));
  const home = join(root, 'home');
  const workspace = join(root, 'second-repo');
  await mkdir(workspace, { recursive: true });
  const globalSkill = join(nativeSkillDirectory('claude', {}, home), 'dharma-agent-fabric');
  await mkdir(globalSkill, { recursive: true });
  await writeFile(join(globalSkill, 'SKILL.md'), '# First signed workspace\n');
  await writeFile(join(globalSkill, '.dharma-agent-fabric.json'), JSON.stringify({
    bundleId: '11111111-1111-4111-8111-111111111111',
    skillId: 'dharma-agent-fabric', workspaceId: 'workspace_first',
  }));
  await installRepositoryAgentFabricSkill({
    workspace, hqUrl: 'https://www.dharma-ai.io', organizationId: 'org_test',
    workspaceId: 'workspace_second', policyRevision: 'agent-fabric-policy-v1',
  });
  const installed = await installNativeAgentFabricBootstrap({
    provider: 'claude', workspace, workspaceId: 'workspace_second', organizationId: 'org_test',
    hqUrl: 'https://www.dharma-ai.io', home,
  });
  assert.equal(installed.nativeSkillDirectory, join(workspace, '.claude', 'skills'));
  assert.equal((await verifyAgentFabricSkillInstallation({ provider: 'claude', workspace, home })).ready, true);
  assert.equal(await readFile(join(globalSkill, 'SKILL.md'), 'utf8'), '# First signed workspace\n');
});

async function activeRequiredSkillFixture(prefix: string) {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const home = join(root, 'home');
  const workspace = join(root, 'repo');
  await mkdir(workspace, { recursive: true });
  const workspaceId = 'workspace_files';
  const skillId = 'dharma-agent-fabric';
  const skillRoot = await nativeSkillDirectoryForWorkspace({ provider: 'claude', workspaceId, workspace, home });
  const active = join(skillRoot, '.dharma-managed', 'workspaces', workspaceId, 'active');
  const activeSkill = join(active, skillId);
  await mkdir(activeSkill, { recursive: true });
  await writeFile(join(activeSkill, 'SKILL.md'), '# Signed skill\n');
  await writeFile(join(active, 'AUTHORIZATION.json'), JSON.stringify({ skills: [{ skillId, path: `.agents/skills/${skillId}` }] }));
  const requiredSkills = [{ skillId, version: '5.0.0', commit: 'a'.repeat(40), contentHash: await contentHash(activeSkill) }];
  const task = { workspaceId, requiredSkills, target: { deviceId: 'device', provider: 'claude' as const } };
  return { root, home, workspace, skillRoot, activeSkill, task };
}

test('Claude tasks get the installed file path for each required skill', async () => {
  const { home, workspace, skillRoot, activeSkill, task } = await activeRequiredSkillFixture('dharma-required-skill-files-');
  await mkdir(join(skillRoot, 'dharma-agent-fabric'), { recursive: true });
  await writeFile(join(skillRoot, 'dharma-agent-fabric', 'SKILL.md'), '# Edited native copy\n');
  assert.deepEqual(await requiredSkillFilesForTask(task, workspace, { home }), [
    { skillId: 'dharma-agent-fabric', path: join(activeSkill, 'SKILL.md') },
  ]);
  assert.deepEqual(await requiredSkillFilesForTask({ ...task, requiredSkills: [] }, workspace, { home }), []);
  assert.deepEqual(await requiredSkillFilesForTask({ ...task, target: { deviceId: 'device', provider: 'codex' } }, workspace, { home }), []);
});

test('Claude tasks leave out a required skill whose active file was edited', async () => {
  const { home, workspace, activeSkill, task } = await activeRequiredSkillFixture('dharma-required-skill-edited-');
  await writeFile(join(activeSkill, 'SKILL.md'), '# Edited after signing\n');
  assert.deepEqual(await requiredSkillFilesForTask(task, workspace, { home }), []);
});

test('Claude tasks leave out a required skill with no active tree', async () => {
  const { home, workspace, activeSkill, task } = await activeRequiredSkillFixture('dharma-required-skill-missing-');
  await rm(activeSkill, { recursive: true });
  assert.deepEqual(await requiredSkillFilesForTask(task, workspace, { home }), []);
});

test('Claude tasks return no required skill files when the native root is rejected', async () => {
  const { root, home, workspace, task } = await activeRequiredSkillFixture('dharma-required-skill-linked-');
  const outside = join(root, 'outside');
  await mkdir(outside);
  await symlink(outside, join(workspace, '.claude'));
  assert.deepEqual(await requiredSkillFilesForTask(task, workspace, { home }), []);
});

async function installedRequiredSkillsFixture(prefix: string, scope: 'native' | 'project' = 'native') {
  const root = await mkdtemp(join(tmpdir(), prefix));
  const home = join(root, 'home');
  const workspace = join(root, 'repo');
  const source = join(root, 'source');
  const workspaceId = 'workspace_installed';
  const organizationAgentId = 'agent_installed';
  const deviceId = randomUUID();
  const candidateId = '9bfa8496-65fd-4c06-9893-2270f400d2d7';
  const skills = [
    { skillId: 'verifier', path: 'skills/verifier' },
    { skillId: 'dharma-remediation-9bfa849665fd', path: `skills/${candidateId}` },
  ];
  await mkdir(workspace, { recursive: true });
  for (const skill of skills) {
    await mkdir(join(source, skill.path), { recursive: true });
    await writeFile(join(source, skill.path, 'SKILL.md'), `# ${skill.skillId}\n`);
  }
  const signed = await Promise.all(skills.map(async skill => ({
    ...skill, version: '1.0.0', repository: 'https://github.com/synthetic/skills.git', commit: 'a'.repeat(40),
    contentHash: await contentHash(join(source, skill.path)),
  })));
  const server = generateKeyPairSync('ed25519');
  const device = generateKeyPairSync('ed25519');
  const unsigned = {
    schema: 'dharma.skill-bundle/v2' as const, bundleId: randomUUID(), organizationId: 'org_test', version: '1.0.0',
    operation: 'install' as const, skills: signed, riskClass: 'R1' as const,
    targetSelectors: { organizationAgentIds: [organizationAgentId], deviceIds: [deviceId], workspaceIds: [workspaceId], providers: ['claude' as const] },
    activationPolicy: 'next_session' as const, rollbackBundleId: null, evaluationReceiptId: 'synthetic-not-live-evaluation',
    createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  };
  const bundleHash = calculateBundleHash(unsigned);
  const skillRoot = scope === 'project' ? join(workspace, '.claude', 'skills')
    : await nativeSkillDirectoryForWorkspace({ provider: 'claude', workspaceId, workspace, home });
  await installSkillBundle({
    bundle: { ...unsigned, bundleHash, signature: signCanonicalObject({ ...unsigned, bundleHash }, server.privateKey) },
    sourceDirectory: source, nativeSkillDirectory: skillRoot,
    policy: { organizationId: 'org_test', skills: { automaticInstall: true } },
    serverPublicKey: server.publicKey, devicePrivateKey: device.privateKey, deviceId, organizationAgentId, workspaceId, provider: 'claude',
  });
  const active = join(skillRoot, '.dharma-managed', 'workspaces', workspaceId, 'active');
  const task = {
    workspaceId, target: { deviceId, provider: 'claude' as const },
    requiredSkills: signed.map(({ skillId, version, commit, contentHash }) => ({ skillId, version, commit, contentHash })),
  };
  const [sameName, renamed] = skills.map(({ skillId }) => ({ skillId, path: join(active, skillId, 'SKILL.md') }));
  return { home, workspace, workspaceId, skillRoot, active, skills, task, sameName: sameName!, renamed: renamed! };
}

test('Claude tasks match skills installed by a signed bundle, including one signed under another directory name', async () => {
  const { home, workspace, skillRoot, active, skills, task, sameName, renamed } = await installedRequiredSkillsFixture('dharma-required-skill-install-');
  for (const { skillId } of skills) {
    await stat(join(skillRoot, skillId, '.dharma-agent-fabric.json'));
    await assert.rejects(() => stat(join(active, skillId, '.dharma-agent-fabric.json')), /ENOENT/);
  }
  assert.deepEqual(await requiredSkillFilesForTask(task, workspace, { home }), [sameName, renamed]);
  await writeFile(sameName.path, '# Edited after install\n');
  assert.deepEqual(await requiredSkillFilesForTask(task, workspace, { home }), [renamed]);
});

test('Claude tasks for another workspace get nothing from a tree installed for this one', async () => {
  const { home, workspace, task, sameName, renamed } = await installedRequiredSkillsFixture('dharma-required-skill-other-workspace-');
  assert.deepEqual(await requiredSkillFilesForTask(task, workspace, { home }), [sameName, renamed]);
  assert.deepEqual(await requiredSkillFilesForTask({ ...task, workspaceId: 'workspace_other' }, workspace, { home }), []);
});

test('Claude tasks get the active file from a real install into the project root', async () => {
  const { home, workspace, workspaceId, skills, task } = await installedRequiredSkillsFixture('dharma-required-skill-project-', 'project');
  assert.deepEqual(await requiredSkillFilesForTask(task, workspace, { home }), skills.map(({ skillId }) => ({
    skillId, path: join(workspace, '.claude', 'skills', '.dharma-managed', 'workspaces', workspaceId, 'active', skillId, 'SKILL.md'),
  })));
});

test('Claude tasks leave out an edited skill signed under another directory name', async () => {
  const { home, workspace, task, sameName, renamed } = await installedRequiredSkillsFixture('dharma-required-skill-renamed-edit-');
  assert.deepEqual(await requiredSkillFilesForTask(task, workspace, { home }), [sameName, renamed]);
  await writeFile(renamed.path, '# Edited after install\n');
  assert.deepEqual(await requiredSkillFilesForTask(task, workspace, { home }), [sameName]);
});

test('Claude tasks leave out every required skill when AUTHORIZATION.json is missing', async () => {
  const { home, workspace, active, task } = await installedRequiredSkillsFixture('dharma-required-skill-no-authorization-');
  await rm(join(active, 'AUTHORIZATION.json'));
  assert.deepEqual(await requiredSkillFilesForTask(task, workspace, { home }), []);
});

test('Claude tasks leave out every required skill when AUTHORIZATION.json is malformed', async () => {
  const { home, workspace, active, task } = await installedRequiredSkillsFixture('dharma-required-skill-bad-authorization-');
  await writeFile(join(active, 'AUTHORIZATION.json'), '{ not json');
  assert.deepEqual(await requiredSkillFilesForTask(task, workspace, { home }), []);
});

test('Claude tasks leave out a required skill absent from AUTHORIZATION.json', async () => {
  const { home, workspace, active, task, sameName, renamed } = await installedRequiredSkillsFixture('dharma-required-skill-unauthorized-');
  const path = join(active, 'AUTHORIZATION.json');
  const authorization = JSON.parse(await readFile(path, 'utf8')) as SkillBundle;
  const without = (skillId: string) => JSON.stringify({ ...authorization, skills: authorization.skills.filter(skill => skill.skillId !== skillId) });
  await writeFile(path, without(renamed.skillId));
  assert.deepEqual(await requiredSkillFilesForTask(task, workspace, { home }), [sameName]);
  await writeFile(path, without(sameName.skillId));
  assert.deepEqual(await requiredSkillFilesForTask(task, workspace, { home }), [renamed]);
});

test('project-scoped skill resolution rejects a linked native directory', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-linked-native-root-'));
  const workspace = join(root, 'repo');
  const outside = join(root, 'outside');
  await mkdir(workspace);
  await mkdir(outside);
  await symlink(outside, join(workspace, '.claude'));
  await assert.rejects(
    () => nativeSkillDirectoryForWorkspace({
      provider: 'claude', workspaceId: 'workspace_second', workspace, home: join(root, 'home'),
    }), /must not contain a link/,
  );
});

test('native Claude bootstrap installs the bounded project completion policy', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-native-claude-skill-'));
  const home = join(root, 'home');
  const workspace = join(root, 'repo');
  await mkdir(workspace, { recursive: true });
  await installRepositoryAgentFabricSkill({
    workspace,
    hqUrl: 'https://www.dharma-ai.io',
    organizationId: 'org_test',
    workspaceId: 'workspace_test',
    policyRevision: 'agent-fabric-policy-v1',
  });
  const installed = await installNativeAgentFabricBootstrap({
    provider: 'claude', workspace, workspaceId: 'workspace_test', organizationId: 'org_test',
    hqUrl: 'https://www.dharma-ai.io', home,
  });
  assert.equal(installed.verified, true);
  assert.equal(installed.projectPermissions?.scope, 'read_only_agent_fabric_completion');
  const settings = JSON.parse(await readFile(join(workspace, '.claude', 'settings.local.json'), 'utf8')) as {
    permissions: { allow: string[] };
  };
  assert.ok(settings.permissions.allow.includes(
    'Bash(./.dharma/bin/dharma evidence preview --workspace . --provider claude --policy .dharma/approved-policy.json --maximum-sessions 20)',
  ));
});

test('native skill persists the complete hash-pinned onboarding contract', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-native-contract-'));
  const home = join(root, 'home');
  const workspace = join(root, 'repo');
  await mkdir(workspace, { recursive: true });
  const contract = await loadAgentFabricOnboardingContract();
  const installed = await installNativeAgentFabricBootstrap({
    provider: 'codex', workspace, workspaceId: 'workspace_test', organizationId: 'org_test',
    hqUrl: 'https://www.dharma-ai.io', home,
  });
  const skill = await readFile(installed.skillPath, 'utf8');
  const marker = JSON.parse(await readFile(
    join(nativeSkillDirectory('codex', {}, home), 'dharma-agent-fabric', '.dharma-agent-fabric-bootstrap.json'),
    'utf8',
  )) as { operatingContractSha256: string };
  assert.match(skill, /# Agent Fabric: repository onboarding and team operation/);
  assert.ok(skill.includes(contract.markdown));
  assert.equal(marker.operatingContractSha256, contract.sha256);
  assert.doesNotMatch(contract.markdown, /--grant\s+['"]?dhab_|dhab_[A-Za-z0-9_-]+|bootstrapGrant|organizationApiToken/);
  assert.match(contract.markdown, /browser device approval may not be performed or impersonated by an agent/);
});

test('Agy skill verification requires the native plugin to be discoverable by the provider', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-agy-skill-verification-'));
  const home = join(root, 'home');
  const workspace = join(root, 'repo');
  await mkdir(workspace, { recursive: true });
  await installRepositoryAgentFabricSkill({
    workspace,
    hqUrl: 'https://www.dharma-ai.io',
    organizationId: 'org_test',
    workspaceId: 'workspace_test',
    policyRevision: 'agent-fabric-policy-v1',
  });
  const nativeRoot = nativeSkillDirectory('agy', {}, home);
  const skillRoot = join(nativeRoot, 'dharma-agent-fabric');
  await mkdir(skillRoot, { recursive: true });
  await writeFile(join(skillRoot, 'SKILL.md'), '# Managed skill\n');
  await writeFile(join(skillRoot, '.dharma-agent-fabric-bootstrap.json'), JSON.stringify({
    schema: 'dharma.native-skill-bootstrap/v2',
    managedBy: 'dharma-agent-fabric',
    provider: 'agy',
  }));
  const missing = await verifyAgentFabricSkillInstallation({
    provider: 'agy', workspace, home, env: { HOME: home, PATH: '/usr/bin:/bin' },
    listAgyPlugins: async () => ({ stdout: '{"imports":[]}' }),
  });
  assert.equal(missing.nativeInstalled, true);
  assert.equal(missing.nativeDiscovered, false);
  assert.equal(missing.activationAttested, false);
  assert.equal(missing.bootstrapReady, false);
  assert.equal(missing.signedLifecycleReady, false);
  assert.equal(missing.ready, false);

  const discovered = await verifyAgentFabricSkillInstallation({
    provider: 'agy', workspace, home, env: { HOME: home, PATH: '/usr/bin:/bin' },
    listAgyPlugins: async () => ({
      stdout: '{"imports":[{"name":"dharma-agent-fabric","components":["skills"]}]}',
    }),
  });
  assert.equal(discovered.nativeDiscovered, true);
  assert.equal(discovered.activationAttested, false);
  assert.equal(discovered.bootstrapReady, true);
  assert.equal(discovered.signedLifecycleReady, false);
  assert.equal(discovered.ready, true);
  assert.equal(discovered.verificationScope, 'generic_bootstrap');
  assert.match(discovered.nextAction, /content-bound activation challenge/);
});

test('native bootstrap installation refuses to overwrite an unmanaged provider skill', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-native-skill-unmanaged-'));
  const home = join(root, 'home');
  const workspace = join(root, 'repo');
  const unmanaged = join(home, '.codex', 'skills', 'dharma-agent-fabric');
  await mkdir(unmanaged, { recursive: true });
  await mkdir(workspace, { recursive: true });
  await writeFile(join(unmanaged, 'SKILL.md'), '# Customer-owned skill\n');
  await assert.rejects(() => installNativeAgentFabricBootstrap({
    provider: 'codex',
    workspace,
    workspaceId: 'workspace_test',
    organizationId: 'org_test',
    hqUrl: 'https://www.dharma-ai.io',
    home,
  }), /Refusing to replace an unmanaged codex skill/);
});

test('Agy activation validates and registers the generated plugin before enabling it', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dharma-agy-plugin-'));
  const calls: Array<{ executable: string; argv: string[] }> = [];
  await activateAgyPlugin({
    home,
    env: {},
    execute: async (executable, argv) => { calls.push({ executable, argv }); },
  });
  const root = join(home, '.gemini', 'antigravity-cli', 'plugins', 'dharma-agent-fabric');
  assert.deepEqual(JSON.parse(await readFile(join(root, 'plugin.json'), 'utf8')), { name: 'dharma-agent-fabric' });
  assert.deepEqual(calls, [
    { executable: 'agy', argv: ['plugin', 'validate', root] },
    { executable: 'agy', argv: ['plugin', 'install', root] },
    { executable: 'agy', argv: ['plugin', 'enable', 'dharma-agent-fabric'] },
  ]);
});

test('Agy activation gives every plugin MCP server the command or serverUrl that plugin validation requires', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dharma-agy-plugin-mcp-'));
  const root = join(home, '.gemini', 'antigravity-cli', 'plugins', 'dharma-agent-fabric');
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'mcp_config.json'), `${JSON.stringify({
    mcpServers: {
      'dharma-agent-fabric': { url: 'https://mcp.dharma-ai.io/mcp' },
      local: { command: 'node', args: ['server.js'] },
    },
  }, null, 2)}\n`);
  const validated: unknown[] = [];
  await activateAgyPlugin({
    home,
    env: {},
    execute: async (_executable, argv) => {
      if (argv[1] === 'validate') validated.push(JSON.parse(await readFile(join(root, 'mcp_config.json'), 'utf8')));
    },
  });
  assert.deepEqual(validated, [{
    mcpServers: {
      'dharma-agent-fabric': { url: 'https://mcp.dharma-ai.io/mcp', serverUrl: 'https://mcp.dharma-ai.io/mcp' },
      local: { command: 'node', args: ['server.js'] },
    },
  }]);
});

type AgyActivationTestOptions = {
  rename?: (from: string, to: string) => Promise<void>;
  sleep?: (milliseconds: number) => Promise<void>;
  platform?: NodeJS.Platform;
};

async function activateAgyPluginWithMcpConfig(contents: string, options: AgyActivationTestOptions & { files?: Record<string, string> } = {}) {
  const home = await mkdtemp(join(tmpdir(), 'dharma-agy-plugin-mcp-'));
  const root = join(home, '.gemini', 'antigravity-cli', 'plugins', 'dharma-agent-fabric');
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'mcp_config.json'), contents);
  const { files, ...activationOptions } = options;
  for (const [name, text] of Object.entries(files ?? {})) await writeFile(join(root, name), text);
  const calls: string[] = [];
  const validated: string[] = [];
  const validatedFolders: string[][] = [];
  const result = await activateAgyPlugin({
    home,
    env: {},
    sleep: async () => {},
    ...activationOptions,
    execute: async (_executable, argv) => {
      calls.push(argv[1] ?? '');
      if (argv[1] === 'validate') {
        validated.push(await readFile(join(root, 'mcp_config.json'), 'utf8'));
        validatedFolders.push((await readdir(root)).sort());
      }
    },
  });
  return { root, calls, validated, validatedFolders, result };
}

const urlOnlyServer = { url: 'https://mcp.dharma-ai.io/mcp' };
const repairedServer = { url: 'https://mcp.dharma-ai.io/mcp', serverUrl: 'https://mcp.dharma-ai.io/mcp' };

test('Agy activation repairs a url-only plugin MCP server in a configuration that starts with a UTF-8 byte order mark', async () => {
  const { calls, validated } = await activateAgyPluginWithMcpConfig(`\uFEFF${JSON.stringify({ mcpServers: { fabric: urlOnlyServer } }, null, 2)}\n`);
  assert.deepEqual(calls, ['validate', 'install', 'enable']);
  assert.deepEqual(validated.map((text) => JSON.parse(text)), [{ mcpServers: { fabric: repairedServer } }]);
});

test('Agy activation repairs a url-only plugin MCP server in a configuration with comments', async () => {
  const { calls, validated } = await activateAgyPluginWithMcpConfig([
    '{',
    '  // Hosted Dharma server',
    '  "mcpServers": {',
    '    /* Claude-style field */ "fabric": { "url": "https://mcp.dharma-ai.io/mcp" },',
    '    "local": { "command": "node", "args": ["a // b.js", "c /* d */.js"] }',
    '  }',
    '}',
    '',
  ].join('\n'));
  assert.deepEqual(calls, ['validate', 'install', 'enable']);
  assert.deepEqual(validated.map((text) => JSON.parse(text)), [{
    mcpServers: { fabric: repairedServer, local: { command: 'node', args: ['a // b.js', 'c /* d */.js'] } },
  }]);
});

test('Agy activation repairs a url-only plugin MCP server in a configuration with trailing commas', async () => {
  const { calls, validated } = await activateAgyPluginWithMcpConfig(
    '{ "mcpServers": { "fabric": { "url": "https://mcp.dharma-ai.io/mcp", }, "local": { "command": "node", "args": ["x,}",], }, }, }\n',
  );
  assert.deepEqual(calls, ['validate', 'install', 'enable']);
  assert.deepEqual(validated.map((text) => JSON.parse(text)), [{
    mcpServers: { fabric: repairedServer, local: { command: 'node', args: ['x,}'] } },
  }]);
});

test('Agy activation leaves an unreadable plugin MCP configuration for Agy validation to judge', async () => {
  for (const contents of ['{ "mcpServers": ', '[]\n', 'null\n']) {
    const { calls, validated, result } = await activateAgyPluginWithMcpConfig(contents);
    assert.deepEqual(calls, ['validate', 'install', 'enable']);
    assert.deepEqual(validated, [contents]);
    assert.equal(result.mcpConfigRepair.status, 'skipped');
    assert.match(String(result.mcpConfigRepair.details), /^Agy plugin mcp_config\.json repair skipped: /);
  }
});

test('Agy activation continues and removes its temporary file when the MCP configuration repair cannot be saved', async () => {
  const original = `${JSON.stringify({ mcpServers: { fabric: urlOnlyServer } }, null, 2)}\n`;
  const { root, calls, validated, result } = await activateAgyPluginWithMcpConfig(original, {
    rename: async () => { throw Object.assign(new Error('rename blocked'), { code: 'EPERM' }); },
  });
  assert.deepEqual(calls, ['validate', 'install', 'enable']);
  assert.deepEqual(validated, [original]);
  assert.deepEqual((await readdir(root)).sort(), ['mcp_config.json', 'plugin.json']);
  assert.equal(result.mcpConfigRepair.status, 'failed');
  assert.match(String(result.mcpConfigRepair.details), /^Agy plugin mcp_config\.json repair failed: .*EPERM/);
});

test('Agy activation retries a Windows rename that a scanner briefly blocks before validation', async () => {
  const sleeps: number[] = [];
  let attempts = 0;
  const { calls, validated, result } = await activateAgyPluginWithMcpConfig(
    `${JSON.stringify({ mcpServers: { fabric: urlOnlyServer } }, null, 2)}\n`,
    {
      platform: 'win32',
      sleep: async (milliseconds) => { sleeps.push(milliseconds); },
      rename: async (from, to) => {
        attempts += 1;
        if (attempts <= 2) throw Object.assign(new Error('rename blocked'), { code: attempts === 1 ? 'EBUSY' : 'EACCES' });
        await rename(from, to);
      },
    },
  );
  assert.equal(attempts, 3);
  assert.deepEqual(sleeps, [25, 50]);
  assert.deepEqual(calls, ['validate', 'install', 'enable']);
  assert.deepEqual(validated.map((text) => JSON.parse(text)), [{ mcpServers: { fabric: repairedServer } }]);
  assert.equal(result.mcpConfigRepair.status, 'repaired');
  assert.match(String(result.mcpConfigRepair.details), /fabric/);
});

test('Agy activation names a failed MCP configuration repair when Agy validation then fails', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dharma-agy-plugin-mcp-'));
  const root = join(home, '.gemini', 'antigravity-cli', 'plugins', 'dharma-agent-fabric');
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'mcp_config.json'), `${JSON.stringify({ mcpServers: { fabric: urlOnlyServer } })}\n`);
  await assert.rejects(activateAgyPlugin({
    home,
    env: {},
    platform: 'win32',
    sleep: async () => {},
    rename: async () => { throw Object.assign(new Error('rename blocked'), { code: 'EPERM' }); },
    execute: async (_executable, argv) => {
      if (argv[1] === 'validate') throw new Error('Command failed: agy plugin validate\nMCP server fabric must have either command or serverUrl');
    },
  }), (error: Error) => {
    assert.match(error.message, /^Agy plugin mcp_config\.json repair failed: .*EPERM/);
    assert.match(error.message, /must have either command or serverUrl/);
    assert.ok(error.message.indexOf('repair failed') < 200);
    return true;
  });
});

test('Agy activation writes only url and serverUrl for a Claude-style HTTP plugin MCP server', async () => {
  const { validated, result } = await activateAgyPluginWithMcpConfig(`${JSON.stringify({
    mcpServers: {
      fabric: { type: 'http', url: 'https://mcp.dharma-ai.io/mcp', note: 'Claude-only description', headers: { 'X-Test': '1' } },
      legacy: { type: 'sse', url: 'https://example.test/sse' },
    },
  }, null, 2)}\n`);
  assert.deepEqual(validated.map((text) => JSON.parse(text)), [{
    mcpServers: {
      fabric: { url: 'https://mcp.dharma-ai.io/mcp', serverUrl: 'https://mcp.dharma-ai.io/mcp', headers: { 'X-Test': '1' } },
      legacy: { type: 'sse', url: 'https://example.test/sse' },
    },
  }]);
  assert.equal(result.mcpConfigRepair.status, 'repaired');
});

test('Agy activation removes stale MCP configuration temporary files before validation', async () => {
  const { validatedFolders } = await activateAgyPluginWithMcpConfig(
    `${JSON.stringify({ mcpServers: { local: { command: 'node' } } })}\n`,
    { files: { '.mcp_config.0b7c.tmp': '{', '.mcp_config.1f2e.tmp': '', 'notes.tmp': 'keep' } },
  );
  assert.deepEqual(validatedFolders, [['mcp_config.json', 'notes.tmp', 'plugin.json']]);
});

test('Agy bundle activation check reports the MCP configuration repair outcome', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-agy-bundle-repair-'));
  await mkdir(join(root, 'dharma-remediation'), { recursive: true });
  const token = `sha256:${'a'.repeat(64)}`;
  await writeFile(join(root, 'dharma-remediation', 'SKILL.md'), `Dharma activation token: \`${token}\`\n`);
  const result = await attestAgySkillBundleActivation({
    bundle: { skills: [{ skillId: 'dharma-remediation' }] } as unknown as SkillBundle,
    nativeSkillDirectory: root,
    workspace: root,
    activate: async () => ({ mcpConfigRepair: { status: 'failed' as const, details: 'Agy plugin mcp_config.json repair failed: EPERM: rename blocked.' } }),
    execute: async (_executable, argv) => {
      const challenge = /Challenge: (\S+)/.exec(argv[argv.indexOf('--print') + 1] ?? '')?.[1];
      return { stdout: JSON.stringify({ status: 'SUCCESS', response: JSON.stringify({ challenge, activationToken: token }) }) };
    },
  });
  assert.equal(result.status, 'pass');
  assert.match(String(result.details), /Agy plugin mcp_config\.json repair failed: EPERM: rename blocked\./);
});

test('Agy activation leaves the plugin without an MCP configuration when none exists', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dharma-agy-plugin-no-mcp-'));
  await activateAgyPlugin({ home, env: {}, execute: async () => {} });
  const root = join(home, '.gemini', 'antigravity-cli', 'plugins', 'dharma-agent-fabric');
  await assert.rejects(readFile(join(root, 'mcp_config.json'), 'utf8'), { code: 'ENOENT' });
});

test('Agy attestation permission adds only the supported read-only Git preflight', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dharma-agy-permission-'));
  const root = join(home, '.gemini', 'antigravity-cli');
  await mkdir(root, { recursive: true });
  await writeFile(join(root, 'settings.json'), `${JSON.stringify({
    enableTelemetry: false,
    permissions: { allow: ['command(ls)'] },
  }, null, 2)}\n`);

  const first = await ensureAgyReadOnlyAttestationPermission({ home, env: {} });
  const second = await ensureAgyReadOnlyAttestationPermission({ home, env: {} });
  const settings = JSON.parse(await readFile(join(root, 'settings.json'), 'utf8'));

  assert.equal(first.changed, true);
  assert.equal(second.changed, false);
  assert.deepEqual(settings.permissions.allow, ['command(ls)', 'command(git status)']);
  assert.equal(settings.enableTelemetry, false);
});

test('Agy activation attestation proves the invoked skill token without unsafe permission bypasses', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-agy-attestation-'));
  const workspace = join(root, 'repo');
  const skillPath = join(root, 'SKILL.md');
  await mkdir(workspace, { recursive: true });
  await writeFile(skillPath, [
    '# Signed remediation',
    '',
    'Dharma activation token: `sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`',
    '',
  ].join('\n'));
  let observed: { executable?: string; argv?: string[]; cwd?: string } = {};
  const result = await attestAgySkillActivation({
    skillId: 'dharma-remediation',
    skillPath,
    workspace,
    challenge: 'agy-test-challenge',
    execute: async (executable, argv, options) => {
      observed = { executable, argv, cwd: options.cwd };
      return { stdout: JSON.stringify({
        status: 'SUCCESS',
        response: '```json\\n{"challenge":"agy-test-challenge","activationToken":"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"}\\n```',
      }) };
    },
  });

  assert.equal(result.status, 'pass');
  assert.equal(observed.executable, 'agy');
  assert.equal(observed.cwd, await realpath(workspace));
  assert.ok(observed.argv?.includes('--sandbox'));
  assert.ok(observed.argv?.includes('plan'));
  assert.equal(observed.argv?.includes('--model'), false, 'Agy keeps its own model, which its installed version knows');
  assert.equal(observed.argv?.includes('--dangerously-skip-permissions'), false);
  assert.match(String(observed.argv?.[2]), /^\/dharma-remediation/);
  assert.doesNotMatch(String(observed.argv?.[2]), /sha256:aaaaaaaa/);
});

test('Agy activation attestation lets Agy read the one skill file that it only lists', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-agy-attestation-request-'));
  const skillPath = join(root, 'SKILL.md');
  await writeFile(skillPath, 'Dharma activation token: `sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`\n');
  let argv: string[] = [];
  let timeout = 0;
  await attestAgySkillActivation({
    skillId: 'dharma-remediation',
    skillPath,
    workspace: root,
    challenge: 'agy-test-challenge',
    execute: async (_executable, args, options) => { argv = args; timeout = options.timeout; return { stdout: '{}' }; },
  });
  const prompt = String(argv[2]);
  assert.doesNotMatch(prompt, /Do not use tools/, 'Agy 1.6 shows its model only where the skill is, not its text');
  assert.match(prompt, /read only its SKILL\.md from your list of installed skills/);
  assert.match(prompt, /Use no other tool and read no other file/);
  assert.match(prompt, /If the skill is not in your list, leave activationToken empty/);
  assert.equal(prompt.includes(root), false, 'the request must not say where the file is');
  const printSeconds = Number(String(argv[argv.indexOf('--print-timeout') + 1]).replace(/s$/, ''));
  assert.ok(printSeconds >= 180, `Agy needed up to 100 seconds with its own model, the limit is ${printSeconds}`);
  assert.ok(timeout > printSeconds * 1_000, 'Agy reports its own timeout before the process is stopped');
});

test('Agy activation attestation uses a model that the environment names', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-agy-attestation-model-'));
  const skillPath = join(root, 'SKILL.md');
  await writeFile(skillPath, 'Dharma activation token: `sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`\n');
  let argv: string[] = [];
  await attestAgySkillActivation({
    skillId: 'dharma-remediation',
    skillPath,
    workspace: root,
    env: { DHARMA_AGY_ATTEST_MODEL: 'example-model' },
    execute: async (_executable, args) => { argv = args; return { stdout: '{}' }; },
  });
  assert.equal(argv[argv.indexOf('--model') + 1], 'example-model');
});

test('Agy activation attestation fails closed on a mismatched content token', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-agy-attestation-mismatch-'));
  const skillPath = join(root, 'SKILL.md');
  await writeFile(skillPath, 'Dharma activation token: `sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa`\n');
  const result = await attestAgySkillActivation({
    skillId: 'dharma-remediation',
    skillPath,
    workspace: root,
    challenge: 'agy-test-challenge',
    execute: async () => ({ stdout: JSON.stringify({
      status: 'SUCCESS',
      response: '{"challenge":"agy-test-challenge","activationToken":"sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"}',
    }) }),
  });
  assert.equal(result.status, 'fail');
  assert.equal(result.details, 'Agy returned an activation token that does not match the installed signed skill.');
});

test('Agy does not report content attestation for an empty clear bundle', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-agy-empty-attestation-'));
  const result = await attestAgySkillBundleActivation({
    bundle: {
      schema: 'dharma.skill-bundle/v2',
      bundleId: 'bundle_clear',
      organizationId: 'org_test',
      version: '0.0.0',
      operation: 'clear',
      riskClass: 'R0',
      targetSelectors: {
        organizationAgentIds: [],
        deviceIds: [],
        workspaceIds: [],
        providers: ['agy'],
      },
      activationPolicy: 'next_session',
      rollbackBundleId: null,
      evaluationReceiptId: 'evaluation_clear',
      bundleHash: 'unused-by-attestation',
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      skills: [],
      signature: 'unused-by-attestation',
    },
    nativeSkillDirectory: root,
    workspace: root,
  });

  assert.equal(result.status, 'unavailable');
  assert.equal(result.details, 'The signed bundle contains no Agy skill content to attest.');
});

test('native bootstrap installation isolates provider failures during onboarding', async () => {
  const result = await installAvailableNativeAgentFabricBootstraps({
    providers: [
      { provider: 'codex', skillInstall: 'available' },
      { provider: 'claude', skillInstall: 'unavailable' },
      { provider: 'agy', skillInstall: 'partial' },
    ],
    workspace: '/workspace',
    workspaceId: 'workspace_test',
    organizationId: 'org_test',
    hqUrl: 'https://www.dharma-ai.io',
    install: async (input) => {
      if (input.provider === 'agy') throw new Error('Agy plugin registration failed.');
      return {
        provider: input.provider,
        nativeSkillDirectory: '/skills',
        skillPath: '/skills/SKILL.md',
        activation: 'next_session',
        verified: true,
        projectPermissions: null,
      };
    },
  });
  assert.deepEqual(result.installed.map((item) => item.provider), ['codex']);
  assert.deepEqual(result.failures, [{
    provider: 'agy',
    code: 'native_skill_install_failed',
    message: 'Agy plugin registration failed.',
  }]);
});

test('evidence preview counts native turns without disclosing paths or prompt bodies', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dharma-cli-preview-'));
  const workspace = join(root, 'repo');
  const sessions = join(root, 'sessions');
  await mkdir(workspace);
  await mkdir(sessions);
  const canonicalWorkspace = await realpath(workspace);
  await writeFile(join(sessions, 'desktop.jsonl'), [
    { type: 'session_meta', payload: { cwd: canonicalWorkspace }, timestamp: '2026-08-03T01:00:00Z' },
    { type: 'turn_context', payload: { turn_id: '019fcaab-6c8e-7432-bfb7-fc63efa3d728', cwd: canonicalWorkspace }, timestamp: '2026-08-03T01:00:01Z' },
    { type: 'event_msg', payload: { type: 'user_message', message: 'private prompt body' }, timestamp: '2026-08-03T01:00:02Z' },
  ].map((value) => JSON.stringify(value)).join('\n'));
  const result = await run([
    'evidence', 'preview', '--workspace', workspace, '--provider', 'codex', '--source-root', sessions,
  ]) as Record<string, unknown>;
  const encoded = JSON.stringify(result);
  assert.equal(result.trajectoryCount, 1);
  assert.deepEqual(result.automaticDisclosure, {
    ready: false,
    reason: 'Add --policy <path> to calculate exact automatic-capsule bytes and content classes before sync.',
    disclosureClass: 'automatic_capsule',
    rawProviderBytesUploaded: 0,
    syncRequiresExplicitFlag: true,
  });
  assert.equal(encoded.includes(root), false);
  assert.equal(encoded.includes('private prompt body'), false);
});

test('accepted trajectory head validates the exact requested immutable revision', () => {
  const trajectoryId = '11111111-1111-4111-8111-111111111111';
  assert.deepEqual(acceptedTrajectoryHead({
    trajectoryId,
    head: { revision: 7, capsuleHash: `sha256:${'a'.repeat(64)}` },
  }, trajectoryId), { revision: 7, capsuleHash: `sha256:${'a'.repeat(64)}` });
  assert.equal(acceptedTrajectoryHead({ trajectoryId, head: null }, trajectoryId), null);
  assert.throws(() => acceptedTrajectoryHead({ trajectoryId: 'other', head: null }, trajectoryId), /does not match/);
  assert.throws(() => acceptedTrajectoryHead({ trajectoryId, head: { revision: 0, capsuleHash: 'bad' } }, trajectoryId), /invalid/);
});

test('task response preview extracts the final agent message and removes secrets', () => {
  const receipt = {
    taskId: 'task', status: 'completed' as const, worktree: '/private/worktree', branch: 'dharma/task/task',
    startedAt: '2026-08-04T00:00:00Z', completedAt: '2026-08-04T00:00:01Z',
    commandResults: [{
      commandId: 'provider.codex', exitCode: 0, signal: null, timedOut: false,
      stdout: [
        JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'First draft' } }),
        JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Architecture summary. api_key=secret-secret-secret' } }),
      ].join('\n'),
      stderr: '', stdoutSha256: `sha256:${'1'.repeat(64)}`, stderrSha256: `sha256:${'0'.repeat(64)}`,
    }],
  };
  const preview = taskResponsePreview(receipt);
  assert.match(preview?.text || '', /Architecture summary/);
  assert.equal(preview?.text.includes('secret-secret-secret'), false);
  assert.ok((preview?.redactedValues || 0) >= 1);
});

test('provider response extraction recognizes the supported Agy success envelope', () => {
  assert.equal(
    responseTextFromEvent({ status: 'SUCCESS', response: 'dharma-agent-fabric' }),
    'dharma-agent-fabric',
  );
  assert.equal(responseTextFromEvent({ status: 'ERROR', response: 'ignored' }), null);
});

test('task response preview exposes bounded Agy success output', () => {
  const receipt = {
    taskId: 'task', status: 'completed' as const, worktree: '/private/worktree', branch: 'dharma/task/task',
    startedAt: '2026-08-16T00:00:00Z', completedAt: '2026-08-16T00:00:01Z',
    commandResults: [{
      commandId: 'provider.agy', exitCode: 0, signal: null, timedOut: false,
      stdout: JSON.stringify({ status: 'SUCCESS', response: 'Agy answer. api_key=secret-secret-secret' }),
      stderr: '', stdoutSha256: `sha256:${'1'.repeat(64)}`, stderrSha256: `sha256:${'0'.repeat(64)}`,
    }],
  };
  const preview = taskResponsePreview(receipt);
  assert.match(preview?.text || '', /Agy answer/);
  assert.equal(preview?.text.includes('secret-secret-secret'), false);
  assert.ok((preview?.redactedValues || 0) >= 1);
});

test('signed task receipt becomes a deterministic provider session for candidate evidence', () => {
  const task = {
    schema: 'dharma.task/v1' as const,
    taskId: '11111111-1111-4111-8111-111111111111', organizationId: 'org_test', workspaceId: 'workspace_test',
    taskType: 'evaluation_retest' as const,
    target: { deviceId: '22222222-2222-4222-8222-222222222222', provider: 'codex' as const },
    skillBundle: { bundleId: '77777777-7777-4777-8777-777777777777', bundleHash: `sha256:${'a'.repeat(64)}` },
    instructions: 'Evaluate the held-out case.', requiredSkills: [],
    authority: { readPaths: ['.'], writePaths: [], commands: [{ commandId: 'provider.codex' }], network: 'deny', git: 'read_only' as const },
    execution: { isolation: 'git_worktree' as const, timeoutSeconds: 60, leaseSeconds: 120, maximumConcurrentAgents: 1 },
    acceptance: { commands: [], requiredArtifacts: [] },
    budget: { mode: 'byok_local' as const, maximumDharmaCostCents: 0 },
    createdAt: '2026-08-16T01:00:00.000Z', expiresAt: '2026-08-16T01:05:00.000Z', nonce: 'nonce', signature: null,
  };
  const receipt = {
    taskId: task.taskId, status: 'completed' as const, worktree: '/private/worktree', branch: 'dharma/task/test',
    startedAt: '2026-08-16T01:00:01.000Z', completedAt: '2026-08-16T01:00:02.000Z',
    commandResults: [{
      commandId: 'provider.codex', exitCode: 0, signal: null, timedOut: false,
      stdout: 'bounded result', stderr: '',
      stdoutSha256: `sha256:${'1'.repeat(64)}`, stderrSha256: `sha256:${'0'.repeat(64)}`,
    }],
  };
  const session = taskReceiptSession(task, receipt, '/workspace');
  assert.equal(session.sessionId, `dharma-task-${task.taskId}`);
  assert.equal(session.endedAt, receipt.completedAt);
  assert.equal(session.records[0]?.native.taskId, task.taskId);
  assert.equal(session.records[0]?.kind, 'user_message');
  assert.equal(session.records[0]?.native.type, 'user_message');
  assert.equal(session.records[0]?.native.role, 'user');
  assert.equal(session.records[0]?.native.content, task.instructions);
  assert.equal(session.records[0]?.timestamp, receipt.startedAt);
  assert.equal(session.records[0]?.sourcePath, 'dharma-task-receipt');
  assert.equal(session.records[1]?.kind, 'agent_message');
  assert.equal(session.records[1]?.native.content, 'bounded result');
  assert.equal(JSON.stringify(session.records[0]?.native).includes('/workspace'), false);
  assert.equal(JSON.stringify(session.records[0]?.native).includes('/private/worktree'), false);
});

test('signed Claude task receipt retains tool call, result, and final answer ordering', () => {
  const task = {
    schema: 'dharma.task/v1' as const,
    taskId: '11111111-1111-4111-8111-111111111119', organizationId: 'org_test', workspaceId: 'workspace_test',
    taskType: 'evaluation_retest' as const,
    target: { deviceId: '22222222-2222-4222-8222-222222222222', provider: 'claude' as const },
    skillBundle: { bundleId: '77777777-7777-4777-8777-777777777777', bundleHash: `sha256:${'a'.repeat(64)}` },
    instructions: 'Read package.json before answering.', requiredSkills: [],
    authority: { readPaths: ['package.json'], writePaths: [], commands: [{ commandId: 'provider.claude' }], network: 'deny', git: 'read_only' as const },
    execution: { isolation: 'git_worktree' as const, timeoutSeconds: 60, leaseSeconds: 120, maximumConcurrentAgents: 1 },
    acceptance: { commands: [], requiredArtifacts: [] },
    budget: { mode: 'byok_local' as const, maximumDharmaCostCents: 0 },
    createdAt: '2026-08-18T18:00:00.000Z', expiresAt: '2026-08-18T18:05:00.000Z', nonce: 'nonce', signature: null,
  };
  const stdout = [
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 'tool-1', name: 'Read', input: { file_path: 'package.json' } }] } },
    { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'observed package' }] } },
    { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'Observed answer.' }] } },
    { type: 'result', subtype: 'success', result: 'Observed answer.' },
  ].map((value) => JSON.stringify(value)).join('\n');
  const receipt = {
    taskId: task.taskId, status: 'completed' as const, worktree: '/private/worktree', branch: 'dharma/task/test',
    startedAt: '2026-08-18T18:00:01.000Z', completedAt: '2026-08-18T18:00:02.000Z',
    commandResults: [{
      commandId: 'provider.claude', exitCode: 0, signal: null, timedOut: false, stdout, stderr: '',
      stdoutSha256: `sha256:${'1'.repeat(64)}`, stderrSha256: `sha256:${'0'.repeat(64)}`,
    }],
  };

  const session = taskReceiptSession(task, receipt, '/workspace');
  assert.deepEqual(session.records.map((record) => record.kind), [
    'user_message', 'tool_call', 'tool_result', 'agent_message',
  ]);
  assert.equal(session.records[1]?.native.taskId, task.taskId);
  assert.equal(session.records[2]?.native.commandId, 'provider.claude');
  assert.equal(session.records[3]?.native.content, 'Observed answer.');
});

test('signed A2A task evidence records the same structured instructions sent to the provider', () => {
  const task = {
    schema: 'dharma.task/v1' as const,
    taskId: '11111111-1111-4111-8111-111111111112', organizationId: 'org_test', workspaceId: 'workspace_test',
    taskType: 'a2a_handoff' as const,
    target: { deviceId: '22222222-2222-4222-8222-222222222222', provider: 'agy' as const },
    skillBundle: { bundleId: '77777777-7777-4777-8777-777777777777', bundleHash: `sha256:${'a'.repeat(64)}` },
    source: { taskId: '00000000-0000-4000-8000-000000000001', endpointId: 'source-endpoint' },
    stateEnvelope: {
      intent: 'Resolve a bounded implementation question.',
      evidence_used: ['trace:example'],
      known_state: { finding: 'The failing check is isolated.' },
      unknown_or_missing_state: ['Deployment authority is not granted.'],
      allowed_next_actions: ['inspect'],
      blocked_actions: ['deploy'],
      decision_authority: 'read_only',
      tool_results: [],
    },
    evidenceReferences: [{
      trajectoryId: '33333333-3333-4333-8333-333333333333',
      revision: 1,
      capsuleHash: `sha256:${'b'.repeat(64)}`,
    }],
    instructions: 'Inspect the signed handoff and return a bounded recommendation.', requiredSkills: [],
    authority: { readPaths: ['.'], writePaths: [], commands: [{ commandId: 'provider.agy' }], network: 'deny', git: 'read_only' as const },
    execution: { isolation: 'git_worktree' as const, timeoutSeconds: 60, leaseSeconds: 120, maximumConcurrentAgents: 1 },
    acceptance: { commands: [], requiredArtifacts: [] },
    budget: { mode: 'byok_local' as const, maximumDharmaCostCents: 0 },
    createdAt: '2026-08-16T01:00:00.000Z', expiresAt: '2026-08-16T01:05:00.000Z', nonce: 'nonce', signature: null,
  };
  const receipt = {
    taskId: task.taskId, status: 'completed' as const, worktree: '/private/worktree', branch: 'dharma/task/test',
    startedAt: '2026-08-16T01:00:01.000Z', completedAt: '2026-08-16T01:00:02.000Z',
    commandResults: [{
      commandId: 'provider.agy', exitCode: 0, signal: null, timedOut: false,
      stdout: 'bounded result', stderr: '',
      stdoutSha256: `sha256:${'1'.repeat(64)}`, stderrSha256: `sha256:${'0'.repeat(64)}`,
    }],
  };
  const session = taskReceiptSession(task, receipt, '/workspace');
  const content = String(session.records[0]?.native.content);
  assert.match(content, /^Inspect the signed handoff/);
  assert.match(content, /<dharma_a2a_context>/);
  assert.match(content, /Deployment authority is not granted/);
  assert.match(content, /"blocked_actions": \[\n      "deploy"/);
  assert.equal(content.includes('/workspace'), false);
  assert.equal(content.includes('/private/worktree'), false);
});

test('task execution requires the signed bundle pin to match the active native bundle', () => {
  const pin = { bundleId: 'bundle-1', bundleHash: `sha256:${'a'.repeat(64)}` };
  const active = { bundleId: 'bundle-1', bundleHash: pin.bundleHash };
  assert.doesNotThrow(() => assertTaskSkillPin(pin, active));
  assert.doesNotThrow(() => assertTaskSkillPin(null, null));
  assert.throws(
    () => assertTaskSkillPin(pin, { ...active, bundleId: 'bundle-2' }),
    /does not match the active local bundle \(task=bundle-1, local=bundle-2\)/,
  );
  assert.throws(() => assertTaskSkillPin(undefined as never, active), /missing its signed/);
  assert.throws(() => assertTaskSkillPin({ ...pin, bundleHash: 'invalid' }, active), /hash is invalid/);
  assert.throws(
    () => assertTaskSkillPin(pin, { ...active, bundleHash: `sha256:${'b'.repeat(64)}` }),
    /hash does not match the active local bundle/,
  );
  assert.equal(taskSkillPinFailureCode(new Error('Task skill bundle does not match the active local bundle.')), 'skill_bundle_mismatch');
  assert.equal(taskSkillPinFailureCode(new Error('Task skill bundle hash is invalid.')), 'skill_bundle_hash_invalid');
});

test('recovered signed-task evidence is bound to its registered workspace policy', () => {
  const workspace = { workspaceId: 'workspace-a', organizationId: 'org-a' };
  assert.doesNotThrow(() => assertRecoveredTaskWorkspacePolicy({
    recoveryWorkspaceId: 'workspace-a',
    workspace,
    policy: { organizationId: 'org-a', serverAuthorization: undefined },
  }));
  assert.throws(() => assertRecoveredTaskWorkspacePolicy({
    recoveryWorkspaceId: 'workspace-b',
    workspace,
    policy: { organizationId: 'org-a', serverAuthorization: undefined },
  }), /does not match its registered workspace/);
  assert.throws(() => assertRecoveredTaskWorkspacePolicy({
    recoveryWorkspaceId: 'workspace-a',
    workspace,
    policy: { organizationId: 'org-b', serverAuthorization: undefined },
  }), /does not authorize its workspace/);
});

test('a signed task executes only under its own registered workspace policy', () => {
  const task = { organizationId: 'org-a', workspaceId: 'workspace-a' } as const;
  const workspace = { organizationId: 'org-a', workspaceId: 'workspace-a' };
  assert.doesNotThrow(() => assertTaskWorkspacePolicy({
    task,
    workspace,
    policy: { organizationId: 'org-a', serverAuthorization: undefined },
  }));
  assert.throws(() => assertTaskWorkspacePolicy({
    task,
    workspace,
    policy: { organizationId: 'org-a', serverAuthorization: { workspaceId: 'workspace-b' } as never },
  }), /does not match the signed task/);
  assert.throws(() => assertTaskWorkspacePolicy({
    task: { ...task, workspaceId: 'workspace-b' },
    workspace,
    policy: { organizationId: 'org-a', serverAuthorization: undefined },
  }), /does not match the signed task/);
});
