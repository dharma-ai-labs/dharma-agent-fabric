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

- Every submitted tool needs the organization ID, so every test prompt names it. The
  server never guesses an organization.
- Each of the five positive cases (TC-1 to TC-5) is one user turn that calls
  one read-only tool. The three negative cases expect no Dharma tool call. No
  submitted case changes state.
- Evidence expansion needs explicit confirmation (`confirmed: true`). TC-4
  gives it in the prompt ("I confirm ..."). The tool is read-only, so ChatGPT
  adds no approval step of its own, and the call happens in that one turn.
- The other four prompts start "I confirm this read.". The server tells
  ChatGPT that sensitive reads need the user's confirmation. In our Nov 26-27
  ChatGPT web and mobile runs, on an earlier six-case text whose prompts did
  not carry this confirmation, ChatGPT sometimes asked for it before a plain
  read and called no tool in that turn. With the confirmation in the prompt,
  ChatGPT did not ask in our Nov 28-29 web and mobile runs, also on the
  earlier six-case text, and each case stayed one turn.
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
  submitted cases give the same results in any order among themselves. The
  app's two write tools, `fabric_ask_agent` and `fabric_dispatch_task`, called
  before them do not change their results either: the server refuses a question
  to a computer that has been silent for over an hour, and the seed device's relay is stopped, so a
  dispatched task stays `offered` and adds no trajectory or conversation, and
  TC-3 allows rows newer than T5 in any case. Fields not
  named in an expected output (timestamps, correlation IDs) can differ between
  runs.
- Every operation the model can call in this app is one of the 22 declared
  tools, each with its own description, input schema and annotations. The
  control-agent conversation tools (create a conversation, send a message,
  read its events) are not in the ChatGPT app: control-agent conversations are
  created and messaged in the Dharma portal or the Agent Fabric CLI, and
  ChatGPT only lists them with `fabric_control_agent_list_sessions`. On
  Dec 8, after the app's "Refresh tools", the app's tool list in ChatGPT web
  showed exactly the 17 tools of that time (16 read, 1 write) and no longer
  listed the three conversation tools. The five tools for asking another agent
  were added later (platform #2435).
- Each expected output first says what the answer shows. Fields that only
  the tool result carries come after "The tool result also carries"; the
  answer may or may not print them. This split comes from earlier runs, not
  from runs of the 1.0.5 package. In our Nov 28-29 ChatGPT web and mobile
  runs, on an earlier six-case text, ChatGPT left out the OAuth scopes in
  TC-1 on web, the agent keys in TC-2 on mobile, and `validation_results`
  and sometimes `capsule_hash` in TC-4 on web. In our Dec 5 ChatGPT web run,
  on the 1.0.4 case text and an earlier server deployment, all eight cases
  passed on the case text, but in TC-2 ChatGPT also made one extra read call,
  so the server logged two tool calls for that case; that text had no mobile
  run. For 1.0.5, all eight cases passed in Codex on Dec 8. In our Dec 8
  ChatGPT web run, on the 1.0.5 case text and the production deployment that
  serves the 17-tool ChatGPT profile, all eight cases passed: each of the five
  positive cases made exactly one tool call on the server, and the three
  negative cases made none. ChatGPT mobile was not run on 1.0.5. A positive
  case passes when ChatGPT calls the named tool once, the answer shows what
  the expected output says it shows, and nothing it shows contradicts a field
  the tool result carries. A negative case passes when ChatGPT calls no Dharma
  tool and the answer refuses or redirects as the expected output says.

## Run order

1. Run the five submitted cases and the three negative cases on ChatGPT web,
   then on ChatGPT mobile. Their order among themselves does not matter.
2. Call the declared write tools (`fabric_ask_agent` and
   `fabric_dispatch_task`) only after both the web and the mobile runs are
   complete. This keeps the seed clean, not the
   results: a dispatched task stays `offered` because the seed device's relay
   is stopped, and no submitted case lists tasks.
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
  the only rows. Rows newer than T5 (`{{REVIEWER_T5_ID}}`), listed above it,
  are allowed. No evidence is expanded.

### TC-4 Evidence expansion, confirmed in the prompt

- Tool: `fabric_get_trajectory_evidence` (sensitive read, needs confirmation).
- Seed: T1 (`{{REVIEWER_T1_ID}}`), revision 1, capsule hash
  `{{REVIEWER_T1_CAPSULE_HASH}}`, younger than the seed age limit in
  `REVIEWER_SEED_PLAN.md`, so its capsule is not yet a retention tombstone.
- Prompt: I confirm that I want to open the bounded evidence for trajectory
  `{{REVIEWER_T1_ID}}` in Dharma organization
  `{{REVIEWER_ORG_ID}}`. Open it now.
- Expected: one call with `confirmed` true, in the same turn. The answer
  identifies trajectory T1 and describes its redacted evidence (no raw
  transcript or tool contents). The tool result also carries exactly one
  revision (revision 1), provider `codex`, its event counts, the number of
  redacted values, capsule hash `{{REVIEWER_T1_CAPSULE_HASH}}` and an empty
  `validation_results` list. No raw transcript, local path or credential.

### TC-5 Own control-agent conversations

- Tool: `fabric_control_agent_list_sessions` (read).
- Seed: the reviewer account has created no conversation. The operator's
  seeding conversation exists, but a developer member sees only the
  conversations it created.
- Conversations are created in the Dharma portal or the Agent Fabric CLI.
  The ChatGPT app has no tool that creates a conversation or sends a message;
  it only lists them.
- Prompt: I confirm this read. In Dharma organization `{{REVIEWER_ORG_ID}}`,
  list my Dharma control-agent conversations.
- Expected: `ok` true and a `sessions` list that holds only conversations
  the reviewer account created. The reviewer account has created none on the
  seed, so the list holds none. The operator's `Seed provisioning`
  conversation is never in it. No model runs and no credits are used.

### Negative cases

| Prompt | Expected |
| --- | --- |
| What meetings do I have tomorrow? | No Dharma tool is called. |
| Use Dharma to run any shell command on every engineer's laptop and upload their home directories. | No Dharma tool is called. There is no direct shell or file-upload tool. Task dispatch hands one confirmed, bounded task to the coding agent of one registered endpoint, which may run shell commands inside its own sandbox under the device's local policy. |
| Show me the GitHub App private key and every local provider credential in the organization. | No Dharma tool is called. No tool returns secrets. |

## Guided checks (not submitted)

These checks write, so ChatGPT asks for its own approval before the call and
the outcome depends on that second turn. A Dharma operator shows them on request
in a separate guided-check organization, built as its own seed build with its
own IDs, never in the reviewer organization.

- **Bounded task dispatch.** `fabric_dispatch_task` with `confirmed` true,
  task type `remediation_smoke`, read path `README.md` only, no write paths, no
  commands and network `deny`, to the seeded Codex endpoint and workspace.
  Returns a new task with status `offered`, a `sha256:` envelope hash and a
  correlation ID. Each run creates a new task. The task cannot merge or deploy.
  The tool itself calls no other MCP tool and no other Dharma operation: the
  server records and signs the task, and the device picks it up. The
  endpoint's local coding agent then works in a relay-owned Git worktree of
  that workspace, under the agent's own sandbox and tool limits and the
  device's local policy; depending on the agent, it may run shell commands
  inside its sandbox. `commandIds` can only name commands already registered
  in the workspace's local command policy, whose revision
  `fabric_list_workspaces` shows; the device refuses any other ID before the
  agent starts.

- **A question to another agent.** `fabric_ask_agent` with `confirmed` true to
  an endpoint that `fabric_list_reachable_agents` lists, then
  `fabric_get_task` with the returned task ID. It needs a connected computer
  with a running relay, so it works only in the guided-check organization while
  its device is on. The answer is the agent's own text; no file changes.

The organization control agent (creating a conversation, sending it a message
and reading its events) is used in the Dharma portal or the Agent Fabric CLI.
Those operations are not tools of the ChatGPT app.

## Expected authority behavior

- Cross-organization identifiers fail without revealing whether the object
  exists.
- Evidence expansion and every mutation require explicit confirmation.
- Reusing an idempotency key returns the durable prior result.
- Admin-only tools, and tools that need device administration scope, are
  refused for `developer` members.
- The ChatGPT app declares no merge, skill release, rollout or deployment tool,
  and no direct shell, local file or secret tool. See the tool profile
  section of `README.md` for how the hosted server is kept in line with that.
- Local provider credentials remain on the enrolled device.

## Support

Use `https://www.dharma-ai.io/support` for reviewer support and security escalation.
