# Organization control agent

Use the organization control agent for organization-scoped inspection,
planning, and bounded orchestration. It is a managed Agent Fabric endpoint, so
its own messages, tool proposals, usage, and trajectories are auditable.

## Conversations

`fabric_control_agent_create_session`, `fabric_control_agent_send_message` and
`fabric_control_agent_list_events` create a conversation, send a message and
read its events. Sending a message is a metered managed run, so confirm it
first. `fabric_control_agent_list_sessions` lists conversations: a member sees
only the conversations they created, and organization owners and admins see
every conversation in the organization.

## Proposals and approvals

Paid or mutating actions the agent suggests are stored as proposals. Inspect
the proposal's exact action, target, authority class, estimated cost, and
source links before deciding. An organization admin makes the final decision,
in the Dharma portal or with the tool that matches the proposal. The server
rechecks role, scope, feature flag, idempotency, and action policy.

## Authority boundary

- No browser or local client calls a private GCP, model, RAG, or worker URL.
- No tool returns provider credentials, cloud identities, or unrestricted
  filesystem data.
- Cross-agent work is a signed, expiring, task-bound request to an authorized
  endpoint. There is no direct shell tool. A dispatched task goes to the
  endpoint's coding agent, which may run shell commands inside its own sandbox
  under the device's local policy.
- R3 and R4 remediation and destructive operations remain organization-admin
  approved.
- If the control-agent capability is disabled or the organization is not
  allowlisted, report that state instead of simulating a result.
