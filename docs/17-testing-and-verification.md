# Testing and Verification

## Test philosophy

A passing unit suite does not prove a host, device, or deployment works. The system needs layered evidence from deterministic fixtures through real-host and end-to-end smokes.

## Unit tests

Cover:

- schema validation;
- canonical signature input;
- policy parsing and narrowing;
- secret detection and redaction;
- path normalization;
- content hashing;
- deduplication;
- capsule revisioning;
- replay and expiry;
- task state transitions;
- command allowlists;
- worktree containment;
- skill bundle verification;
- activation and rollback;
- cost hard caps;
- tenant-bound repository methods.

## Provider adapter fixtures

For every provider:

- positive workspace match;
- foreign workspace rejection;
- missing cwd;
- Windows and POSIX paths;
- spaces, Unicode, punctuation, and case;
- symlink and canonical path;
- unknown event types;
- missing usage fields;
- cancelled, failed, and successful tool calls;
- duplicate source files;
- secret-shaped content;
- partial transcript and audit coverage.

## Protocol tests

- valid handshake;
- invalid device signature;
- expired message;
- duplicate message ID;
- sequence rewind;
- reconnect and cursor resume;
- chunk hash mismatch;
- idempotent duplicate upload;
- task lease expiry;
- duplicate task offer;
- offline message delivery;
- device revocation during task;
- skill release replay;
- policy revision mismatch.

## Local vault tests

- encrypted-at-rest assertion;
- atomic write recovery;
- corrupted blob detection;
- key loss behavior;
- retention and garbage collection;
- disclosure receipt integrity;
- no plaintext secret in metadata, log, or crash output;
- spool restart and resume.

## Task-runner tests

- worktree created outside active workspace;
- write path escape denied;
- command not in registry denied;
- network policy enforced;
- provider process cancellation;
- timeout;
- acceptance failure;
- changes left uncommitted on a local task branch;
- no default-branch merge;
- no push;
- active Skill bundle pinned;
- registered commands run only inside the operating-system sandbox: the
  bubblewrap argument list and environment are pure functions with snapshot
  and negative tests; the live probe runs with injected dependencies on every
  operating system; acceptance-loop tests run on every operating system through
  a stand-in for bubblewrap that reports its child as bubblewrap does.

### Real-sandbox tests

`packages/task-runner/src/registeredCommandSandbox.linux.test.ts` runs the real
bubblewrap. It is controlled by `DHARMA_SANDBOX_EXPECT`:

- unset: the file skips (Windows, macOS and local runs);
- `usable`: the host must be Linux and the probe must be usable, or the file
  fails. It then proves, with synthetic canaries only: a home canary and a
  Dharma-home canary are unreadable; a parent-environment sentinel and the test
  process are invisible; writes to `/`, `/usr`, the workspace and the `.git`
  pointer fail; the approved policy file and the workspace launchers in
  `.dharma/bin` are invisible and unchanged after a command tries to write,
  append, remove, replace or move them; a `/tmp` write stays inside the sandbox; a worktree write and
  `npm run` succeed; a host loopback listener is unreachable and only loopback
  exists; no inherited sockets or files are open; no capabilities remain;
  nested user namespaces fail; a detached process stops at the timeout; and
  the relay's Git still reports a write outside the signed paths and runs no
  filter from global configuration, no repository-configured filter that a
  task-written `.gitattributes` assigns, and no hook the task wrote. The two
  `.gitattributes` cases expect the task to complete on Git 2.41 or later and
  to fail closed (`relay_git_isolation_failed`, `attributes_changed`) on an
  older Git;
- `refused`: the probe must return `user_namespaces_unavailable` with the
  host's user-namespace setting in its detail, and a task that names registered
  commands must be refused before the provider, with no command run.

The Linux CI leg installs bubblewrap and runs validation with `usable` on the
image's default user-namespace settings. It then sets
`user.max_user_namespaces=0` and runs the file with `refused`. (The
ubuntu-latest image, Ubuntu 26.04, ships an AppArmor profile for bubblewrap, so
the AppArmor restriction alone does not stop bubblewrap there.)
A separate `Command sandbox (ubuntu-22.04)` job repeats the same preparation,
the file with `usable` and the refusal proof on Ubuntu 22.04, whose bubblewrap
(0.6) runs without `--disable-userns`. Before the sandbox steps it installs the
distribution's Git (the newest `git` and `git-man` that `apt-cache madison`
lists from outside a PPA, checked to be 2.34), because the runner image adds a
newer Git from the git-core PPA and stock Ubuntu 22.04 has Git 2.34; so the
job proves the fail-closed `.gitattributes` result a stock host gives. It builds
once and runs only these steps, and it also runs
`dharma relay sandbox status --json`: on the usable host it must report
`usable` and exit 0, on the restricted host it must exit 1 with
`user_namespaces_unavailable`, and neither run may leave a Dharma home behind.

A `Command sandbox (ubuntu-24.04 restricted)` job stands for a stock Ubuntu
24.04 host, which sets `kernel.apparmor_restrict_unprivileged_userns=1` and has
no AppArmor profile for bubblewrap. It turns the restriction on; then
`dharma relay sandbox status --json` must exit 1 with
`user_namespaces_unavailable`, the AppArmor setting in the detail and the
`bwrap-dharma` profile in the fix. It installs `packaging/apparmor/bwrap-dharma`
with the commands the customer guide prints, with the restriction still on.
Then two programs run through bubblewrap must start and be denied: one started
with `--cap-add ALL` as uid 0 tries to set the host name, and one tries
`unshare --user`. Any local user can run bubblewrap, so this proves the profile
hands neither capabilities nor user namespaces on to the programs bubblewrap
starts. Then the status must be `usable` and the file must pass with `usable`.
`scripts/ci-budget.test.mjs` pins every one of these steps, and checks that the
customer guide and the task-runner README print that profile file verbatim with
the same commands.

A Linux CI pass is not WSL2 proof. WSL2 hosts, including the Windows interop
cut, still need a recorded qualification run on a real host. Until that run
passes, the probe refuses WSL2 with `wsl2_unqualified` before bubblewrap is
looked up; a unit test with a stubbed WSL2 host checks that nothing starts.

## Skill tests

- deterministic bundle build;
- source commit and hash match;
- bad signature rejected;
- wrong organization rejected;
- wrong provider target rejected;
- staged install does not alter active version;
- activation smoke;
- next-session activation semantics;
- forced canary failure;
- automatic rollback;
- installation receipt signature;
- running task remains pinned.

## Server tests

- organization and tenant isolation;
- device and workspace authorization;
- object-storage prefix isolation;
- evaluation hidden-truth separation;
- judge usage and cost receipt;
- budget cap;
- GitHub App repository boundary;
- R3 and R4 releases need an organization-admin approval;
- rollout cohort selection;
- rollback fanout;
- MCP tool source permission enforcement.

## End-to-end vertical slices

### E2E-1: local capture

Codex fixture session -> local vault -> reduced capsule -> schema validation -> no network.

### E2E-2: remote sync

Relay -> authenticated connection -> capsule upload -> server receipt -> reconnect without duplicate.

### E2E-3: evidence expansion

Server request -> local policy -> exact span -> filtering -> upload -> disclosure receipt.

### E2E-4: local task

Server task -> worktree -> Codex or Claude -> test -> uncommitted changes on a local task branch -> task receipt.

### E2E-5: A2A

Managed agent -> local agent -> structured handoff -> local response -> conversation lineage.

### E2E-6: skill release

Failure family -> remediation PR -> held-out pass -> signed bundle -> canary install -> activation -> expansion.

### E2E-7: rollback

Bad bundle -> canary health failure -> prior bundle restored -> receipt and task recovery.

### E2E-8: BYOK billing

Local provider task -> no Dharma model token charge -> server judge -> Analysis Token charge only.

## Native host smoke

A provider is public only after:

- installed real host version recorded;
- source discovery verified;
- configured assets verified;
- session capture verified;
- task invocation verified when claimed;
- skill discovery and activation verified;
- evidence limitations documented.

## Cross-platform CI

Required:

- Ubuntu;
- macOS;
- Windows;
- WSL integration smoke in a dedicated environment when possible.

## Security tests

- credential-shaped fixtures;
- path traversal;
- symlink escape;
- zip slip;
- malicious Skill archive;
- signature substitution;
- replay;
- tenant ID confusion;
- object URL reuse;
- prompt injection in trajectory content;
- judge hidden-truth leakage;
- task command injection;
- audit log secret leakage.

## Performance tests

- 1 GB raw local trajectory reduced within policy limits;
- 10,000 session event normalization;
- 1,000 concurrent connected devices in gateway benchmark;
- reconnect storm;
- object upload concurrency;
- 10,000 device rollout fanout;
- local relay CPU and memory at idle and capture.

The rollout fanout gate runs the production client implementation for every simulated device: signed bundle verification, isolated native skill activation, active-bundle marker, unique installation receipt, device signature, and receipt verification. Run it with:

```bash
npm run load:skill-rollout
```

The harness deletes its temporary device roots after the result is recorded. Pair this client fanout gate with the live relay connection/reconnect benchmark; neither substitutes for the other.

## Release evidence

Every release records:

- exact commits;
- schema versions;
- package hashes;
- unit and integration results;
- cross-platform results;
- native host smokes;
- security results;
- known limitations;
- rollback route.
