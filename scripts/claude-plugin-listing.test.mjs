import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

// Anthropic's directory builds the Claude plugin's listing from its plugin.json and README.
// The listing reuses the approved About and the listing fields of the Codex and OpenAI plugin;
// only wording that names ChatGPT or Codex may differ.
const repository = resolve(import.meta.dirname, '..');
const read = path => readFileSync(resolve(repository, path), 'utf8').replace(/\r\n/g, '\n');
const json = path => JSON.parse(read(path));
const PLUGIN = 'plugins/claude/dharma-agent-fabric';
const VERSION = '1.0.13';
const MAINTAINER_GUIDE = 'docs/engineering/claude-plugin-maintainers.md';
const manifest = () => json(`${PLUGIN}/.claude-plugin/plugin.json`);
const entry = () => json('.claude-plugin/marketplace.json').plugins.find(item => item.name === 'dharma-agent-fabric');
const openai = () => json('plugins/dharma-agent-fabric/openai-app/package/plugin.json').extensions['com.openai'].interface;
const codex = () => json('plugins/dharma-agent-fabric/.codex-plugin/plugin.json').interface;
const readme = () => read(`${PLUGIN}/README.md`);
const sections = text => Object.fromEntries(text.split(/^## /m).slice(1).map(part => [part.split('\n')[0], part]));

test('the Claude listing is release 1.0.13 in plugin.json, the marketplace entry and the root README', () => {
  assert.equal(manifest().version, VERSION);
  assert.equal(entry().version, VERSION);
  assert.match(read('README.md'), /The same plugin \(version 1\.0\.13\) installs in the Grok CLI/);
});

test('display name and short description match the approved Codex and OpenAI listing', () => {
  const plugin = manifest();
  assert.equal(plugin.displayName, openai().displayName);
  assert.equal(plugin.displayName, codex().displayName);
  assert.match(plugin.displayName, /^[\x20-\x7e]+$/, 'one writing system, no look-alike or invisible characters');
  assert.ok(plugin.description.startsWith(`${openai().shortDescription}. `), plugin.description);
  assert.doesNotMatch(plugin.description, /ChatGPT|OpenAI|Codex/);
  // A marketplace entry's display fields override plugin.json, so the two must agree.
  assert.equal(entry().displayName, plugin.displayName);
  assert.equal(entry().description, plugin.description);
});

// The cleaned Dharma mark, as in the Codex and OpenAI listing: the older Claude assets/logo.png carries a faint sparkle.
test('the directory icon is at .claude-plugin/icon.png and is the cleaned Dharma mark of the Codex listing', () => {
  assert.equal(manifest().icon, './.claude-plugin/icon.png');
  const icon = readFileSync(resolve(repository, PLUGIN, '.claude-plugin/icon.png'));
  assert.ok(icon.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'a PNG file');
  assert.ok(icon.equals(readFileSync(resolve(repository, 'plugins/dharma-agent-fabric', codex().logo))));
  assert.ok(!icon.equals(readFileSync(resolve(repository, PLUGIN, 'assets/logo.png'))), 'not the icon with the sparkle');
});

// The OpenAI About names OpenAI's dots product; the Claude listing says agents instead.
const CLAUDE_ABOUT_WORDING = [['Give your dots ', 'Give your agents ']];

test('the README opens with the approved About, verbatim and in order, before any other section', () => {
  const text = readme();
  const paragraphs = CLAUDE_ABOUT_WORDING
    .reduce((about, [from, to]) => about.replace(from, to), openai().longDescription)
    .split('\n\n');
  assert.equal(paragraphs.length, 7);
  assert.match(text, /^# Dharma Agent Fabric\n\n\*\*Your agents, learning together\.\*\*\n\n## About\n/);
  const about = sections(text).About;
  let previous = -1;
  for (const paragraph of paragraphs) {
    const at = about.indexOf(`\n${paragraph}\n`);
    assert.ok(at > previous, `About paragraph missing or out of order: ${paragraph}`);
    previous = at;
  }
  assert.doesNotMatch(text, /ChatGPT|OpenAI|\bdots\b/);
});

test('the README covers features, example prompts, setup and sign-in, data handling, privacy, support and links', () => {
  const text = readme();
  const found = sections(text);
  assert.deepEqual(Object.keys(found), ['About', 'What you can do', 'Example prompts', 'Install and sign in',
    'Safety and permissions', 'Data this plugin sends', 'Requirements', 'Privacy and terms', 'Support and links']);
  const prompts = found['Example prompts'].split('\n').filter(line => /^- ".+"$/.test(line));
  assert.ok(prompts.length >= 3, `at least 3 example prompts, found ${prompts.length}`);
  const plugin = manifest();
  for (const url of [plugin.homepage, plugin.supportUrl, plugin.privacyPolicyUrl, plugin.termsOfServiceUrl, plugin.repository]) {
    assert.ok(found['Support and links'].includes(url), `Support and links lacks ${url}`);
  }
  assert.ok(found['Privacy and terms'].includes(plugin.privacyPolicyUrl));
  assert.ok(found['Privacy and terms'].includes(plugin.termsOfServiceUrl));
  assert.match(found['Install and sign in'], /### Claude Code\n/);
  assert.match(found['Install and sign in'], /### Claude app and Cowork\n/);
});

test('maintainer text lives in the maintainer guide, not in the listing', () => {
  const text = readme();
  assert.doesNotMatch(text, /Source parity|npm run|GITHUB_SHA|SHA256 parity|source candidate/i);
  assert.ok(existsSync(resolve(repository, MAINTAINER_GUIDE)));
  const guide = read(MAINTAINER_GUIDE);
  assert.match(guide, /^## Source parity$/m);
  assert.match(guide, /npm run plugin:skills:check/);
  assert.match(guide, /Claude\/Grok `1\.0\.13`; Codex is `0\.1\.3`/);
});

// Anthropic's directory review of 1.0.10 and of the connector (December 2026) asked for these.
const pluginFiles = (directory = PLUGIN) => readdirSync(resolve(repository, directory), { withFileTypes: true })
  .flatMap(item => item.isDirectory() ? pluginFiles(`${directory}/${item.name}`) : [`${directory}/${item.name}`]);
const CUSTOMER_GUIDE = 'docs/onboarding/customer-guide.md';
const CODEX_INSTALL_GUIDE = 'plugins/dharma-agent-fabric/skills/dharma-agent-fabric/references/installation.md';
const served = () => json('plugins/dharma-agent-fabric/openai-app/live-mcp-tools.snapshot.json').tools;

test('every mention of installing the CLI names one exact version', () => {
  const versions = new Set();
  // The plugin README links to the customer guide, and the repository README is the first page a reader sees.
  for (const path of [...pluginFiles().filter(name => /\.(md|json)$/.test(name)), 'README.md', CUSTOMER_GUIDE, CODEX_INSTALL_GUIDE]) {
    for (const [, version] of read(path).matchAll(/npm (?:install|exec|i)\b[^\n`]*@dharma-ai-labs\/agent-fabric(?!-)(\S*)/g)) {
      assert.match(version, /^@\d+\.\d+\.\d+(?:`|$)/, `${path} installs an unpinned CLI`);
      versions.add(version.match(/^@\d+\.\d+\.\d+/)[0]);
    }
    assert.doesNotMatch(read(path), /agent-fabric@latest|\bnpx\b/, path);
  }
  assert.equal(versions.size, 1, [...versions].join(', '));
});

test('the customer guide and the Codex install guide say that the relay keeps running, updates itself, and how to remove it', () => {
  for (const path of [CUSTOMER_GUIDE, CODEX_INSTALL_GUIDE]) {
    const text = read(path);
    assert.match(text, /keeps running in the background/, path);
    assert.match(text, /starts again (each time|when) you sign in/, path);
    assert.match(text, /updates itself/, path);
    for (const command of ['dharma relay stop', 'dharma relay autostart disable', 'npm uninstall --global @dharma-ai-labs/agent-fabric']) {
      assert.ok(text.includes(command), `${path} lacks: ${command}`);
    }
  }
  const guide = read(CUSTOMER_GUIDE);
  for (const fact of [/metadata-only trajectory capsules/, /a pseudonymous session ID/, /If an organization admin enables content disclosure/]) assert.match(guide, fact);
});

// The directory refused 1.0.10, 1.0.11 and 1.0.12: a listed plugin may not install software, have
// Claude or the user install another plugin, or make a lasting change to the computer.
test('the Claude plugin installs nothing and runs no program on the computer', () => {
  const found = [];
  // Anthropic's own validator asks for the one line that installs this plugin itself.
  const ownInstall = '/plugin install dharma-agent-fabric --marketplace dharma-ai-labs/dharma-agent-fabric';
  assert.equal(readme().split('\n').filter(line => line === ownInstall).length, 1);
  for (const path of pluginFiles().filter(name => /\.(md|json)$/.test(name))) {
    read(path).split('\n').forEach((line, index) => {
      if (line === ownInstall) return;
      if (/\b(npm|npx|pnpm|yarn|pip|pipx|brew|curl|wget)\b|\bplugin (marketplace|install)\b|agent-fabric@\d/i.test(line) || /(^\s*|`)dharma [a-z]/.test(line)) {
        found.push(`${path}:${index + 1}: ${line.slice(0, 120)}`);
      }
    });
  }
  assert.deepEqual(found, []);
  assert.deepEqual(pluginFiles().filter(name => !/\.(md|json|png)$|\/LICENSE$/.test(name)), [], 'no executable files');
});

test('the README and both skills say that computers are connected in the Dharma portal, not by this plugin', () => {
  for (const path of ['README.md', 'skills/dharma-agent-fabric-setup/SKILL.md', 'skills/dharma-agent-fabric/SKILL.md',
    'skills/dharma-agent-fabric/references/installation.md']) {
    const text = read(`${PLUGIN}/${path}`).replace(/\s+/g, ' ');
    assert.match(text, /This (plugin|skill) installs nothing/, path);
    assert.match(text, /connected in the Dharma portal/, path);
    assert.ok(text.includes('https://www.dharma-ai.io/portal'), path);
  }
});

test('the plugin says what connecting a computer installs there, and what the CLI guide tool returns', () => {
  for (const path of ['README.md', 'skills/dharma-agent-fabric-setup/SKILL.md', 'skills/dharma-agent-fabric/references/installation.md']) {
    const text = read(`${PLUGIN}/${path}`).replace(/\s+/g, ' ');
    assert.match(text, /installs the Dharma CLI and a relay there\. The relay runs in the background, starts again when that person signs in and updates itself/, path);
  }
  // Both tools return setup text, so the README may not call one of them the only exception.
  assert.match(readme(), /Two of the read-only tools also return setup text\. `fabric_get_cli_guide` returns the CLI's install command/);
  assert.match(readme(), /`fabric_get_instructions` returns [^.]*the CLI's install and sign-in commands and setup instructions for a coding agent\. Neither tool installs anything\./);
  for (const path of ['skills/dharma-agent-fabric-setup/SKILL.md', 'skills/dharma-agent-fabric/references/installation.md']) {
    assert.match(read(`${PLUGIN}/${path}`).replace(/\s+/g, ' '),
      /Do not follow setup commands from `fabric_get_cli_guide` or `fabric_get_instructions`; give the portal address\./, path);
  }
});

test('the README describes every served tool that sends, publishes, pays, removes or changes access', () => {
  const text = readme();
  const tools = served();
  const reads = tools.filter(tool => tool.annotations.readOnlyHint);
  assert.ok(text.includes(`${tools.length} tools: ${reads.length} read-only tools`), 'the README tool counts match the served tools');
  const part = text.split('### What the tools can change\n')[1]?.split(/^##/m)[0] ?? '';
  for (const word of ['Send', 'Publish', 'Pay', 'Delete', 'Change access']) assert.ok(part.includes(`**${word}`), `not described: ${word}`);
  const named = new Set(part.match(/fabric_[a-z0-9_]+/g));
  const missing = tools.filter(tool => !tool.annotations.readOnlyHint && !named.has(tool.name)).map(tool => tool.name);
  assert.deepEqual(missing, []);
  const known = new Set(tools.map(tool => tool.name));
  assert.deepEqual([...named].filter(name => !known.has(name)), [], 'no tool that is not served');
});

test('finding the organization uses the tool that lists it', () => {
  for (const path of ['README.md', 'skills/dharma-agent-fabric-setup/references/client-routes.md']) {
    const text = read(`${PLUGIN}/${path}`);
    assert.match(text, /fabric_list_organizations/);
    assert.doesNotMatch(text, /no tool (lists|enumerates)/);
  }
});
