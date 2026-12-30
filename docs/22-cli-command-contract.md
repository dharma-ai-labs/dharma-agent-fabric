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

## Read-Only Named Sessions

A named session starts read-only when the approved policy has no top-level write
folder. A nested path such as `docs/guide/**` does not count. The session answers
peer questions and reports readiness. `sessions work` is refused with
`named_session_workspace_write_not_authorized`. The setup result (under
`namedSession`), `sessions status` and `sessions readiness` then add `writeAccess`
with state `read_only`, a fixed reason and a plain message. A session that started
with a write folder does not report this field. Without `--apply`, `sessions start`
reports the planned `localWork` as `workspace_write` or `read_only`, or as
`unconfirmed` when the approved policy cannot be read.

The write folders are fixed when the session starts. A folder approved later has no
effect until the next start. If a started write folder is removed from the policy,
new work is refused at once, but the session keeps running and does not report
`writeAccess`. A turn that is already running is not stopped. At its next start,
the session is read-only if no top-level folder remains. The session also stops if
its 30-day binding is within 24 hours of expiry, because it cannot be renewed
without the folders it started with. The relay supervisor checks about every
10 seconds and then starts it again.

The replies are defined by `schemas/named-session-status.schema.json` and
`schemas/named-session-readiness.schema.json`. `writeAccess` is an optional field of
both v1 contracts. A CLI from before this field refuses a read-only session's
readiness reply with `named_session_readiness_scope_mismatch`. It does not treat the
session as ready or writable. Use the CLI version that started the session.

The session's local `health.json` holds the same fields as the status reply, plus
`pid` and `observedAt`. It is defined by `schemas/named-session-health.schema.json`.

## Who Starts a Named Session

While the background relay (`relay supervise`) runs, `sessions start --apply` leaves a
registered session to it. The relay checks about every 10 seconds. The command waits
up to two minutes for the session to answer and reports the relay's start failure, if
any. It starts the process itself when only a foreground `relay start` or no relay
runs, when the session is new, or when a budget option is given, because the relay
passes no budget options.

Codex setup accepts only a session that the relay started. Otherwise it reports
`named_session_startup_not_relay_owned`. Stop that session, start it again without
budget options while the background relay runs, then paste a fresh setup prompt.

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
dharma providers list --workspace <path-or-id> --json
dharma providers probe <provider> --workspace <path-or-id> --json
dharma providers smoke <provider> --workspace <path-or-id> --no-write --json
```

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
dharma evidence capture-segments --workspace <path> --provider claude|codex --policy <path> [--lookback-hours <n> | --since <iso>] [--maximum-sessions <n>] [--idle-minutes <n>] [--maximum-upload-bytes <n>] [--sync] [--output <path>]
```

`capture-segments` reads whole Claude Code or Codex session files, without the
8 MiB window that `capture` uses, and splits each session into consecutive
segment capsules. Each segment is a complete run of turns under the policy's
`maximumCapsuleBytes`, with its own trajectory and the `sessionId`
`<session pseudonym>:segment:<six-digit index>`. The pseudonym comes from the
session file's real path (lower-cased on Windows), so two spellings of one path
are one session. Without `--sync` it only plans: it reports the segments and
writes nothing. The last segment of a session that is still being written, or
whose last tool call has no result yet, waits for `--idle-minutes` and the
result. A session that fails reports `session_capture_failed` with a failure
code, and the run continues with the next session.

HQ opens an automatic organization-wide analysis window once enough observed
trajectories wait. Segments are sent only to an HQ that counts a segmented
session once. Every `--sync` run first refreshes the workspace policy through
workspace registration, and continues only when that registration returns
`serverCapabilities.sessionSegmentUpload` with the exact value `available`. A
missing field (an older HQ) or any other value stops the run with
`session_segment_upload_unavailable` before anything is written or sent. The
answer is never kept between runs. When upload is available, `--sync` writes each
segment to the local vault and the upload queue, records it in the local segment
ledger and sends it; a second run skips the segments in the ledger, and one run
never sends more than `--maximum-upload-bytes` or the policy's daily limit.

The policy's `evidence.captureContent` decides what a content capsule keeps of
each record. `full` (the default) keeps the redacted native record. In the
capsule and in an evidence response, a key whose name HQ treats as a secret
field (any name holding `password`, `passwd`, `secret`, `api_key`, `credential`, `private_key`,
`access_token`, `refresh_token`, `auth_token`, `authorization`, `cookie` or a
longer form of these) is kept under a placeholder name, `redacted_field_` and
16 hex digits derived from the original name, with the value
`[REDACTED:sensitive_field]`. Every value, `null`, numbers and booleans
included, becomes `[REDACTED:sensitive_field]` under a key whose name, with
camel case, dashes and spaces turned into underscores and lowercased, is one of
`authorization`, `authorization_header`, `proxy_authorization`,
`proxy_authorization_header`, `cookie`, `set_cookie`, `password`, `passwd`,
`credential`, `credentials`, `private_key`, `secret`, `token`, `api_key`,
`x_api_key`, `client_secret`, `access_token`, `refresh_token`, `auth_token` or
`aws_secret_access_key`.

Content that leaves the device (capsules, evidence responses, task exports,
named-peer text, task response previews, lifecycle handoffs and Codex setup
prompts) also gets the token rule. A key whose name, with separators removed
and lowercased, ends in `token` or `bearer` (such as `github_token`,
`npm_token`, `id_token`, `NPMToken`, `GHToken`, `authtoken` or `npm.token`)
keeps its name, but any value under it other than a number, a boolean, `null`
or an empty string becomes `[REDACTED:sensitive_field]`, arrays and objects
included. Usage and count names (`max_tokens`, `input_tokens`, `token_count`,
`tokens_used`, `totalTokenCount`), `token_type`, `tokenizer`, pagination
cursors (`page_token`, `nextPageToken`, `continuation_token`, `sync_token`) and
tokenizer special tokens (`eos_token`, `bos_token`, `pad_token`) are kept.
Inside strings, an assignment with `=` touching both sides (`NPM_TOKEN=x`,
`export GITHUB_TOKEN=x`, `.npmrc` `_authToken=x`, `DB_PASSWORD=x`) becomes
`[REDACTED:secret_assignment]`, name and value. The name is the whole run of
letters, digits, `_`, `.` and `-` just before `=`, of any length, and it must
end in `token`, `secret`, `password` or `passwd` in any case. A name ending in
`token` is kept with its value when the key rule above would keep it (for
example `next_page_token=abc`); the whole name is judged, so `MY_NEXT_TOKEN=x`
is redacted although `next_token=x` is kept. An `Authorization:` header with a
`token`, `Bearer`, `Basic` or `Digest` scheme becomes
`[REDACTED:authorization_header]`.

The colon and spaced forms that config files use are redacted too, for a name
ending in `token`, `secret`, `password`, `passwd` or `api_key`, and for the
`.npmrc` `_auth` key. As for `=` assignments, the name is the whole run of
letters, digits, `_`, `.` and `-`, of any length:

- A line that starts with the name, after indentation, a `- ` list marker or a
  line number from file output (`12<TAB>`, `12->`), followed by `: ` or by `=`
  with spaces (YAML, compose and env maps such as `NPM_TOKEN: x` or
  `password: x`, INI and `.pypirc` lines such as `password = x`, and `.npmrc`
  lines such as `//registry.npmjs.org/:_authToken = x`). The value must be the
  rest of the line, apart from a trailing `,`, `;` or `#` or `//` comment, so a
  line such as `Token: see docs` is kept. The line prefix stays and the rest
  becomes `[REDACTED:secret_line]`.
- A quoted key with a quoted value in text that is not parsed as JSON, such as
  line-numbered file output (`1->{"password": "x"}`) or a Python dict. The key
  stays and the value becomes `"[REDACTED:secret_json_field]"`.
- A `.netrc` `password x` entry, after `login u` on the same line or on a line
  of its own, which becomes `[REDACTED:netrc_password]`.

In these forms a value is kept when it is empty, a reference or placeholder
(`${VAR}`, `$VAR`, `{{ x }}`, `<your-token>`), or a type, flag or prose word
(`required`, `optional`, `string`, `true`, `none` and a few more). An unquoted
value is also kept when it is shorter than 3 characters, YAML syntax (an alias,
tag, anchor, block marker or flow collection) or code (a dotted name such as
`settings.secret`, a call such as `get_token(session)`, or a type name of two
or more capitalized words such as `SecretStr`). As in key matching,
pagination cursors and tokenizer special tokens keep their values. A secret in
a sentence, after other words on the same line, is not caught.

Repository package inventory and the check of stored snapshot files do not use
the token rule, so snapshots stored by earlier versions still load.

`prompts_and_responses` keeps only the typed prompts and the assistant's text:
tool inputs and results, MCP results included, and reasoning are left out. Each
tool-call event carries `omittedToolCalls`, the left-out calls counted by tool
name, and the redaction receipt lists `automatic_content_omission`. The text
Codex adds as user text (the repository's AGENTS.md and the environment) is left
out too. Evidence responses reduce the requested records in the same way. The
assistant's text is kept as written, so a reply that repeats a tool result
still carries that text. HQ may sign
the setting in the workspace policy; a workspace may set
`prompts_and_responses` in its own policy file, but cannot loosen HQ's signed
`prompts_and_responses`.

`dharma relay start --capture-sessions` runs the same segmented capture with
`--sync` on a timer for every registered workspace. Every tick refreshes the
policy and asks HQ the same way; when HQ does not answer `available`, the tick
captures nothing and logs `relay_session_capture_failed` with
`session_segment_upload_unavailable`, and the relay keeps running. It is off unless that flag is given, and it applies
only to a foreground `dharma relay start`: the supervised and autostart relay
start with a fixed command line and do not pass it. `--capture-interval-minutes` (5 to 1440,
default 15), `--capture-lookback-hours` (1 to 720, default 24),
`--capture-idle-minutes` (5 to 1440, default 30) and
`--capture-session-ids-file <path>` are accepted only together with
`--capture-sessions`. When the workspace policy discloses content
(`customer_authorized_content`), a tick captures only the sessions listed in
`--capture-session-ids-file` (a JSON array of session ids from
`dharma evidence preview`, or transcript file names without `.jsonl`, read
again on every tick; a file name selects a transcript only when no other
transcript has the same name, and other transcripts are skipped before their
file details are read); without it the tick
captures nothing and logs `session_capture_requires_session_allowlist`. One tick
runs for about 30 seconds: once it has written a segment or finished a
session, it stops at the first session, segment, turn or tool exchange after its
deadline, even inside one very long turn, and the next loop pass continues from
the segment ledger. One turn or segment is sized from at most about 4 MiB of
session source (a single larger record is sized alone), because records larger
than half a capsule become small hash stubs and the capsule size alone would
not bound the work. A run resumed inside a turn reads on from the part of the
turn the ledger names, so a turn longer than one 32 MiB read part becomes the
same segments however the runs are cut. Capture takes the relay's task
lock only for each vault and HQ store operation, so every workspace keeps
polling for tasks while it runs. A tick that ends more than 5 seconds after its
deadline, not counting time spent waiting for that lock, logs
`relay_session_capture_overrun` with `budgetMs`, `elapsedMs`, `lockWaitMs`,
`captureMs` (elapsed minus lock wait), `cpuMs` (process CPU time during the
tick) and `overrunMs`, and the relay counts it in `sessionCaptureOverruns`. A segment HQ refuses with `secret_disclosure_forbidden` is retired
from the upload queue (its raw evidence stays in the local vault) and reported
with outcome `retired`; capture goes on with the next segment and the later
sessions in the same tick. When HQ answered a failed request, the log line
carries its code and `httpStatus`, never its message.

## Tasks

```text
dharma tasks list --json
dharma tasks inspect <task-id> --json
dharma tasks accept <task-id> --json
dharma tasks reject <task-id> --reason <code> --json
dharma tasks send <task-id> --message <text> --json
dharma tasks cancel <task-id> --reason <text> --json
```

Server-offered tasks can auto-accept only when every authority requirement is pre-approved by local policy.

## Messages

```text
dharma messages list --conversation <id> --json
dharma messages send --conversation <id> --target <selector> --state <state.json> --content <text> --json
```

## Skills

```text
dharma skills status --workspace-id <id> --provider <codex|claude|agy|hermes>
dharma skills verify --provider <codex|claude|agy|hermes> --workspace <path>
dharma skills sync --workspace-id <id> --provider <codex|claude|agy|hermes> --policy <path> [--install-scope project]
```

`skills verify` checks both the repository-scoped Skill and the provider-native managed bootstrap. Its `ready` field means that the generic bootstrap is installed and discoverable; it does not attest an active signed remediation bundle. Agy and Hermes use provider-native activation checks before the device signs an active receipt: Agy returns the signed bundle token through its plugin interface, while Hermes must trust the repository and report every signed Skill identifier through `hermes skills list --source local --enabled-only`. `skills sync` polls for an approved, signed rollout and installs it with a receipt only for providers whose lifecycle capability supports that operation. Active bundle state is workspace-scoped, so one provider installation can retain independently reversible releases for several connected repositories. For Codex and Claude, `--install-scope project` installs the bundle into the workspace's own skill root (`.agents/skills` or `.claude/skills`), so only sessions in that workspace see it; the user skill root must hold no active skills for the workspace. Later syncs and the relay find the project install through the protected active-skill anchor. In a Git checkout, every sync into a project skill root adds the installed skill folders and the managed `.dharma-managed` state to the repository's local `.git/info/exclude`, once, so signed receipts and held-out candidates stay out of commits. When the chosen skill root holds no active bundle yet, the poll and the install receipt name the endpoint's anchored bundle as the previous bundle, but only when a visible user or project skill root holds that bundle's anchored receipt as a clear baseline; otherwise the sync stops. If another skill root is active and no anchor exists, the sync also stops. Bundle inspection, planning, promotion, and rollback remain dashboard/control-plane operations; they are not public CLI commands in this release.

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

Complete bootstrap starts the registered supervisor and configures per-user startup on Windows, Linux with a systemd user session, or macOS with the recipient's graphical login session. Linux Codex bootstrap preserves the selected nondefault `CODEX_HOME` location in its owned startup receipt, without copying credentials or importing arbitrary environment variables. Linux relay recovery uses that registered service instead of starting a competing detached supervisor. `relay start` is a foreground receiver; `relay stop` gracefully stops the current supervisor and receiver without deleting enrolled identity or vault data. The startup entry remains for the next user sign-in until `relay autostart disable` removes it. `status` reports startup registration and the last successful relay poll; `relay probe` independently checks the signed connection. Unavailable user-session startup is an incomplete bootstrap stage. When the Linux systemd user manager does not answer before the first registration, bootstrap outside a native setup host writes no startup entry, still starts the relay supervisor and waits for the shared repository, and returns `autostart_pending` with `autostart.skipped`, `autostart.reason: systemd_user_unavailable` and `autostart.enableCommand` (stop the detached relay with `.dharma/bin/dharma relay stop`, then resume bootstrap with the same launcher). Registration is not native reboot, protected-store recovery or signed skill activation proof; macOS qualification remains required.

From CLI 0.2.267 the launchers in `.dharma/bin` start npm outside the repository, and the CLI then works in the directory they were called from. npm uses the registry and other settings of the user and the computer, not those of a project's `.npmrc`.

An enrolled computer updates its own CLI. Ten minutes after its start and then every hour, the receiver asks HQ which release to run. HQ answers with an offer signed by the enrolled signing keys: package, version and npm SHA-512, for this one device and one hour. The receiver compares the hash with npm, downloads the release and checks that it starts, while the running release keeps working. It hands over only when no task runs and no named session works. The new release then runs `relay upgrade --supervised --apply` for the workspace that owns the startup entry: launchers and startup receipt change together, a real process and a fresh poll prove it, and a failure restores the earlier release. Enrollment, credentials and skills do not change, and no service manager is called. A release that failed on a computer is tried again after a day. `dharma status` shows the last update as `cliUpdate` with `ready`, `completed` or `failed` and a code. Not updated this way: a container, whose image decides the version; Demo-only supervision; and a relay without an owned startup entry. `--supervised` is for this step only; run `relay upgrade` without it by hand.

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
