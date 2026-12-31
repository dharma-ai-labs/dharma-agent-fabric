# Skill Releases

## Inspect

`fabric_list_skills` lists the signed skills of the organization, and `fabric_list_remediations` lists the proposed changes with their test and rollout state.

## Release

A release preview must show:

- Skill source commits;
- content hashes;
- risk class;
- historical and held-out receipts;
- target providers, repositories, and devices;
- activation mode;
- canary plan;
- rollback bundle.

Only an administrator of the organization can release a skill. The connected computers that the release names receive it, verify it and return a receipt. Active tasks remain pinned.

## Roll back

An administrator rolls back with `fabric_remediation_rollback` or `fabric_rollout_rollback`. Rollback must verify the previous bundle and return a signed receipt. Do not manually copy files over an active Skill directory.
