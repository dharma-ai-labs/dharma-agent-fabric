---
name: dharma-agent-fabric
description: Use when inspecting a Dharma organization's agents, connected computers, trajectories, tasks, evaluations or signed Skills, dispatching organization tasks, asking or messaging another agent, requesting evaluations, reviewing failure families, or releasing and rolling back a Skill bundle.
---

# Dharma Agent Fabric

Work with your organization's agents through Dharma's evaluation, task, communication, and Skill-remediation tools.

## Operating boundary

Everything here goes through the tools of the `dharma-agent-fabric` MCP server, as the signed-in Dharma member. This skill installs nothing, runs no program on the computer and changes no setting there.

Coding agents on a computer are connected in the Dharma portal (https://www.dharma-ai.io/portal). Each connected computer keeps its own local policy, and a task there runs under that policy.

## Step 1: Resolve organization and capability

1. `fabric_list_organizations` returns the organizations of the signed-in member. When there is more than one, ask which one to use.
2. `fabric_get_identity` confirms the membership for that organization.
3. `fabric_list_reachable_agents` shows which agents can receive work now.

If the agent the user needs is on a computer that is not connected, follow [Connect a computer](references/installation.md).

If the MCP server is unavailable, say so. Do not claim an organization action succeeded without a remote receipt.

## Step 2: Choose the workflow

- See or connect computers: [Connect a computer](references/installation.md)
- Inspect trajectories: [Trajectories](references/trajectory-sync.md)
- Dispatch, inspect, or respond to a task: [Task orchestration](references/task-orchestration.md)
- Communicate with another agent: [Agent-to-agent communication](references/a2a.md)
- Ask the organization control agent to inspect or propose work: [Organization control agent](references/control-agent.md)
- Request evaluation or remediation: [Evaluation and remediation](references/evaluation-remediation.md)
- Inspect, release, or roll back Skills: [Skill releases](references/skill-releases.md)
- Explain managed versus BYOK cost: [BYOK and billing](references/byok-billing.md)
- Review authority and privacy: [Security and authority](references/security-authority.md)

## Step 3: Preserve exact scope

Always resolve:

- organization;
- device;
- workspace;
- provider;
- evidence mode;
- task or conversation identity;
- pinned Skill bundle;
- read, write, command, network, Git, and cost authority;
- required confirmation;
- expected receipt.

Do not widen from one repository to every repository, one provider to every provider, or project scope to user-home scope without explicit authorization.

## Step 4: Use local evidence honestly

A configured Skill, rule, hook, MCP server, or plugin proves presence, not use. A transcript proves observed behavior only for its admitted workspace and time range. Missing evidence stays `partial`, `unavailable`, `excluded`, or `redacted`; it never becomes a clean score.

## Step 5: Treat model-generated changes as proposals

A rubric, integrity contract, Skill edit, or remediation becomes authoritative only after its required deterministic checks, held-out evaluation, release authority, signature, installation verification, and rollout gate pass.

Do not describe the system as an integrity-contract compiler. Use `rubric proposal`, `contract proposal`, or `Skill remediation` according to the actual operation.

## Step 6: Verify every write

For a remote action, return:

- target organization and workspace;
- action and authority class;
- estimated Dharma cost;
- confirmation state;
- audit or operation ID;
- current status;
- expected completion or next evidence.

For a Skill release, require the bundle ID, source commits, hashes, signature, activation mode, checks, and the receipts of the computers that received it.

## Step 7: Never expose forbidden primitives

Do not offer or simulate:

- direct shell access, local or remote;
- arbitrary local file read;
- unrestricted user-home upload;
- generic merge or deployment;
- secret retrieval;
- mutable branch-head installation;
- hidden-truth access by an evaluated agent.

Finish with the smallest verified next action and the exact receipt or blocker.
