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

// Characters whose case mappings differ between the `i` flag, upper case and lower case:
// final and medial sigma, dotted and dotless i, sharp s, long s, Kelvin and Angstrom
// signs, a title-case digraph, a ligature, and a letter that only maps to upper case.
const CASE_PIECES = [
  'σ', 'ς', 'Σ', 'Κωδικός', 'ΚΩΔΙΚΟΣ', 'λόγος', 'ı', 'İ', 'i', 'I', 'ß', 'ẞ', 'SS', 'ss', 'ſ', 's', 'S', 'K', 'k', 'K',
  'Å', 'å', 'Å', 'ǅ', 'ǆ', 'Ǆ', 'ﬁ', 'FI', 'µ', 'μ', 'Μ', 'ŉ', 'é', 'É', 'a', '.', '-', '_', ' ', '/',
];

test('an exclude pattern excludes every path the policy glob expression excludes, whatever the letter case', () => {
  // Reported cases: lower-casing after upper-casing turns a sigma into a final sigma
  // on one side only, so the folded pattern and path no longer compared equal.
  for (const [pattern, candidate] of [
    ['**/Κωδικός*', 'Κωδικός.txt'], ['**/Κωδικός*', 'docs/Κωδικός.txt'], ['*σ', 'aσ'], ['*σ', 'AΣ'], ['*ς', 'aσ'],
    ['**/*λόγος*/**', 'a/λόγοσ-x/b'], ['**/ΚΩΔΙΚΟΣ.key', 'keys/κωδικοσ.key'],
  ] as const) {
    assert.equal(referenceGlob(pattern).test(candidate), true, `the reference excludes ${candidate}`);
    assert.equal(keyMatches(candidate, pattern), true, `${JSON.stringify(pattern)} on ${JSON.stringify(candidate)}`);
  }
  let seed = 7_301;
  const random = (limit: number) => { seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff; return seed % limit; };
  const word = (length: number) => Array.from({ length }, () => CASE_PIECES[random(CASE_PIECES.length)]).join('');
  const shapes = [
    (a: string) => `**/${a}*`, (a: string) => `*${a}`, (a: string) => `**/*${a}*/**`, (a: string) => `${a}/**`,
    (a: string, b: string) => `**/${a}*${b}`, (a: string, b: string) => `**/${a}/**/${b}`, (a: string) => `**/${a}`,
  ];
  let excludedByReference = 0;
  for (let round = 0; round < 3_000; round += 1) {
    const a = word(1 + random(3)).replaceAll('/', '');
    const b = word(1 + random(2)).replaceAll('/', '');
    const pattern = shapes[random(shapes.length)]!(a || 'x', b || 'y');
    // Candidates built from the pattern's own letters in other cases, so many of them match.
    const flip = (value: string) => [...value].map((char) => [char, char.toUpperCase(), char.toLowerCase()][random(3)]).join('');
    const candidates = [
      flip(`${a}.txt`), flip(`x/${a}${b}`), flip(`x/${a}/y/${b}`), flip(`${a}x/z`), flip(`q${a}`), flip(`${word(2)}${a}${word(1)}`),
    ].map((candidate) => normalizedKey(candidate));
    for (const candidate of candidates) {
      if (!referenceGlob(pattern).test(candidate)) continue;
      excludedByReference += 1;
      assert.equal(keyMatches(candidate, pattern), true, `${JSON.stringify(pattern)} on ${JSON.stringify(candidate)}`);
    }
  }
  assert.ok(excludedByReference > 1_000, `only ${excludedByReference} generated paths were excluded by the reference`);
});
