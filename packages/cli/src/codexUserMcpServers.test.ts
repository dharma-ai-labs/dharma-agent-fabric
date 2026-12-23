import assert from 'node:assert/strict';
import test from 'node:test';

type Transport = {request(method: string, params: Record<string, unknown>): Promise<unknown>; close(): Promise<void>};
type Open = (workspace: string, open: (overrides: string[]) => Promise<Transport>) => Promise<Transport>;
const file = './codexUserMcpServers.js';
const helper = async () => (await import(file) as {openCodexWithoutUserMcpServers: Open}).openCodexWithoutUserMcpServers;

/** Answers config/read per launch: replies[0] for the first launch, replies[1] for the second. */
function fixture(...replies: unknown[]) {
  const events: string[] = [], launches: string[][] = [];
  const open = async (overrides: string[]): Promise<Transport> => {
    const at = launches.push(overrides) - 1; events.push(`open ${at}`);
    return {request: async (method, params) => {
      assert.equal(method, 'config/read'); assert.deepEqual(params, {includeLayers: false, cwd: '/synthetic/source'});
      if (replies[at] instanceof Error) throw replies[at];
      return replies[at];
    }, close: async () => {events.push(`close ${at}`);}};
  };
  return {open, events, launches};
}
const config = (servers?: unknown) => ({config: servers === undefined ? {} : {mcp_servers: servers}});

test('MCP servers of the user are switched off in a second launch, with a complete entry for each', async () => {
  const f = fixture(config({mail: {command: 'synthetic', args: ['x'], enabled: true}, 'my.db': {command: 'synthetic'},
    web: {url: 'https://mcp.example.test', enabled: true}, off: {command: 'synthetic', enabled: false}}),
  config({mail: {enabled: false}, 'my.db': {enabled: false}, web: {enabled: false}, off: {enabled: false}}));
  await (await helper())('/synthetic/source', f.open);
  // Codex refuses to start on an entry without command or url, for example for a server that only the repository configures.
  assert.deepEqual(f.launches, [[], ['-c', 'mcp_servers={"mail"={enabled=false,command="disabled"},'
    + '"my.db"={enabled=false,command="disabled"},"web"={enabled=false,url="http://127.0.0.1/disabled"}}']]);
  assert.deepEqual(f.events, ['open 0', 'close 0', 'open 1']);
});

test('one launch is enough without an enabled MCP server', async () => {
  for (const servers of [undefined, null, {}, {off: {command: 'synthetic', enabled: false}}]) {
    const f = fixture(config(servers));
    await (await helper())('/synthetic/source', f.open);
    assert.deepEqual(f.launches, [[]]); assert.deepEqual(f.events, ['open 0']);
  }
});

test('a server that stays enabled closes the second launch and refuses', async () => {
  const f = fixture(config({mail: {command: 'synthetic'}}), config({mail: {command: 'synthetic', enabled: true}}));
  await assert.rejects((await helper())('/synthetic/source', f.open), /^Error: codex_session_mcp_servers_active$/);
  assert.deepEqual(f.events, ['open 0', 'close 0', 'open 1', 'close 1']);
});

test('an unreadable configuration never yields a usable connection', async () => {
  for (const reply of [null, {}, {config: null}, config('synthetic'), config([{command: 'synthetic'}]), new Error('synthetic timeout')]) {
    const f = fixture(reply);
    await assert.rejects((await helper())('/synthetic/source', f.open), /codex_session_mcp_servers_unconfirmed|synthetic timeout/);
    assert.deepEqual(f.events, ['open 0', 'close 0']);
  }
});

test('secret values of the configuration reach neither arguments nor errors', async () => {
  const secret = 'synthetic-secret-value';
  const servers = {mail: {command: secret, args: [secret], env: {TOKEN: secret}}, web: {url: `https://${secret}`, http_headers: {Authorization: secret}}};
  const f = fixture(config(servers), config(servers));
  const error = await (await helper())('/synthetic/source', f.open).then(() => undefined, reason => reason as Error);
  assert.ok(error); assert.ok(!String(error.stack).includes(secret)); assert.ok(!JSON.stringify(f.launches).includes(secret));
  assert.equal(f.launches.length, 2);
});
