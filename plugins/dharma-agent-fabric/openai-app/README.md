# Dharma Agent Fabric Remote App

The public plugin Skill should connect to a remote Dharma app implemented with MCP and the OpenAI Apps SDK.

The app authenticates the user to Dharma and exposes organization-level intent tools. It never connects directly to localhost and never receives device private keys.

## Implemented server contract

- Clerk OAuth with dynamic client registration.
- Active Dharma organization membership enforcement on every invocation.
- Tool-level Zod input contracts. Every tool except
  `fabric_list_organizations` and `fabric_get_cli_guide` requires an explicit
  `organizationId`.
- Idempotency for every mutation.
- Explicit confirmation (`confirmed: true`) for sensitive evidence and every
  mutation.
- Existing platform audit, billing, KMS, rate-limit, and capability enforcement.
- Role enforcement: `developer` members can read and run bounded work;
  organization admins alone can use rollout, remediation, learning-policy and
  control-agent execution tools.

## Tool surface

The hosted server registers 70 tools. Every authenticated client other than
ChatGPT sees all 70; a ChatGPT connection sees only the 22-tool ChatGPT profile
described below. `live-mcp-tools.snapshot.json` records them exactly as the server
registers them: names, titles, descriptions, annotations, confirmation and
required inputs. `mcp-tool-catalog.json` adds the backend scope, admin-only flag,
mode and ChatGPT profile flag for each tool. `chatgpt-app-submission.json`
declares only the ChatGPT profile described below.

| Group | Tools | Who |
| --- | --- | --- |
| Find an agent and ask it | `fabric_list_organizations`, `fabric_list_reachable_agents`, `fabric_ask_agent`, `fabric_get_task` | members (asking: run scope) |
| Steps for what only the CLI can do | `fabric_get_cli_guide` | members |
| Identity, devices, agents, workspaces, instructions | 6 reads | members (`fabric_list_workspaces`: admins) |
| Agent and endpoint setup | `fabric_create_agent`, `fabric_bind_local_endpoint`, `fabric_bind_runtime_endpoint` | members with run scope |
| Trajectories and evidence | 2 reads, `fabric_request_trajectory_evidence` | members |
| Failure Atlas, remediations, evaluations, usage, tasks, A2A, skills | 7 reads | members |
| Bounded work | `fabric_dispatch_task`, `fabric_dispatch_a2a`, `fabric_run_analysis` | members with run scope |
| Learning policies | 3 reads, 3 admin writes | admins for writes |
| Skill release and rollout | `fabric_release_skill`, `fabric_rollout_start`, `fabric_rollout_expand`, `fabric_rollout_rollback` | admins |
| Remediation lifecycle | 11 `fabric_remediation_*` tools, including `fabric_remediation_merge_pr` | admins |
| Organization control agent | 4 session tools, 8 `fabric_control_read_*` reads, 9 `fabric_control_execute_*` tools, `fabric_control_reject_proposal` | reads for members; execution and rejection for admins |

What the server does not expose:

- a direct shell tool, local file reads or unbounded evidence upload
  (`fabric_dispatch_task` hands a bounded task to the device's coding agent,
  which may run shell commands inside its own sandbox under the device's local
  policy);
- free-form agent chat outside a task or control-agent session
  (`fabric_ask_agent` sends one question as one signed task with no write
  paths, no registered commands and no network);
- a generic merge: `fabric_remediation_merge_pr` merges only the exact approved
  remediation pull request, for an organization admin, without bypassing a
  failed check;
- a generic deployment: release and rollout tools change signed skill
  installations on the organization's own endpoints and runtimes, and nothing
  else;
- secret or credential retrieval;
- role or membership changes.

Control-agent proposals for paid or mutating work are only recorded when the
agent proposes them. An organization admin runs one exact proposal with the
matching `fabric_control_execute_*` tool, which checks the stored arguments
hash, or rejects it with `fabric_control_reject_proposal`.

## ChatGPT tool profile

`AGENTS.md` sets the security default "No direct merge or deployment
authority". The ChatGPT app therefore declares a 22-tool profile, marked with
`chatgptProfile: true` in the catalog: 20 reads, `fabric_ask_agent` and `fabric_dispatch_task`.
It leaves out the remediation lifecycle (including `fabric_remediation_merge_pr`),
skill release and every rollout tool (including `fabric_rollout_rollback`),
learning-policy administration, endpoint binding, evidence-request writes and
every control-agent tool except `fabric_control_agent_list_sessions`.
`npm run mcp:catalog:verify` fails if the submission declares any other tool,
or if the profile gains a merge, release or rollout tool. All submitted test
cases use only read-only profile tools.

Every model-callable operation in the ChatGPT app is a declared tool with its
own description, input schema and annotations. The control-agent conversation
tools (`fabric_control_agent_create_session`,
`fabric_control_agent_send_message` and `fabric_control_agent_list_events`)
are not in the profile: a control-agent message runs organization reads and
records proposals that are not tools of the ChatGPT app. Conversations are
created and messaged in the Dharma portal or the Agent Fabric CLI; ChatGPT
only lists them with `fabric_control_agent_list_sessions`.
`fabric_dispatch_task` itself calls no other MCP tool and no other Dharma
operation: the server records and signs one task, and the selected device picks
it up. The endpoint's local coding agent (for example Codex or Claude Code)
works on it in a relay-owned Git worktree of that workspace, under the agent's
own sandbox and tool limits and the device's local policy; depending on the
agent, it may run shell commands inside its sandbox. Its `commandIds` can only
name commands already registered in the workspace's local command policy; the
device refuses any other ID before the agent starts. The submission's
justifications for `fabric_dispatch_task` and
`fabric_control_agent_list_sessions` are the server's descriptions of those
tools, word for word.

Since platform #2435 the server also serves ChatGPT
`fabric_list_organizations`, `fabric_get_cli_guide`,
`fabric_list_reachable_agents`, `fabric_ask_agent` and `fabric_get_task`.
OpenAI takes tool changes from its scan of the live server, without a new
plugin package; a new tool stays unavailable in ChatGPT until the scan's
checks pass.

Release 1.0.5 of the plugin package: send_message, create_session and
list_events are no longer in the ChatGPT app; every model-callable operation in
this app is a declared tool with its own description, schema and annotations.

Owner decision (Nick, 2026-10-31): ship a server-side filter keyed to the ChatGPT OAuth
client in the HQ control plane, so ChatGPT is served only the declared profile.
AGENTS.md stays unchanged.

The filter is live in production since platform #1909 (merge commit
`724df4d7`, 2026-11-08). For a ChatGPT OAuth client, `tools/list` returns only
the profile tools and a call to any other tool is refused; if the server
cannot tell which client it is serving, it returns an error rather than the
full list. Other clients still see all 70 tools. The filter is a platform
change and is not part of this package. The earlier 17-tool profile came from
platform #2211 (merge commit `1d8295b9`), deployed to production on
2026-12-08, which removed the three control-agent conversation tools from the
server's ChatGPT profile. On Dec 8 the server refused
`fabric_control_agent_list_events` on the ChatGPT-profile path, and after the
app's "Refresh tools", ChatGPT web listed exactly the 17 tools (16 read, 1
write). Codex's connector catalog may still show a cached list of 65 names
until it is rescanned; the server refuses the tools outside the profile there.
The submission itself is still the owner's action.

## Plugin package (ZIP for the OpenAI plugin portal)

ChatGPT and Codex share one public plugin directory, so one plugin ZIP
uploaded at the OpenAI plugin portal covers both. Only one review can be
active per plugin, so there is no separate Codex submission.

`node scripts/openai-plugin-package.mjs` builds the ZIP and refuses to write
it if any rule below fails. Its contents, all at the ZIP root:

| ZIP path | Source |
| --- | --- |
| `plugin.json` | `openai-app/package/plugin.json`, plus `extensions["com.openai"].review.test_cases` generated from the submission file |
| `mcp.json` | `openai-app/package/mcp.json` (one `streamable-http` server, the same URL as `.mcp.json`) |
| `assets/logo.png`, `assets/composer-icon.png` | `assets/` |
| `skills/dharma-agent-fabric/` | `skills/dharma-agent-fabric/` |

Rules the packager checks (`npm run plugin:openai-package:check` tests them):

- a root `plugin.json` with settings under `extensions["com.openai"]`, so the
  `.codex-plugin/plugin.json` overlay is not used and is not shipped;
- `interface.logo` and `interface.composerIcon` are `./`-prefixed paths to
  square PNGs in the ZIP, 48 to 4096 pixels and at most 5 MiB each (Codex
  package validation requires both);
- exactly five positive and three negative review cases, each with the fields
  OpenAI names (`description`, `prompt`, `tools_triggered`,
  `expected_behavior`; negative cases `description` and `prompt`);
- no lifecycle hooks and no app references (`hooks`, `apps`, `.app.json`);
- no `test_credentials` or `reviewer_instructions`: the reviewer password is
  entered in the portal's Review details form, never in the ZIP;
- no `{{...}}` placeholder left, unless `--allow-placeholders` builds a draft;
  even a draft refuses a placeholder outside the review cases, since public
  fields and `mcp.json` are never filled from the private copy;
- exactly one MCP server with a transport type and an `https` URL, and its
  `extensions["com.openai"].auth` object (the portal reads auth settings from
  `mcp.json`): `oauth` with `client.mode` `dcr`, since the server uses Clerk
  OAuth with dynamic client registration found through discovery; no client
  id or secret in the package.

To build the ZIP for upload, from the repository root, with the substituted
copy of `chatgpt-app-submission.json` that stays outside the repository:

```sh
node scripts/openai-app-submission-filled.mjs <substituted-copy.json>
node scripts/openai-plugin-package.mjs --submission <substituted-copy.json> --demo-recording-url <https URL of the walkthrough> --out <outside-the-repo>/dharma-agent-fabric-1.0.5.zip
```

A draft from the committed file (`--allow-placeholders`) is for checking the
layout only and must never be uploaded for review. CI builds that draft on
every push in the `openai-plugin-package` job and keeps it as the workflow
artifact `openai-plugin-package-draft`; its build summary lists the review
placeholders the private copy supplies.

Both icons are the cleaned Dharma mark: the Claude plugin icon
(`plugins/claude/dharma-agent-fabric/assets/logo.png`) without the faint
four-point sparkle in its bottom-right corner, 512x512 PNG. Country
availability (`publication.countries`) and the video walkthrough URL are not
set in the package yet.

The fifth positive case of the earlier app submission was dropped: it
expected `fabric_list_workspaces` to fail with `insufficient_scope` for a
`developer` member. It was the only positive case whose correct result is an
error, which a reviewer can read as a failed case, and the other five cover
identity, agents, trajectories, evidence and control-agent conversations. The
former TC-6 is now TC-5.

## Keeping the package in step with the server

- `npm run mcp:catalog:verify` checks that the catalog and the test cases
  match `live-mcp-tools.snapshot.json`, and that the submission declares
  exactly the ChatGPT profile.
- Before each submission, capture `tools/list` from the hosted server with a
  non-ChatGPT MCP client (for example MCP Inspector or `curl`) signed in as the
  reviewer account. Save the `result` object of the `tools/list` response (not
  the JSON-RPC envelope) as `tools-list.json`, set `SERVER_NAME` and
  `SERVER_VERSION` to `serverInfo.name` and `serverInfo.version` from the
  `initialize` result of the same session, and run the full comparison without
  `--profile`, from the repository root in a POSIX shell (Git Bash on
  Windows):

  ```sh
  node scripts/mcp-tools-list-project.mjs --stdin --identity "$SERVER_NAME" --version "$SERVER_VERSION" < tools-list.json > server-snapshot.json
  node scripts/mcp-snapshot-manifest-assemble.mjs --expected-identity "$SERVER_NAME" --expected-version "$SERVER_VERSION" --snapshot server-snapshot.json > manifest.json
  node scripts/verify-mcp-catalog.mjs --snapshot-manifest manifest.json
  ```

  One `server` capture cannot be `compatible`: `tools/list` carries no
  confirmation flag, and the other four boundaries are not supplied. So the
  verifier exits 1, the verdict must be `unknown`, and the capture passes only
  when `manifestErrors` is empty, the `server` boundary's `missingTools` and
  `extraTools` are both empty (all 70 tools), its reasons are only
  `confirmation_evidence_missing` and `schema_reference_missing` or
  `schema_unsupported` (the hosted server labels its schemas JSON Schema
  draft-07), so there is no `annotation_mismatch`, and each other boundary is
  `unknown` with the single reason `not_supplied`. Do not add confirmation
  values, or source, host, submitted or released snapshots, that nobody
  observed. ChatGPT developer mode never shows the raw `tools/list`, so the
  ChatGPT side is checked there: the connector lists exactly the 22 tools
  marked `chatgptProfile: true` in `mcp-tool-catalog.json`, and when asked to
  call a tool outside the profile, ChatGPT does not offer the tool and the
  conversation shows no `tools/call` to it (`REVIEWER_SEED_PLAN.md`,
  acceptance step 4). The server-side refusal (the tool is disabled for a
  ChatGPT client, and the route guard answers `tool_not_in_client_profile`) is
  covered by the platform tests `src/app/mcp/chatgptToolProfile.test.ts` and
  `src/lib/agent-fabric/chatgptToolProfile.test.ts` in
  `dharma-ai-labs/dharma-ai-platform`, not by this manual step.
  `--profile chatgpt` is only for a capture that really came through a
  ChatGPT-registered OAuth client (one registered dynamically with every
  redirect URI on `https://chatgpt.com`); the usual operator cannot make one.
  Such a capture is checked against the 22-tool profile by replacing the last
  command with
  `node scripts/verify-mcp-catalog.mjs --snapshot-manifest manifest.json --profile chatgpt`,
  against the same criterion. Refresh `live-mcp-tools.snapshot.json` only when
  a non-ChatGPT capture fails this criterion with `missing_tools`,
  `extra_tools` or `annotation_mismatch`. Never refresh the 70-tool snapshot
  from a ChatGPT-client capture.
- Test cases and their seed are described in `REVIEWER_GUIDE.md` and
  `REVIEWER_SEED_PLAN.md`.

## Publication

The endpoint and local contract are implemented. The app remains submitted/in
review until OpenAI confirms directory approval; developer or reviewer access
does not establish public Store availability.
