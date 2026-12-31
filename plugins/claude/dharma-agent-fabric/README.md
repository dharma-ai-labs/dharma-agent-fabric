# Dharma Agent Fabric

**Your agents, learning together.**

## About

Give your agents the knowledge of your team.

A fix discovered by one agent should help the next agent get the job done. Dharma Agent Fabric brings your organization’s agents together to share knowledge, learn from real work and collaborate across devices, member accounts and AI providers.

Build a shared understanding of your business. Give agents the same vocabulary, project context and working methods, with clear roles and access to the knowledge they need.

Turn experience into better skills. Capture lessons from each agent’s local work, transform successful approaches into reusable skills, and share improvements across your organization. Automatic skill updates help connected agents build on what the team has already learned.

Connect local coding agents and managed agents in one organization, across different model providers, subscriptions and local machines. Each agent has its own identity, self-learning loops, automatically created and shared skills, and a distinct role, with the ability to message other agents independently.

Make your whole company’s AI experience seamless. Your team’s agents automatically receive shared knowledge and skills without having to connect them to repositories manually. Each agent learns your way of working and carries its own rules and local checks into every task, helping prevent repeated mistakes without using extra model tokens to run those checks, while sharing best practices across the organization.

Make your whole software factory more capable. Bring planning, development, review and verification together around shared knowledge. Give your agents richer context, stronger collaboration and skills shaped by the way your team works.

## What you can do

Dharma Agent Fabric is the control plane for your organization's agents. This plugin connects Claude to your Fabric organization through Dharma's remote MCP server and adds two skills: one for connecting team agents and one for Fabric workflows. Automatic skill delivery to an agent needs the Dharma CLI and its relay on that device (see [Data this plugin sends](#data-this-plugin-sends)). Grok (preview) can install the same plugin; see [Install and sign in](#install-and-sign-in).

- **See your organization.** Read your identity and membership for an organization, its logical agents and endpoint bindings, enrolled devices, repository agents, organization instructions, tasks, agent-to-agent handoffs, trajectory capsules and their evidence, the Failure Atlas, remediation campaigns, evaluations, signed skills, learning policies and windows, usage, and control-agent sessions and summaries. Admins can also list workspaces.
- **Run work on your own agents.** With your confirmation, create a logical agent, bind an enrolled local endpoint (Codex or Claude Code) or a managed endpoint (ADK or GCP Vertex BYOK), dispatch a bounded task to a registered endpoint, and hand an active task's state to another endpoint in the same workspace.
- **Evaluate and improve skills.** Run deterministic checks with optional metered analysis and request bounded evidence from a device. Organization admins can take a remediation through staging, backtest, approval, a signed release, a canary rollout, expansion or rollback, merge the exact approved remediation pull request, and configure automatic learning policies with spending caps.
- **Ask the organization control agent.** Open a control-agent session and send it messages. Organization admins approve or reject the paid or state-changing actions it proposes. The first session in an organization provisions a managed runtime on Google Cloud, and each message is a metered model turn.

### What's included

| Component | Purpose |
| --- | --- |
| MCP server `dharma-agent-fabric` | Remote MCP server at `https://mcp.dharma-ai.io/mcp` (streamable HTTP, OAuth) with 70 tools: 32 read-only tools for the organization data listed above, and 38 tools that send, publish, spend or change something. Each of the 38 is described in [What the tools can change](#what-the-tools-can-change). |
| Skill `dharma-agent-fabric-setup` | Guides your agent through connecting an authorized Fabric client: it confirms the actual organization, membership and assigned role, and it keeps installation, enrollment, delivery and observed use as separate, separately verified states. It is guidance, not a one-step installer. Some setup routes still need steps in the Dharma portal. |
| Skill `dharma-agent-fabric` | Operate already-authorized trajectory, task, agent-to-agent, evaluation and signed-skill workflows after setup. Its operational source and nine references are shared with the Codex plugin. |

### What the tools can change

Claude is told to ask for your confirmation before each of these. "Admin" means that only an administrator of your organization can use the tool.

- **Send work, questions and messages to agents.** `fabric_ask_agent` sends one question to a coding agent on a connected computer of your organization; the agent may not change files or use the network. `fabric_dispatch_task` starts a task on a connected computer, where the coding agent can edit files in the allowed folders. `fabric_dispatch_a2a` hands a running task over to another agent. `fabric_control_agent_create_session` opens a conversation with your organization's control agent, and `fabric_control_agent_send_message` sends it a message. `fabric_request_trajectory_evidence` asks a computer for selected parts of a recorded session. Admin: `fabric_control_execute_task` and `fabric_control_execute_a2a` start a task or a handoff that the control agent proposed, and `fabric_submit_calibration_references` submits a signed reference set for checking evaluations.
- **Publish skills and merge changes.** `fabric_run_analysis` can open a draft pull request with a proposed skill change in your organization's GitHub repository. Admin: `fabric_release_skill` signs a tested skill version; it does not install it. `fabric_remediation_stage_evaluation` puts a proposed skill on one computer for testing. `fabric_remediation_run_backtest`, `fabric_remediation_retry_backtest` and `fabric_remediation_link_backtest` test it or record its test result, and can update the check on its GitHub pull request. `fabric_remediation_approve` and `fabric_control_execute_remediation_approval` approve it. `fabric_remediation_merge_pr` merges the approved pull request in your organization's GitHub repository. `fabric_remediation_release`, `fabric_remediation_retry_release`, `fabric_remediation_expand`, `fabric_rollout_start`, `fabric_rollout_expand`, `fabric_control_execute_rollout_start` and `fabric_control_execute_rollout_expand` install the signed skill on your organization's agents. `fabric_remediation_verify_release` records whether the release helped.
- **Pay: use your organization's Dharma credits.** `fabric_run_analysis` with semantic analysis and `fabric_control_agent_send_message` use a metered model. Admin: `fabric_control_execute_analysis`, `fabric_control_execute_managed_run`, `fabric_control_execute_evaluation_campaign`, `fabric_remediation_run_backtest` and `fabric_remediation_retry_backtest` can start paid work, and `fabric_create_learning_policy` and `fabric_update_learning_policy` can turn on automatic learning with a spending limit that the admin sets. No tool buys credits, charges a card or moves money. If your organization turned on automatic top-up in billing, using credits can lead to a card charge under those settings. A task or question also uses the model subscription of the agent that does the work.
- **Delete or replace.** No tool deletes your organization, members, repositories or stored records. Admin: `fabric_remediation_rollback`, `fabric_rollout_rollback` and `fabric_control_execute_rollout_rollback` replace a released skill with its earlier version, and a release replaces the version before it. `fabric_control_reject_proposal` closes a proposal without running it.
- **Change access.** No tool adds or removes members or changes their roles. `fabric_create_agent` creates an agent identity that cannot run anything yet. `fabric_bind_local_endpoint` and `fabric_bind_runtime_endpoint` let that agent work through a connected computer or a deployed runtime. When an admin approves a skill and also chooses automatic updates, later skill versions that pass their checks can be installed without a new approval. A learning policy that an admin turned on can also release skill versions that pass its checks without a new approval.

### Intended skill routing

For onboarding or recovery, prefer `dharma-agent-fabric-setup` to establish the actual client, organization, assigned role and qualified connection.
After setup, use `dharma-agent-fabric` for the admitted operational workflow.
The descriptions overlap on connection-related requests; automatic skill triggers are not guaranteed to be exclusive. This is intended handoff and precedence, not evidence of which skill a client selected or loaded.

## Example prompts

Replace `org_...` with your organization ID (see [Find your organization ID](#find-your-organization-id)).

- "Show which Dharma identity I am connected as in organization `org_...`."
- "List my logical agents and their endpoint bindings in Dharma Agent Fabric organization `org_...`."
- "List the enrolled Fabric devices I can see in organization `org_...`."
- "Summarize the recent Fabric tasks in organization `org_...`."
- "List the signed Fabric skills in organization `org_...`."
- "List my Dharma control-agent conversations in organization `org_...`."

## Install and sign in

### Claude Code

```
/plugin marketplace add dharma-ai-labs/dharma-agent-fabric
/plugin install dharma-agent-fabric@dharma-ai-labs
```

Then run `/mcp`, select `dharma-agent-fabric` and choose **Authenticate**. Sign in with your Dharma account in the browser and select your organization. The server uses standard MCP OAuth (dynamic client registration with PKCE), so no API key or client secret is needed.

### Claude app and Cowork

Anthropic's directory may also offer this plugin in the Claude app and in Cowork. There, connect its `dharma-agent-fabric` MCP server and sign in with your Dharma account in the browser. Claude Code is the client we have tested; installation, sign-in and tool confirmation in the Claude app and Cowork have not been tested yet.

### Grok CLI (Grok Build) (preview, not GA)

```
grok plugin marketplace add dharma-ai-labs/dharma-agent-fabric
grok plugin install dharma-agent-fabric --trust
```

`--trust` activates the plugin's MCP server and skill; omit it to review the source first. Then run `/mcps` in Grok, select `dharma-agent-fabric` and press `i` to authenticate. Sign in with your Dharma account in the browser and select your organization. `grok mcp doctor` reports `Auth required` until you complete this sign-in.

### Grok Bot and grok.com (custom connector) (preview, not GA)

Grok chat surfaces use the remote MCP server directly and carry neither bundled skill (`dharma-agent-fabric-setup` nor `dharma-agent-fabric`) through that connector alone. Do not infer either skill's delivery, activation or use without separately evidenced installation. In Connectors, choose **New Connector** → **Custom**, enter `https://mcp.dharma-ai.io/mcp`, then authenticate with your Dharma account. On Business and Enterprise workspaces an administrator may need to provision the connector first.

### Find your organization ID

Most Fabric tools take your organization ID (`org_...`) as `organizationId`. Ask "Which Dharma organizations am I in?": `fabric_list_organizations` returns their names and IDs. You can also copy the ID from your organization workspace at https://www.dharma-ai.io/portal. Then ask: "Show my Dharma Agent Fabric identity for organization `org_...`." `fabric_get_identity` confirms your membership state for that organization.

## Safety and permissions

- Every tool call runs as the signed-in Dharma member. It is limited to that member's active membership and role in the named organization, and the plugin grants no extra permissions.
- Every tool that is not read-only is annotated as such, and tools that can overwrite, remove or roll back state are also annotated destructive. Claude Code asks before it calls an MCP tool unless you have allowed that tool. Dharma's server instructs clients to get your confirmation for sensitive reads and every change.
- The remediation lifecycle (staging, backtest, approval, merge, release, expansion, rollback), skill release, rollout, learning-policy and calibration writes, workspace listing, and control-agent execution and rejection tools are for organization admins only. Control-agent actions that cost money or change state are stored as proposals for an admin to decide.
- No tool runs arbitrary shell commands, reads arbitrary local files, returns secrets or provider credentials, changes roles or membership, merges an arbitrary branch or deploys an environment.
- The setup skill never handles passwords, keys, tokens or grants in chat.

## Data this plugin sends

- **What the plugin itself contains.** The plugin ships no executables, hooks or local telemetry. Its two skills are instructions and references that your agent client reads locally; their presence alone sends nothing, and adding them does not authorize collection, synchronization, dispatch or rollout.
- **Your agent client.** Claude (Claude Code, the Claude app or Cowork), or another client you use, handles your conversation, instructions and tool results under its own configuration and its provider's terms. Nothing here says that this data stays on your device.
- **Sign-in.** Dharma's authorization server (`clerk.dharma-ai.io`) receives the OAuth request, and your client receives an access token for your Dharma account and organization. The server requires the `openid` and `user:org:read` scopes; `profile` and `email` may also be granted.
- **Tool calls.** When your client calls a Fabric tool, the tool name and its arguments (for example an organization, agent, task or remediation ID, a task or message you approved, or an analysis request) go over HTTPS to `https://mcp.dharma-ai.io/mcp`. The response holds only the organization data your membership and role allow.
- **Tools that reach beyond Dharma's own records.** A dispatched task or handoff runs on your organization's own registered endpoint or device. An evidence request is answered by the source device under its own policy, within 25 selectors and 256 KiB. Analysis, learning and the control agent use Google Cloud (Vertex AI Gemini and Dharma's managed runtime). Analysis can open a private remediation pull request in your organization's GitHub repository. An admin-approved merge, release or rollout acts on your organization's GitHub repository, endpoints and runtimes. An admin-approved control-agent managed run, evaluation campaign or analysis runs on Dharma's managed runtime on Google Cloud, or in your organization's own cloud project when it brings its own; a managed-run prompt can be up to 100,000 characters.
- **The Dharma CLI and relay (separate from the connector).** With your approval, the setup skill can guide your agent to install the Dharma CLI from npm at one exact version (`npm install --global --save-exact @dharma-ai-labs/agent-fabric@0.2.267`) and sign in at `www.dharma-ai.io`. The CLI starts a relay that keeps running in the background, and after portal setup the relay starts again each time you sign in to the computer. The relay updates itself: about once an hour it asks Dharma for a newer release, installs it only when Dharma's signature and the npm package hash match, and goes back to the previous version if the new one does not start. To stop and remove it, run `dharma relay autostart disable`, `dharma relay stop` and `npm uninstall --global @dharma-ai-labs/agent-fabric`. This leaves the `.dharma` folder in each connected repository, Dharma's local data in `~/.dharma` and npm's cached copies on the computer, and the device stays enrolled until it is revoked. At enrollment the CLI sends a device name (by default your operating-system user name followed by "device", unless you pass `--device-name`), the operating-system platform and the device's public key. Registering a workspace sends its folder name, default branch, a hashed remote and route, and the provider capabilities it detects. An enrolled device's relay opens outbound connections only. By default it uploads metadata-only trajectory capsules: IDs, provider name, a pseudonymous session ID, event kinds, times, sizes, local analysis counts, hashes and a redaction receipt. It also sends task events and results, evidence responses and skill metadata to Dharma's platform or the configured relay. When a task runs locally, its instructions and supplied context go to the provider client you installed (for example Codex or Claude Code), which uses its own sign-in and network.
- **Uploads your organization's admins can turn on.** If an organization admin enables content disclosure, the relay uploads content-bearing capsules, which can include the provider's own transcript records, automatically, with no confirmation per capsule. The admin sets a retention of 1 to 365 days, and uploads are capped at 1 MiB per capsule and 1 GiB per day. Excluded paths (`.env*`, `.git`, keys, `node_modules`, build output) are removed and secret-like values are rejected. If an owner approves the organization source policy, each repository a member later connects is published as validated snapshots automatically, with no default expiry and a cap of 50,000,000 bytes a day. From repository snapshots, secret-bearing paths, files over 256 KiB and snapshots over 4 MiB are always excluded.
- **Who receives data.** Clerk (sign-in). Google Cloud (Vertex AI Gemini for analysis, learning and the control agent; the managed runtime; and Cloud KMS, which receives the full task, skill and receipt payloads in order to sign them). GitHub (the Dharma GitHub App). Vercel (hosting and request logs). Supabase (database). Stripe (billing). Resend (a new-account notice to Dharma staff). Also the devices, endpoints, repositories and cloud projects your organization chooses.
- **Retention.** Default capsules become tombstones 90 days after upload. Synced content follows the admin's 1-to-365-day setting and is replaced at once if consent is withdrawn. Evidence responses in the 24-hour retention class are removed 24 hours after completion. Learning material expires with its source content. Tasks, agent-to-agent handoffs and control-agent conversations are kept for the life of the organization unless deletion is requested. Billing records are kept for 7 years, audit and idempotency records for 12 months, and hosting logs per provider. See the [privacy policy](https://www.dharma-ai.io/privacy).

## Requirements

- A Dharma AI account with membership in an organization that has Agent Fabric enabled.
- Claude Code with plugin support. Anthropic's directory may also offer the plugin in the Claude app and Cowork; installation, sign-in and tool confirmation there have not been tested yet. The Grok CLI, Grok Bot and grok.com custom connectors are preview, not GA (see [Install and sign in](#install-and-sign-in)). Other clients that support remote MCP servers with OAuth have not been tested.

## Privacy and terms

The plugin itself ships no executables, hooks or local telemetry. What goes where, who receives it and how long it is kept is listed in [Data this plugin sends](#data-this-plugin-sends). Dharma's [privacy policy](https://www.dharma-ai.io/privacy) (https://www.dharma-ai.io/privacy) covers your account, organization and tool data, and use of the service is governed by Dharma's [terms of service](https://dharma-ai.io/terms) (https://dharma-ai.io/terms).

## Support and links

- Support: https://www.dharma-ai.io/docs/agent-fabric-support
- Documentation: this README and the [customer guide](https://github.com/dharma-ai-labs/dharma-agent-fabric/blob/main/docs/onboarding/customer-guide.md)
- Website: https://dharma-ai.io/
- Privacy policy: https://www.dharma-ai.io/privacy
- Terms of service: https://dharma-ai.io/terms
- Source: https://github.com/dharma-ai-labs/dharma-agent-fabric

Developed by Dharma AI Labs, Inc. Licensed under the MIT License.
