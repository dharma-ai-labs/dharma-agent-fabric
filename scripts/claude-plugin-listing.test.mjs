import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';

// Anthropic's directory builds the Claude plugin's listing from its plugin.json and README.
// The listing reuses the approved About and the listing fields of the Codex and OpenAI plugin;
// only wording that names ChatGPT or Codex may differ.
const repository = resolve(import.meta.dirname, '..');
const read = path => readFileSync(resolve(repository, path), 'utf8').replace(/\r\n/g, '\n');
const json = path => JSON.parse(read(path));
const PLUGIN = 'plugins/claude/dharma-agent-fabric';
const VERSION = '1.0.11';
const MAINTAINER_GUIDE = 'docs/engineering/claude-plugin-maintainers.md';
const manifest = () => json(`${PLUGIN}/.claude-plugin/plugin.json`);
const entry = () => json('.claude-plugin/marketplace.json').plugins.find(item => item.name === 'dharma-agent-fabric');
const openai = () => json('plugins/dharma-agent-fabric/openai-app/package/plugin.json').extensions['com.openai'].interface;
const codex = () => json('plugins/dharma-agent-fabric/.codex-plugin/plugin.json').interface;
const readme = () => read(`${PLUGIN}/README.md`);
const sections = text => Object.fromEntries(text.split(/^## /m).slice(1).map(part => [part.split('\n')[0], part]));

test('the Claude listing is release 1.0.11 in plugin.json, the marketplace entry and the root README', () => {
  assert.equal(manifest().version, VERSION);
  assert.equal(entry().version, VERSION);
  assert.match(read('README.md'), /The same plugin \(version 1\.0\.11\) installs in the Grok CLI/);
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
  assert.match(guide, /Claude\/Grok `1\.0\.10`; Codex remains `0\.1\.1`/);
});
