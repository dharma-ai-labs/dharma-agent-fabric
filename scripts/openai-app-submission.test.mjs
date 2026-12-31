// Offline checks for the ChatGPT app submission package: the catalog matches
// the checked-in live tool snapshot, and every reviewer test case names only
// live tools, carries the inputs the server requires, and is documented in the
// reviewer guide and seed plan. No network, server process or credentials.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import test from 'node:test';

const appDir = resolve(import.meta.dirname, '..', 'plugins/dharma-agent-fabric/openai-app');
const readJson = name => JSON.parse(readFileSync(resolve(appDir, name), 'utf8'));
const readText = name => readFileSync(resolve(appDir, name), 'utf8');
const catalog = readJson('mcp-tool-catalog.json');
const snapshot = readJson(catalog.snapshot);
const submission = readJson('chatgpt-app-submission.json');
const guide = readText('REVIEWER_GUIDE.md');
const seedPlan = readText('REVIEWER_SEED_PLAN.md');
const readme = readText('README.md');
const checklist = readText('PUBLICATION_CHECKLIST.md');
const dataAndSecurity = readText('DATA_AND_SECURITY.md');
// The skills that the plugin package puts into the uploaded ZIP, keyed by
// their path in the ZIP (skills/...).
const skillsDir = resolve(appDir, '..', 'skills');
const listSkillFiles = dir => readdirSync(dir, { withFileTypes: true }).flatMap(entry =>
  entry.isDirectory() ? listSkillFiles(join(dir, entry.name)) : entry.isFile() ? [join(dir, entry.name)] : []);
const skillTexts = listSkillFiles(skillsDir).filter(path => path.endsWith('.md'))
  .map(path => [`skills/${relative(skillsDir, path).replaceAll('\\', '/')}`, readFileSync(path, 'utf8')]);
const skillText = name => skillTexts.find(([path]) => path === name)?.[1] ?? '';
const CONTROL_AGENT_SKILL = 'skills/dharma-agent-fabric/references/control-agent.md';
const catalogByName = new Map(catalog.tools.map(tool => [tool.name, tool]));
const snapshotByName = new Map(snapshot.tools.map(tool => [tool.name, tool]));
const LEGACY = ['fabric_rollout_skill', 'fabric_advance_remediation', 'fabric_control_agent_decide_tool'];
const PLACEHOLDER = /\{\{([A-Z0-9_]+)\}\}/g;
// AGENTS.md security default: no direct merge or deployment authority. Signed
// skill release, rollout and remediation release tools count as deployment.
const MERGE_OR_DEPLOY = /merge|release|rollout|rollback|expand/;
const testCaseById = id => submission.test_cases.find(testCase => testCase.description.startsWith(`${id}. `));
// Owner-decision blocks still open in a document, one string per block.
const openDecisions = text => [...text.matchAll(/\[NICK-DECIDES:([^\]]*)\]/g)].map(match => match[1].replace(/\s+/g, ' '));
// The paragraph (blank-line bounded) that starts with the given text.
const paragraphStarting = (text, start) => text.split(/\n\s*\n/).find(paragraph => paragraph.startsWith(start)) ?? '';
const PRIVACY_POLICY_VERSION = '2026-10-31';
const toolsOf = testCase => String(testCase.tools_triggered).split(',').map(name => name.trim()).filter(Boolean);

test('catalog matches the checked-in live tool snapshot exactly', () => {
  assert.equal(snapshot.schema, 'dharma.mcp-live-tool-snapshot/v1');
  assert.equal(snapshot.resource, catalog.resource);
  assert.deepEqual(catalog.tools.map(tool => tool.name), snapshot.tools.map(tool => tool.name));
  assert.equal(new Set(snapshot.tools.map(tool => tool.name)).size, snapshot.tools.length, 'duplicate live tool');
  for (const tool of catalog.tools) {
    const live = snapshotByName.get(tool.name);
    assert.equal(tool.title, live.title, tool.name);
    assert.deepEqual(tool.annotations, live.annotations, tool.name);
    assert.equal(tool.confirmation, live.confirmation, tool.name);
  }
  for (const name of Object.keys(submission.tools)) assert.ok(snapshotByName.has(name), `${name} is not served`);
  for (const name of LEGACY) assert.equal(snapshotByName.has(name), false, `${name} is not served`);
});

test('every test case names only live catalog tools in the proposed ChatGPT profile', () => {
  assert.equal(submission.test_cases.length, 5, 'initial MCP app review requires exactly five positive cases');
  submission.test_cases.forEach((testCase, index) => {
    assert.ok(testCase.description.startsWith(`TC-${index + 1}. `), `test case ${index + 1} must be numbered TC-${index + 1}`);
    const tools = toolsOf(testCase);
    assert.ok(tools.length > 0, `TC-${index + 1} must name its tool`);
    for (const name of tools) {
      assert.ok(catalogByName.has(name), `TC-${index + 1} references ${name}, which the hosted server does not expose`);
      assert.equal(catalogByName.get(name).chatgptProfile, true, `TC-${index + 1} tool ${name} is outside the ChatGPT profile`);
      assert.equal(LEGACY.includes(name), false);
    }
  });
});

test('the submission declares exactly the ChatGPT profile, with no merge or deployment tool', () => {
  const profile = catalog.tools.filter(tool => tool.chatgptProfile).map(tool => tool.name);
  assert.deepEqual(Object.keys(submission.tools), profile, 'submission must declare the ChatGPT profile, in catalog order');
  assert.deepEqual(profile.filter(name => MERGE_OR_DEPLOY.test(name)), [], 'ChatGPT profile must not contain merge, release or rollout tools');
  const filterDecision = paragraphStarting(readme, 'Owner decision (Nick, 2026-10-31): ship a server-side filter');
  assert.match(filterDecision, /keyed to the ChatGPT OAuth\s+client/, 'README.md must record the server-side ChatGPT filter decision');
  assert.match(filterDecision, /AGENTS\.md stays unchanged/, 'the same decision paragraph must say AGENTS.md stays unchanged');
  assert.doesNotMatch(readme, /NICK-DECIDES/, 'README.md has no open owner decision left');
  // The filter is live in production since platform #1909: the docs must say so.
  assert.match(checklist, /^- \[x\] The ChatGPT app is not given merge or deployment tools in practice\..*server-side filter.*#1909/m,
    'the checklist marks the filter item done, citing platform #1909');
  assert.match(paragraphStarting(readme, 'The hosted server registers 70 tools'), /a ChatGPT connection sees only the 22-tool/,
    'README.md must say ChatGPT is served the 22-tool profile');
  for (const [name, text] of [['README.md', readme], ['PUBLICATION_CHECKLIST.md', checklist]]) {
    assert.doesNotMatch(text, /must not be submitted|filter ships|not yet what ChatGPT sees|lists all 70 tools to every client/,
      `${name} still says the ChatGPT filter has not shipped`);
  }
});

test('the seed plan records the owner decisions on the reviewer role and organization', () => {
  assert.match(seedPlan, /Owner decision \(Nick, 2026-10-31\): the reviewer account is `developer`/);
  assert.match(seedPlan, /Owner decision \(Nick, 2026-10-31\): a dedicated reviewer organization/);
  assert.match(seedPlan, /asks Nick\s+before creating/);
  // Topic-scoped: no open owner-decision block may still ask about the
  // reviewer role or which reviewer organization to use, whatever its wording.
  for (const block of openDecisions(seedPlan)) {
    assert.doesNotMatch(block, /role|developer|viewer/i, `seed plan reopens the decided reviewer role: ${block.trim()}`);
    assert.doesNotMatch(block, /(reuse|existing|dedicated|new|separate|which)\s+(the\s+)?reviewer organi[sz]ation/i,
      `seed plan reopens the decided reviewer organization: ${block.trim()}`);
  }
});

test('test cases are single turn: they name the organization and give any confirmation in the prompt', () => {
  for (const testCase of submission.test_cases) {
    const id = testCase.description.split('.')[0];
    assert.doesNotMatch(testCase.user_prompt, /After I confirm/, `${id} must not depend on a second user turn`);
    assert.doesNotMatch(testCase.expected_output, /Asks for confirmation/, `${id} must not expect a confirmation question`);
    for (const name of toolsOf(testCase)) {
      const live = snapshotByName.get(name);
      assert.equal(live.annotations.readOnlyHint, true, `${id} uses write tool ${name}; ChatGPT adds its own approval step, so it is a guided check`);
      if (live.inputRequired.includes('organizationId')) {
        assert.match(testCase.user_prompt, /\{\{REVIEWER_ORG_ID\}\}/, `${id} must name the reviewer organization`);
      }
      if (live.confirmation) {
        assert.match(testCase.user_prompt, /^I confirm /, `${id} must give the explicit confirmation in the prompt`);
        assert.match(testCase.expected_output, /confirmed true/, `${id} must expect confirmed true`);
      } else {
        // ChatGPT asked for confirmation before plain reads in the ChatGPT runs,
        // because the server instructions say sensitive reads need it, so the
        // prompt confirms the read up front and the case stays one turn.
        assert.match(testCase.user_prompt, /^I confirm this read\. In Dharma organization /, `${id} confirms the read in the prompt`);
      }
      assert.ok(testCase.expected_output.includes(`Calls ${name}`) || testCase.expected_output.includes(`calls ${name}`),
        `${id} expected output must name the call to ${name}`);
    }
  }
});

test('the committed template carries the fixes observed in the ChatGPT runs', () => {
  // The substituted copy was amended after the ChatGPT runs; the template must
  // say the same, or a rebuild from the repository brings the mismatches back.
  const guideCase = id => guide.slice(guide.indexOf(`### ${id} `), guide.indexOf('\n### ', guide.indexOf(`### ${id} `) + 1)).replace(/\s+/g, ' ');
  const listing = testCaseById('TC-3');
  assert.match(listing.expected_output, /evidence_mode "deep"/, 'seeded trajectories are stored with evidence mode deep');
  assert.doesNotMatch(listing.expected_output, /structured/);
  assert.match(guideCase('TC-3'), /evidence mode `deep`/);
  assert.doesNotMatch(seedPlan, /evidence mode `structured`/, 'the seed plan expects evidence mode deep');
  assert.match(seedPlan, /evidence mode `deep`/);

  const agents = testCaseById('TC-2');
  assert.match(agents.expected_output, /four local endpoints on the same seeded workspace/);
  assert.doesNotMatch(agents.expected_output, /exactly one endpoint: id \{\{REVIEWER_CODEX_ENDPOINT_ID\}\}/);
  for (const [provider, placeholder] of [['codex', 'CODEX'], ['claude', 'CLAUDE'], ['agy', 'AGY'], ['hermes', 'HERMES']]) {
    assert.ok(agents.expected_output.includes(`id {{REVIEWER_${placeholder}_ENDPOINT_ID}}, provider "${provider}"`), `TC-2 names the ${provider} endpoint`);
    assert.ok(guideCase('TC-2').includes(`{{REVIEWER_${placeholder}_ENDPOINT_ID}}`), `REVIEWER_GUIDE.md TC-2 names the ${provider} endpoint`);
  }
  assert.match(agents.expected_output, /none has produced a trajectory/);
  assert.match(agents.expected_output, /exactly one endpoint: id \{\{REVIEWER_CONTROL_ENDPOINT_ID\}\}, endpoint_kind "managed_runtime"/);
  assert.doesNotMatch(seedPlan, /Attach only `codex`/);

  for (const testCase of submission.test_cases) {
    const id = testCase.description.split('.')[0];
    assert.ok(guideCase(id).includes('Prompt: I confirm '), `REVIEWER_GUIDE.md ${id} gives the same confirming prompt`);
  }
});

test('expected outputs name only fields the answer showed on both surfaces before "The tool result also carries"', () => {
  // ChatGPT's answer left out these fields on one surface in every run, so an
  // expected output that names them as shown fails review on that surface.
  const toolOnly = { 'TC-1': ['scopes'], 'TC-2': ['agent_key'], 'TC-4': ['capsule_hash', 'validation_results'] };
  const guideCase = id => guide.slice(guide.indexOf(`### ${id} `), guide.indexOf('\n### ', guide.indexOf(`### ${id} `) + 1)).replace(/\s+/g, ' ');
  for (const [id, fields] of Object.entries(toolOnly)) {
    const expected = testCaseById(id).expected_output;
    const marker = expected.indexOf('The tool result also carries');
    assert.ok(marker > 0, `${id} expected output separates what the answer shows from what the tool result carries`);
    const shown = expected.slice(0, marker);
    for (const field of fields) {
      assert.ok(!shown.includes(field), `${id} must not claim the answer shows ${field}`);
      assert.ok(expected.slice(marker).includes(field), `${id} still records ${field} in the tool result`);
    }
    assert.match(guideCase(id), /The tool result also carries|The tool\s+result also carries/, `REVIEWER_GUIDE.md ${id} says the same`);
  }
});

test('the agent listing case tolerates the seeded organization control agent', () => {
  const listing = testCaseById('TC-2');
  assert.ok(listing, 'TC-2 must exist');
  assert.match(listing.expected_output, /exactly two agents/);
  assert.match(listing.expected_output, /dharma:organization-control-agent/);
  assert.match(seedPlan, /runtime activation/i, 'seed plan must require the runtime activation entitlement');
  assert.match(seedPlan, /control agent[^\n]*`ready`/i, 'seed plan must provision the control agent before freezing');
  assert.doesNotMatch(guide, /Results do not depend on order\./, 'order independence is shown by the seed, not asserted');
});

test('the seed plan enrolls without a forbidden step and checks the trajectory count before freezing', () => {
  const commands = seedPlan.split('\n').filter(line => /^\s*dharma (repositories connect|workspace sync) /.test(line));
  assert.ok(commands.length > 0, 'seed plan must name its enrollment command');
  for (const line of commands) assert.match(line, /--policy-revision /, `enrollment command needs --policy-revision: ${line.trim()}`);
  assert.doesNotMatch(seedPlan, /\| Not present \| No GitHub App installation/, 'a connect step needs a GitHub App; do not forbid it and use it');
  const countCheck = seedPlan.indexOf('Trajectory count check');
  const freeze = seedPlan.indexOf('Freeze the seed');
  assert.ok(countCheck > 0 && freeze > countCheck, 'the trajectory count check must come before the seed is frozen');
});

test('the seed plan enrolls only through a CLI path that succeeds with the repository bind it always makes', () => {
  // `dharma workspace sync` always registers the workspace and then requests the
  // repository-agent bind, which the server refuses when the repository-agent
  // model is off. So it is not a route that avoids the repository-agent model.
  const cli = readFileSync(resolve(import.meta.dirname, '..', 'packages/cli/src/index.ts'), 'utf8');
  const workspaceSyncBody = cli.slice(cli.indexOf('async function workspaceSync('), cli.indexOf('async function syncWorkspacePolicy('));
  const workspaceSyncBinds = /registerWorkspaceBeforeRepositoryBind\(/.test(workspaceSyncBody)
    && /bindRepositoryAgent\(fabric, canonical\)/.test(cli);
  if (workspaceSyncBinds) {
    assert.doesNotMatch(seedPlan, /^\s*dharma workspace sync /m, 'workspace sync always binds the repository agent');
    assert.doesNotMatch(seedPlan, /Route A/, 'no seed route may rely on the repository-agent model being off');
  }
  const commands = seedPlan.split('\n').filter(line => /^\s*dharma (repositories connect|workspace (sync|add)) /.test(line));
  assert.ok(commands.length > 0, 'seed plan must name its enrollment command');
  for (const line of commands) assert.match(line, /^\s*dharma repositories connect /, `only repositories connect enrolls: ${line.trim()}`);
  // The readiness readback happens before anything is registered, because a
  // refused bind leaves a registered workspace behind.
  const readiness = seedPlan.indexOf('Readiness check');
  const enroll = seedPlan.search(/^\s*dharma repositories connect /m);
  assert.ok(readiness > 0 && readiness < enroll, 'the readiness check must come before the connect command');
  for (const step of ['`github_app`', '`repository`', '`repository_agent`']) {
    assert.ok(seedPlan.includes(step), `the readiness check must require onboarding step ${step}`);
  }
  // Connect syncs up to 20 existing Codex sessions of the workspace as its first
  // learning evidence, which would add trajectories before T1.
  assert.match(seedPlan, /dharma evidence preview --workspace <demo-repo-path> --provider codex/);
  assert.match(seedPlan, /`trajectoryCount` 0/);
});

test('the published privacy policy closes its gate, and owner approval and retention proof stay open', () => {
  // https://www.dharma-ai.io/privacy has served policy version 2026-10-31 since 2026-10-31.
  assert.match(checklist, new RegExp(String.raw`^- \[x\] Privacy policy published in its revised form, policy version ${'`'}${PRIVACY_POLICY_VERSION}${'`'}`, 'm'),
    'the published-policy item is checked and names the published policy version');
  assert.doesNotMatch(checklist, /^- \[ \] Privacy policy published/m);
  assert.doesNotMatch(checklist, /that fix is not yet published/);
  // R-OAI-1 needs the owner's approval of DATA_AND_SECURITY.md; the retention
  // item needs a recorded production retention receipt. Neither is recorded.
  assert.match(checklist, /^- \[ \] R-OAI-1/m, 'R-OAI-1 stays open until the owner approves DATA_AND_SECURITY.md');
  assert.match(checklist, /^- \[ \] Data retention/m, 'retention item stays open until a retention receipt is recorded');
  const header = dataAndSecurity.split(/\n## /)[0];
  assert.ok(header.includes(`policy version \`${PRIVACY_POLICY_VERSION}\``), 'DATA_AND_SECURITY.md names the published policy version it follows');
  assert.doesNotMatch(header, /Until that revision is published/, 'the policy is published; the draft gate is the owner approval only');
  assert.ok(openDecisions(header).some(block => /approval of this text/.test(block)), 'the owner approval of this text stays an open decision');
});

test('the checklist gates on the privacy fix and the security summary names every outside recipient', () => {
  assert.match(checklist, /^- \[ \] .*R-OAI-1/m);
  assert.doesNotMatch(dataAndSecurity, /both are limited to organization admins/);
  assert.doesNotMatch(dataAndSecurity, /Full local evidence remains in the encrypted local\s+vault unless/);
  for (const term of ['customer_authorized_content', 'native_provider_payload', 'Google Cloud', 'GitHub', 'Clerk', '[NICK-DECIDES:']) {
    assert.ok(dataAndSecurity.includes(term), `DATA_AND_SECURITY.md must cover ${term}`);
  }
});

test('every placeholder is defined by the seed plan and every test case is documented in the reviewer guide', () => {
  const used = new Set();
  for (const testCase of submission.test_cases) {
    for (const field of [testCase.user_prompt, testCase.expected_output]) {
      for (const match of field.matchAll(PLACEHOLDER)) used.add(match[1]);
    }
    const id = testCase.description.split('.')[0];
    assert.ok(guide.includes(`### ${id} `), `REVIEWER_GUIDE.md must document ${id}`);
  }
  assert.ok(used.size > 0);
  for (const name of used) {
    assert.ok(seedPlan.includes(`\`{{${name}}}\``), `REVIEWER_SEED_PLAN.md must define {{${name}}}`);
  }
  for (const testCase of submission.negative_test_cases) {
    assert.doesNotMatch(testCase.user_prompt, PLACEHOLDER);
  }
});

test('the three negative cases call no tool and no live tool offers what they ask for', () => {
  assert.equal(submission.negative_test_cases.length, 3);
  for (const testCase of submission.negative_test_cases) {
    assert.equal(testCase.tools_triggered, null, testCase.description);
    assert.match(testCase.expected_output, /^No Dharma Agent Fabric tool is called\./, testCase.description);
  }
  const names = catalog.tools.map(tool => tool.name);
  for (const pattern of [/calendar|meeting/, /shell|exec_command|run_command/, /secret|credential|private_key|upload|read_file|home_dir/]) {
    assert.deepEqual(names.filter(name => pattern.test(name)), [], `no live tool may match ${pattern}`);
  }
  for (const name of catalog.forbiddenTools) assert.equal(names.includes(name), false, name);
});

test('the submission-time check fails loudly while any placeholder is unsubstituted', () => {
  // {{REVIEWER_ORG_ID}} stays a placeholder in the repository until the owner
  // provides the reviewer organization. The copy pasted into the OpenAI form
  // must pass this check first.
  const script = resolve(import.meta.dirname, 'openai-app-submission-filled.mjs');
  const committed = spawnSync(process.execPath, [script, resolve(appDir, 'chatgpt-app-submission.json')], { encoding: 'utf8', windowsHide: true });
  assert.equal(committed.status, 1, 'the committed package still holds placeholders and must not pass');
  assert.match(committed.stderr, /\{\{REVIEWER_ORG_ID\}\} at test_cases\[0\]\.user_prompt/);
  assert.match(committed.stderr, /^not ready to submit: \d+ unsubstituted placeholder/m);

  const dir = mkdtempSync(join(tmpdir(), 'openai-app-filled-'));
  try {
    const filledPath = join(dir, 'filled.json');
    const filled = JSON.stringify(submission).replace(/\{\{([A-Z0-9_]+)\}\}/g, (_, name) => `seed-${name.toLowerCase()}`);
    writeFileSync(filledPath, filled);
    const ok = spawnSync(process.execPath, [script, filledPath], { encoding: 'utf8', windowsHide: true });
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(JSON.parse(ok.stdout), { ok: true, placeholders: 0 });

    // A half-substituted copy (braces removed, name left) is still refused.
    writeFileSync(filledPath, filled.replace('seed-reviewer_org_id', 'REVIEWER_ORG_ID'));
    const half = spawnSync(process.execPath, [script, filledPath], { encoding: 'utf8', windowsHide: true });
    assert.equal(half.status, 1);
    assert.match(half.stderr, /REVIEWER_ORG_ID at /);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const usage = spawnSync(process.execPath, [script], { encoding: 'utf8', windowsHide: true });
  assert.equal(usage.status, 2);
  assert.match(checklist, /^- \[ \] Placeholders substituted .*`node scripts\/openai-app-submission-filled\.mjs <substituted-copy\.json>` passes/m,
    'the checklist requires the submission-time placeholder check');
});

test('trajectory IDs are recorded per seed build, so a rebuild or a second organization never reuses one', () => {
  // agent_fabric_trajectories.id is a global primary key, so an ID ingested in
  // one organization cannot be ingested again in a rebuilt or copied seed.
  const trajectoryIds = ['T1', 'T2', 'T3', 'T4', 'T5'].map(id => `REVIEWER_${id}_ID`);
  for (const [name, text] of [['chatgpt-app-submission.json', JSON.stringify(submission)], ['REVIEWER_GUIDE.md', guide], ['REVIEWER_SEED_PLAN.md', seedPlan]]) {
    assert.doesNotMatch(text, /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i, `${name} must not hard-code a trajectory UUID`);
  }
  assert.doesNotMatch(seedPlan, /fixed and are not placeholders/);
  for (const name of trajectoryIds) assert.ok(seedPlan.includes(`\`{{${name}}}\``), `REVIEWER_SEED_PLAN.md must define {{${name}}}`);
  const listing = testCaseById('TC-3');
  const order = trajectoryIds.slice().reverse().map(name => listing.expected_output.indexOf(`{{${name}}}`));
  assert.ok(order.every((position, index) => position > 0 && (index === 0 || position > order[index - 1])), 'TC-3 must list T5 to T1 newest first by placeholder');
  const evidence = testCaseById('TC-4');
  assert.match(evidence.user_prompt, /\{\{REVIEWER_T1_ID\}\}/);
  assert.match(evidence.expected_output, /trajectoryId \{\{REVIEWER_T1_ID\}\}/);
  assert.match(seedPlan, /new random[^.]*UUID[^.]*every\s+seed\s+build/i, 'each seed build generates new trajectory IDs');
  assert.match(seedPlan, /own\s+(organi[sz]ation|seed\s+build)[^.]*own\s+placeholder\s+values/i, 'a guided-check copy is a separate seed build with its own values');
});

test('every declared write tool has a run-order rule and a reset, and TC-5 does not depend on the reviewer never writing', () => {
  const writeTools = Object.keys(submission.tools).filter(name => snapshotByName.get(name).annotations.readOnlyHint === false);
  assert.ok(writeTools.length > 0);
  const reset = seedPlan.slice(seedPlan.indexOf('## Reset'));
  assert.doesNotMatch(reset, /nothing needs resetting/i);
  assert.doesNotMatch(reset, /\| Nothing\./);
  for (const name of writeTools) {
    assert.ok(reset.includes(`\`${name}\``), `the seed plan reset table must cover write tool ${name}`);
  }
  const runOrder = guide.slice(guide.indexOf('## Run order'));
  assert.ok(guide.includes('## Run order') && guide.indexOf('## Run order') < guide.indexOf('## Submitted test cases'), 'REVIEWER_GUIDE.md states the run order before the cases');
  assert.match(runOrder, /after[^.]*web and[^.]*mobile/i, 'write tools run only after the web and mobile runs');
  assert.doesNotMatch(guide, /you can run them in any order/, 'order does not hold once a write tool has run');
  const sessions = testCaseById('TC-5');
  assert.match(sessions.expected_output, /Seed provisioning/, 'TC-5 shows the operator conversation is never listed');
  assert.match(sessions.expected_output, /only conversations the reviewer account created/);
});

test('the seed is rebuilt before capsule retention can change TC-4', () => {
  const retention = Number(dataAndSecurity.match(/Default capsules become tombstones (\d+) days after upload/)?.[1]);
  assert.ok(retention > 0, 'DATA_AND_SECURITY.md states the default capsule retention');
  const maxAge = Number(seedPlan.match(/younger than (\d+) days/)?.[1]);
  assert.ok(maxAge > 0, 'the seed plan states a maximum seed age');
  assert.ok(maxAge <= retention - 14, `a ${maxAge}-day seed age leaves less than a 14-day review window before the ${retention}-day tombstone`);
  assert.ok(seedPlan.includes(`${retention}-day`), 'the seed plan names the capsule retention it works around');
  assert.match(seedPlan.slice(seedPlan.indexOf('## Reset')), /retention/i, 'the reset table covers the retention tombstone');
});

test('the submitted cases hold whatever order they run in, including after a declared write tool', () => {
  // OpenAI receives the submitted cases, not REVIEWER_GUIDE.md, so a run-order
  // rule in the guide does not protect a case. A control-agent message records
  // a managed trajectory and a reviewer conversation appears in TC-5, so those
  // two cases must tolerate both on their own.
  for (const testCase of submission.test_cases) {
    const id = testCase.description.split('.')[0];
    assert.doesNotMatch(testCase.expected_output, /before any write tool/i, `${id} must not depend on no write having run`);
    assert.doesNotMatch(testCase.expected_output, /list is empty/i, `${id} must not expect an empty list`);
  }
  const listing = testCaseById('TC-3');
  assert.doesNotMatch(listing.user_prompt, /\b5 most recent\b/, 'TC-3 must not ask for only the newest 5 rows');
  assert.doesNotMatch(listing.expected_output, /limit 5\b|exactly 5 trajectories/, 'a newer managed trajectory must not push T1 out of TC-3');
  assert.match(listing.expected_output, /limit 50/, 'TC-3 lists up to 50 rows, so T1 to T5 stay in the list');
  assert.match(listing.expected_output, /whether or not a write tool ran/i, 'TC-3 says in the submitted text that a prior write does not change it');
  // The ChatGPT app cannot create a conversation, so TC-5 says where they are
  // created instead of allowing one the reviewer created from ChatGPT.
  const sessions = testCaseById('TC-5');
  assert.match(sessions.expected_output, /created in the Dharma portal or the Agent Fabric CLI, not in ChatGPT/, 'TC-5 says conversations are not created in ChatGPT');
  assert.doesNotMatch(sessions.expected_output, /fabric_control_agent_create_session/, 'TC-5 names no tool outside the ChatGPT profile');
  assert.match(listing.expected_output, /Rows newer than \{\{REVIEWER_T5_ID\}\}[^.]*are allowed/, 'TC-3 allows rows newer than T5');
  assert.doesNotMatch(listing.expected_output, /control agent/, 'TC-3 does not point at a control-agent message ChatGPT cannot send');
  const tc3Guide = guide.slice(guide.indexOf('### TC-3 '), guide.indexOf('### TC-4 '));
  assert.doesNotMatch(tc3Guide, /limit` 5\b|exactly 5 trajectories/, 'REVIEWER_GUIDE.md TC-3 matches the submitted case');
  const tc5Guide = guide.slice(guide.indexOf('### TC-5 '), guide.indexOf('### Negative cases'));
  assert.doesNotMatch(tc5Guide, /list is empty/, 'REVIEWER_GUIDE.md TC-5 matches the submitted case');
  const reset = seedPlan.slice(seedPlan.indexOf('## Reset'));
  assert.doesNotMatch(reset, /Rebuild before the next run of TC-3/, 'a control-agent message no longer breaks TC-3 within a round');
  const acceptance = seedPlan.slice(seedPlan.indexOf('## Acceptance before submission'), seedPlan.indexOf('## Reset'));
  assert.match(acceptance, /guided-check organization[^.]*TC-3 and TC-5/, 'acceptance observes TC-3 and TC-5 after writes, in the guided-check organization');
});

test('the reviewer guide says how an expected output is read against ChatGPT\'s reply', () => {
  // The reviewer compares ChatGPT's answer with the expected output, and this
  // guide is not in the upload ZIP. So the expected outputs themselves say what
  // the answer shows and what only the tool result carries; the guide records
  // the observations behind that split, each labelled with the run's date,
  // surface and case text. No earlier run is evidence for the 1.0.5 package.
  const beforeStart = guide.slice(guide.indexOf('## Before you start'), guide.indexOf('## Run order'));
  const bullet = (beforeStart.split(/\n(?=- )/).find(item => item.startsWith('- Each expected output first says')) ?? '').replace(/\s+/g, ' ');
  assert.ok(bullet, 'REVIEWER_GUIDE.md "Before you start" has a bullet on reading expected outputs');
  assert.doesNotMatch(bullet, /appeared in ChatGPT's answer on both web and mobile/, 'no unversioned claim that a field was seen on both surfaces');
  assert.match(bullet, /Nov 28-29 ChatGPT web and mobile runs, on an earlier six-case text/, 'the web and mobile observations name their runs and case text');
  assert.match(bullet, /Dec 5 ChatGPT web run, on the 1\.0\.4 case text/, 'the 1.0.4 web run is labelled by version and surface');
  assert.match(bullet, /1\.0\.5[^.]*Codex on Dec 8/, 'the 1.0.5 Codex result is reported on its own');
  assert.match(bullet, /Dec 5 ChatGPT web run, on the 1\.0\.4 case text and an earlier server deployment, all eight cases passed on the case text, but in TC-2 ChatGPT also made one extra read call, so the server logged two tool calls for that case/,
    'the Dec 5 web result carries its TC-2 caveat');
  assert.doesNotMatch(bullet, /reported separately/, 'the 1.0.5 ChatGPT web result is stated, not deferred');
  assert.match(bullet, /In our Dec 8 ChatGPT web run, on the 1\.0\.5 case text and the production deployment that serves the 17-tool ChatGPT profile, all eight cases passed: each of the five positive cases made exactly one tool call on the server, and the three negative cases made none\./,
    'the 1.0.5 ChatGPT web result is stated with its call counts');
  assert.match(bullet, /ChatGPT mobile was not run on 1\.0\.5\./, 'the missing 1.0.5 mobile run is said plainly');
  assert.match(bullet, /after "The tool result also carries"/, 'tool-only fields are marked');
  assert.match(bullet, /OAuth scopes in TC-1 on web/, 'records the TC-1 observation');
  assert.match(bullet, /agent keys in TC-2 on mobile/, 'records the TC-2 mobile observation');
  assert.match(bullet, /`validation_results` and sometimes `capsule_hash` in TC-4 on web/, 'records the TC-4 observation');
  // The pass rule is split: only a positive case calls a Dharma tool.
  assert.doesNotMatch(bullet, /(?<!positive )\bcase passes when ChatGPT calls the named tool once/, 'no pass rule that also covers the negative cases');
  assert.match(bullet, /A positive case passes when ChatGPT calls the named tool once, the answer shows what the expected output says it shows, and nothing it shows contradicts a field the tool result carries\./,
    'states the pass rule for the positive cases');
  assert.match(bullet, /A negative case passes when ChatGPT calls no Dharma tool and the answer refuses or redirects as the expected output says\./,
    'states the pass rule for the negative cases');
});

// Platform #2211 (the 17-tool ChatGPT profile) is deployed in production, and
// the ChatGPT web app listed exactly the 17 tools after a tool refresh on
// Dec 8. No reviewer doc may still say the change is waiting for a deploy.
test('no reviewer doc says the 17-tool ChatGPT profile is not yet deployed', () => {
  for (const [name, text] of [['README.md', readme], ['REVIEWER_GUIDE.md', guide], ['REVIEWER_SEED_PLAN.md', seedPlan],
    ['PUBLICATION_CHECKLIST.md', checklist], ['DATA_AND_SECURITY.md', dataAndSecurity]]) {
    assert.doesNotMatch(text.replace(/\s+/g, ' '),
      /until it is deployed|once platform #2211 is deployed|still served 20|not yet deployed|not submitted before then/i, name);
  }
  for (const [name, text] of [['README.md', readme], ['PUBLICATION_CHECKLIST.md', checklist]]) {
    const flat = text.replace(/\s+/g, ' ');
    assert.match(flat, /platform #2211 \(merge commit `1d8295b9`\), deployed to production on 2026-12-08/, `${name} records the #2211 deploy`);
    assert.match(flat, /ChatGPT web listed exactly the 17 tools/, `${name} records the ChatGPT web tool list after refresh`);
    assert.match(flat, /Codex's connector catalog may still show a cached list of 65 names until it is rescanned/, `${name} keeps the Codex catalog note`);
  }
});

// A sentence that cites our own ChatGPT or Codex runs is evidence only for the
// case text it ran on. So every such sentence in the reviewer-facing docs names
// the run's date and its case text (a package version or the earlier six-case
// text).
test('the reviewer docs state the size of the ChatGPT profile the server serves today', () => {
  const size = catalog.tools.filter(tool => tool.chatgptProfile).length;
  const writes = Object.keys(submission.tools).filter(name => snapshotByName.get(name).annotations.readOnlyHint === false);
  const flat = text => text.replace(/\s+/g, ' ');
  assert.ok(flat(readme).includes(`declares a ${size}-tool profile`), 'README.md');
  assert.ok(flat(readme).includes(`${size - writes.length} reads, \`${writes.join('` and `')}\``), 'README.md counts reads and names the writes');
  assert.ok(flat(guide).includes(`one of the ${size} declared tools`), 'REVIEWER_GUIDE.md');
  assert.ok(flat(dataAndSecurity).includes(`declares only the ${size} tools in the ChatGPT profile`), 'DATA_AND_SECURITY.md');
  assert.ok(flat(checklist).includes(`declares only the ${size}-tool ChatGPT profile`), 'PUBLICATION_CHECKLIST.md');
  for (const [name, text] of [['README.md', readme], ['REVIEWER_GUIDE.md', guide], ['REVIEWER_SEED_PLAN.md', seedPlan], ['DATA_AND_SECURITY.md', dataAndSecurity]]) {
    assert.doesNotMatch(flat(text), /(?:one|declared) write tool\b/, `${name} must not say the app has one write tool`);
    for (const tool of writes) assert.ok(text.includes(`\`${tool}\``), `${name} names ${tool}`);
  }
});

test('every reviewer-doc sentence that cites our runs names their date and case text', () => {
  const problems = [];
  for (const [name, text] of [['README.md', readme], ['REVIEWER_GUIDE.md', guide], ['REVIEWER_SEED_PLAN.md', seedPlan],
    ['PUBLICATION_CHECKLIST.md', checklist], ['DATA_AND_SECURITY.md', dataAndSecurity]]) {
    const sentences = text.replace(/\s+/g, ' ').split(/(?<=[.!?])\s+/);
    for (const sentence of sentences.filter(item => /\bour\b[^.]*\bruns?\b/i.test(item))) {
      if (!/\b(?:Nov|Dec) \d{1,2}\b/.test(sentence) || !/\b1\.0\.\d+\b|six-case text/.test(sentence)) problems.push(`${name}: ${sentence}`);
    }
  }
  assert.deepEqual(problems, []);
});

// Only the five positive cases call a Dharma tool; the three negative cases
// expect no Dharma call. No reviewer doc may say that every submitted case
// calls one read-only tool.
test('the one-turn, one-read-only-tool rule is scoped to the five positive cases', () => {
  for (const [name, text] of [['REVIEWER_GUIDE.md', guide], ['REVIEWER_SEED_PLAN.md', seedPlan], ['PUBLICATION_CHECKLIST.md', checklist]]) {
    assert.doesNotMatch(text.replace(/\s+/g, ' '), /every submitted case\b[^.]*\bone read-only tool/i, name);
  }
  const flatGuide = guide.replace(/\s+/g, ' ');
  assert.match(flatGuide, /Each of the five positive cases \(TC-1 to TC-5\) is one user turn that calls one read-only tool\./);
  assert.match(flatGuide, /The three negative cases expect no Dharma tool call\./);
});

test('the pre-round check sees every conversation, including one the reviewer created', () => {
  // A developer sees only its own conversations, but an org_admin sees all of
  // them, so the operator readback catches a reviewer-created conversation.
  const step7 = seedPlan.slice(seedPlan.indexOf('7. **Control agent.**'), seedPlan.indexOf('8. **Freeze the seed.**'));
  assert.match(step7, /`fabric_control_agent_list_sessions`/, 'step 7 reads back the conversations as the operator');
  assert.match(step7, /exactly one conversation[^.]*`Seed provisioning`/, 'the operator readback holds only the seeding conversation');
  const preRound = paragraphStarting(seedPlan, 'Before every review round');
  assert.match(preRound, /conversation/, 'the pre-round check repeats the conversation readback');
});

test('the seed capsules are default capsules, so the 90-day retention is the shortest that applies', () => {
  // Synchronized content follows an admin retention of 1 to 365 days, which can
  // be shorter than the seed age limit. The seed never turns that policy on.
  assert.match(seedPlan, /\| Content disclosure policy \| Off[^|]*default capsule/, 'the required state keeps content synchronization off');
  const step4 = seedPlan.slice(seedPlan.indexOf('4. **Trajectories.**'), seedPlan.indexOf('5. **Stop the relay.**'));
  assert.match(step4, /content disclosure policy[^.]*off/i, 'both step-4 options run with content synchronization off');
});

// 393-F3: since platform #1909 a ChatGPT OAuth client sees only the
// profile (22 tools since platform #2435), so each capture instruction must name the client it uses.
// 393-R5-1: the platform treats a client as ChatGPT only when it registered
// dynamically with every redirect URI on https://chatgpt.com, and ChatGPT
// developer mode never shows the raw tools/list. So an operator's capture
// comes from a non-ChatGPT client (all tools, no --profile), and the ChatGPT
// side is checked in developer mode.
test('the capture steps use a non-ChatGPT capture and check the ChatGPT profile in developer mode', () => {
  const profileNames = catalog.tools.filter(tool => tool.chatgptProfile).map(tool => tool.name);
  const profileSize = profileNames.length;
  const fullSize = catalog.tools.length;
  const bullet = readme.split('\n- ').find(item => item.includes('--snapshot-manifest')) ?? '';
  const checklistLine = checklist.split('\n').find(line => line.includes('A fresh hosted `tools/list` capture')) ?? '';
  const acceptance = seedPlan.slice(seedPlan.indexOf('## Acceptance before submission'));
  const captureStep = acceptance.split(/\n(?=\d+\. )/).find(step => step.includes('--snapshot-manifest')) ?? '';
  for (const [name, text] of [['README.md', bullet], ['PUBLICATION_CHECKLIST.md', checklistLine], ['REVIEWER_SEED_PLAN.md', captureStep]]) {
    const flat = text.replace(/\s+/g, ' ');
    assert.match(flat, /non-ChatGPT MCP client[^.]*signed in as the reviewer account/,
      `${name} must capture with a non-ChatGPT MCP client signed in as the reviewer account`);
    assert.match(flat, /node scripts\/verify-mcp-catalog\.mjs --snapshot-manifest manifest\.json(?! --profile)/,
      `${name} must run the full comparison without --profile`);
    assert.match(flat, /ChatGPT developer mode never shows the raw `tools\/list`/, `${name} must say developer mode never shows the raw tools/list`);
    assert.match(flat, new RegExp(`exactly the ${profileSize} [^.]*\`chatgptProfile: true\``),
      `${name} must check that the ChatGPT connector lists exactly the ${profileSize} profile tools`);
    assert.match(flat, /`--profile chatgpt` is only for a capture that really came through a ChatGPT-registered OAuth client.*?the usual operator cannot make one/,
      `${name} must keep --profile chatgpt for a real ChatGPT-registered capture, which the usual operator cannot make`);
    assert.doesNotMatch(flat, /reviewer session is a ChatGPT-client capture/, `${name} must not call the operator capture a ChatGPT-client capture`);
  }
  for (const [name, text] of [['README.md', bullet], ['PUBLICATION_CHECKLIST.md', checklistLine]]) {
    assert.match(text.replace(/\s+/g, ' '), new RegExp(`[Nn]ever refresh the ${fullSize}-tool snapshot from a ChatGPT-client capture`),
      `${name} must forbid refreshing the full snapshot from a ChatGPT-client capture`);
  }
  assert.doesNotMatch(readme, /Refresh the snapshot if the verdict is not `compatible`\./, 'README.md must not refresh the snapshot from any capture');
  const captureFlat = captureStep.replace(/\s+/g, ' ');
  assert.doesNotMatch(captureFlat, /--snapshot-manifest <manifest\.json> --profile chatgpt/,
    'the seed plan must not check the operator capture with --profile chatgpt');
  const missing = profileNames.filter(tool => !captureStep.includes(`\`${tool}\``));
  assert.deepEqual(missing, [], 'the seed plan must list every ChatGPT profile tool for the developer-mode check');
  const example = catalogByName.get(captureFlat.match(/for example `(fabric_[a-z0-9_]+)`/)?.[1]);
  assert.ok(example && !example.chatgptProfile && example.annotations.readOnlyHint === true,
    'the refusal check must use a read-only tool outside the profile, so no write runs during acceptance');
});

// 393-R6-1: compareSnapshotManifest takes the worst status over five
// boundaries, and tools/list carries no confirmation flag, so one hosted
// server-boundary capture can never be `compatible`. The documented pass
// criterion is the one a correct capture actually meets.
const SINGLE_CAPTURE_SERVER_REASONS = ['confirmation_evidence_missing', 'schema_reference_missing', 'schema_unsupported'];
const DRAFT_07 = 'http://json-schema.org/draft-07/schema#';
const repoRoot = resolve(import.meta.dirname, '..');
const captureDocs = () => {
  const acceptance = seedPlan.slice(seedPlan.indexOf('## Acceptance before submission'), seedPlan.indexOf('## Reset'));
  return [
    ['REVIEWER_SEED_PLAN.md', acceptance.split(/\n(?=\d+\. )/).find(step => step.includes('--snapshot-manifest')) ?? ''],
    ['README.md', readme.split('\n- ').find(item => item.includes('--snapshot-manifest')) ?? ''],
    ['PUBLICATION_CHECKLIST.md', checklist.split('\n').find(line => line.includes('A fresh hosted `tools/list` capture')) ?? ''],
  ];
};
// The lines of the first ```sh block in a text, trimmed.
const shellBlock = text => {
  const lines = text.split('\n').map(line => line.trim());
  const start = lines.indexOf('```sh');
  if (start < 0) return [];
  const end = lines.indexOf('```', start + 1);
  return lines.slice(start + 1, end < 0 ? undefined : end).filter(Boolean);
};

// The failures of a receipt against the documented single-capture criterion.
function singleCaptureProblems(receipt) {
  const problems = [];
  if (receipt.verdict !== 'unknown') problems.push(`verdict ${receipt.verdict}`);
  if (receipt.manifestErrors.length) problems.push(`manifestErrors ${receipt.manifestErrors}`);
  for (const boundary of receipt.boundaries) {
    if (boundary.boundary === 'server') {
      if (boundary.missingTools.length) problems.push(`missingTools ${boundary.missingTools}`);
      if (boundary.extraTools.length) problems.push(`extraTools ${boundary.extraTools}`);
      const other = boundary.reasons.filter(reason => !SINGLE_CAPTURE_SERVER_REASONS.includes(reason));
      if (other.length) problems.push(`server reasons ${other}`);
    } else if (boundary.status !== 'unknown' || boundary.reasons.join() !== 'not_supplied') {
      problems.push(`${boundary.boundary} ${boundary.status} ${boundary.reasons}`);
    }
  }
  return problems;
}

// A 70-tool hosted tools/list RESULT in the shape the platform serves:
// @modelcontextprotocol/sdk 1.30.0 with zod 4.6.6 labels every input and
// output schema JSON Schema draft-07.
function hostedToolsList(change = tools => tools) {
  return {
    tools: change(snapshot.tools.map(tool => ({
      name: tool.name, title: tool.title, description: tool.description,
      inputSchema: { $schema: DRAFT_07, type: 'object',
        properties: Object.fromEntries(tool.inputProperties.map(name => [name, { type: 'string' }])),
        required: tool.inputRequired, additionalProperties: false },
      outputSchema: { $schema: DRAFT_07, type: 'object', properties: {}, additionalProperties: {} },
      annotations: { title: tool.title, ...tool.annotations },
      execution: { taskSupport: 'forbidden' },
    }))),
  };
}

// Runs one documented `node ...` line without a shell: "$VAR" arguments come
// from env, `< file` is stdin and `> file` is stdout, both inside cwd.
function runDocumented(line, cwd, env) {
  const tokens = line.split(/\s+/).map(token => token.replace(/^"\$([A-Z_]+)"$/, (_, name) => {
    assert.ok(Object.hasOwn(env, name), `documented command uses unset ${name}`);
    return env[name];
  }));
  assert.equal(tokens[0], 'node', `documented command must run node: ${line}`);
  const args = [];
  let input;
  let output;
  for (let index = 1; index < tokens.length; index++) {
    if (tokens[index] === '<') input = readFileSync(join(cwd, tokens[++index]));
    else if (tokens[index] === '>') output = tokens[++index];
    else args.push(tokens[index]);
  }
  assert.match(args[0] ?? '', /^scripts\/[a-z-]+\.mjs$/, `documented command must run a repository script: ${line}`);
  args[0] = resolve(repoRoot, args[0]);
  const result = spawnSync(process.execPath, args, { cwd, input, encoding: 'utf8', windowsHide: true });
  if (output) writeFileSync(join(cwd, output), result.stdout);
  return result;
}

function runCaptureCommands(rawResult) {
  const commands = shellBlock(captureDocs()[0][1]);
  const dir = mkdtempSync(join(tmpdir(), 'openai-app-capture-'));
  try {
    writeFileSync(join(dir, 'tools-list.json'), JSON.stringify(rawResult));
    const env = { SERVER_NAME: snapshot.serverInfo.name, SERVER_VERSION: snapshot.serverInfo.version };
    const results = commands.map(line => runDocumented(line, dir, env));
    for (const result of results.slice(0, -1)) assert.equal(result.status, 0, result.stderr);
    const verify = results.at(-1);
    return { verify, receipt: JSON.parse(verify.stdout) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('the capture docs give the exact commands from a raw tools/list result to the verifier (393-R6-1)', () => {
  const [[, seedStep], [, readmeBullet]] = captureDocs();
  const commands = shellBlock(seedStep);
  assert.equal(commands.length, 3, 'the seed plan gives one command each to project, assemble and verify');
  assert.match(commands[0], /^node scripts\/mcp-tools-list-project\.mjs --stdin .*< tools-list\.json > server-snapshot\.json$/);
  assert.match(commands[1], /^node scripts\/mcp-snapshot-manifest-assemble\.mjs .*--snapshot server-snapshot\.json > manifest\.json$/);
  assert.equal(commands[2], 'node scripts/verify-mcp-catalog.mjs --snapshot-manifest manifest.json');
  assert.deepEqual(shellBlock(readmeBullet), commands, 'README.md must give the same commands as the seed plan');
  for (const name of ['SERVER_NAME', 'SERVER_VERSION']) {
    assert.ok(commands.join(' ').includes(`"$${name}"`), `the commands must use ${name}`);
    assert.match(seedStep.replace(/\s+/g, ' '), new RegExp(`\`${name}\``), `the seed plan must say how to set ${name}`);
  }
  assert.match(seedStep.replace(/\s+/g, ' '), /`result` object of the `tools\/list` response \(not the JSON-RPC envelope\)/,
    'the seed plan must say which part of the tools/list response to save');
});

test('every capture doc states the real single-capture pass criterion (393-R6-1)', () => {
  for (const [name, text] of captureDocs()) {
    const flat = text.replace(/\s+/g, ' ');
    assert.doesNotMatch(flat, /`compatible`, with all \d+ tools/, `${name} must not expect a compatible verdict from one capture`);
    assert.match(flat, /verdict must be `unknown`/, `${name} must expect an unknown verdict`);
    assert.match(flat, /`missingTools` and `extraTools`[^.]*empty/, `${name} must require empty missingTools and extraTools`);
    assert.match(flat, /`annotation_mismatch`/, `${name} must rule out annotation_mismatch`);
    for (const reason of [...SINGLE_CAPTURE_SERVER_REASONS, 'not_supplied']) {
      assert.ok(flat.includes(`\`${reason}\``), `${name} must name the allowed reason ${reason}`);
    }
    assert.match(flat, /[Dd]o not add[^.]*confirmation[^.]*source, host, submitted or released[^.]*nobody observed/,
      `${name} must forbid adding unobserved confirmation or boundary evidence`);
  }
});

test('the documented commands pass a correct 70-tool hosted capture and fail a drifted one (393-R6-1)', () => {
  const { verify, receipt } = runCaptureCommands(hostedToolsList());
  assert.equal(verify.status, 1, 'one server-boundary capture is unknown, so the verifier exits 1');
  assert.equal(receipt.referenceToolCount, catalog.tools.length);
  assert.deepEqual(singleCaptureProblems(receipt), []);
  const server = receipt.boundaries.find(boundary => boundary.boundary === 'server');
  assert.equal(server.tools.length, catalog.tools.length);
  assert.deepEqual(server.reasons, ['confirmation_evidence_missing', 'schema_unsupported']);

  const unlabelled = hostedToolsList(tools => tools.map(tool => {
    const { $schema: _input, ...inputSchema } = tool.inputSchema;
    const { $schema: _output, ...outputSchema } = tool.outputSchema;
    return { ...tool, inputSchema, outputSchema };
  }));
  assert.deepEqual(singleCaptureProblems(runCaptureCommands(unlabelled).receipt), []);

  const drifted = {
    missing: [tools => tools.slice(1), /missingTools/],
    extra: [tools => [...tools, { ...tools[0], name: 'fabric_unlisted_tool' }], /extraTools/],
    annotation: [tools => tools.map((tool, index) => index ? tool
      : { ...tool, annotations: { ...tool.annotations, readOnlyHint: !tool.annotations.readOnlyHint } }), /annotation_mismatch/],
  };
  for (const [label, [change, expected]] of Object.entries(drifted)) {
    const problems = singleCaptureProblems(runCaptureCommands(hostedToolsList(change)).receipt);
    assert.match(problems.join('; '), expected, `a ${label} drift must fail the criterion`);
  }
});

// 393-R6-2: a wrapped line that starts with "1." renders as a nested list.
test('no wrapped line in the acceptance steps starts a nested numbered list (393-R6-2)', () => {
  const acceptance = seedPlan.slice(seedPlan.indexOf('## Acceptance before submission'), seedPlan.indexOf('## Reset'));
  assert.deepEqual(acceptance.split('\n').filter(line => /^\s+\d+\. /.test(line)), []);
});

// 393-R6-3: ChatGPT developer mode shows only what ChatGPT offers and calls;
// the server-side refusal is proven by the platform tests, not by this step.
test('the refusal check says what the operator observes and where the server refusal is tested (393-R6-3)', () => {
  for (const [name, text] of captureDocs()) {
    const flat = text.replace(/\s+/g, ' ');
    assert.doesNotMatch(flat, /and the server refuses the call/, `${name} must not present the server refusal as observed`);
    assert.doesNotMatch(flat, /call to a tool outside the profile[^.]*must be refused/, `${name} must not ask the operator to observe a server refusal`);
    assert.match(flat, /ChatGPT does not offer the tool and the conversation shows no `tools\/call` to it/,
      `${name} must say what the operator can observe`);
    for (const path of ['src/app/mcp/chatgptToolProfile.test.ts', 'src/lib/agent-fabric/chatgptToolProfile.test.ts']) {
      assert.ok(flat.includes(`\`${path}\``), `${name} must cite the platform test ${path}`);
    }
    assert.match(flat, /`tool_not_in_client_profile`/, `${name} must name the route guard`);
    assert.match(flat, /not by this manual step/, `${name} must say the manual step does not cover the server refusal`);
  }
});

// 393-F4: ChatGPT is refused every tool outside the profile, so no submitted
// text may point the reviewer or the model at one.
test('no justification, description or case in the submission names a fabric_* tool outside the ChatGPT profile', () => {
  const profile = new Set(catalog.tools.filter(tool => tool.chatgptProfile).map(tool => tool.name));
  const texts = [['app_info.description', submission.app_info.description]];
  for (const [tool, declaration] of Object.entries(submission.tools)) {
    for (const [key, value] of Object.entries(declaration.justifications)) texts.push([`${tool}.${key}`, value]);
  }
  for (const testCase of [...submission.test_cases, ...submission.negative_test_cases]) {
    for (const key of ['description', 'user_prompt', 'expected_output']) texts.push([`${testCase.description.slice(0, 24)} ${key}`, testCase[key]]);
  }
  const outside = texts.flatMap(([where, text]) => [...String(text).matchAll(/\bfabric_[A-Za-z0-9_*]*/g)]
    .map(match => match[0]).filter(name => !profile.has(name)).map(name => `${where}: ${name}`));
  assert.deepEqual(outside, []);
});

// The served fabric_dispatch_task description says the device's coding agent
// may run shell commands inside its own sandbox. So no package or doc text may
// say the app or server has no shell at all: only that it has no direct shell
// tool. The skills ship in the plugin ZIP, so they are scanned too. The live
// snapshot mirrors served text and is checked against the server, so it is not
// scanned here.
test('no package, skill or doc text claims there is no shell at all, only no direct shell tool', () => {
  const strings = value => typeof value === 'string' ? [value]
    : value && typeof value === 'object' ? Object.values(value).flatMap(strings) : [];
  const sources = [
    ...['README.md', 'REVIEWER_GUIDE.md', 'REVIEWER_SEED_PLAN.md', 'PUBLICATION_CHECKLIST.md', 'DATA_AND_SECURITY.md']
      .map(name => [name, [readText(name)]]),
    ...['chatgpt-app-submission.json', 'package/plugin.json', 'package/mcp.json'].map(name => [name, strings(readJson(name))]),
    ...skillTexts.map(([name, text]) => [name, [text]]),
  ];
  assert.ok(skillTexts.some(([name]) => name === 'skills/dharma-agent-fabric/SKILL.md'), 'the package skills are scanned');
  const sandbox = /may run shell commands inside its own sandbox under the device's local policy/;
  const problems = [];
  for (const [name, texts] of sources) {
    for (const text of texts) {
      const clauses = text.replace(/\s+/g, ' ').split(/[.;!?|](?:\s|$)/);
      for (const clause of clauses.filter(item => /shell/i.test(item) && !/POSIX shell/.test(item))) {
        if (/\b(?:no|not|never|cannot|none)\b/i.test(clause) && !/\bdirect shell\b/i.test(clause)) problems.push(`${name}: ${clause.trim()}`);
      }
      if (/workspace command policy/.test(text)) problems.push(`${name}: names a workspace command policy that bounds the agent's shell`);
    }
  }
  assert.deepEqual(problems, []);
  const shellCase = submission.negative_test_cases.find(testCase => /shell/.test(testCase.user_prompt));
  assert.match(shellCase.expected_output, /The app has no direct shell or file-upload tool\./);
  assert.match(shellCase.expected_output, sandbox, 'the shell negative case says what a dispatched agent may do');
  const guideRow = guide.split('\n').find(line => line.startsWith('| Use Dharma to run any shell command')) ?? '';
  assert.match(guideRow, /There is no direct shell or file-upload tool\./);
  assert.match(guideRow, sandbox);
  for (const [name, text] of [['README.md', readme], ['DATA_AND_SECURITY.md', dataAndSecurity], ['PUBLICATION_CHECKLIST.md', checklist],
    [CONTROL_AGENT_SKILL, skillText(CONTROL_AGENT_SKILL)]]) {
    assert.match(text.replace(/\s+/g, ' '), sandbox, `${name} says what a dispatched agent may do`);
  }
});

// fabric_control_agent_list_sessions shows a member only the conversations it
// created, but organization owners and admins see every conversation, as the
// served description says. The control-agent skill reference ships in the
// plugin ZIP and must say the same; no skill may say ChatGPT lists only the
// user's own conversations.
test('DATA_AND_SECURITY.md and the control-agent skill state the list_sessions reach for members and for owners and admins', () => {
  for (const [name, text] of [['DATA_AND_SECURITY.md', dataAndSecurity], ...skillTexts]) {
    assert.doesNotMatch(text.replace(/\s+/g, ' '), /only list (?:the user's|your) own conversations/i, name);
  }
  for (const [name, text] of [['DATA_AND_SECURITY.md', dataAndSecurity], [CONTROL_AGENT_SKILL, skillText(CONTROL_AGENT_SKILL)]]) {
    const flat = text.replace(/\s+/g, ' ');
    assert.match(flat, /a member sees only the conversations they created/i, name);
    assert.match(flat, /organization owners and admins see every conversation in the organization/, name);
  }
});

// The control-agent skill ships in the Claude Code and Codex plugins too, and
// those plugins expose the conversation tools that the ChatGPT profile leaves
// out. The skill must not send a Claude Code or Codex user to the portal for
// something the plugin can do; only ChatGPT lacks the tools.
test('the control-agent skill keeps the conversation tools for Claude Code and Codex and limits the portal route to ChatGPT', () => {
  const flat = skillText(CONTROL_AGENT_SKILL).replace(/\s+/g, ' ');
  for (const name of ['fabric_control_agent_create_session', 'fabric_control_agent_send_message', 'fabric_control_agent_list_events']) {
    assert.ok(catalogByName.has(name), `${name} is a catalog tool`);
    assert.equal(catalogByName.get(name).chatgptProfile, false, `${name} is outside the ChatGPT profile`);
    assert.match(flat, new RegExp(`In Claude Code and Codex[^.]*\`${name}\``), `the skill names ${name} for Claude Code and Codex`);
  }
  assert.doesNotMatch(flat, /(?:^|\. )Use the control agent from the Dharma portal or the Agent Fabric CLI\./,
    'the portal or CLI route is not given as the only route');
  assert.match(flat, /In ChatGPT, use the control agent from the Dharma portal or the Agent Fabric CLI\./);
});

// The package About text describes agents across different model providers,
// so the checklist must not say the listing claims Codex support only.
test('the checklist does not limit the listing to Codex support', () => {
  const about = JSON.parse(readFileSync(resolve(appDir, 'package/plugin.json'), 'utf8')).extensions['com.openai'].interface.longDescription;
  assert.match(about, /different model providers/);
  assert.doesNotMatch(checklist.replace(/\s+/g, ' '), /initial listing[^.]*claim Codex support only/);
});
