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
const VERSION = '1.0.12';
const MAINTAINER_GUIDE = 'docs/engineering/claude-plugin-maintainers.md';
const manifest = () => json(`${PLUGIN}/.claude-plugin/plugin.json`);
const entry = () => json('.claude-plugin/marketplace.json').plugins.find(item => item.name === 'dharma-agent-fabric');
const openai = () => json('plugins/dharma-agent-fabric/openai-app/package/plugin.json').extensions['com.openai'].interface;
const codex = () => json('plugins/dharma-agent-fabric/.codex-plugin/plugin.json').interface;
const readme = () => read(`${PLUGIN}/README.md`);
const sections = text => Object.fromEntries(text.split(/^## /m).slice(1).map(part => [part.split('\n')[0], part]));

test('the Claude listing is release 1.0.12 in plugin.json, the marketplace entry and the root README', () => {
  assert.equal(manifest().version, VERSION);
  assert.equal(entry().version, VERSION);
  assert.match(read('README.md'), /The same plugin \(version 1\.0\.12\) installs in the Grok CLI/);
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
  assert.match(guide, /Claude\/Grok `1\.0\.12`; Codex is `0\.1\.3`/);
});

// Anthropic's directory review of 1.0.10 and of the connector (December 2026) asked for these.
const pluginFiles = (directory = PLUGIN) => readdirSync(resolve(repository, directory), { withFileTypes: true })
  .flatMap(item => item.isDirectory() ? pluginFiles(`${directory}/${item.name}`) : [`${directory}/${item.name}`]);
const served = () => json('plugins/dharma-agent-fabric/openai-app/live-mcp-tools.snapshot.json').tools;

test('every mention of installing the CLI names one exact version', () => {
  const versions = new Set();
  // The plugin README links to the customer guide, and the repository README is the first page a reader sees.
  for (const path of [...pluginFiles().filter(name => /\.(md|json)$/.test(name)), 'README.md', 'docs/onboarding/customer-guide.md']) {
    for (const [, version] of read(path).matchAll(/npm (?:install|exec|i)\b[^\n`]*@dharma-ai-labs\/agent-fabric(?!-)(\S*)/g)) {
      assert.match(version, /^@\d+\.\d+\.\d+(?:`|$)/, `${path} installs an unpinned CLI`);
      versions.add(version.match(/^@\d+\.\d+\.\d+/)[0]);
    }
    assert.doesNotMatch(read(path), /agent-fabric@latest|\bnpx\b/, path);
  }
  assert.equal(versions.size, 1, [...versions].join(', '));
});

test('the README and the install guide say that the relay keeps running, updates itself, and how to remove it', () => {
  for (const text of [sections(readme())['Data this plugin sends'],
    read(`${PLUGIN}/skills/dharma-agent-fabric/references/installation.md`)]) {
    assert.match(text, /keeps running in the background/);
    assert.match(text, /starts again (each time|when) you sign in/);
    assert.match(text, /updates itself/);
    for (const command of ['dharma relay stop', 'dharma relay autostart disable', 'npm uninstall --global @dharma-ai-labs/agent-fabric']) {
      assert.ok(text.includes(command), `missing: ${command}`);
    }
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
