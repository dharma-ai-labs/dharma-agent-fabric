# Security, Privacy, and Threat Model

## Security posture

Dharma Agent Fabric has deep access to developer trajectories and can execute repository tasks. The system must be designed as a high-trust developer infrastructure product, not as a convenience plugin.

## Protected assets

- source code;
- prompts and agent conversations;
- Git history and diffs;
- command output;
- credentials and secrets;
- customer and employee identity;
- proprietary Skills and policies;
- hidden eval truth;
- remediation logic;
- device keys;
- organization billing and usage;
- release and rollback authority.

## Principal threats

### T1. Secret exfiltration

A trajectory contains an API key, `.env` value, connection string, private key, or token.

**Controls:** local secret filtering, path exclusion, value-level tests, no raw logs, expansion re-filtering, customer patterns, incident revocation.

### T2. Cross-workspace evidence contamination

A provider's global session store includes unrelated repositories.

**Controls:** exact workspace binding, positive and negative fixtures, canonical path handling, no unqualified global session ingestion.

### T3. Malicious or compromised server task

The server sends a broad command or attempts to read unrelated local data.

**Controls:** outbound-only connection, signed typed tasks, local default-deny policy, exact workspace, approved commands, worktrees, expiry, replay protection, local rejection.

### T4. Compromised relay device

An attacker steals device credentials or local vault access.

**Controls:** OS keychain, encrypted vault, revocable device key, short-lived sessions, device posture, no reusable organization admin token, remote revocation.

### T5. Supply-chain attack through skill update

A malicious or accidental Skill release reaches all agents.

**Controls:** branch and release separation, exact commits, deterministic bundle, signatures, risk classification, organization-admin approval for R3 and R4, canaries, activation smoke, rollback.

### T6. Judge leakage

Hidden truth or held-out cases become visible to the agent under evaluation.

**Controls:** separate stores and identities, freeze output before judge context, no shared prompt cache, audit input hashes, leakage tests.

### T7. Cross-tenant data access

One organization accesses another's trajectories, tasks, Skills, or receipts.

**Controls:** organization-bound authorization, tenant-scoped database queries, object-store prefixes, per-organization keys, row-level security as defense in depth, negative tests.

### T8. Employee surveillance misuse

Managers use trajectory data for covert personnel monitoring unrelated to agent reliability.

**Controls:** clear employee disclosure, purpose limitation, role-based access, workspace boundaries, retention controls, derived team reporting by default, audit of content access, local visibility.

### T9. Unbounded model cost

A server loop repeatedly invokes judges or managed agents.

**Controls:** purpose-specific budgets, hard caps, idempotency, model allowlists, recursion limit, approval threshold, cost receipts.

### T10. Remote task escapes worktree

A task modifies the active developer workspace or external path.

**Operator rule:** the local relay starts the provider process as the operating-system user that runs the relay and does not sandbox it. The provider is a trusted component: nothing in the relay stops the provider process from reading or changing what that user can, including other repositories and credential files in the home directory. The Codex provider runs under its own sandbox setting; other providers' own tools are outside the relay's boundary. Registered and acceptance commands follow the separate rules in the task runner package guide. After the provider step and after each acceptance command that runs, the relay runs a write-scope check with Git inside the temporary task worktree. It lists changed tracked files and new files that Git does not ignore, and raises an error if one is outside the signed write paths. It does not see reads, writes outside the task worktree, or writes to files that Git ignores. Enrol only workspaces whose content you trust a provider to act on as your own operating-system user.

**Controls:** canonical path containment, OS sandbox where possible, worktree root enforcement, write interception, command policy, post-task diff audit.

### T11. Provider-written code runs as the relay user

A registered command (an acceptance command or the external-effect receipt
command) runs code the provider may have written into the task worktree. Run
as the relay's operating-system user, it could read that user's credential
files, the Dharma home, other processes and the network.

**Boundary:** registered commands run only inside a bubblewrap sandbox on Linux.
Each command gets new user, process, IPC, host-name, cgroup and
network namespaces; no capabilities; an empty read-only root with system
folders and the relay's Node binary and npm package (not the rest of its
installation folder); private `/proc`, `/dev`, `/tmp` and
home; and the task worktree as the only writable folder, with its `.git`
pointer read-only. A live probe checks this policy, not only the presence of
bubblewrap, before every task that names registered commands. Tasks that name
registered commands are refused before the provider starts when the host has no
usable sandbox (macOS, native Windows, WSL1, containers, hosts without
bubblewrap or user namespaces), on WSL2 (`wsl2_unqualified`, below), or when the task's network authority is not
`deny`. There is no opt-out. A sandbox that fails to start fails the task; the
command is never re-run on the host. Claude gets no command tools for these
tasks, so it cannot run the same commands unsandboxed during its turn. Codex
keeps its own shell under its own sandbox setting (see the residuals). The
relay's own Git calls for a task, including the write-scope checks
after the provider and after each command, run nothing the task could have
written. Only the calls before any task code runs (reading the operator's
checkout settings and global exclude file, and `git worktree add`) use the
operator's normal Git configuration, so the task worktree matches the
operator's checkout. Every later call runs from a relay-owned folder (so a
`git` program written into the worktree is never found); ignores system and
global Git configuration (`GIT_CONFIG_NOSYSTEM`, a relay-owned empty
`GIT_CONFIG_GLOBAL`, and a relay-owned empty `HOME` and `XDG_CONFIG_HOME`)
apart from the checkout settings and exclude file read before the task; uses a
relay-owned empty hooks folder and turns off the file-system monitor, the
untracked cache and the global attributes file; keeps only absolute `PATH`
entries (also before the task), so a filter Git starts from the worktree root
cannot resolve to a program the task wrote; reads attributes from the
starting commit (`--attr-source`, Git 2.41 or later; an older Git fails the
task closed when a `.gitattributes` file changed or appeared); never looks
inside submodule folders; uses repository paths pinned before the provider
ran; turns off external diff and text-conversion drivers; and checks, before
and after each call, that the `.git` pointer and the Git-directory attributes
and exclude files are unchanged and that the repository configuration changed
in no entry other than `branch.*`, `remote.*`, `lfs.<url>.access`,
`submodule.<name>.url` and `submodule.<name>.active`. A `.gitignore` the task
changed or added must sit inside the write paths, in a `.pytest_cache`,
`.mypy_cache` or `.ruff_cache` folder, or in a folder that rules the task did
not write already ignore. Any other change fails the task closed with
`relay_git_isolation_failed`. Because Git never looks inside submodule
folders, the write-scope check also compares each submodule folder outside the
write paths with what it held right after the checkout. Because
`git ls-files --others` skips `.git` entries, folders it cannot open (with
only a warning) and named pipes and sockets, the write-scope check fails on
any warning from those listings and walks the worktree outside the write
paths, submodule folders and ignored folders, refusing a `.git` entry other
than the root pointer, an unreadable folder, or a file that is neither a
regular file nor a link.

The relay reads the registered commands a task names from
`<workspace>/.dharma/approved-policy.json` once, at admission, before the
provider starts, and hands the task runner a copy frozen at every level. Every
command lookup for that task, before and after the provider, reads only this
copy; no command lookup reads the policy file again. So the provider, which runs
unsandboxed, cannot change the commands of the task it runs in by rewriting
the policy file or the workspace launchers in `.dharma/bin`. A registered
command cannot reach either: the sandbox does not show the workspace. A
`remediation_smoke` task passes the same admission and sandbox as any other
task. Skill smoke checks start only from the operator's
`dharma skills sync --smoke-command`: no task field names one, the task path
installs no skill, and the relay's automatic skill activation passes no smoke
command.

Every task receipt names the command sandbox the task was admitted with
(receipt revision `dharma.task-receipt/v2`). For a task that names registered
commands it records bubblewrap's absolute path (`/usr/bin/bwrap` or
`/bin/bwrap`), its version and the `sha256` of the binary the probe read, the
sandbox policy (`bwrap-policy/2`), the host kind (`linux` or `wsl2`) and the
probe result: `passed`, the named checks the probe proved, and when it ran. The
tuple is recorded whether or not a command ran before the task ended. A task
without registered commands records `not_used`. The runner checks the tuple
before anything runs, writes it into the action execution journal before any
effect, and the relay posts it with the task outcome. A receipt written after a
receiver restart reports the sandbox the interrupted execution was admitted
with, or `unavailable` when its journal entry predates the tuple.

**Residuals:**

- The provider process is a trusted component, not a sandboxed one. Codex keeps
  its own shell under its own sandbox setting, which limits writes and network
  but not reads, so code it runs during its turn, including code the task wrote,
  can read what the relay's user can read. Other providers' own tools are
  outside this boundary.
- Kernel flaws in namespaces or bubblewrap are out of scope.
- No seccomp filter yet. On bubblewrap below 0.8.0 (for example Ubuntu 22.04),
  nested user namespaces are not blocked.
- Filter and diff drivers that the operator's configuration defines (for
  example large file storage) still run for paths that the starting commit's
  attributes assign to them. That configuration is read before the task.
- The provider process can still change the Git or relay binaries themselves.
- Skill smoke checks are operator commands and are outside this boundary.
  They run on the host in the installed bundle's folder, and no task starts
  one.
- The relay verifies the server-signed workspace authorization and signed
  tasks only under the server pin in the secure-store enrollment anchor (see
  "Workspace policy authorization" below), not under the pin in `device.json`
  alone. This stops a process that can write only files. The provider runs as
  the relay user, so it can also rewrite the operating-system credential
  store that holds the anchor and the device key, the relay install and its
  service unit; against that provider the anchor is a speed bump, not a
  boundary. Closing it needs the provider isolated from the relay user.
- The registered commands in the approved policy file are local operator
  configuration: they are not in the server-signed workspace authorization
  and nothing pins them. A provider that rewrites the file cannot change the
  task it runs in, but the next task reads the file as it is then. A pin
  kept on the same host would not help, because the provider runs as the
  same user. Closing this needs the registered commands inside the
  server-signed authorization.
- The receipt's sandbox tuple is what the relay probed and observed, not a
  signed attestation of the host. It names the bubblewrap binary and policy
  the probe checked; it does not prove the kernel enforced more than the
  probe's named checks. The provider runs as the relay user, so it could
  change a stored receipt file, and a delivery retry returns the stored
  receipt.
- After a completed task with a skill bundle, the relay reads the workspace
  policy file again, after the provider ran, for the content-transmission
  check before it uploads the task's trajectory. That read decides only
  whether evidence is uploaded; it never supplies a command or its argv.
- WSL2 has not been qualified on a real host, so a WSL2 host refuses tasks
  that name registered commands with `wsl2_unqualified` before bubblewrap is
  looked up or any command starts. A self-built WSL2 kernel whose release
  lacks "microsoft" is still classed as WSL2 from `WSL_DISTRO_NAME`,
  `WSL_INTEROP`, `/proc/sys/fs/binfmt_misc/WSLInterop` or `/run/WSL`, and an
  unreadable kernel release refuses with `sandbox_probe_failed`. Tasks without
  registered commands are unaffected. The WSL2 detection and the `wsl_interop_cut` probe check stay in
  the code, so re-enabling WSL2 after a recorded qualification is a one-line
  change; until then no receipt records host `wsl2`.
- Tasks with registered commands and a network grant are refused; there is no
  command-level network deny for them yet.

## Data classification

| Class | Examples | Default handling |
| --- | --- | --- |
| Restricted | secrets, credentials, private keys | Never uploaded; redact locally |
| Confidential source | code, diffs, prompts, transcripts | Upload only under workspace policy; encrypt and retain narrowly |
| Sensitive identity | names, emails, home paths | Pseudonymize unless operationally required |
| Internal metadata | task IDs, provider versions, skill versions | Organization-scoped storage |
| Public | open-source Skill docs, public plugin metadata | Public repository permitted |

## Organization policy and employee disclosure

Before `reduced_full_session` or `incident_capture` is enabled, the organization must define:

- repositories in scope;
- participants and roles;
- evidence purpose;
- content categories;
- local and server retention;
- who can inspect raw excerpts;
- whether employee-level identity is visible;
- whether evidence may be used for performance management;
- model providers used for analysis;
- cross-customer reuse policy;
- deletion and subject-access process;
- incident process.

The CLI displays the active policy and current upload preview.

## Local user controls

The user can:

- view pending capsule contents;
- view redactions and omissions;
- stop the relay for all workspaces with `dharma relay stop`. To keep it from starting again by itself, run `dharma relay autostart disable` first;
- inspect installed Skills;
- revoke the device in the portal;
- request local deletion when policy permits.

There is no local confirmation step in 0.2.x. `tasks.requireLocalConfirmationFor` is reserved and not enforced, and Fabric does not guard push, merge or deploy in a Claude or Codex session that Fabric did not dispatch.

## Cryptography

### Device identity

- Ed25519 signing key.
- Public key registered with device.
- Rotation and revocation supported.

### Workspace policy authorization

- The server signs each workspace's evidence settings as
  `dharma.workspace-policy-authorization/v1` (Ed25519, valid for 24 hours).
  The relay writes the verified result into
  `<workspace>/.dharma/approved-policy.json`.
- Trust anchor: the server pin and signing keyset recorded in the
  secure-store enrollment anchor at enrollment (`dharma login` or setup).
  `device.json` repeats them, but the relay does not trust that copy alone.
  The workspace policy sync, the policy loader and task admission take the
  pin from the anchor, or check that `device.json` matches it, before they use
  anything the authorization or a task carries. A mismatch fails closed with
  "Device configuration does not match the secure enrollment anchor. Run
  dharma login again.", and a device with no anchor with "Device enrollment
  is not anchored in secure storage. Run dharma login again.". There is no
  trust-on-first-use: a missing anchor is never filled from `device.json`.
  Every enrollment since the anchor was introduced writes one, and a device
  without one already cannot open a relay session.
- An interrupted keyset install leaves the anchor, its write-ahead record,
  one keyset ahead of `device.json` with the same pin. The anchor check runs
  before session open, so it completes that install with the same verified
  recovery session open runs. The recovery refuses a keyset the pinned key
  did not sign and never changes the pin.
- At relay start and at the `policy_verification` stage, these anchor
  refusals record `connection_trust_requires_recovery`, as at session open.
  The lost-authorization refusal below records
  `workspace_policy_authorization_missing`. `dharma status` gives the remedy
  for each.
- Every disclosure mode is verified. A policy file that holds a server
  authorization is checked against the anchored pin, the organization and
  the workspace, and its signed evidence fields replace the file's.
  `customer_authorized_content` also needs an unexpired authorization and
  passes the anti-rollback check. An expired `local_analysis` or
  `metadata_only` authorization still loads, so local commands keep working
  offline; it grants no content disclosure, and a file relabelled no-content
  that holds a content grant is checked as content.
- A policy file without a server authorization is local operator
  configuration (a workspace that was never registered, or a dry run). It
  loads as it is, with no server-derived field, unless the workspace has
  accepted an authorization before (its anti-rollback record exists); then it
  fails closed with "Workspace policy lost its server authorization. Run
  dharma workspace sync again.".
- Not covered: the anchor sits in the same user's credential store as the
  device key (see T11). Skill updates already verify under the anchored pin.
  Signed evidence requests are still verified under the pin in `device.json`.

### Local vault

- XChaCha20-Poly1305 or AES-256-GCM.
- Master key sealed by OS keychain.
- Per-blob nonce.
- Authenticated metadata.

### Transport

- TLS 1.3.
- Application-level signed envelopes.
- Optional mTLS for enterprise deployments.

### Server storage

- Per-organization KMS envelope encryption.
- Separate object prefixes and access policies.
- Encrypted backups.
- Key rotation and deletion process.

### Skill releases

- Ed25519 or Sigstore-compatible signing.
- Exact bundle hash and source commits.
- Offline-verifiable public release key.

## Authorization model

Actors:

- local developer;
- organization member;
- organization agent operator;
- eval owner;
- skill author;
- skill release approver;
- security approver;
- device;
- local relay;
- managed worker;
- GitHub App;
- MCP app client.

Capabilities are named and narrow. Examples:

```text
agent_fabric.devices.read
agent_fabric.devices.manage
agent_fabric.trajectories.read
agent_fabric.evidence.request
agent_fabric.tasks.create
agent_fabric.tasks.cancel
agent_fabric.messages.send
agent_fabric.evals.create
agent_fabric.remediations.propose
agent_fabric.skills.edit
agent_fabric.skills.release
agent_fabric.skills.rollback
agent_fabric.billing.read
```

A human role does not automatically grant device or task authority.

## Audit

Tamper-evident audit events are required for:

- login and enrollment;
- device key rotation or revocation;
- workspace registration;
- evidence policy change;
- capsule upload;
- expanded evidence request and response;
- raw excerpt inspection;
- task creation, acceptance, cancellation, and completion;
- A2A message delivery;
- judge invocation;
- rubric proposal;
- remediation PR;
- skill release, install, activation, and rollback;
- cost-cap decision;
- data deletion.

## Retention

Configure separately:

- raw local evidence;
- reduced server content;
- structured metadata;
- eval datasets;
- remediation evidence;
- audit receipts;
- backups.

Deletion must propagate through primary stores, derived assets where traceable, and backup expiry. Immutable audit may retain non-content evidence of the deletion action.

## Security acceptance gates

Before pilot:

- secret-leakage fixture suite passes;
- cross-workspace negative tests pass;
- task path escape tests pass;
- replay and expiry tests pass;
- skill signature and rollback tests pass;
- tenant isolation tests pass;
- device revocation test passes;
- a documented employee and customer data policy exists;
- an incident response owner is named.

Before broad release:

- independent security review;
- threat-model refresh;
- dependency and artifact provenance;
- signed binaries;
- secure update channel;
- penetration test of relay and control plane;
- deletion verification;
- disaster recovery exercise.
