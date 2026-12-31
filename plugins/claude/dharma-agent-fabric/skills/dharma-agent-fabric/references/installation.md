# Connect a Computer

This skill installs nothing and changes nothing on the computer. Claude reaches Dharma only through this plugin's MCP server.

Coding agents on a computer are connected in the Dharma portal, by the person who uses that computer: open https://www.dharma-ai.io/portal and choose Agent Fabric. The portal shows the steps, what stays on the computer, what is uploaded and how to remove it.

When the user asks to connect a computer, give them that address and stop. Do not install a program, run a setup command or change a setting for it.

## See what is connected

Use the read-only tools of this plugin:

- `fabric_list_devices` for the connected computers;
- `fabric_list_reachable_agents` for the agents that can receive work now;
- `fabric_list_repository_agents` for the agents of each repository.

Windows and WSL are separate computers in this list. Stop when the organization, the repository or the agent is not what the user expects.
