# Client Routes

| Route | What must be observed | What it does not establish |
| --- | --- | --- |
| This plugin's MCP server, signed in | Current identity, exact organization, active membership and the tool results that the role allows | A connected computer, access to code or the continuation of a desktop conversation |
| Dharma portal | The member signs in at https://www.dharma-ai.io/portal and sees the organization | That a tool call from Claude is allowed |
| Coding agent on a connected computer | The agent appears in `fabric_list_reachable_agents` | That a task ran there: only its receipt shows that |

A computer is connected in the Dharma portal, by the person who uses it. This plugin does not do that.

Most Fabric tools require an explicit `organizationId`. `fabric_list_organizations` returns the
organizations of the signed-in member. When it returns more than one, ask the user which one to
use, then confirm membership with `fabric_get_identity` for that ID.

The four agent types that can be connected are `codex`, `claude`, `agy` (preview) and `hermes`
(preview). Being in this list does not show that one is connected. Do not present one as another.

Grok (preview) uses the same MCP server, `https://mcp.dharma-ai.io/mcp`, with the member's own Dharma
sign-in.
