// Text that must never appear in this public repository: not in tracked files
// (check-public-content.mjs) and not in pull request or main branch metadata
// (check-pr-metadata.mjs).
//
// The tracker pattern accepts any separator an author or a model might type
// between the key and the number (none, '-', '_', a space, or a Unicode dash) and
// treats '_' as a boundary, so 'fix_<key>-1', '<key>_1' and 'codex/<key>1-x' all match.
export const prohibitedPublicText = [
  [/(?<![A-Za-z0-9])DIA[-_ \u2010-\u2015\u2212]?\d+(?!\d)/gi, 'private work-tracker identifier'],
  [/\borg_[A-Za-z0-9]{18,}\b/g, 'live organization identifier'],
];

// Private terms such as customer names come from the DHARMA_PUBLIC_CONTENT_DENYLIST
// secret, never from a tracked file. They match as case-insensitive substrings of at
// least three characters.
export function privateTerms(value = process.env.DHARMA_PUBLIC_CONTENT_DENYLIST) {
  return String(value || '')
    .split(/[\n,]/)
    .map((term) => term.trim().toLowerCase())
    .filter((term) => term.length >= 3);
}
