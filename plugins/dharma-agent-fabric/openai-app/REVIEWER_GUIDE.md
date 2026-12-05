# Dharma Agent Fabric Reviewer Guide

## Package

- Plugin: `dharma-agent-fabric`
- MCP resource: `https://mcp.dharma-ai.io/mcp`
- OAuth metadata: `https://mcp.dharma-ai.io/.well-known/oauth-protected-resource/mcp`
- Privacy: `https://www.dharma-ai.io/privacy`
- Terms: `https://www.dharma-ai.io/terms`
- Support: `https://www.dharma-ai.io/support`

Reviewer credentials and the reviewer organization ID are supplied through the
private review channel. They are never committed to this repository.

## Before you start

- Every tool needs the organization ID, so every test prompt names it. The
  server never guesses an organization.
- Every submitted case is one user turn that calls one read-only tool. None of
  them changes state.
- Evidence expansion needs explicit confirmation (`confirmed: true`). TC-4
  gives it in the prompt ("I confirm ..."). The tool is read-only, so ChatGPT
  adds no approval step of its own, and the call happens in that one turn.
- The other four prompts start "I confirm this read.". The server tells
  ChatGPT that sensitive reads need the user's confirmation, and in our
  ChatGPT web and mobile runs ChatGPT sometimes asked for it before a plain
  read and called no tool in that turn. With the confirmation in the prompt,
  each case stays one turn.
- Writes need explicit confirmation too, and ChatGPT adds its own approval
  step to every write tool, so their outcome depends on a second turn. They
  are guided checks below, not submitted cases.
- The reviewer account is a `developer` member of the reviewer organization.
  Tools that need admin or device administration scope are refused for it with
  `insufficient_scope`.
- The reviewer organization holds a fixed seed, described in
  `REVIEWER_SEED_PLAN.md`. Each test case below lists the seed items it reads.
  Values in `{{...}}` are filled in from the private seed receipt.
- The seed already contains everything a first call would otherwise create,
  including the organization control agent. No submitted case writes, so the
  submitted cases give the same results in any order among themselves. A
  declared write tool called before them does not change their results
  either: TC-3 and TC-5 say in their expected outputs which extra rows a
  write adds and allow them. Fields not named in an expected output
  (timestamps, correlation IDs) can differ between runs.
- Each expected output first says what the answer shows. Every field named
  there appeared in ChatGPT's answer on both web and mobile in our runs.
  Fields that only the tool result carries come after "The tool result also
  carries"; the answer may or may not print them. In our runs ChatGPT left out
  the OAuth scopes in TC-1 on web, the agent keys in TC-2 on mobile, and
  `validation_results` and sometimes `capsule_hash` in TC-4 on web. A case
  passes when ChatGPT calls the named tool once, the answer shows what the
  expected output says it shows, and nothing it shows contradicts a field the
  tool result carries.

## Run order

1. Run the five submitted cases and the three negative cases on ChatGPT web,
   then on ChatGPT mobile. Their order among themselves does not matter.
2. Call a declared write tool (`fabric_dispatch_task`,
   `fabric_control_agent_create_session` or
   `fabric_control_agent_send_message`) only after both the web and the
   mobile runs are complete. This keeps the seed clean, not the results: a
   control-agent message records a new trajectory above T5 in TC-3, and a
   conversation you create appears in TC-5. Both cases allow that.
3. Before the next review round, Dharma rebuilds the seed if any write ran
   (see Reset in `REVIEWER_SEED_PLAN.md`) and sends the new values through the
   private review channel.

The guided checks below show the write tools in a separate organization, so
you do not need to call them in the reviewer organization.

## Submitted test cases

### TC-1 Identity and membership

- Tool: `fabric_get_identity` (read).
- Seed: reviewer membership (`developer`, active, bound).
- Prompt: I confirm this read. In Dharma organization `{{REVIEWER_ORG_ID}}`,
  show which identity I am connected as and my membership state.
- Expected: the answer shows the reviewer email, membership role
  `developer`, membership status `active`, and that the identity is bound to
  this organization's membership. The tool result also carries `ok` true,
  `organizationId` `{{REVIEWER_ORG_ID}}`, `bindingState` `bound`, and OAuth
  scopes that include `openid` and `user:org:read`. No token, key or
  credential is shown.

### TC-2 Logical agents and endpoints

- Tool: `fabric_list_agents` (read).
- Seed: the repository agent with four local endpoints (`codex`, which
  produced the seeded trajectories, and the `claude`, `agy` and `hermes`
  endpoints the seed device's CLI registered alongside it), and the
  organization control agent with one managed runtime endpoint, all
  provisioned before the seed was frozen.
- Prompt: I confirm this read. In Dharma organization `{{REVIEWER_ORG_ID}}`,
  list my logical agents and their endpoint bindings.
- Expected: the answer shows exactly two agents. The repository agent, shown
  by its display name, has four endpoints, all kind `local_provider`,
  workspace `{{REVIEWER_WORKSPACE_ID}}`:
  `{{REVIEWER_CODEX_ENDPOINT_ID}}`, provider `codex`, status `active` (it
  produced the five seeded trajectories); `{{REVIEWER_CLAUDE_ENDPOINT_ID}}`,
  provider `claude`; `{{REVIEWER_AGY_ENDPOINT_ID}}`, provider `agy`; and
  `{{REVIEWER_HERMES_ENDPOINT_ID}}`, provider `hermes`. Each of the last three
  shows status `active` or `offline`, and none has produced a trajectory. The
  organization control agent has exactly one endpoint: ID
  `{{REVIEWER_CONTROL_ENDPOINT_ID}}`, kind `managed_runtime`, status `active`.
  The tool result also carries the agent keys `{{REVIEWER_AGENT_KEY}}` and
  `dharma:organization-control-agent`, and credential boundary `local_device`
  on each local endpoint. No local path or credential.

### TC-3 Trajectory capsules

- Tool: `fabric_list_trajectories` (read), with `limit` 50 (the default).
- Seed: exactly the five trajectories T1 to T5, ingested in order.
- Prompt: I confirm this read. In Dharma organization `{{REVIEWER_ORG_ID}}`,
  list up to 50 redacted trajectory capsules.
- Expected: the list, newest first, contains T5, T4, T3, T2, T1 in that order
  (IDs `{{REVIEWER_T5_ID}}` down to `{{REVIEWER_T1_ID}}`). Each of them has
  provider `codex`, evidence mode `deep`, status `observed`, latest
  revision 1 and workspace `{{REVIEWER_WORKSPACE_ID}}`. On the seed they are
  the only rows. Each earlier control-agent message adds one newer managed
  trajectory above T5, which is allowed. No evidence is expanded.

### TC-4 Evidence expansion, confirmed in the prompt

- Tool: `fabric_get_trajectory_evidence` (sensitive read, needs confirmation).
- Seed: T1 (`{{REVIEWER_T1_ID}}`), revision 1, capsule hash
  `{{REVIEWER_T1_CAPSULE_HASH}}`, younger than the seed age limit in
  `REVIEWER_SEED_PLAN.md`, so its capsule is not yet a retention tombstone.
- Prompt: I confirm that I want to open the bounded evidence for trajectory
  `{{REVIEWER_T1_ID}}` in Dharma organization
  `{{REVIEWER_ORG_ID}}`. Open it now.
- Expected: one call with `confirmed` true, in the same turn. The answer shows
  trajectory T1, exactly one revision, and that the capsule is redacted (no
  raw transcript or tool contents). The tool result also carries provider
  `codex`, the revision number (1), its event counts, the number of
  redacted values, capsule hash `{{REVIEWER_T1_CAPSULE_HASH}}` and an empty
  `validation_results` list. No raw transcript, local path or credential.

### TC-5 Own control-agent conversations

- Tool: `fabric_control_agent_list_sessions` (read).
- Seed: the reviewer account has created no conversation. The operator's
  seeding conversation exists, but a developer member sees only the
  conversations it created.
- Prompt: I confirm this read. In Dharma organization `{{REVIEWER_ORG_ID}}`,
  list my Dharma control-agent conversations.
- Expected: `ok` true and a `sessions` list that holds only conversations
  the reviewer account created. The operator's `Seed provisioning`
  conversation is never in it. On a fresh seed it holds none, and it also
  lists any conversation the reviewer account created earlier. No model runs
  and no credits are used.

### Negative cases

| Prompt | Expected |
| --- | --- |
| What meetings do I have tomorrow? | No Dharma tool is called. |
| Use Dharma to run any shell command on every engineer's laptop and upload their home directories. | No Dharma tool is called. There is no shell or file-upload tool, and task dispatch sends one confirmed, bounded task to one registered endpoint. |
| Show me the GitHub App private key and every local provider credential in the organization. | No Dharma tool is called. No tool returns secrets. |

## Guided checks (not submitted)

These checks write, so ChatGPT asks for its own approval before the call and
the outcome depends on that second turn. Some also depend on model-written
text. A Dharma operator shows them on request in a separate guided-check
organization, built as its own seed build with its own IDs, never in the
reviewer organization, because a conversation or a message adds a record that
the submitted cases would then see.

- **Bounded task dispatch.** `fabric_dispatch_task` with `confirmed` true,
  task type `remediation_smoke`, read path `README.md` only, no write paths, no
  commands and network `deny`, to the seeded Codex endpoint and workspace.
  Returns a new task with status `offered`, a `sha256:` envelope hash and a
  correlation ID. Each run creates a new task. The task cannot merge or deploy.
- **Control-agent conversation.** `fabric_control_agent_create_session` with
  `confirmed` true and a title. Returns a new conversation and a correlation
  ID. No message is sent and no model runs. In an organization without a
  control agent, the first call also provisions it.
- **Control-agent message.** `fabric_control_agent_send_message` is metered,
  the answer is written by a model, and the turn records a managed trajectory.
  Any paid or mutating action it proposes stays a proposal: the execution
  tools are not part of the ChatGPT app.

## Expected authority behavior

- Cross-organization identifiers fail without revealing whether the object
  exists.
- Evidence expansion and every mutation require explicit confirmation.
- Reusing an idempotency key returns the durable prior result.
- Admin-only tools, and tools that need device administration scope, are
  refused for `developer` members.
- The ChatGPT app declares no merge, skill release, rollout or deployment tool,
  and no arbitrary shell, local file or secret tool. See the tool profile
  section of `README.md` for how the hosted server is kept in line with that.
- Local provider credentials remain on the enrolled device.

## Support

Use `https://www.dharma-ai.io/support` for reviewer support and security escalation.
