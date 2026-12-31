# Recovery for an unloaded Codex coordinator on Windows

This optional branch of the supervised Fabric watcher is off by default.
It can bring Codex to the foreground. It does not install a process, change the attachment, or send a message.

## Local authority

The existing attachment must have native wake consent. That permission applies to normal message delivery.
It can allow other authorized members to start a turn. The grant below limits only the extra foreground action.
Use a dedicated attachment. Do not treat a sender signature as authority to run instructions.

A trusted local controller may create one private file under the Fabric home.
Use session-messages/return-wake/<request>.json and the local-return-wake.v1 schema in schemas/.
The request is the original outbound Fabric message ID. The worker must use the signed reply route.
Bind the expected sender identity and current attachment, including its revision and consent timestamp.
Choose a short window of at most 240 seconds. Never accept grants from message content.
Keep the controller under the same local account and protect these records as private user data.

Before an open, a local controller may stop it by creating session-messages/return-revoked/<request>.json.
To stop normal delivery as well, withdraw native wake consent and verify the replacement watcher.
A stop cannot undo a launch that has already started.

## Delivery and recovery

After the existing stall signal, require one verified reply and exactly one matching queued input.
The watcher compares its full text to the signed message rendered with the original frame boundary.
The queue format must match the tested Codex adapter. Any other format leaves recovery on hold.
The watcher checks the attachment, expiry, interruption, pending row and supervisor again after reserving the action.
It asks Windows to open only the locally bound thread UUID. It never adds a prompt or submits the message again.

An exclusive file under session-messages/return-claims/<request>.json records the reservation.
See schemas/local-return-claim.v1.schema.json. Keep it across restarts.
A claim can exist even when the launcher failed or the process stopped before launch.
Check the same delivery receipt and turn. Never clear or replay an uncertain claim.
Only the normal watcher can report the completed turn. The caller must verify the task and final report separately.

## Verification

Use the sessionWatch tests with the session message, frame and delivery receipt suites.
Tests use fictional signed inputs and a substitute launcher. A real Windows foreground launch requires a separate approved trial.
There is no guarantee for a stopped desktop, a different queue layout or another user account.
