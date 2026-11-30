// Pull request metadata (head branch name, title, body and commit messages) is
// published with the pull request and cannot be scrubbed after a push. Hold it to
// the same boundary as tracked files: the shared patterns and the private
// DHARMA_PUBLIC_CONTENT_DENYLIST terms. On a push to main the same command checks
// the pushed commit messages, which catches text typed in the merge dialog or
// pushed directly. Findings name the field, never the match.
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { privateTerms, prohibitedPublicText } from './public-content-patterns.mjs';

export function checkPullRequestMetadata({ branch = '', title = '', body = '', commits = [] }, denylist = privateTerms()) {
  const fields = [
    ['branch name', branch],
    ['pull request title', title],
    ['pull request body', body],
    ...commits.map(({ sha, message }) => [`commit ${sha.slice(0, 12)} message`, message]),
  ];
  const findings = [];
  for (const [field, text] of fields) {
    for (const [pattern, reason] of prohibitedPublicText) {
      // search() ignores and restores lastIndex, so the shared global patterns stay stateless.
      if (String(text).search(pattern) !== -1) findings.push(`${field}: ${reason}`);
    }
    const lower = String(text).toLowerCase();
    if (denylist.some((term) => lower.includes(term))) findings.push(`${field}: private denylist match`);
  }
  return findings;
}

const commitId = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;

function commitsInRange(base, head) {
  const output = execFileSync('git', ['log', '--format=%H%x00%B%x00', `${base}..${head}`], {
    encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, windowsHide: true,
  });
  const parts = output.split('\0');
  const commits = [];
  for (let index = 0; index + 1 < parts.length; index += 2) {
    commits.push({ sha: parts[index].trim(), message: parts[index + 1] });
  }
  return commits;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { PR_HEAD_REF = '', PR_TITLE = '', PR_BODY = '', PR_BASE_SHA = '', PR_HEAD_SHA = '' } = process.env;
  if (!commitId.test(PR_BASE_SHA) || !commitId.test(PR_HEAD_SHA)) {
    console.error('PR_BASE_SHA and PR_HEAD_SHA must be full commit ids.');
    process.exit(2);
  }
  const commits = commitsInRange(PR_BASE_SHA, PR_HEAD_SHA);
  const findings = checkPullRequestMetadata({ branch: PR_HEAD_REF, title: PR_TITLE, body: PR_BODY, commits });
  if (findings.length > 0) {
    console.error('Pull request metadata failed the public content boundary:');
    for (const finding of findings) console.error(`- ${finding}`);
    console.error('Edit the title or body, reword the commits, or move the work to a new branch and pull request.');
    process.exit(1);
  }
  console.log(`Pull request metadata passed the public content boundary (${commits.length} commits).`);
}
