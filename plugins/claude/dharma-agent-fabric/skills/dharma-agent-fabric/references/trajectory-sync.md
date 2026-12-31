# Trajectories

A trajectory is the recorded work of an agent on a connected computer. This plugin records nothing and uploads no sessions. It reads what the connected computers have already sent under the organization's policy.

## Inspect

- `fabric_list_trajectories` lists the recorded sessions of the organization.
- `fabric_get_trajectory_evidence` reads the evidence that is stored for one of them.

Report:

- coverage state and missing provider fields;
- redaction classes and counts;
- trajectory and capsule IDs.

## Request more evidence

`fabric_request_trajectory_evidence` asks the source computer for selected parts of a recorded session. Get the user's confirmation first. The request must name a purpose, byte cap, retention class, exact references, expiry, and authority. The computer filters the content again under its own policy and records a disclosure receipt.
