import {types} from 'node:util';
import type {OnboardingStage} from './onboardingStage.js';
import {isNamedSessionStartupPhaseFailure} from './namedSessionStartupDiagnostic.js';

const stages: readonly OnboardingStage[] = ['local_skill_inventory', 'first_learning_preview',
  'first_learning_sync', 'package_snapshot', 'package_publication', 'role_registration',
  'native_skill_install', 'relay_start', 'autostart', 'named_session', 'readiness'];
const categories = new Set(['codex_setup_host_scope_unavailable', 'codex_setup_host_source_mismatch',
  'codex_setup_host_operation_failed', 'codex_setup_execution_lease_unavailable',
  'setup_session_sender_unavailable', 'setup_session_scope_changed', 'setup_session_invalid',
  'setup_session_start_unconfirmed', 'setup_session_owner_unconfirmed', 'setup_runtime_first_learning_unconfirmed',
  'setup_session_receiver_timeout', 'setup_session_accepted_unconfirmed',
  'setup_session_authorization_unconfirmed', 'setup_session_scope_unavailable', 'setup_session_owner_unavailable',
  'setup_runtime_route_unqualified', 'setup_runtime_contract_changed', 'setup_runtime_identity_unconfirmed',
  'setup_runtime_repository_unconfirmed', 'setup_runtime_policy_changed', 'setup_runtime_package_unconfirmed',
  'setup_runtime_role_unconfirmed', 'setup_runtime_session_unconfirmed', 'setup_runtime_startup_unconfirmed',
  'setup_runtime_process_unconfirmed', 'setup_runtime_poll_unconfirmed', 'setup_runtime_package_changed',
  'setup_runtime_process_changed', 'setup_runtime_state_unconfirmed', 'setup_readiness_invalid',
  'setup_readiness_context_unconfirmed', 'setup_readiness_lease_invalid', 'setup_readiness_persistence_unconfirmed',
  'setup_runtime_startup_changed', 'setup_execution_unconfirmed', 'setup_operation_conflict',
  'setup_operation_integrity_failed', 'named_session_readiness_unavailable',
  'named_session_readiness_scope_mismatch', 'named_session_startup_failed',
  'named_session_startup_setup_child_unavailable', 'named_session_startup_registration_invalid',
  'named_session_startup_provider_authentication_required', 'named_session_startup_workspace_write_not_authorized',
  'named_session_startup_trust_scope_mismatch', 'named_session_startup_sandbox_unqualified',
  'named_session_startup_child_spawn_failed', 'named_session_startup_child_exited', 'named_session_startup_child_failed',
  'named_session_startup_not_relay_owned',
  'shared_repository_pending', 'shared_repository_blocked', 'named_session_pending',
  'first_learning_pending', 'role_registration_pending', 'synchronization_pending',
  'autostart_pending', 'repository_source_authorization_required', 'approve_device',
  'setup_secure_store_unavailable', 'setup_vault_unavailable', 'named_session_os_transport_invalid',
  'codex_setup_intent_expired', 'setup_systemd_user_unavailable', 'setup_relay_identity_store_unavailable',
  'setup_approval_expired',
  'workspace_authorization_replay_superseded', 'workspace_authorization_replay_state_invalid',
  'workspace_authorization_replay_failed', 'setup_session_post_commit_unconfirmed', 'setup_session_timing_unavailable',
  'named_session_native_skill_invalid', 'connection_anchor_busy', 'connection_anchor_lock_unavailable',
  'relay_retry_after_recovery', 'relay_response_timeout', 'relay_connect_timeout',
  'workspace_policy_materialization_failed', 'workspace_policy_activation_failed', 'evidence_capture_failed',
  // Fixed refusals of the named-session start and readiness steps.
  'codex_session_sandbox_unqualified', 'named_session_action_invalid', 'named_session_already_running',
  'named_session_audit_scope_mismatch', 'named_session_audit_unavailable', 'named_session_binding_unavailable',
  'named_session_child_owner_conflict', 'named_session_context_integrity_failed', 'named_session_disabled',
  'named_session_fence_invalid', 'named_session_maintenance_unavailable', 'named_session_native_skill_unavailable',
  'named_session_provider_authentication_required', 'named_session_quiesced', 'named_session_registration_invalid',
  'named_session_repository_state_consent_changed', 'named_session_runtime_version_unavailable',
  'named_session_scope_mismatch', 'named_session_startup_busy', 'named_session_thread_invalid',
  'named_session_trust_scope_mismatch', 'named_session_work_invalid']);
// Their fixes say that setup claimed nothing, so only a refusal reported as startup_preflight:<code> gets them.
const startupRefusals = new Set(['autostart_conflict', 'relay_runtime_upgrade_required', 'relay_workspace_conflict',
  'wsl_host_startup_unavailable', 'startup_preflight_unavailable'].map(code => `startup_preflight:${code}`));

export interface CodexSetupFailureDiagnostic {
  readonly schema: 'dharma.codex-setup-failure-diagnostic/v1';
  readonly stage: OnboardingStage | 'bootstrap' | 'completion';
  readonly category: string;
}
export type CodexSetupFailureObserver = (failure: Readonly<CodexSetupFailureDiagnostic>) => void;

/** Fixed classifications only: no messages, causes, commands or private values leave this function. */
export function classifyCodexSetupFailure(error: unknown,
  fallback: 'bootstrap' | 'completion'): Readonly<CodexSetupFailureDiagnostic> {
  const safeFallback = fallback === 'completion' ? 'completion' : 'bootstrap';
  let stage: CodexSetupFailureDiagnostic['stage'] = safeFallback, category = 'setup_runtime_unclassified';
  const seen = new Set<object>();
  for (let depth = 0; depth < 4; depth++) {
    if (!error || typeof error !== 'object' || types.isProxy(error) || seen.has(error)) break;
    seen.add(error);
    const message = Object.getOwnPropertyDescriptor(error, 'message');
    if (message && Object.hasOwn(message, 'value') && typeof message.value === 'string') {
      if (stage === safeFallback) {
        const found = stages.find(value => message.value.startsWith(`agent_fabric_onboarding_${value}:`));
        if (found) stage = found;
      }
      if (category === 'setup_runtime_unclassified'
        && (categories.has(message.value) || isNamedSessionStartupPhaseFailure(message.value))) category = message.value;
      if (category === 'setup_runtime_unclassified' && startupRefusals.has(message.value)) {
        category = message.value.slice('startup_preflight:'.length);
      }
    }
    const cause = Object.getOwnPropertyDescriptor(error, 'cause');
    error = cause && Object.hasOwn(cause, 'value') ? cause.value : undefined;
  }
  return Object.freeze({schema: 'dharma.codex-setup-failure-diagnostic/v1', stage, category});
}

export function reportCodexSetupFailure(observer: CodexSetupFailureObserver | undefined,
  error: unknown, fallback: 'bootstrap' | 'completion'): void {
  if (typeof observer !== 'function') return;
  try {
    const reported: unknown = observer(classifyCodexSetupFailure(error, fallback));
    if (reported !== undefined) void Promise.resolve(reported).catch(() => {});
  } catch { /* Diagnostics cannot change admission or cleanup. */ }
}
