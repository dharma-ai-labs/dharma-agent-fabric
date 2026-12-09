# Organization control agent

Use the organization control agent for organization-scoped inspection,
planning, and bounded orchestration. It is a managed Agent Fabric endpoint, so
its own messages, tool proposals, usage, and trajectories are auditable.

## From an enrolled local device

```text
dharma assistant chat --message "Summarize the newest failure family" --confirm
dharma assistant history
dharma assistant status --session-id <session-id>
```

`chat` is a metered managed run and therefore requires `--confirm`. The CLI
uses the enrolled device signature; do not add an organization bearer token to
the command or prompt.

## Proposals and approvals

In Claude Code and Codex, the plugin's `fabric_control_agent_create_session`,
`fabric_control_agent_send_message` and `fabric_control_agent_list_events`
tools create a conversation, send a message and read its events. Sending a
message is a metered managed run, so confirm it first. In ChatGPT, use the
control agent from the Dharma portal or the Agent Fabric CLI. The ChatGPT app
does not offer the tools that create a conversation, send a message or read
its events. In ChatGPT, `fabric_control_agent_list_sessions` lists
conversations and opens one: a member sees only the conversations they
created, and organization owners and admins see every conversation in the
organization. Paid or mutating actions the agent suggests are stored as
proposals. Inspect the proposal's exact action, target, authority class,
estimated cost, and source links before deciding.

```text
dharma assistant approve --session-id <session-id> --tool-call-id <tool-call-id>
dharma assistant reject --session-id <session-id> --tool-call-id <tool-call-id>
```

These commands open the authenticated Dharma portal at the selected proposal.
They do not approve or reject it from the command line. An organization admin
must make the final decision in the portal, where the server rechecks role,
scope, feature flag, idempotency, and action policy.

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
