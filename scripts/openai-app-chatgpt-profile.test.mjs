// Pins the ChatGPT app package to the tool profile the hosted server serves to
// ChatGPT clients. A ChatGPT connection sees only these 22 tools and is refused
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

// Copy of CHATGPT_MCP_TOOL_PROFILE in dharma-ai-platform
// src/lib/agent-fabric/chatgptToolNames.ts (platform #2435), in its order.
// Change both together.
const SERVED_CHATGPT_PROFILE = [
  'fabric_list_organizations',
  'fabric_get_cli_guide',
  'fabric_list_reachable_agents',
  'fabric_ask_agent',
  'fabric_get_task',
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
  'fabric_dispatch_task',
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

test('the dispatch_task and list_sessions justifications are the served descriptions, word for word', () => {
  const snapshot = readJson(catalog.snapshot);
  const served = new Map(snapshot.tools.map(tool => [tool.name, tool.description]));
  const dispatch = submission.tools.fabric_dispatch_task.justifications.read_only_justification;
  const listSessions = submission.tools.fabric_control_agent_list_sessions.justifications.read_only_justification;
  assert.equal(dispatch, served.get('fabric_dispatch_task'), 'dispatch_task justification equals the served description');
  assert.equal(listSessions, served.get('fabric_control_agent_list_sessions'),
    'list_sessions justification equals the served description');
  assert.match(dispatch, /This tool calls no other MCP tool and no other Dharma operation: the server records and signs the task/);
  assert.match(dispatch, /Depending on the agent, it may run shell commands inside its sandbox\./);
  assert.match(dispatch, /commandIds can only name commands already registered in the workspace's local command policy; the device refuses any other ID before the agent starts\./);
  assert.doesNotMatch(dispatch, /free-form|runs no MCP tool/, 'dispatch_task claims no shell or MCP limit the device lacks');
  assert.match(listSessions, /A member sees only the conversations they created; organization owners and admins see every conversation in the organization\./);
  assert.match(listSessions, /Conversations are created in the Dharma portal, the Agent Fabric CLI or another MCP client, not with this tool\./);
});

test('the one way to reach another agent from ChatGPT is a confirmed question that changes nothing there', () => {
  const ask = catalog.tools.find(tool => tool.name === 'fabric_ask_agent');
  assert.equal(ask?.confirmation, true);
  assert.deepEqual(ask.annotations, { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true });
  assert.match(submission.tools.fabric_ask_agent.justifications.destructive_justification, /no write paths, no registered commands and no network/);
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
