import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { parse } from 'yaml';
import { checkPullRequestMetadata } from './check-pr-metadata.mjs';
import { privateTerms, prohibitedPublicText } from './public-content-patterns.mjs';

// Pull request metadata is public and cannot be scrubbed after a push, so it is
// held to the same boundary as tracked files.
const repository = resolve(import.meta.dirname, '..');
const read = path => readFileSync(resolve(repository, path), 'utf8');
const script = resolve(repository, 'scripts/check-pr-metadata.mjs');

// Built at runtime so no tracker identifier is ever written into this public repository.
const trackerId = ['DI', 'A-', '4', '2'].join('');
const trackerKey = ['DI', 'A'].join('');
const organizationId = ['org', '_', 'Q7'.repeat(10)].join('');
// A made-up term stands in for the private denylist, which lives only in a CI secret.
const privateTerm = 'quillfeather';

const clean = {
  branch: 'fix/relay-reconnect-backoff',
  title: 'fix(relay): back off reconnects after repeated failures',
  body: 'Backs off reconnects after repeated failures.\n\nTests: node --test',
  commits: [
    { sha: 'a'.repeat(40), message: 'test(relay): reconnect backoff\n' },
    { sha: 'b'.repeat(40), message: 'fix(relay): back off reconnects\n\nCo-Authored-By: Fixture <noreply@example.invalid>\n' },
  ],
};

test('clean pull request metadata passes', () => {
  assert.deepEqual(checkPullRequestMetadata(clean), []);
});

const dirtyCases = [
  ['branch name', { ...clean, branch: `fix/${trackerId}-reconnect` }, /^branch name: private work-tracker identifier$/],
  ['branch name in lower case', { ...clean, branch: `fix/${trackerId.toLowerCase()}-reconnect` }, /^branch name: private work-tracker identifier$/],
  ['pull request title', { ...clean, title: `fix(relay): reconnect backoff (${trackerId})` }, /^pull request title: private work-tracker identifier$/],
  ['pull request body', { ...clean, body: `Backs off reconnects.\n\nCloses ${trackerId}` }, /^pull request body: private work-tracker identifier$/],
  ['commit message', {
    ...clean,
    commits: [clean.commits[0], { sha: 'c'.repeat(40), message: `fix(relay): back off reconnects\n\nRefs ${trackerId}\n` }],
  }, /^commit c{12} message: private work-tracker identifier$/],
];

for (const [field, metadata, expected] of dirtyCases) {
  test(`a tracker identifier in the ${field} fails and is named without echoing it`, () => {
    const findings = checkPullRequestMetadata(metadata);
    assert.equal(findings.length, 1, JSON.stringify(findings));
    assert.match(findings[0], expected);
    assert.ok(!findings[0].toLowerCase().includes(trackerId.toLowerCase()));
  });
}

const character = code => String.fromCharCode(code);
const trackerVariants = [
  ['no separator in a Codex branch name', `codex/${trackerKey.toLowerCase()}42-acl-fix`],
  ['no separator in a GitHub merge commit title', `Merge pull request #7 from example/codex/${trackerKey.toLowerCase()}42-acl-fix`],
  ['an underscore before it', `fix_${trackerId}`],
  ['an underscore before it in a branch name', `claude/x_${trackerId.toLowerCase()}`],
  ['an underscore after it', `${trackerId.toLowerCase()}_retry`],
  ['a letter after the number', `${trackerId}a`],
  ['an underscore separator', `${trackerKey}_42`],
  ['a space separator', `${trackerKey} 42`],
  ['a non-breaking hyphen', `${trackerKey}${character(0x2011)}42`],
  ['an en dash', `${trackerKey}${character(0x2013)}42`],
  ['an em dash', `${trackerKey}${character(0x2014)}42`],
  ['a minus sign', `${trackerKey}${character(0x2212)}42`],
];

for (const [form, title] of trackerVariants) {
  test(`a tracker identifier written with ${form} fails`, () => {
    assert.deepEqual(checkPullRequestMetadata({ ...clean, title }, []), ['pull request title: private work-tracker identifier']);
  });
}

for (const title of ['media-42 upgrade', 'radial-42 layout', 'dialog 42', 'encyclopedia 42', 'diagram v2']) {
  test(`"${title}" only shares letters with the tracker key and passes`, () => {
    assert.deepEqual(checkPullRequestMetadata({ ...clean, title }, []), []);
  });
}

test('a live organization identifier in the body fails and is named without echoing it', () => {
  const findings = checkPullRequestMetadata({ ...clean, body: `Seeds ${organizationId} in the fixture.` }, []);
  assert.deepEqual(findings, ['pull request body: live organization identifier']);
});

test('privateTerms splits, trims and lower-cases the denylist and drops terms under three characters', () => {
  assert.deepEqual(privateTerms(` ${privateTerm.toUpperCase()} ,ab\n\n`), [privateTerm]);
  assert.deepEqual(privateTerms(undefined), []);
});

const capitalized = privateTerm[0].toUpperCase() + privateTerm.slice(1);
const denylistCases = [
  ['branch name', { ...clean, branch: `fix/${capitalized}-sync` }],
  ['pull request title', { ...clean, title: `fix(${privateTerm.toUpperCase()}): sync notes` }],
  ['pull request body', { ...clean, body: `Syncs notes for ${capitalized}.` }],
  ['commit c{12} message', {
    ...clean,
    commits: [clean.commits[0], { sha: 'c'.repeat(40), message: `fix: sync ${capitalized} notes\n` }],
  }],
];

for (const [field, metadata] of denylistCases) {
  test(`a private denylist term in the ${field.replace(' c{12}', '')} fails and is named without echoing it`, () => {
    assert.deepEqual(checkPullRequestMetadata(clean, [privateTerm]), []);
    const findings = checkPullRequestMetadata(metadata, [privateTerm]);
    assert.equal(findings.length, 1, JSON.stringify(findings));
    assert.match(findings[0], new RegExp(`^${field}: private denylist match$`));
    assert.ok(!findings[0].toLowerCase().includes(privateTerm));
  });
}

test('the metadata check and the tracked-file scan share one pattern definition', () => {
  const tracker = prohibitedPublicText.find(([, reason]) => reason === 'private work-tracker identifier');
  assert.ok(tracker, 'the shared module defines the tracker pattern');
  assert.notEqual(trackerId.search(tracker[0]), -1);
  for (const file of ['scripts/check-public-content.mjs', 'scripts/check-pr-metadata.mjs']) {
    const source = read(file);
    assert.match(source, /import \{ privateTerms, prohibitedPublicText \} from '\.\/public-content-patterns\.mjs'/, `${file} imports the shared patterns and denylist`);
    assert.ok(!source.includes('function privateTerms'), `${file} must not redefine privateTerms`);
    for (const [pattern] of prohibitedPublicText) {
      assert.ok(!source.includes(pattern.source), `${file} must not redefine ${pattern.source}`);
    }
  }
});

test('the command reads the commit range from git and the other fields from the environment', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'pr-metadata-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', ...args], {
    cwd: directory, encoding: 'utf8', windowsHide: true,
  }).trim();
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'chore: base');
  const base = git('rev-parse', 'HEAD');
  git('commit', '-q', '--allow-empty', '-m', 'fix(relay): back off reconnects');
  const cleanHead = git('rev-parse', 'HEAD');
  git('commit', '-q', '--allow-empty', '-m', 'fix(relay): retry once', '-m', `Refs ${trackerId}`);
  const dirtyHead = git('rev-parse', 'HEAD');

  const run = (env) => spawnSync(process.execPath, [script], {
    cwd: directory, encoding: 'utf8', windowsHide: true,
    env: { ...process.env, DHARMA_PUBLIC_CONTENT_DENYLIST: '', PR_HEAD_REF: clean.branch, PR_TITLE: clean.title, PR_BODY: clean.body, PR_BASE_SHA: base, ...env },
  });

  const passed = run({ PR_HEAD_SHA: cleanHead });
  assert.equal(passed.status, 0, passed.stderr);

  const commitFailed = run({ PR_HEAD_SHA: dirtyHead });
  assert.equal(commitFailed.status, 1);
  assert.match(commitFailed.stderr, new RegExp(`commit ${dirtyHead.slice(0, 12)} message: private work-tracker identifier`));
  assert.ok(!commitFailed.stderr.includes(trackerId) && !commitFailed.stdout.includes(trackerId));

  const titleFailed = run({ PR_HEAD_SHA: cleanHead, PR_TITLE: `fix: ${trackerId}` });
  assert.equal(titleFailed.status, 1);
  assert.match(titleFailed.stderr, /pull request title: private work-tracker identifier/);

  const denylistFailed = run({ PR_HEAD_SHA: cleanHead, PR_BODY: `Syncs notes for ${capitalized}.`, DHARMA_PUBLIC_CONTENT_DENYLIST: `abc-unused,${privateTerm}` });
  assert.equal(denylistFailed.status, 1);
  assert.match(denylistFailed.stderr, /pull request body: private denylist match/);
  assert.ok(!(denylistFailed.stderr + denylistFailed.stdout).toLowerCase().includes(privateTerm));

  const missingRange = run({ PR_HEAD_SHA: '' });
  assert.notEqual(missingRange.status, 0);
});

test('a pull request workflow passes untrusted metadata through the environment, never the shell', () => {
  const workflow = parse(read('.github/workflows/pr-metadata.yml'));
  assert.deepEqual([...workflow.on.pull_request.types].sort(), ['edited', 'opened', 'reopened', 'synchronize']);
  assert.deepEqual(workflow.on.push, { branches: ['main'] }, 'a push to main checks the commit messages that landed');
  assert.deepEqual(workflow.permissions, { contents: 'read' });
  const steps = Object.values(workflow.jobs).flatMap(job => job.steps);
  const checkout = steps.find(step => String(step.uses).startsWith('actions/checkout@'));
  assert.equal(checkout.with['fetch-depth'], 0);
  const check = steps.find(step => step.run === 'node scripts/check-pr-metadata.mjs');
  assert.ok(check, 'the workflow runs the metadata check');
  assert.deepEqual(check.env, {
    DHARMA_PUBLIC_CONTENT_DENYLIST: '${{ secrets.DHARMA_PUBLIC_CONTENT_DENYLIST }}',
    PR_HEAD_REF: '${{ github.head_ref }}',
    PR_TITLE: '${{ github.event.pull_request.title }}',
    PR_BODY: '${{ github.event.pull_request.body }}',
    PR_BASE_SHA: '${{ github.event.pull_request.base.sha || github.event.before }}',
    PR_HEAD_SHA: '${{ github.event.pull_request.head.sha || github.event.after }}',
  });
  for (const step of steps) assert.ok(!String(step.run ?? '').includes('${{'), `step "${step.name}" interpolates into the shell`);
});
