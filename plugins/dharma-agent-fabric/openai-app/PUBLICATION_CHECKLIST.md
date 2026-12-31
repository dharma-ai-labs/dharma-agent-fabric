# OpenAI Publication Checklist

Evidence snapshot: 2026-11-10. Checked items are release-candidate evidence,
not an assertion that OpenAI has approved or published the plugin. ChatGPT and
Codex share one plugin directory, so one plugin ZIP submission covers both.

- [x] Current Codex plugin manifest verified with the plugin validator.
- [x] Embedded Dharma Agent Fabric Skill verified with the Skill validator.
- [x] Stable MCP server deployed at `https://mcp.dharma-ai.io/mcp`.
- [x] OAuth protected-resource metadata resolves and unauthenticated MCP calls fail with `401`.
- [x] Source-system organization membership and capabilities are enforced.
- [x] Read and write tools reviewed separately.
- [x] High-risk actions require confirmation and idempotency keys.
- [ ] Reviewer organization seeded exactly as `REVIEWER_SEED_PLAN.md` describes, and the seed receipt recorded privately.
- [ ] R-OAI-1 (first OpenAI rejection, incomplete privacy policy): the revised privacy policy, with the Agent Fabric data categories, content synchronization (`customer_authorized_content` and `native_provider_payload`), recipients and retention, is approved by the owner and published at `https://www.dharma-ai.io/privacy`, and `DATA_AND_SECURITY.md` matches the published text. The items below that depend on the policy stay open until then.
- [x] Privacy policy published in its revised form, policy version `2026-10-31`, at `https://www.dharma-ai.io/privacy` since 2026-10-31 (terms and support routes are already published).
- [ ] Data retention and deletion behavior documented in the revised privacy policy, and the production retention job shown to run (a recent retention receipt recorded privately).
- [x] Final security review completed after GitHub App credential rotation and revocation proof.
- [x] Linux, Windows, and macOS CI validation passed at release commit `adb5e2105e73b91151d198e928332c5786abcdf4`.
- [x] CycloneDX SBOM generated and validated from the release lockfile in CI.
- [x] No direct shell, local file or secret MCP tool exposed. `fabric_dispatch_task` hands a bounded task to the device's coding agent, which may run shell commands inside its own sandbox under the device's local policy.
- [x] The submission declares only the 16-tool ChatGPT profile, all reads, which holds no task-dispatch, merge, skill release, rollout or deployment tool (`npm run mcp:catalog:verify`).
- [x] The ChatGPT app is not given merge or deployment tools in practice. Owner decision (Nick, 2026-10-31): ship a server-side filter keyed to the ChatGPT OAuth client so ChatGPT sees only the declared profile; `AGENTS.md` stays unchanged. The filter is live in production since platform #1909 (merge commit `724df4d7`, 2026-11-08): a ChatGPT connection sees only the profile tools, with no `fabric_remediation_merge_pr`, release or rollout tool, so the `AGENTS.md` security default "No direct merge or deployment authority" holds for ChatGPT. The profile has 17 tools since platform #2211 (merge commit `1d8295b9`), deployed to production on 2026-12-08. On 2026-12-08 the server refused `fabric_control_agent_list_events` on the ChatGPT-profile path, and after the app's "Refresh tools", ChatGPT web listed exactly the 17 tools (16 read, 1 write). Codex's connector catalog may still show a cached list of 65 names until it is rescanned; the server refuses the tools outside the profile there. Other clients still see all 65 tools. Release 1.0.6 drops `fabric_dispatch_task` from the profile (16 tools, all reads) with platform #2235, which ships together with it.
- [x] `mcp-tool-catalog.json` matches `live-mcp-tools.snapshot.json`, and the submission tool declarations match the catalog's ChatGPT profile (`npm run mcp:catalog:verify`).
- [ ] A fresh hosted `tools/list` capture meets the single-capture criterion. The capture comes from a non-ChatGPT MCP client (for example MCP Inspector or `curl`) signed in as the reviewer account and is checked with the full comparison without `--profile`, using the commands in `REVIEWER_SEED_PLAN.md`, acceptance step 4, which end with `node scripts/verify-mcp-catalog.mjs --snapshot-manifest manifest.json`. One `server` capture cannot be `compatible`, so the verdict must be `unknown`, `manifestErrors` must be empty, the `server` boundary's `missingTools` and `extraTools` must both be empty (all 65 tools), its reasons may only be `confirmation_evidence_missing`, `schema_reference_missing` or `schema_unsupported` (no `annotation_mismatch`), and each other boundary must be `unknown` with the single reason `not_supplied`. Do not add confirmation values, or source, host, submitted or released snapshots, that nobody observed. ChatGPT developer mode never shows the raw `tools/list`, so the ChatGPT side is checked there: the connector lists exactly the 16 tools marked `chatgptProfile: true` in `mcp-tool-catalog.json`, and when asked to call a tool outside the profile, ChatGPT does not offer the tool and the conversation shows no `tools/call` to it. The server-side refusal (the tool is disabled for a ChatGPT client, and the route guard answers `tool_not_in_client_profile`) is covered by the platform tests `src/app/mcp/chatgptToolProfile.test.ts` and `src/lib/agent-fabric/chatgptToolProfile.test.ts` in `dharma-ai-labs/dharma-ai-platform`, not by this manual step. `--profile chatgpt` is only for a capture that really came through a ChatGPT-registered OAuth client; the usual operator cannot make one. Never refresh the 65-tool snapshot from a ChatGPT-client capture.
- [ ] Every submitted test case and negative case observed on ChatGPT web and ChatGPT mobile with the expected output, in both orders, as `REVIEWER_SEED_PLAN.md` describes. Each of the five positive cases is a single turn that calls one read-only tool; the three negative cases call no Dharma tool.
- [ ] Placeholders substituted from the private seed receipt in the copy pasted into the OpenAI form, and `node scripts/openai-app-submission-filled.mjs <substituted-copy.json>` passes on that copy; the substituted copy is not committed. `{{REVIEWER_ORG_ID}}` stays a placeholder in the repository until the reviewer organization exists.
- [x] Mutation tools return audit correlation IDs.
- [x] Public description matches the bounded Codex and Claude adapter support.
- [x] Reviewer OAuth installation and staging reviewer script recorded; production proof is the post-deploy gate.
- [x] Plugin ZIP layout: root `plugin.json` with `extensions["com.openai"]`, root `mcp.json`, skills, no hooks and no `.app.json`, built and validated by `node scripts/openai-plugin-package.mjs` (`npm run plugin:openai-package:check`).
- [x] Exactly five positive and three negative review cases in `chatgpt-app-submission.json`, carried into `plugin.json` `review.test_cases` by the packager.
- [x] `logo` and `composerIcon` declared and shipped under `assets/` (square PNG, 512 pixels): the cleaned Dharma mark, without the sparkle in the bottom-right corner.
- [ ] Owner sees the cleaned mark on the portal page before submitting.
- [x] CI builds the draft plugin ZIP (`openai-plugin-package-draft` artifact); no placeholder is left in a public field.
- [ ] Video walkthrough of the five cases and the plugin recorded, its reviewer-accessible URL passed as `--demo-recording-url`.
- [ ] Reviewer test account works with no MFA and no email code, and its password is entered in the portal's Review details form, not in the ZIP.
- [ ] The five positive and three negative cases also observed in Codex in the ChatGPT desktop app, if OpenAI review covers Codex surfaces for this plugin.
- [ ] Plugin ZIP built from the substituted copy, without `--allow-placeholders`, and uploaded at the OpenAI plugin portal.
- [ ] OpenAI directory submission accepted.

The items left unchecked above were added after the second OpenAI review
reported test cases that did not produce the documented results. The earlier
prompts named no organization ID, which every tool requires, and one case
called `fabric_rollout_skill`, which the hosted server no longer registers.
The privacy items were reopened because the first OpenAI review found the
privacy policy incomplete. The revised policy, version `2026-10-31`, is now
published. R-OAI-1 stays open until the owner approves `DATA_AND_SECURITY.md`
against it, and the retention item until a production retention receipt is
recorded.

## Deferred and external gates

- Complete the final production-host OAuth and Codex workflow proof after the
  reviewed HQ and public release branches are merged and deployed.
- Claude Sonnet 5 remains a deferred provider capability until non-zero Vertex
  AI pay-as-you-go quota is granted. The production canary claims Codex
  support only.
- OpenAI plugin directory publication (ChatGPT and Codex) remains subject to
  OpenAI review, and the owner chooses when to publish after approval.
