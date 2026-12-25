# Dharma Agent Fabric

Dharma Agent Fabric connects local coding agents to an organization-scoped
evaluation, remediation, task-orchestration, and signed Skill release system.

The public edge keeps captured raw trajectories in an encrypted local vault, for
30 days by default. The standard capture reads up to 8 MiB of a session;
`dharma evidence capture-segments --sync` reads the whole session, stores it in
segments and syncs them.
Workspace-qualified, policy-filtered trajectory capsules leave the device under
the organization's evidence policy. Local metadata is a triage layer, not the
semantic endpoint: factual grounding, reasoning validity, evidence
interpretation, sycophancy, and remediation require bounded content evidence
or a separately governed local semantic evaluator.
Every connection is outbound initiated; the server never receives an arbitrary
localhost shell or unrestricted file interface.

Dharma does not protect ordinary Claude and Codex sessions. There, it does not
ask for approval and does not stop a push, merge, deploy, release, message to
people or production write. Its checks apply to tasks Dharma sends and to signed
Skill releases.

## Cognitive Integrity evidence ladder

Agent Fabric separates four controls that solve different problems:

1. **Local capture and deterministic analysis** keeps captured provider
   trajectories encrypted on the device and computes coverage, completion,
   runtime, tool-discipline, and policy signals.
2. **Evidence selection** uses those signals to select exact sessions and spans.
   After an administrator approves an organization content policy, members and
   tokens with `traces:read` can request bounded evidence from exact sessions.
   There is no separate approval for each request. The same policy allows
   content-bearing sync and sets its retention and upload limits.
3. **Semantic evaluation** uses approved, redacted evidence to test perception,
   inference, evidence boundaries, sycophancy, and task-specific rubrics. Every
   result must record its evidence, model, prompt, rubric, confidence, usage,
   and cost.
4. **Governed remediation** links an evidence-backed Failure Atlas family to a
   candidate change, GitHub review, held-out and regression evidence, signed
   rollout, installation receipts, and rollback.

Metadata can identify where deeper review is warranted; it cannot establish
what a prompt meant or whether a conclusion followed from evidence. If an
evaluation lacks approved semantic evidence, the correct result is
`insufficient_evidence`, not a fabricated score or remediation.

## Initial host support

| Host | Evidence | Remote task | Continuation | Skill install | Activation |
| --- | --- | --- | --- | --- | --- |
| Codex CLI/Desktop | available | available when installed | unavailable | available when installed | next session |
| Claude Code | available | available when installed | unavailable | available when installed | next session |
| Agy (preview, not GA) | partial | read-only partial | none in practice: every task starts with `--new-project` | partial | next session on Agy 1.1.15 or later; unavailable below 1.1.15 |
| Hermes Agent 0.20.4 (preview, not GA) | available through redacted session export | read-only partial, enabled by Hermes version; a missing inference provider shows as a task failure after the run | unavailable | available when installed | trusted project + next session |
| Pi | unavailable | unavailable | unavailable | unavailable | unavailable |
| Other Better Harness hosts | evidence adapter work | unavailable | unavailable | unavailable | unavailable |

Each capability is verified independently. Evidence discovery does not imply
that task execution, continuation, or Skill activation works for that host.

## Customer onboarding

The reusable company flow is documented in [the customer guide](docs/onboarding/customer-guide.md). Customer-specific launch procedures, organization identifiers, infrastructure receipts, and operating runbooks are maintained in private customer workspaces and are never published from this repository.

An organization starts at `https://www.dharma-ai.io/subscribe` with a local-agent
trial, a paid package, or an explicitly sponsored canary. Dharma creates one
private control repository under `dharma-ai-labs` and invites the customer's
GitHub account. Each selected source repository becomes one logical agent and
one permanent `agents/<slug>-<hash8>` branch in that control repository.

Install and enroll the CLI, then select repositories explicitly:

```bash
npm install --global @dharma-ai-labs/agent-fabric
dharma login \
  --portal-url https://www.dharma-ai.io \
  --organization-id <organization-id>
dharma repositories discover --root "$HOME/work"
dharma repositories connect \
  --repo "$PWD" \
  --organization-id <organization-id> \
  --policy-revision <dashboard-policy-revision>
```

Browser approval enrolls an Ed25519 device identity. Repository identity comes
from a credential-free normalized Git remote hash or an explicit stable key,
never an absolute path. Connecting the same repository from another machine or
provider reuses the logical agent and adds an endpoint. The CLI installs the
repository-scoped Agent Fabric Skill and a managed bootstrap Skill in every
detected provider's native Skill directory. It never writes a bearer token,
provider key, or runtime identity into the repository.

The command waits for browser approval and completes without a second resume
command. Verify Codex installation immediately afterwards:

```bash
dharma skills verify --provider codex --workspace .
```

Start a new Codex session from the connected repository after verification so
Codex reloads its Skill inventory. The Skill is named `dharma-agent-fabric`.

After approval, the CLI prints the exact commands to preview and sync an
automatic capsule and start the outbound relay. The initial organization policy
uses `local_analysis`: prompts, responses, instructions, tool I/O, execution
configuration, token metadata, encrypted reasoning, and raw trajectories
remain encrypted locally, while deterministic counts, timing, coverage,
failure signals, and tool-discipline metadata are delivered to HQ.

The client policy contract supports `metadata_only`, `local_analysis`, and
`customer_authorized_content`. The third mode is off until an organization
administrator approves a content policy in the portal. That policy sets the
retention period, the capsule size, and the daily upload limit, and HQ enforces
them. Evidence requests for exact session spans also need an active content
policy; without one, HQ refuses them. Content is still locally secret-redacted,
workspace-bound, size-capped, previewable, and auditable.

The versioned TypeScript client is `@dharma-ai-labs/agent-fabric-sdk`; the Python
client is `dharma-agent-fabric-sdk`. Both call the organization-scoped API at
`www.dharma-ai.io` rather than customer cloud or internal worker endpoints.

See [the company onboarding and operations guide](docs/onboarding/customer-guide.md)
for the purchase, GitHub, CLI, managed ADK, GCP BYOK, evaluation, remediation,
cross-agent handoff, and offboarding flow.

## Organization control agent

Enabled organizations receive one managed control agent registered as a normal
Agent Fabric logical agent. Local users can use it through their enrolled
device without placing an organization token in a prompt or shell history:

```bash
dharma assistant chat --message "Summarize the newest failure family" --confirm
dharma assistant history
dharma assistant status --session-id <session-id>
```

The chat turn is usage-metered and runs in the organization's Dharma-managed
GCP environment. Reads use the server-side organization context. Paid or
mutating work is returned as a bounded tool proposal; it does not execute from
the CLI. `dharma assistant approve` and `dharma assistant reject` open the
authenticated portal at the exact session and proposal so an organization
admin can make the decision there. The URL itself never approves an action.

The control agent can request signed, task-bound work from authorized local,
managed ADK, or GCP Vertex BYOK endpoints. It cannot obtain provider
credentials, arbitrary shell access, unrestricted files, or authority beyond
the user's organization role and the endpoint's signed policy.

## Codex plugin

The OpenAI plugin is submitted for review. Developer and reviewer tenants can
install the repository package while directory approval remains an external
gate:

```bash
codex plugin marketplace add dharma-ai-labs/dharma-agent-fabric
codex plugin add dharma-agent-fabric@dharma-ai-labs
codex mcp login dharma-agent-fabric
```

The plugin connects to the OAuth-protected MCP resource at
`https://mcp.dharma-ai.io/mcp`. Evidence expansion and every change need
`confirmed: true` in the tool call. Your agent sets that value, so keep your
client's tool approval prompts on. Organization membership and the underlying
platform API capabilities remain authoritative.

## Claude Code and Grok (preview) plugin

The Claude plugin in `plugins/claude/dharma-agent-fabric` packages the same
remote MCP server with the `dharma-agent-fabric-setup` skill submitted in OpenAI
plugin version 1.0.3. Install it from this repository's marketplace:

```bash
claude plugin marketplace add dharma-ai-labs/dharma-agent-fabric
claude plugin install dharma-agent-fabric@dharma-ai-labs
```

Then run `/mcp` in Claude Code and authenticate `dharma-agent-fabric`. The
server uses standard MCP OAuth with dynamic client registration and PKCE, so no
API key is needed. Validate changes with
`claude plugin validate --profile directory --strict plugins/claude/dharma-agent-fabric`.

Grok support is a preview, not GA. The same plugin (version 1.0.11) installs in the Grok CLI:

```bash
grok plugin marketplace add dharma-ai-labs/dharma-agent-fabric
grok plugin install dharma-agent-fabric --trust
```

Then run `/mcps` in Grok, select `dharma-agent-fabric` and press `i` to sign in.
Validate with `grok plugin validate plugins/claude/dharma-agent-fabric`. Grok Bot
and grok.com (preview, not GA) can connect through a custom connector at `https://mcp.dharma-ai.io/mcp`.

## Maintainer status

This public README documents released package behavior and public operating
boundaries; it is not the consolidated current-status matrix. Dharma
maintainers with private repository access use the
[Agent Fabric engineering status hub](https://github.com/dharma-ai-labs/dharmamegha/tree/main/docs/systems/agent-fabric-engineering)
for current implementation, delivery, proof, governance, evidence, Linear
gates, and cross-repository activity. Underlying GitHub, npm, Linear,
deployment, and signed-receipt records remain authoritative for their facts.

## Development

```bash
mise exec node@22 -- npm install
mise exec node@22 -- npm test
mise exec node@22 -- npm run pack:verify
mise exec node@22 -- npm run load:relay
```

The `dharma` CLI is built from `packages/cli`. Use `--json` for parser-safe
output; diagnostics are written to stderr.

Public contributions must pass the [documentation boundary](docs/PUBLIC_DOCUMENTATION_POLICY.md):

```bash
npm run public:content:check
```

`load:relay` starts an isolated mock HQ and local relay, then proves 1,000
concurrent device connections, 10,000 relayed request envelopes, and a
1,000-device reconnect wave. Counts can be reduced for development with the
`AGENT_FABRIC_LOAD_DEVICES`, `AGENT_FABRIC_LOAD_MESSAGES`, and
`AGENT_FABRIC_LOAD_RECONNECT_DEVICES` environment variables.

## Security boundary

- raw provider evidence stays encrypted locally unless the organization has an
  auditable customer-authorized content policy;
- only registered workspaces are eligible;
- recognized secrets, credentials and private keys, excluded paths, and
  unrelated sessions are removed before capsule creation. Redaction uses
  patterns and can miss a secret, for example one written inside a sentence, so
  preview capsules before you enable content sync;
- remote tasks use isolated worktrees; a task that names registered commands
  is refused with `registered_commands_refused` unless the local relay can run
  them inside a usable operating-system command sandbox, where they run with
  network access denied;
- installed Skills are immutable signed bundles, never mutable branch heads;
- the relay refuses any task that asks for merge or deploy authority, and it
  never pushes;
- the coding agent runs as your user, so it can read any secret that user can
  read.

## Better Harness attribution

Provider discovery and evidence concepts are derived in part from
[QoderAI/better-harness](https://github.com/QoderAI/better-harness), used under
the MIT License. See `THIRD_PARTY_NOTICES.md` and `LICENSES/`.
