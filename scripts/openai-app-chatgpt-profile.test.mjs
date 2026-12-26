// Pins the ChatGPT app package to the tool profile the hosted server serves to
// ChatGPT clients. A ChatGPT connection sees only these 16 tools and is refused
// every other one, so the catalog profile, the submission declarations and each
// reviewer test case must stay inside it. No network, server or credentials.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

const appDir = resolve(import.meta.dirname, '..', 'plugins/dharma-agent-fabric/openai-app');
const readJson = name => JSON.parse(readFileSync(resolve(appDir, name), 'utf8'));
const catalog = readJson('mcp-tool-catalog.json');
const submission = readJson('chatgpt-app-submission.json');
const plugin = readJson('package/plugin.json');

// Copy of CHATGPT_MCP_TOOL_PROFILE in dharma-ai-platform
// src/lib/agent-fabric/chatgptToolNames.ts (platform #2211, and the F25 1.0.6
// change that drops fabric_dispatch_task), in its order.
// Change both together.
const SERVED_CHATGPT_PROFILE = [
  'fabric_get_identity',
  'fabric_list_devices',
  'fabric_list_agents',
  'fabric_list_repository_agents',
  'fabric_get_instructions',
  'fabric_list_workspaces',
  'fabric_list_trajectories',
  'fabric_get_trajectory_evidence',
  'fabric_list_failure_atlas',
  'fabric_list_remediations',
  'fabric_list_tasks',
  'fabric_list_a2a',
  'fabric_list_skills',
  'fabric_list_evals',
  'fabric_list_usage',
  'fabric_control_agent_list_sessions',
];

// A control-agent message runs organization reads and records proposals that
// are not tools of the ChatGPT app, so the conversation tools are not in it.
const CONTROL_AGENT_CONVERSATION_TOOLS = [
  'fabric_control_agent_create_session',
  'fabric_control_agent_send_message',
  'fabric_control_agent_list_events',
];

// The hosted server no longer registers these names.
const REMOVED = ['fabric_advance_remediation', 'fabric_rollout_skill', 'fabric_control_agent_decide_tool'];

const toolsOf = testCase => String(testCase.tools_triggered ?? '').split(',').map(name => name.trim()).filter(Boolean);

test('the catalog lists no removed tool', () => {
  const names = catalog.tools.map(tool => tool.name);
  for (const name of REMOVED) assert.equal(names.includes(name), false, `catalog still lists removed tool ${name}`);
});

test('the catalog ChatGPT profile is exactly the profile the server serves to ChatGPT', () => {
  const profile = catalog.tools.filter(tool => tool.chatgptProfile === true).map(tool => tool.name);
  assert.deepEqual(profile, SERVED_CHATGPT_PROFILE);
});

test('the submission declares exactly the served ChatGPT profile', () => {
  assert.deepEqual(Object.keys(submission.tools), SERVED_CHATGPT_PROFILE);
});

test('the ChatGPT app offers no control-agent conversation tool, and no text points ChatGPT at one', () => {
  const byName = new Map(catalog.tools.map(tool => [tool.name, tool]));
  for (const name of CONTROL_AGENT_CONVERSATION_TOOLS) {
    assert.ok(byName.has(name), `${name} is still served to other MCP clients`);
    assert.equal(byName.get(name).chatgptProfile, false, `${name} must stay out of the ChatGPT profile`);
    assert.equal(Object.hasOwn(submission.tools, name), false, `the submission must not declare ${name}`);
  }
});

// 1.0.6: the OpenAI portal scan flagged fabric_dispatch_task on 1.0.5 as a tool
// that "appears to execute operations that are not individually exposed". The
// ChatGPT app drops it and declares reads only; other MCP clients keep it.
test('the ChatGPT app 1.0.6 declares no write tool: fabric_dispatch_task stays for other MCP clients only', () => {
  const byName = new Map(catalog.tools.map(tool => [tool.name, tool]));
  assert.ok(byName.has('fabric_dispatch_task'), 'fabric_dispatch_task is still served to other MCP clients');
  assert.equal(byName.get('fabric_dispatch_task').chatgptProfile, false, 'fabric_dispatch_task must stay out of the ChatGPT profile');
  assert.equal(Object.hasOwn(submission.tools, 'fabric_dispatch_task'), false, 'the submission must not declare fabric_dispatch_task');
  for (const name of SERVED_CHATGPT_PROFILE) {
    assert.ok(['read', 'sensitive_read'].includes(byName.get(name).mode), `${name} is a read`);
    assert.equal(byName.get(name).annotations.readOnlyHint, true, `${name} is served read-only`);
  }
  for (const [name, declaration] of Object.entries(submission.tools)) {
    assert.equal(declaration.annotations.readOnlyHint, true, `${name} is declared read-only`);
  }
  assert.equal(plugin.version, '1.0.6');
  assert.deepEqual(plugin.extensions['com.openai'].interface.capabilities, ['Interactive', 'Read']);
});

test('the list_sessions justification is the served description, word for word', () => {
  const snapshot = readJson(catalog.snapshot);
  const served = new Map(snapshot.tools.map(tool => [tool.name, tool.description]));
  const listSessions = submission.tools.fabric_control_agent_list_sessions.justifications.read_only_justification;
  assert.equal(listSessions, served.get('fabric_control_agent_list_sessions'),
    'list_sessions justification equals the served description');
  assert.match(listSessions, /A member sees only the conversations they created; organization owners and admins see every conversation in the organization\./);
  assert.match(listSessions, /Conversations are created in the Dharma portal, the Agent Fabric CLI or another MCP client, not with this tool\./);
});

test('every reviewer test case calls only tools inside the served ChatGPT profile', () => {
  assert.ok(submission.test_cases.length > 0);
  for (const testCase of submission.test_cases) {
    const tools = toolsOf(testCase);
    assert.ok(tools.length > 0, `${testCase.description} names no tool`);
    for (const name of tools) {
      assert.ok(SERVED_CHATGPT_PROFILE.includes(name), `${testCase.description} calls ${name}, which ChatGPT is refused`);
    }
  }
  for (const testCase of submission.negative_test_cases) {
    assert.deepEqual(toolsOf(testCase), [], `${testCase.description} must call no tool`);
  }
});
