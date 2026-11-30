// Text that must never appear in this public repository: not in tracked files
// (check-public-content.mjs) and not in pull request metadata (check-pr-metadata.mjs).
export const prohibitedPublicText = [
  [/\bDIA-\d+\b/gi, 'private work-tracker identifier'],
  [/\borg_[A-Za-z0-9]{18,}\b/g, 'live organization identifier'],
];
