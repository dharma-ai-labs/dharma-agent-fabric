type CodexConnection = {request(method: string, params: Record<string, unknown>): Promise<unknown>; close(): Promise<void>};

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('codex_session_mcp_servers_unconfirmed');
  return value as Record<string, unknown>;
}

/** Overrides for the enabled servers. Only names leave this function: the configuration can hold tokens. */
async function enabledServerOverrides(connection: CodexConnection, workspace: string): Promise<string[]> {
  try {
    const {config} = record(await connection.request('config/read', {includeLayers: false, cwd: workspace}));
    return Object.entries(record(record(config).mcp_servers ?? {})).map(([name, value]) => ({name, server: record(value)}))
      .filter(({server}) => server.enabled !== false)
      // Codex refuses an entry without command or url, which a server of the repository would be when Codex starts.
      .map(({name, server}) => `${JSON.stringify(name)}={enabled=false,${typeof server.url === 'string'
        ? 'url="http://127.0.0.1/disabled"' : 'command="disabled"'}}`);
  } catch (error) {
    await connection.close();
    throw error;
  }
}

/**
 * Opens Codex without the MCP servers of the user and the repository. They run outside the permission profiles, and
 * app-server cannot ignore the user configuration. An empty table would merge, not replace. The overrides live only in
 * this process, so the user's own Codex window keeps its servers. No server starts before a thread does.
 */
export async function openCodexWithoutUserMcpServers<T extends CodexConnection>(workspace: string,
  open: (withoutMcp: string[]) => Promise<T>): Promise<T> {
  const first = await open([]);
  const overrides = await enabledServerOverrides(first, workspace);
  if (!overrides.length) return first;
  await first.close();
  const second = await open(['-c', `mcp_servers={${overrides.join(',')}}`]);
  if ((await enabledServerOverrides(second, workspace)).length) {
    await second.close();
    throw new Error('codex_session_mcp_servers_active');
  }
  return second;
}
