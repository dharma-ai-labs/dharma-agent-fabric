# CLI Command Contract

## Human and machine modes

Every command supports readable output by default and `--json` when used by agents or automation. JSON stdout contains no spinner, color, progress, or diagnostic prose.

## Root commands

```text
dharma login
dharma logout
dharma status
dharma device <subcommand>
dharma workspace <subcommand>
dharma providers <subcommand>
dharma evidence <subcommand>
dharma tasks <subcommand>
dharma messages <subcommand>
dharma skills <subcommand>
dharma policy <subcommand>
dharma relay <subcommand>
dharma sessions <subcommand>
dharma diagnostics <subcommand>
```

## Named Session Maintenance

Source-candidate commands require a capable client and running service; they are
not present in published CLI206:

```text
dharma sessions quiesce --name <name> --workspace-id <id> --fence-id <uuid> --apply
dharma sessions resume --name <name> --workspace-id <id> --fence-id <uuid> --apply
dharma sessions resume --name <name> --workspace-id <id> --fence-id <uuid> --recover-stopped --apply
dharma sessions start --name <name> --workspace-id <id> --fence-id <uuid> --apply
dharma sessions stop --name <name> --workspace-id <id> --fence-id <uuid> --drained --apply
```

Without `--apply`, these commands plan only. Quiescence rejects new work and inbox
polls while already admitted operations and their evidence finish. A successful
receipt binds zero pending work to the exact session and process generation.
Only the matching fence can resume or stop that drained owner. Fences do not
expire automatically; a service restart invalidates an old generation's receipt.
Quiescence durably disables automatic session registration and verifies readback
before acknowledging its fence. Drained stop verifies that pause before shutdown.
Failed persistence leaves a recoverable quiesced service; matching resume verifies
the enabled registration before reopening admission. Automatic supervisors cannot
reenable a disabled registration, including after a crash or a stale startup poll.
The persisted maintenance marker also blocks ordinary `start` when live status
is unavailable. Explicit `resume --recover-stopped` requires the matching fence,
a confirmed stopped owner, unchanged registration, and the same unexpired
protected provider binding. It leaves automatic registration disabled, marking
only restart permission. A subsequent explicit `start` must supply the matching
fence and confirm the old owner is still stopped before enabling startup. Its
receipt is not runtime readiness, and interrupted work remains retained.
An unsupported service is rejected before a control request. Legacy `stop`
can interrupt work and is not proof of a drained boundary. These commands neither
change enrollment nor authorize an upgrade or additional provider work.

## Device

```text
dharma device status --json
dharma device rotate-key --json
dharma device revoke --yes --json
```

## Workspace

```text
dharma workspace add <path> --organization <id> --json
dharma workspace list --json
dharma workspace inspect <id> --json
dharma workspace pause <id> --json
dharma workspace resume <id> --json
dharma workspace remove <id> --preserve-vault --json
```

## Providers

```text
dharma providers list --json
```

This handler inspects local provider capabilities and protected action-decision
receiver prerequisites. It can read enrollment/trust state and self-test the local
execution journal; it is not a no-effect metadata-only command. It does not select
a workspace, establish a repository-to-endpoint binding, attach an active provider
conversation, or prove useful task delivery. `providers probe` and `providers smoke`
are not implemented CLI commands in this release.

## Evidence

```text
dharma evidence sources --workspace <id> --provider <id> --json
dharma evidence preview --workspace <id> --latest --json
dharma evidence capture --workspace <id> --provider <id> --json
dharma workspace sync <id> --policy-revision <revision> --apply
dharma evidence sync --file <capsule.json> --workspace-id <id> --policy <path> --json
dharma evidence run-request --policy <policy.json> --workspace-id <id> --json
dharma evidence disclosures --workspace <id> --json
dharma evidence export-local <trajectory-id> --output <path> --json
```

## Tasks

```text
dharma tasks list --json
dharma tasks dispatch --body-file <task-request.json> --confirm --json
dharma tasks run-once --policy <approved-policy.json> --workspace-id <id> --json
```

`list` reads the selected organization's task list; listing does not accept or
execute a task. `dispatch` submits a request through the organization API and
requires `--confirm` after reviewing scope, cost and authority. The request file
contains the authorized task request, not provider credentials or an enrollment
grant. Confirmation does not replace signed task, target, policy or budget checks.

`run-once` is an execution command, not a routing diagnostic. It requires the
canonical verified policy of a locally registered workspace, can reconcile
previously retained task trajectories, and can execute offered work. Do not run it
merely to discover whether a provider connection works. Server-offered tasks can
auto-accept only when every authority requirement is pre-approved by local policy.

`tasks inspect`, `accept`, `reject`, `send` and `cancel` are not implemented public
CLI handlers in this release. Do not use proposed spellings as acceptance or
rejection controls. Authentication, task enqueue, receipt, provider execution and
explicit integration acceptance are separate evidence states.

## Messages

```text
dharma messages list --conversation <id> --json
dharma messages send --conversation <id> --target <selector> --state <state.json> --content <text> --json
```

## Skills

```text
dharma skills status --workspace-id <id> --provider <codex|claude|agy|hermes>
dharma skills verify --provider <codex|claude|agy|hermes> --workspace <path>
dharma skills sync --workspace-id <id> --provider <codex|claude|agy|hermes> --policy <path>
```

`skills verify` checks both the repository-scoped Skill and the provider-native managed bootstrap. Its `ready` field means that the generic bootstrap is installed and discoverable; it does not attest an active signed remediation bundle. Agy and Hermes use provider-native activation checks before the device signs an active receipt: Agy returns the signed bundle token through its plugin interface, while Hermes must trust the repository and report every signed Skill identifier through `hermes skills list --source local --enabled-only`. `skills sync` polls for an approved, signed rollout and installs it with a receipt only for providers whose lifecycle capability supports that operation. Active bundle state is workspace-scoped, so one provider installation can retain independently reversible releases for several connected repositories. Bundle inspection, planning, promotion, and rollback remain dashboard/control-plane operations; they are not public CLI commands in this release.

## Policy

```text
dharma policy show --workspace <id> --json
dharma policy explain --workspace <id> --action <action> --json
dharma policy local-narrow --workspace <id> --file <policy.yaml> --json
```

No command broadens organization policy locally.

## Relay

```text
dharma relay start --policy .dharma/approved-policy.json
dharma relay stop
dharma relay probe
dharma relay autostart status
dharma relay autostart disable
dharma relay sandbox status --json
dharma status
```

Complete bootstrap starts the registered supervisor and configures per-user startup on Windows, Linux with a systemd user session, or macOS with the recipient's graphical login session. Linux Codex bootstrap preserves the selected nondefault `CODEX_HOME` location in its owned startup receipt, without copying credentials or importing arbitrary environment variables. Linux relay recovery uses that registered service instead of starting a competing detached supervisor. `relay start` is a foreground receiver; `relay stop` gracefully stops the current supervisor and receiver without deleting enrolled identity or vault data. The startup entry remains for the next user sign-in until `relay autostart disable` removes it. `status` reports startup registration and the last successful relay poll; `relay probe` independently checks the signed connection. Unavailable user-session startup is an incomplete bootstrap stage. Registration is not native reboot, protected-store recovery or signed skill activation proof; macOS qualification remains required.

`relay sandbox status` is read-only. It runs the same command-sandbox probe the relay runs before every task that names registered commands, once, and prints the answer; it accepts only `--json` and refuses any other option or argument before probing, `--help`, `-h` and `--version` included (`relay_sandbox_status_options_invalid`, which names the command's only form). It reads no enrollment, starts no relay and changes no setting: the probe removes its scratch folder under the relay state directory, and the command removes any folder it had to create for it. With `--json`, stdout carries one `dharma.relay-sandbox-status/v1` value (`schemas/relay-sandbox-status.v1.schema.json`). A usable sandbox reports the probed bubblewrap path, version and `sha256`, the sandbox policy, the host kind (`linux` or `wsl2`) and the passed probe checks, and exits `0`. A refusal reports the typed `reason` (`platform_unsupported`, `wsl2_unqualified`, `bubblewrap_missing`, `bubblewrap_too_old`, `bubblewrap_untrusted`, `user_namespaces_unavailable` or `sandbox_probe_failed`), a `detail` that names failed checks or host settings only, and the `fix` line, and exits `1`. A WSL2 host reports `wsl2_unqualified` (detail `host=wsl2`, or `host=wsl2 signal=<name>` when a kernel release without "microsoft" is classed as WSL2 from `WSL_DISTRO_NAME`, `WSL_INTEROP`, `/proc/sys/fs/binfmt_misc/WSLInterop` or `/run/WSL`) until WSL2 is qualified on a real host; the probe refuses it before bubblewrap is looked up, so a usable answer reports host `linux`. For `user_namespaces_unavailable` caused only by AppArmor's restriction (`apparmor_restrict_unprivileged_userns=1` in the detail, and neither `max_user_namespaces=0` nor `unprivileged_userns_clone=0`), the fix line names the `bwrap-dharma` AppArmor profile from the customer guide. Invalid options exit `2`. The answer is for the operator: it does not admit a task, and the relay probes again before each task.

## Exit codes

- `0`: completed successfully.
- `1`: command or operation failed.
- `2`: invalid arguments or schema.
- `3`: authentication or authorization denied.
- `4`: provider or evidence unavailable.
- `5`: policy denied.
- `6`: network unavailable with operation safely queued.
- `7`: partial result requiring inspection.
- `8`: signature, integrity, or replay failure.

Machine error output uses a stable JSON envelope.
