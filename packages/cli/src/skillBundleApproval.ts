import type { SkillBundle } from '@dharma-ai-labs/agent-fabric-skill-manager';

/**
 * The approval id for the skill manager: the one a person gave, or for R3 the approval an administrator recorded in the
 * bundle. It proves nothing by itself; installSkillBundle verifies the signature over it before it installs anything.
 */
export function organizationApprovalIdFor(bundle: SkillBundle, given?: string): string | undefined {
  if (given || bundle.riskClass !== 'R3') return given;
  const approval = (bundle as { organizationApproval?: { id?: unknown; approvedAt?: unknown } | null }).organizationApproval;
  return typeof approval?.id === 'string' && approval.id && typeof approval.approvedAt === 'string'
    && Number.isFinite(Date.parse(approval.approvedAt)) ? approval.id : undefined;
}
