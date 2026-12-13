import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

// The runner and the relay refuse every task that names registered commands
// unless the command sandbox is usable and the task's network is deny. Text
// that tells a reader or a dispatching agent to fill in commands, or that says
// remote tasks run registered commands, must say so too, and must not say the
// path is inactive once the sandbox exists.

const REFUSAL_CODE = 'registered_commands_refused';

function repositoryRoot() {
  let directory = dirname(fileURLToPath(import.meta.url));
  // This release line has no Claude plugin listing, so the task-runner package marks the root.
  while (!existsSync(join(directory, 'packages', 'task-runner', 'package.json'))) {
    const parent = dirname(directory);
    if (parent === directory) throw new Error('repository root not found');
    directory = parent;
  }
  return directory;
}
const root = repositoryRoot();
const read = (path: string) => readFileSync(join(root, path), 'utf8').replace(/\r\n/g, '\n');

function section(source: string, heading: string) {
  const start = source.indexOf(`\n${heading}\n`);
  assert.notEqual(start, -1, `missing section ${heading}`);
  const rest = source.slice(start + heading.length + 2);
  const end = rest.search(/\n## /);
  return end === -1 ? rest : rest.slice(0, end);
}

const SKILL_COPIES = [
  'plugins/dharma-agent-fabric/skills/dharma-agent-fabric/references/task-orchestration.md',
];

test('the plugin skill tells dispatching agents to leave command fields empty while the relay refuses them', () => {
  for (const path of SKILL_COPIES) {
    const create = section(read(path), '## Create a task');
    assert.ok(create.includes(REFUSAL_CODE), `${path} must name ${REFUSAL_CODE}`);
    assert.doesNotMatch(create, /^- approved command names;$/m, `${path} still requires approved command names`);
    assert.doesNotMatch(create, /^- acceptance commands;$/m, `${path} still requires acceptance commands`);
  }
});

test('docs/06 ties default command authority and the command policy to the command sandbox', () => {
  const doc = read('docs/06-task-execution-and-a2a.md');
  assert.doesNotMatch(doc, /not active in this release|Until command isolation exists|isolation work will re-enable/,
    'docs/06 still says the command path is inactive although commands run inside the sandbox');
  assert.doesNotMatch(section(doc, '## Default authority'), /^- run approved repository commands;$/m,
    'Default authority still lists running approved repository commands as active');
  assert.ok(section(doc, '## Command policy').includes(REFUSAL_CODE),
    `the Command policy section must say tasks naming commands are refused with ${REFUSAL_CODE}`);
});

test('the root README security boundary does not say remote tasks run registered commands', () => {
  const boundary = section(read('README.md'), '## Security boundary');
  assert.doesNotMatch(boundary, /remote tasks use isolated worktrees and registered commands;/);
  assert.ok(boundary.includes(REFUSAL_CODE), `the security boundary must name ${REFUSAL_CODE}`);
});

// allowedCommandArgv: [] removes only Claude's Bash tools. Codex keeps its own
// shell under its own sandbox setting, so no text may say that the provider as
// such gets no command tools or cannot run commands during its turn.
test('the docs do not claim that every provider loses command tools for command tasks', () => {
  for (const path of ['docs/06-task-execution-and-a2a.md', 'docs/10-security-privacy-and-threat-model.md', 'packages/task-runner/README.md']) {
    const text = read(path).replace(/\s+/g, ' ');
    assert.doesNotMatch(text, /[Tt]he provider gets no command tools/, `${path} says every provider gets no command tools`);
    assert.doesNotMatch(text, /cannot run unsandboxed during the provider's turn/, `${path} says no command can run during the provider's turn`);
    assert.match(text, /Codex keeps its own shell/, `${path} must say that Codex keeps its own shell`);
  }
});
