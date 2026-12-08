import assert from 'node:assert/strict';
import test from 'node:test';
import { referencesExcludedPath } from './index.js';

// The shapes of a real workspace policy's exclude list, with generic names.
const EXCLUDES = [
  '.env', '.env.*', '.git/**', 'node_modules/**', 'dist/**', '**/*.pem', '**/*.key', '**/*.pfx', '**/*.xlsx', '**/*.pdf',
  '**/secrets/**', '**/*credential*', '**/*private*/**', '**/.ssh/**', '**/id_rsa*', '**/*token*.json', '**/*.sqlite*',
  '**/.aws/**', '**/config/keys/**', '**/archive*', '*@*.*',
];

// The policy glob as a regular expression: the meaning every matcher must keep.
function referenceGlob(pattern: string): RegExp {
  const normalized = pattern.replaceAll('\\', '/').replace(/^\.\//, '');
  const escaped = normalized.replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replaceAll('**/', '\u0001').replaceAll('**', '\u0000').replaceAll('*', '[^/]*')
    .replaceAll('\u0001', '(?:.*/)?').replaceAll('\u0000', '.*');
  return new RegExp(`(?:^|/)${escaped}$`, 'i');
}

// An object key is checked as one whole path candidate.
const keyMatches = (candidate: string, pattern: string) => referencesExcludedPath({ [candidate]: 0 }, [pattern]);
const normalizedKey = (candidate: string) => candidate.replaceAll('\\', '/').replace(/^\.?\/+/, '');

test('exclude patterns keep the policy glob meaning on fixed and generated paths', () => {
  const patterns = [...EXCLUDES, '**', '**/**', 'a/**/b', '**/a/b/**', '/a', '**/', '**/*a*.pem', '**/.a*/**', 'src/*.ts'];
  const fixed = [
    '.env', 'app/.env', '.env.local', 'app/.env.local', '.git/config', 'repo/.git/HEAD', 'node_modules/x/index.js',
    'deep/node_modules/x', 'keys/server.pem', 'SERVER.PEM', 'a/b/c.Key', 'docs/report.pdf', 'x/secrets/y', 'secrets',
    'secrets/', 'my-credentials.txt', 'a/my_private_dir/b', 'home/.ssh/id_rsa', 'id_rsa.pub', 'api-token-cache.json',
    'db.sqlite3', '.aws/credentials', 'app/config/keys/k', 'archive-2026.zip', 'person@example.com', 'a/person@example.com',
    'src/index.ts', 'src/a/index.ts', 'a//b', 'a/x/b', 'a/x\n/b', 'a/b', '/a', 'x//a', '', '/', 'a/', 'line\nkeys/server.pem',
    'keys/server.pem\nmore', 'C:\\Users\\me\\.ssh\\id_rsa', './.env', 'ÉCLAIR/Σ.pem', 'node_modules',
  ];
  let seed = 599;
  const random = (limit: number) => { seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff; return seed % limit; };
  const pieces = ['a', 'b', 'A', '.', '/', '/', '\n', 'x.pem', 'env', '.env', 'node_modules', 'secrets', '@', 'é', 'σ', 'ς', ' ', '\\'];
  const generated = Array.from({ length: 4_000 }, () => Array.from({ length: random(9) }, () => pieces[random(pieces.length)]).join(''));
  for (const candidate of [...fixed, ...generated]) {
    for (const pattern of patterns) {
      assert.equal(keyMatches(candidate, pattern), referenceGlob(pattern).test(normalizedKey(candidate)),
        `${JSON.stringify(pattern)} on ${JSON.stringify(candidate)}`);
    }
  }
});

test('the exclude check on a long slash-separated line or quoted block takes linear time', () => {
  const longToken = `${'workspace-part/'.repeat(2_700)}notes.txt`;
  // Long lines: the old expression's cost on a quoted block grew with slashes times line length.
  const quotedBlock = `"${Array.from({ length: 4 }, (_, line) => `see ${'src/module/'.repeat(1_000)}file-${line}.ts and docs/x/y`).join('\n')}"`;
  for (const [name, text, expected] of [
    ['slash-separated token', longToken, false],
    ['quoted multi-line block', quotedBlock, false],
    ['slash-separated token ending in an excluded file', `${longToken}/keys/server.pem`, true],
  ] as const) {
    assert.ok(text.length >= 40_000, name);
    const started = performance.now();
    const excluded = referencesExcludedPath({ content: text }, EXCLUDES);
    const elapsed = performance.now() - started;
    assert.equal(excluded, expected, name);
    // The regular expression this replaced took tens of seconds on these inputs.
    assert.ok(elapsed < 1_000, `${name} took ${Math.round(elapsed)} ms`);
  }
});
