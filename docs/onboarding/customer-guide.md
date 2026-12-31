# Dharma Agent Fabric: company onboarding and operation

This guide is for a company administrator connecting local coding agents and production agents to Dharma. It covers the customer-controlled journey from an accepted offer to observable execution, automatic evaluation, remediation, signed rollout, and rollback.

## Selected Linux named-Codex route

For the portal-selected original-message setup flow, follow the versioned
[packaged onboarding contract](../../packages/cli/AGENT_FABRIC_ONBOARDING.md),
not the broad lifecycle below. The user pastes one current recipient-bound portal
prompt into the genuine Codex session. The agent uses its matching bound tool or
the official `dharma setup codex --stdin` entry with that unchanged public prompt.
This is an owned named-session handoff, not arbitrary desktop-chat attachment.
Existing qualified protected homes and provider authentication are prerequisites;
the intended recipient still approves the matching device in the browser.
No supplemental human terminal commands, grant pasting or keyring troubleshooting
are part of this route. Require the actual complete readiness and operational
receipts; installation, source checks and this architectural lifecycle are not
customer qualification. The remaining sections describe broader product paths
and do not establish that automatic learning or every listed adapter is qualified.

## What the customer receives

- an organization workspace at `https://www.dharma-ai.io/portal`;
- a private agent-control repository under `dharma-ai-labs`, with the company administrator invited as a collaborator;
- a scoped organization API key for the public HQ API;
- the open-source `@dharma-ai-labs/agent-fabric` CLI;
- repository-local instructions and policy for Codex, Claude Code, Agy (preview), and Hermes Agent (preview);
- one selected execution boundary: Dharma-managed ADK, GCP Vertex BYOK, or local BYOK;
- encrypted local evidence capture and reduced trajectory synchronization;
- exact 100-trajectory analysis windows, versioned rubrics, and an organization-isolated Failure Atlas;
- evidence-linked remediation pull requests, held-out evaluation, signed skill bundles, canary installation, and rollback;
- usage and credit records scoped to the organization.

Customer tokens authenticate only to Dharma HQ. They never expose a GCP service account, internal worker URL, model-provider credential, relay secret, or another tenant's resource.

## The autonomous lifecycle

```mermaid
flowchart LR
  A[Start trial or purchase] --> B[Create Clerk account]
  B --> C[Provide GitHub username]
  C --> D[Private control repo and collaborator invite]
  D --> E[Choose managed, GCP BYOK, or local BYOK]
  E --> F[Create scoped API key]
  F --> G[Run dharma onboard]
  G --> H[Outbound relay and reduced trajectories]
  H --> I[Exact 100-trajectory window]
  I --> J[Rubrics and Failure Atlas]
  J --> K[Remediation PR and held-out gate]
  K --> L[Signed 10 percent canary]
  L --> M{Installation receipt}
  M -->|active| N[Automatic expansion]
  M -->|failed| O[Automatic rollback]
```

Two steps require customer action:

1. the company admin accepts the collaborator invitation to the private control repository;
2. for GCP BYOK only, a company cloud admin applies the generated Workload Identity Federation IAM bindings.

The dashboard performs or monitors the remaining work.

## 1. Purchase and sign in

1. Open `https://www.dharma-ai.io/subscribe`.
2. Choose the local-agent trial or the production package.
3. Create a Clerk account or sign in. The verified identity becomes the first organization owner.
4. For production, complete the hosted Stripe checkout. For the trial, continue directly to the organization workspace.

Agent Fabric activates only after the paid invoice webhook records an eligible package. The default package gate is USD 1,000 and 5,000,000 Dharma credits. A separately recorded sponsored canary can replace payment for an approved proof tenant.

Clerk and Stripe have separate responsibilities in this flow. Clerk establishes the person, organization membership, and administrator authority. Stripe hosts payment collection and supplies the signed payment event. Dharma HQ verifies that event and writes the immutable order, invoice, credit-pool, and activation records. This separation avoids adding a Clerk Billing fee to Agent Fabric usage and preserves Dharma's per-run credit settlement.

After payment, return to the same organization in the dashboard. The onboarding stage advances automatically after the verified Stripe webhook is processed; the customer does not upload a receipt or ask an operator to mark the order paid.

The onboarding page shows the exact order if payment is incomplete. It does not treat an issued or accepted order as paid.

## 2. Receive the control repository

Enter the GitHub username that should receive access. Dharma creates one private repository named `<company-slug>-agent-control` under `dharma-ai-labs` and sends that account a collaborator invitation. The centrally installed Dharma Remediation GitHub App owns automation for every customer control repository; a customer does not install a second copy of the App.

The control repository contains:

- `.dharma/agent-fabric.json`: organization and API coordinates, no secret;
- `AGENTS.md`: safe coding-agent behavior;
- `policies/`: approved policy history;
- `skills/`: remediation skill history;
- `tests/`: visible evaluation contracts;
- `.github/workflows/dharma-remediation-gates.yml`: repository and secret checks;
- `docs/DHARMA_AGENT_FABRIC.md`: company-specific start guide.

Hidden evaluation truth, customer API keys, provider credentials, and raw local trajectories are never committed.

Each source repository selected through the CLI creates one logical agent and one permanent branch in this control repository:

```text
agents/<repository-slug>-<fingerprint-prefix>
```

The branch stores Dharma manifests, skills, eval definitions, releases, and receipts. It does not mirror the source repository. Connecting the same source repository from another machine or provider adds an endpoint to the existing agent and branch.

## 3. Select an execution boundary

### Dharma-managed ADK

Choose **Dharma managed** and a spend ceiling of no more than the amount shown by the dashboard. The control plane creates a tenant-labeled GCP workload project, runtime identity, Agent Development Kit runtime, log/trace resources, and budget controls. Provisioning is asynchronous; the dashboard polls the job until it is ready or returns a specific error.

Runs are submitted to HQ and return a durable `runId`. The browser and SDK poll HQ for state and events. They do not call GCP directly.

### GCP Vertex BYOK

Choose **GCP Vertex BYOK** when the company owns the runtime project. Enter the project ID, project number, region, runtime service name, HTTPS runtime URL, and invocation service account.

The dashboard generates exact `gcloud` IAM commands binding Dharma's Vercel OIDC identity through Workload Identity Federation. A company cloud admin runs those commands, then selects **Verify**. No service-account JSON key is created or uploaded.

The customer pays Google for model/runtime use. Dharma records and charges only evaluation, orchestration, storage, tracing, and other explicitly metered Dharma services.

### Local BYOK

Choose **Local BYOK** when model credentials and execution must remain on employee devices. The relay sends signed, bounded task envelopes; the local provider uses its existing credentials. Dharma charges no provider-token usage for local execution. Semantic judging and control-plane work remain metered.

## 4. Create the organization API key

Open **Developer API > Keys**. Create one key per automation boundary rather than sharing a human key.

Typical scopes:

- local relay: `agents:read`, `agents:run`, `traces:read`, `skills:read`, `skills:write`;
- CI evaluation: `agents:read`, `agents:run`, `evals:read`, `evals:run`, `traces:read`, `usage:read`;
- read-only operations: `agents:read`, `evals:read`, `traces:read`, `skills:read`, `usage:read`.

The complete token is displayed once. Store it in the operating-system secret manager or CI secret store. Do not put it in Git, `.env.example`, logs, screenshots, issue text, or a chat transcript.

## 5. Connect local Codex, Claude Code, Agy (preview), and Hermes Agent (preview)

Prerequisites:

- Node.js 22.20.0 or later and below 25;
- Git;
- one supported provider installed and authenticated locally;
- a clean source repository;
- browser access to the signed-in Clerk organization;
- on Linux outside WSL, a Secret Service keyring for the device key: install `secret-tool` (`libsecret-tools` on Debian/Ubuntu, `libsecret` on Fedora/Arch) and a Secret Service keyring such as `gnome-keyring` or KWallet. The keyring must be unlocked in your user session, because the relay runs as a systemd user service and reads the key there. A desktop login provides this. On a host without a desktop session, such as an SSH or headless server, enable lingering with `loginctl enable-linger "$USER"`, start the keyring on the user bus (`DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u)/bus`) and unlock it, for example with `gnome-keyring-daemon --unlock`, which reads the keyring password from standard input. Unlock it again after each reboot. A keyring that runs only inside `dbus-run-session` is not visible to the relay service. Without an unlocked keyring, setup stops at `store_preflight` with reason `credential_store_unavailable` before contacting Dharma.

Install the public CLI:

```bash
npm install --global --save-exact @dharma-ai-labs/agent-fabric@0.2.267
dharma --version
```

The dashboard shows this install command only after the exact version is available from npm and its signed GitHub Release. A **CLI release gate pending** notice means the operator proof may use a reviewed source checkout, but the customer installation path is not yet released and onboarding must not be described as GA.

### What a connected computer keeps and sends

The CLI starts a relay that keeps running in the background, and after portal setup the relay starts again each time you sign in to the computer. The relay updates itself: about once an hour it asks Dharma for a newer release, installs it only when Dharma's signature and the npm package hash match, and goes back to the previous version if the new one does not start. To stop and remove it, run `dharma relay autostart disable`, `dharma relay stop` and `npm uninstall --global @dharma-ai-labs/agent-fabric`. This leaves the `.dharma` folder in each connected repository, Dharma's local data in `~/.dharma` and npm's cached copies on the computer, and the device stays enrolled until it is revoked.

At enrollment the CLI sends a device name (by default your operating-system user name followed by "device", unless you pass `--device-name`), the operating-system platform and the device's public key. Registering a workspace sends its folder name, default branch, a hashed remote and route, and the provider capabilities it detects. An enrolled device's relay opens outbound connections only. By default it uploads metadata-only trajectory capsules: IDs, provider name, a pseudonymous session ID, event kinds, times, sizes, local analysis counts, hashes and a redaction receipt. It also sends task events and results, evidence responses and skill metadata to Dharma's platform or the configured relay. When a task runs locally, its instructions and supplied context go to the provider client you installed (for example Codex or Claude Code), which uses its own sign-in and network.

If an organization admin enables content disclosure, the relay uploads content-bearing capsules, which can include the provider's own transcript records, automatically, with no confirmation per capsule. The admin sets a retention of 1 to 365 days, and uploads are capped at 1 MiB per capsule and 1 GiB per day. Excluded paths (`.env*`, `.git`, keys, `node_modules`, build output) are removed and secret-like values are rejected. If an owner approves the organization source policy, each repository a member later connects is published as validated snapshots automatically, with no default expiry and a cap of 50,000,000 bytes a day. From repository snapshots, secret-bearing paths, files over 256 KiB and snapshots over 4 MiB are always excluded.

Copy the organization-specific login command from the dashboard:

```bash
dharma login \
  --portal-url https://www.dharma-ai.io \
  --organization-id <organization-id>
```

The CLI opens a short-lived browser approval page. After the company user approves the device, select repositories only from roots the user names:

```bash
dharma repositories discover --root ~/work --json
dharma repositories connect \
  --repo ~/work/checkout-api \
  --organization-id <organization-id> \
  --policy-revision agent-fabric-policy-v1
dharma repositories list --json
dharma repositories status --repo ~/work/checkout-api --json
```

For CI or coding-agent setup, repeat `--repo` or pass `--repository-key` for a repository without a Git remote. Absolute paths never become repository identity, and discovery never scans outside the approved roots. If a root is not a Git repository, discovery checks only the folders directly inside it.

For each selected repository, the CLI:

1. creates an Ed25519 device identity sealed by the operating-system credential store;
2. derives a credential-free normalized Git remote fingerprint, or uses the explicit stable repository key;
3. reuses the existing logical agent when the repository is already connected;
4. registers the current device, workspace, and provider as endpoints of that agent;
5. obtains the permanent control branch and agent identity from HQ;
6. writes the repository bootstrap without storing the source path or Git credential;
7. detects Codex, Claude Code, Agy (preview), and Hermes Agent (preview) independently;
8. installs `.agents/skills/dharma-agent-fabric/SKILL.md`, the organization API coordinates, and a managed bootstrap Skill only for detected providers that report Skill installation as available;
9. waits for browser approval and continues automatically without a manual resume command;
10. reports evidence, task, continuation, skill-installation, activation, and rollback capabilities separately.

Verify the Codex installation before capturing evidence:

```bash
dharma skills verify --provider codex --workspace .
```

The command must report `ready: true`, `repositoryInstalled: true`, and `nativeInstalled: true`. Then start a new Codex session from this repository and invoke the `dharma-agent-fabric` Skill. A session that was already open before onboarding will not reload newly installed Skills.

Preview what can leave the device:

```bash
dharma providers list
dharma evidence preview \
  --workspace . \
  --provider codex \
  --policy .dharma/approved-policy.json \
  --maximum-sessions 20
```

Synchronize reduced evidence:

```bash
dharma evidence capture-batch \
  --workspace . \
  --provider codex \
  --policy .dharma/approved-policy.json \
  --maximum-sessions 20 \
  --sync
```

The policy-qualified preview reports the disclosure mode, consent receipt, exact capsule bytes, semantic-review candidate count, and disclosed/excluded content classes.

The default `local_analysis` mode performs deterministic self-analysis on the device and delivers:

- provider, pseudonymous session, organization, device, and workspace identifiers;
- event-kind counts, record counts and byte distributions;
- start/end timestamps, duration, completion, and coverage;
- tool-call/result counts and unmatched-call/orphan-result signals;
- runtime failure, timeout, cancellation, and partial-evidence reason codes;
- local evidence availability descriptors; skill activation is proven separately by signed installation receipts;
- redaction, omission, policy revision, and capsule lineage receipts.

The session capsule does not contain prompt/response excerpts, instructions, tool arguments/results, source code, local paths, encrypted reasoning, or credentials. Repository files are handled separately: connecting a repository uploads its text and code files, within size limits. The first authorization covers the whole repository; an administrator can then limit it to named paths and the standard skill folders. Files with a recognized secret are left out. The capsule metadata is enough for fleet coverage, operational triage, deterministic failure detection, clustering candidates, cost/latency aggregation where available, and selecting sessions for semantic review. It is the first pass, not the product endpoint. It is not enough to judge nuanced rationale or generate a trustworthy remediation by itself. A semantic evaluation must obtain the exact approved, redacted evidence spans it needs or return `insufficient_evidence`.

The client policy contract supports `metadata_only`, `local_analysis`, or `customer_authorized_content`. An administrator may make content sync the organization default only after accepting the named content classes, size and daily limits, retention, and secondary-analysis use in a durable consent receipt. Authorized content is still locally secret-redacted, workspace-bound, previewable, capped, and auditable. Without that receipt, the CLI rejects the content mode. HQ enforces that receipt, its retention period and its daily limit. Evidence requests for exact session spans also need an active content policy.

Batch capture is deliberately bounded. Use `--maximum-sessions` after reviewing the preview counts, or pass a JSON `--session-ids-file` to select exact sessions.

### Long sessions

`capture` and `capture-batch` read at most 8 MiB of a session (the first 1 MiB and the last 7 MiB) and put it in one capsule. When that capsule is larger than the policy's `maximumCapsuleBytes`, early events are dropped and the capsule is marked `partial`. Learning uses only `observed` trajectories, so a long Claude Code or Codex session sent this way does not reach learning.

For long sessions, segmented capture reads the whole session file and plans it as consecutive segment capsules:

```bash
# Plan only: nothing is written or sent.
dharma evidence capture-segments \
  --workspace . \
  --provider claude \
  --policy .dharma/approved-policy.json \
  --lookback-hours 24
```

To send segments, add `--sync`. Each run first asks HQ, through workspace registration, whether it counts a segmented session once toward its automatic analysis window. The run continues only when HQ answers `serverCapabilities.sessionSegmentUpload` with `available`. Otherwise it stops with `session_segment_upload_unavailable` before anything is written or sent, and the plan still shows how your sessions would be split.

- A segment holds complete turns and fits under `maximumCapsuleBytes`. When one turn alone does not fit, it is split where no tool call is waiting for its result. A segment is marked `partial` only when one of its records was left out: it is outside the workspace, larger than `--maximum-record-bytes` (16 MiB by default), or not valid JSON.
- Each segment has its own trajectory. Its `sessionId` is the session's pseudonym followed by `:segment:` and a six-digit index, so all segments of one session share the same prefix. Segment time ranges are in order and do not overlap.
- The last segment of a session that is still active waits until the session file has not changed for `--idle-minutes` (30 by default), and until its last tool call has its result.
- A session that cannot be read is reported with `session_capture_failed` and a failure code, and the other sessions are still planned.
- `--session-ids-file`, `--since`, `--maximum-sessions` (20 by default) and `--source-root` select sessions as in batch capture.
- To send prompts and replies without tool output, set `"captureContent": "prompts_and_responses"` in the `evidence` block of the workspace policy. Tool inputs and results, MCP results included, are then left out of every capsule and every evidence response, and each tool call is counted by tool name instead. The assistant's replies are kept as written, so a reply that repeats a tool result still carries that text. The default, `full`, keeps the redacted records. A setting signed by HQ cannot be loosened in the workspace.

Do not use `capture` or `capture-batch` and `capture-segments` for the same session. They create different trajectories for the same evidence.

Use `claude`, `agy`, or `hermes` as the provider only after the capability report says the required lifecycle is available. Hermes requires project trust and an inference provider before live tasks can run. Provider evidence or skill-discovery support alone does not imply remote task execution or content-level activation support.

`repositories connect` already starts the relay in the background. Check it with `dharma status`. Portal setup also starts it each time you sign in; a manual connection does not. To run the relay in the foreground instead, stop the background relay first. After portal setup on macOS, run `dharma relay autostart disable` before these commands, because macOS starts the relay again when it stops.

```bash
dharma relay stop
dharma relay start --policy .dharma/approved-policy.json
```

The relay has no inbound listener. It verifies signed task authority, leases, budgets, paths, registered command IDs, and the task's pinned skill bundle before using a relay-owned Git worktree.

## 6. Call a managed or BYOK agent through the SDK

Install the TypeScript client:

```bash
npm install @dharma-ai-labs/agent-fabric-sdk
```

Submit a multimodal garment appraisal:

```ts
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { AgentFabricClient } from '@dharma-ai-labs/agent-fabric-sdk';

const image = await readFile('./evidence/jacket-front.jpg');
const client = new AgentFabricClient({
  organizationId: process.env.DHARMA_ORG_ID!,
  token: () => process.env.DHARMA_ORG_API_TOKEN!,
});

const submitted = await client.submitManagedRun({
  agentId: process.env.DHARMA_AGENT_ID!,
  prompt: 'Estimate a bounded resale range. Use only the supplied image, label, condition notes, and comparable-sale evidence. Name missing evidence and do not present an unsupported exact price.',
  attachments: [{
    displayName: 'jacket-front.jpg',
    mimeType: 'image/jpeg',
    dataBase64: image.toString('base64'),
    sha256: `sha256:${createHash('sha256').update(image).digest('hex')}`,
  }],
  metadata: {
    condition: 'visible cuff wear; lining intact',
    comparableSales: [{ currency: 'USD', amount: 220, source: 'customer-supplied-record-17' }],
  },
});

console.log(submitted.runId);
```

The image is validated by MIME type, magic bytes, size, and SHA-256. HQ stores attachment receipts, not the raw base64 payload. Use `getManagedRun(runId)` and `getManagedRunEvents(runId)` for durable status and trace events.

The Python package is `dharma-agent-fabric-sdk` and exposes the same organization-scoped methods.

## 7. Send structured cross-agent help

A support agent that discovers a product bug can ask an online coding endpoint for a bounded proposal. It cannot grant itself deployment or unrestricted file authority.

```ts
await client.dispatchHandoff({
  sourceTaskId: supportTaskId,
  targetEndpointId: codexEndpointId,
  requestedResponse: 'proposal',
  responseInstructions: 'Inspect the named photo-upload validation path. Return a patch proposal and test plan. Do not merge or deploy.',
  stateEnvelope: {
    intent: 'restore garment photo upload for the affected workflow',
    evidence_used: ['support trace tr_184', 'HTTP 415 receipt', 'release policy rp_12'],
    known_state: { route: '/api/garments/images', observedStatus: 415 },
    unknown_or_missing_state: ['whether the MIME allowlist changed in the current branch'],
    allowed_next_actions: ['inspect registered repository paths', 'run registered tests', 'return patch proposal'],
    blocked_actions: ['read secrets', 'merge', 'deploy', 'contact customer'],
    decision_authority: 'proposal_only',
    tool_results: [],
  },
  evidenceReferences: [{ trajectoryId, revision: 1, capsuleHash }],
});
```

The broker enforces same-organization endpoint ownership, expiry, requested response type, evidence references, and authority. The local coding agent returns a signed task result. A support agent can consume that result only within the original workflow.

## 8. Automatic evaluation and improvement

Every completed trajectory receives deterministic checks. The daily scheduler closes exact 100-trajectory windows; incomplete trajectories carry forward. An incident or authorized API request may create a smaller, explicitly labeled window.

Semantic judging is invoked only when deterministic checks cannot author a rubric, score a nuanced outcome, cluster a failure, or synthesize a remediation. Each judge event records the rubric version, model, prompt version, confidence threshold, usage, and cost.

An analysis or experiment can target the whole organization, selected logical agents, or selected endpoints. Organization-wide automatic analysis defaults to the logical agents represented by the chosen trajectories; it does not attach an unrelated agent to a remediation campaign.

The company sees:

1. the visible evidence capsule and lineage;
2. deterministic findings and semantic judge rationale;
3. the Failure Atlas family, recurrence, affected endpoints, and business consequence;
4. the proposed policy or skill diff;
5. historical replay, held-out, regression, and canary results;
6. the GitHub pull request and immutable commit;
7. installation, activation, and rollback receipts per endpoint.

An improvement is not labeled successful until matched before/after evidence passes its configured thresholds.

## 9. Skill release behavior

HQ creates one organization remediation campaign and one child target for each affected logical agent. Every child receives its own branch, pull request, held-out result, signed bundle, rollout, installation receipts, and rollback ancestor:

```text
remediation/<agent-key>/<candidate-id>
```

The pull request targets the agent's permanent branch, not `main` and not another agent's branch. A parent campaign can coordinate a cross-agent change while each child remains independently testable and reversible.

- R0-R2: eligible for policy-controlled advancement after all evaluation and security gates;
- R3-R4: require an organization-admin approval before promotion;
- all releases: begin with a 10 percent canary;
- all child releases: require at least 20 non-source held-out trajectories, regression checks, security checks, and a successful canary;
- active installation receipt with no failure: rollout expands;
- any failed or rolled-back receipt: rollout returns to its signed ancestor;
- in-flight tasks stay pinned to the bundle present when the task began.

The first approved release establishes the organization's auto-update policy. Later R0-R2 releases can advance automatically after every gate passes. R3-R4 releases always stop for an organization administrator.

## Host requirements for registered commands

Tasks that name registered commands (acceptance commands such as `repo.test`)
run them only inside an operating-system sandbox. The relay host must be Linux
with:

- bubblewrap 0.6.0 or newer from the distribution, installed at
  `/usr/bin/bwrap` (for example `sudo apt-get install bubblewrap`);
- unprivileged user namespaces allowed for bubblewrap. WSL1 and containers do
  not qualify. Ubuntu 23.10 and later, including 24.04, restrict them through
  AppArmor by default; see below;
- Git 2.41 or later. With an older Git (Ubuntu 22.04 ships Git 2.34), tasks run,
  but a task that writes or changes a `.gitattributes` file fails closed with
  `relay_git_isolation_failed`: an older Git cannot read attributes from the
  starting commit, so the relay cannot check the task's changes safely;
- tasks with network authority `deny`.

WSL2 support for registered commands is pending qualification on a real host.
Until then a relay on WSL2 refuses tasks that name registered commands with
`wsl2_unqualified`, before bubblewrap is looked up or any command starts. Tasks
without registered commands run on WSL2 as before.

### Ubuntu 23.10 and later: an AppArmor profile for bubblewrap

These releases set `kernel.apparmor_restrict_unprivileged_userns=1`. Ubuntu
24.04 ships no AppArmor profile that lets bubblewrap through, so bubblewrap
cannot set up its namespaces
(for example `bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted`),
and the relay refuses tasks with `user_namespaces_unavailable`. When AppArmor's
restriction is the only cause (the detail shows
`apparmor_restrict_unprivileged_userns=1`, and neither `max_user_namespaces=0`
nor `unprivileged_userns_clone=0`), the fix line names this profile. It is
`packaging/apparmor/bwrap-dharma` in the Dharma Agent Fabric source repository.

Know what it allows before you install it. Any local user or program can run
bubblewrap, and with this profile bubblewrap can create user namespaces and use
capabilities inside them to set up its sandbox. The programs bubblewrap starts
run under a child profile: they get no capabilities and cannot create user
namespaces, even when bubblewrap is asked to keep capabilities. That covers the
programs bubblewrap starts, not code a local user loads into bubblewrap itself,
for example with `LD_PRELOAD` or a debugger: that code runs under bubblewrap's
own grants and can create user namespaces with capabilities inside them. So,
as with AppArmor's own bubblewrap profile, installing this profile comes close
to lifting the restriction for any local user who sets out to get around it.
Install it only where you trust every local user, or let only the relay's user
run bubblewrap: create a group for it, add the relay's user, and run
`sudo dpkg-statoverride --update --add root <group> 0750 /usr/bin/bwrap`. That
does not cover code that runs as the relay's user, including code a task wrote
and Codex ran during its turn: that code can still load code into bubblewrap
(`LD_PRELOAD`) and get the profile's grants. The profile follows AppArmor's
`bwrap-userns-restrict` profile.

```text
# Dharma Agent Fabric command sandbox, for hosts where kernel.apparmor_restrict_unprivileged_userns=1
# (Ubuntu 23.10 and later) and no other AppArmor profile covers /usr/bin/bwrap.
# Any local user or program can run bubblewrap. bubblewrap may create user namespaces and use
# capabilities inside them to set up its sandbox. Every program it starts runs under
# bwrap-dharma-child, stacked on bwrap-dharma: it has no capabilities and cannot create user
# namespaces, even when bubblewrap is asked to keep capabilities. Modelled on AppArmor's
# bwrap-userns-restrict profile.

abi <abi/4.0>,
include <tunables/global>

profile bwrap-dharma /usr/bin/bwrap flags=(attach_disconnected,mediate_deleted) {
  allow capability,
  allow file rwlkm /{**,},
  allow network,
  allow unix,
  allow ptrace,
  allow signal,
  allow mqueue,
  allow io_uring,
  allow userns,
  allow mount,
  allow umount,
  allow pivot_root,
  allow dbus,
  allow pix /** -> &bwrap-dharma//&bwrap-dharma-child,
}

profile bwrap-dharma-child flags=(attach_disconnected,mediate_deleted) {
  allow file rwlkm /{**,},
  allow network,
  allow unix,
  allow ptrace,
  allow signal,
  allow mqueue,
  allow io_uring,
  allow dbus,
  allow pix /** -> &bwrap-dharma-child,
  audit deny capability,
}
```

Save it as a file named `bwrap-dharma`, then, as an administrator, install it and
load it:

```text
sudo install -o root -g root -m 0644 bwrap-dharma /etc/apparmor.d/bwrap-dharma
sudo apparmor_parser -r /etc/apparmor.d/bwrap-dharma
dharma relay sandbox status
```

The last command must now print `usable`. If `dharma relay sandbox status`
already prints `usable`, the host needs no profile. AppArmor loads the profile again at
every boot. Do not set `kernel.apparmor_restrict_unprivileged_userns=0`: that
lifts the restriction for every program on the host.
CI installs this same file with these same commands on an Ubuntu 24.04 runner
with the restriction turned on, proves that a program bubblewrap starts can use
no capability and cannot create a user namespace, then runs the full sandbox
suite.

macOS and native Windows relays refuse these tasks. Tasks without registered
commands are unaffected on every host.

A refused task ends with one `failed` event with
`code: 'registered_commands_refused'` and a `reason`. The relay also writes a
`registered_command_sandbox` line at start with the reason and the fix:

| Reason | What to do |
|---|---|
| `platform_unsupported` | Run the relay on Linux. |
| `wsl2_unqualified` | WSL2 support is pending qualification. Run the relay on a Linux host for tasks that name registered commands. Tasks without registered commands are unaffected. |
| `bubblewrap_missing` | Install bubblewrap from the distribution. |
| `bubblewrap_too_old` | Install bubblewrap 0.6.0 or newer. |
| `bubblewrap_untrusted` | Reinstall bubblewrap so `/usr/bin/bwrap` is root-owned, not setuid and changeable only by root. |
| `user_namespaces_unavailable` | If the fix line names the `bwrap-dharma` profile (the detail shows `apparmor_restrict_unprivileged_userns=1`, and neither `max_user_namespaces=0` nor `unprivileged_userns_clone=0`), install the profile above. Otherwise allow unprivileged user namespaces for bubblewrap and run the relay on a Linux host rather than in a container. |
| `sandbox_probe_failed` | Run the relay on a supported host; report the named check. |
| `network_not_denied` | Give the task network authority `deny`. |

To check a host before or after enrollment, run:

```text
dharma relay sandbox status
dharma relay sandbox status --json
```

It runs the same sandbox probe the relay runs and prints either `usable` with
the bubblewrap path, version and `sha256`, the sandbox policy and the passed
checks (exit code `0`), or `refused` with the reason from the table above, the
detail and the fix (exit code `1`). It is read-only: it takes no other option,
starts no relay, reads no enrollment and changes no setting. `--json` prints one
JSON value on standard output for scripts.

Already-enrolled devices: after updating, install bubblewrap and restart the
relay. Change user-namespace settings only if the start line or
`dharma relay sandbox status` then reports `user_namespaces_unavailable`, and
then only as that fix line says (on Ubuntu 23.10 and later, with the
`bwrap-dharma` profile above).

Commands inside the sandbox have no network and no Git and must find their
dependencies already in the worktree. They see only the worktree, `/usr`, the
`/bin`-style folders, a few named `/etc` files and the relay's Node binary and
npm. Not visible: toolchains under the user's home or under `/opt` (other than
the relay's Node), and distribution packages that keep part of their files
under `/etc`, such as OpenJDK. A command that needs one of these fails as an
ordinary acceptance command, with a non-zero exit code and the tool's or
bubblewrap's error on standard error; it is not a sandbox refusal. A command
killed by a signal shows exit code `128 + signal number`, and cancellation is
immediate.
Skill smoke checks are operator commands and are outside the sandbox.

## 10. Security, privacy, and offboarding

- captured raw evidence stays in the encrypted local vault, for 30 days by default. Its content leaves the device only when an organization administrator authorizes bounded content sync;
- deterministic local analysis is the recommended initial automatic mode;
- expanded evidence requires an active content policy approved by an administrator, and a recorded evidence request from a member or token with `traces:read`. There is no separate approval for each request;
- all server mutations require organization capability checks and idempotency keys;
- task and A2A messages are structured and bounded, not arbitrary remote shell;
- local and cloud provider credentials remain in their original boundary;
- cross-tenant identifiers return non-enumerating errors;
- device revocation stops relay access;
- GitHub App removal stops repository writes;
- WIF removal stops BYOK invocation;
- organization kill switches can stop onboarding, evidence, tasks, analysis, GitHub writes, or rollout independently.

For offboarding, revoke devices and API keys, remove the customer collaborator, archive the control repository, remove WIF bindings, disable runtime execution, export the required audit package, and apply the contracted retention/deletion policy. A Dharma operator also removes that control repository from the central GitHub App installation.

## Availability labels

Use the dashboard's current capability report as the authority. A feature is not available merely because its UI, source code, or plugin manifest exists. The following require live receipts before a broad GA claim:

- unassisted fresh-company purchase-to-operation onboarding;
- Codex, Claude Code, Agy, and Hermes capture/task/skill/rollback lifecycles that are marked available by the live capability report;
- managed ADK and GCP BYOK real execution;
- a complete 100-trajectory window through remediation and forced rollback;
- OpenAI directory approval. Until OpenAI approves it, the plugin must be described as submitted or in review.
