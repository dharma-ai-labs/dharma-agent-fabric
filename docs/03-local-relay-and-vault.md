# Local Relay and Vault

## Relay responsibilities

The local relay is the durable edge of the system. It must remain useful when the Dharma server is unavailable and must remain safe when the server sends invalid or unauthorized instructions.

## Process model

The released CLI exposes:

```text
dharma <command>
dharma relay start
dharma relay stop
dharma status
```

Completed onboarding starts the registered user-level supervisor. It restarts the relay after an unexpected process exit with bounded backoff. Complete bootstrap registers a per-user Windows logon task, Linux systemd user service, or macOS LaunchAgent using the pinned repository launcher and canonical policy path without storing a grant or device credential in the startup entry. Linux Codex setup also records a selected nondefault `CODEX_HOME` path, not its contents, in the owned version-4 registration and unit. It does not import the shell environment, provider credentials, passwords or keyring unlock material. Another repository cannot silently retarget that profile. Supported runtime rollback restores the preceding profile disposition, including an older context-free unit. Unscoped Linux recovery uses an existing registered service rather than creating a competing detached supervisor. `dharma status` reports the relay, supervisor, startup registration, and last successful poll. When a supervised relay child exits, including before it takes the relay lease, the child and supervisor leave `relay/last-child-failure.json` with a stable code and no error text, and `reconnect.state` becomes `failing` with `reconnect.lastFailure`. A relay process can also stay up while its session opens fail. Each failed loop leaves `relay/repositories/<workspaceId>/last-failure.json`, which holds a stable `failureCode` for a signing lock failure and no error text. A session open that cannot open the device client records `connection_identity_requires_recovery` (device key missing or not matching), `connection_trust_requires_recovery` (enrollment anchor missing, corrupt or mismatched, an interrupted keyset install that cannot be verified, or a legacy enrollment), `connection_identity_store_unavailable` (the operating-system credential store returned an unreadable answer), `connection_identity_store_busy` (the credential store did not answer in time or its helper stopped), `connection_anchor_lock_unavailable` (the enrollment lock cannot be checked), `connection_anchor_lock_invalid` (a device lock is not a regular file, or on Linux and macOS its folder is not private to this user) or `connection_anchor_recovery_required` (a recovery mutex is left beside the lock whose owner cannot be proven stopped, or whose contents are not a process id), and `reconnect.lastFailure` adds a one-line `remedy`. The workspace policy check runs before session open and reads the same secure enrollment anchor. At relay start and at the `policy_verification` stage, an anchor that is missing, corrupt or mismatched, or a keyset install that cannot be verified, records `connection_trust_requires_recovery` with the same remedy, and a policy file whose server authorization was removed records `workspace_policy_authorization_missing`, with the remedy to run `dharma workspace sync`. The check is also the relay's first read of the credential store and the enrollment lock, so a store that cannot be read or does not answer, or a lock that cannot be checked, records `connection_identity_store_unavailable`, `connection_identity_store_busy` or `connection_anchor_lock_unavailable` there, with the same remedies and retry as at session open. When an interrupted keyset install left the anchor one keyset ahead of the device configuration with the same pin, the check completes the install as session open does. A primary lock whose contents are not a process id, such as an empty or NUL-filled lock left by a host crash, has no owner: it is moved aside under the recovery mutex and taken by the next owner, like the lock of a process that has exited. A recovery mutex whose owner process is no longer running, or whose process id now names a process that started after the mutex was written, is reclaimed too, under a second guard file beside it, and `dharma relay stop` reclaims the markers left by the relay processes it stopped. A primary lock whose process id now names a running process, including on Windows one this user cannot open, is taken over only when that process started after the lock was written and does not run the relay's own runtime; when its start time or program cannot be read, the relay waits for the lock. A primary lock that names the relay's own process id but that this process does not hold was left by an earlier process with that id and is taken over too. Each reclaim is recorded as one `anchor_lock_marker_reclaimed` line on stderr and in `reclaims.log` in the lock folder, with the lock's file name, the owner's process id and the reason, and no path. The relay never deletes, renames or retries a lock that records `connection_anchor_lock_invalid` or `connection_anchor_recovery_required` on its own; for both the remedy is: A device lock needs owner-scoped reconciliation. Stop the Dharma relay and have the device owner inspect the dharma-signing-controls-* or dharma-enrollment-locks-* lock, or contact support. Each lock owner is flushed to disk before it is published, and a failed flush records `connection_anchor_lock_flush_failed`; on Linux and macOS the lock folder is flushed after publication too, and Windows has no folder flush. This narrows, but does not close, the window in which a host crash can tear a lock. A failed folder flush gives the new lock up and leaves no recovery mutex, so the next attempt recovers as before. After five `connection_identity_requires_recovery` or `connection_identity_store_unavailable` failures in a row, that repository loop retries every ten minutes instead of about every 30 seconds; `connection_identity_store_busy` keeps the short retry. While a failed session open is newer than the last successful poll or session open in any workspace, `reconnect.state` is `failing` even though `relay` reads `running`. Each failed loop also adds to `relay/repositories/<workspaceId>/failure-history.json`: the number of failures since the first failure of the current relay process (`count` and `since`) and the last 20 failures, each with its time, stage and `failureCode` or, without one, its HTTP status and stable error code, never error text. `dharma status` adds `recentRelayFailures`, one entry per workspace whose latest failure in the current relay process is from the last 24 hours (a relay restart starts a new history), with its count, `since` and latest failure, also after later loops succeed; `--verbose` and `--diagnostic` add that history, newest first, as `failureHistory` on each repository relay. A corrupt workspace authorization replay state stops the relay with `workspace_authorization_replay_state_invalid` and is never replaced or removed automatically. HQ signs each workspace policy authorization for 24 hours. A running relay refreshes it every minute; a failed refresh is logged as `relay_policy_refresh_failed`, and once a held `customer_authorized_content` authorization is no longer current the workspace loop stops with `workspace_policy_authorization_renewal_failed` instead of running on it. Metadata-only and local-analysis policies disclose no content and keep running as before. When the relay starts or restarts a loop after the authorization expired, it renews it before any work: the device signs one workspace registration for the same policy revision, and the renewal is applied only when HQ signs the same organization, workspace, revision and evidence grant, including the excluded paths. Any other answer leaves both files unchanged and records `workspace_policy_authorization_renewal_scope_changed`; that policy change needs an explicit `dharma workspace sync <workspaceId> --policy-revision <revision> --apply`. An expired authorization that does not verify against the enrolled server key and the replay state stays fatal and sends no request. Any other typed failure during the renewal, such as a device signing lock failure, keeps its own code. Both renewal codes are retried on the loop's restart backoff and, like the device credential failures, every ten minutes after five in a row. `recentRelayFailures` names them with a `remedy` line that gives the `dharma workspace sync` command, and the failure history keeps the HTTP status and stable error code of a renewal HQ refused. Startup is intended to resume after the enrolled operating-system user signs in, not before login. `dharma relay stop` stops the current process; `dharma relay autostart disable` removes the future logon entry. Linux without a systemd user bus, WSL without user-session startup, and macOS without a graphical login domain must report unavailable startup rather than a complete receipt. On Linux, a first registration asks the systemd user manager (`systemctl --user show-environment`) before it writes the unit or receipt. When it does not answer, as in WSL without systemd, a container, a su or sudo shell or a private session bus, `dharma bootstrap` outside a native setup host writes no startup entry, starts the relay supervisor detached, and ends at `autostart_pending` with `autostart.skipped: true`, reason `systemd_user_unavailable`, a stderr notice and `autostart.enableCommand`. That command stops the detached relay with the pinned repository launcher, then resumes setup to register the service; run it in the repository from a session where `systemctl --user` works. On WSL without systemd the detached relay runs only while the distribution keeps running. `dharma status` then reports startup `disabled`, because no startup entry exists. To update such a relay, stop it with `.dharma/bin/dharma relay stop` and run setup again; `relay upgrade` needs a startup entry. A native setup host cannot own a relay that outlives its turn, so there the stage fails with diagnostic category `setup_runtime_startup_unconfirmed`. Earlier releases wrote the unit and receipt before the reload and left them when it failed; setup preflight removes exactly such an owned unit when it was never enabled and the manager still does not answer. Every other `bootstrap`, such as a grant-free resume, removes it too, but only when the device home holds no record that a relay ran. Registration or a preserved profile path alone does not prove protected-store recovery or native session continuity; verify them after an owned restart. An administrator reset of a local Windows account's password, including a cloud console password reset such as Google Cloud "Set Windows password", makes the stored device credentials unrecoverable, because Windows protects them with that account's own password. Users must change their own password instead. This includes a relay running in WSL, which keeps its device credentials in the same Windows vault. After such a reset, set the previous password again or re-enroll the device.

The macOS backend uses `~/Library/LaunchAgents/io.dharma.agent-fabric.relay.plist` and the current non-root `gui/<uid>` domain. Exact file and loaded-service checks reject foreign registration; startup files contain no enrollment credentials. Stop unloads the owned service; start reloads it under the same identity. CI registers, stops, starts and removes a real LaunchAgent on macOS; user-sign-in recovery and signed skill activation still require macOS qualification before claiming production completion. launchd passes neither the shell's PATH nor the one of the desktop app. So the relay also looks in `~/.local/bin`, `/opt/homebrew/bin` and `/usr/local/bin`, and uses the `codex` inside `ChatGPT.app` or `Codex.app`, in `/Applications` or `~/Applications`, when PATH holds no other one.

Windows and WSL are separate device environments. A user may enroll both under the same Dharma identity, but each gets a distinct device ID, keypair, workspace registry, capability inventory, vault, and policy receipt.

## Device enrollment

1. The user runs `dharma login` as the portal shows it. The portal's command carries `--enrollment-claim`, a claim issued to the signed-in member that expires after 30 minutes; the server starts an enrollment for an organization only with a valid claim for it (CLIs released before claims keep a small separate allowance during a migration window).
2. The CLI uses OAuth device authorization in a browser.
3. The CLI generates an Ed25519 keypair locally.
4. The private key is sealed through Windows Credential Manager, macOS Keychain, or Linux Secret Service.
5. The server binds the public key to a device record and issues a short-lived bootstrap token.
6. The relay exchanges the bootstrap token for a renewable device session.
7. Every outbound message carries a device signature in addition to TLS.

Device identity is not user authority. Server authorization still checks organization membership, workspace registration, and action scope.

## Local directory

```text
~/.dharma/
├── config.yaml
├── device.json
├── policy-cache/
├── registry/
│   ├── workspaces.json
│   └── providers.json
├── vault/
│   ├── vault.sqlite
│   └── blobs/
├── spool/
│   ├── outbound/
│   └── receipts/
├── tasks/
│   ├── leases/
│   └── worktrees/
├── skills/
│   ├── bundles/
│   ├── active/
│   └── rollback/
├── logs/
└── run/
```

All paths are configurable through a single documented environment variable for testing and managed deployments. An empty or malformed override must fail closed rather than fall back to another user's data.

## Vault design

### Metadata store

SQLite tables:

- `sources`
- `sessions`
- `events`
- `blobs`
- `capsules`
- `disclosures`
- `tasks`
- `skill_installations`
- `upload_cursors`
- `retention_jobs`

### Blob storage

- Content ID: BLAKE3 or SHA-256 over canonical plaintext.
- Encryption: XChaCha20-Poly1305 or AES-256-GCM with random nonce.
- Per-device master key sealed in the OS keychain.
- Optional organization-provided local encryption wrapping key.
- Atomic write through temporary file and rename.
- No plaintext spill in logs or crash reports.

### Source references

A blob may retain source locators such as provider session ID, file path, line range, tool call ID, or Git object ID. Source locators must be stored separately from uploaded normalized references because local absolute paths can reveal user identity.

## Workspace registration

`dharma workspace add <path>` must:

1. Resolve canonical path and Git root.
2. Detect monorepo topology.
3. Bind the workspace to one Dharma organization.
4. Record allowed repositories and nested members.
5. Generate a local workspace ID and server registration.
6. Load organization policy.
7. Probe provider support for that exact workspace.
8. Refuse overlapping registration to different organizations unless an explicit separation policy exists.

## Provider capability advertisement

The relay advertises capability slices independently:

```json
{
  "provider": "codex",
  "version": "observed-version",
  "evidence": "available",
  "configuredAssets": "available",
  "taskExecution": "available",
  "sessionContinuation": "partial",
  "skillInstall": "available",
  "activation": "next_session",
  "skillRollback": "available",
  "usageEvidence": "partial"
}
```

Missing version or unsupported source layout produces `unavailable`, not fallback to another provider.

## Capture loop

1. Watch configured provider roots and workspace Git state.
2. Index new records without treating write time as event time when native timestamps exist.
3. Qualify each session against the exact workspace.
4. Copy or reference raw evidence in the vault.
5. Normalize into provider-independent events.
6. Run local filtering and reduction.
7. Create or amend a capsule revision.
8. Add it to the durable outbound spool.
9. Upload when connected.
10. Retain the local raw evidence according to policy.

## Offline behavior

- Capture continues.
- Tasks already leased may continue if their policy allows offline completion.
- New server tasks cannot begin without a valid signed lease.
- Skill bundles already downloaded may activate only if their release envelope and activation time are valid.
- Upload cursors resume after reconnect.
- Spool pressure follows policy: pause capture, reduce retention, or alert. Never silently delete undisclosed evidence.

## Local control commands

```text
dharma status
dharma providers list --json
dharma workspace add <path>
dharma workspace pause <id>
dharma workspace remove <id> --preserve-vault
dharma evidence preview --workspace <id> --session <id>
dharma workspace sync <workspace-id> --policy-revision <revision> --apply
dharma evidence sync --file <capsule.json> --workspace-id <id> --policy <path>
dharma evidence run-request --policy <policy.json> --workspace-id <id>
dharma evidence disclosures --workspace <id>
dharma tasks list
dharma tasks inspect <id>
dharma skills status
dharma skills rollback <bundle-id>
dharma device revoke
```

## Local user authority

A local user may always:

- pause capture;
- disable a workspace;
- inspect what is pending upload;
- narrow evidence policy;
- revoke the device;
- preserve or delete local data according to organization and legal policy.

A local user may not silently broaden organization policy or grant the server new write, network, merge, or deployment authority.

In 0.2.x there is no local confirmation step. The policy field `tasks.requireLocalConfirmationFor` is reserved and not enforced: no code reads it, and the default policy leaves it empty. Fabric's checks apply only to tasks Fabric dispatches. A Claude or Codex session you run yourself is not protected by Fabric: its push, merge and deploy do not ask first through Fabric until an approval guard ships.

`relay start` polls for one signed evidence request before task delivery. The explicit
`evidence run-request` command runs the same verifier once for operator proof. In both
cases, the client verifies the server signature and request identity, decrypts only the
selected local-vault objects, applies the installed organization redaction policy and
the lower of the local/server byte caps, then records an idempotent disclosure receipt.
