# Claude plugin: maintainer notes

These notes are for people who change `plugins/claude/dharma-agent-fabric`.
They were moved out of the plugin README in 1.0.10, because Anthropic's
directory shows that README as the plugin's public listing.

## Listing text

Anthropic's directory reads the listing from the plugin's `.claude-plugin/plugin.json`
(`displayName`, `description`, `icon`, `documentationUrl`, `supportUrl`,
`privacyPolicyUrl`, `termsOfServiceUrl`) and from its `README.md`.

- The README opens with the approved About text. It is the same seven paragraphs as
  `longDescription` in `plugins/dharma-agent-fabric/openai-app/package/plugin.json`,
  copied verbatim and in order.
- `displayName` is the Codex and OpenAI `displayName`. `description` starts with
  their `shortDescription`. Only wording that names ChatGPT or Codex is adapted for
  Claude, and the listing claims no client or surface that has not been tested.
- The marketplace entry in `.claude-plugin/marketplace.json` overrides the display
  fields of `plugin.json`, so its `displayName`, `description` and `version` must match.
- The directory icon is `.claude-plugin/icon.png`, a copy of the cleaned Dharma mark used by the
  Codex and OpenAI listing (`plugins/dharma-agent-fabric/assets/logo.png`). The plugin's own
  `assets/logo.png` is the older icon with a faint sparkle; the directory does not use it.
- Keep maintainer text, such as the source-parity notes below, out of the plugin README.

`npm run plugin:claude:listing:check` enforces these rules. Each release that
changes the listing raises `version` in `plugin.json` and in the marketplace entry.

## Source parity

The authored operational skill is `plugins/dharma-agent-fabric/skills/dharma-agent-fabric`.
`npm run plugin:skills:generate` renders its ten enumerated files into the Claude plugin;
it does not install anything. The setup skill remains a separate, unchanged tree.
`npm run plugin:skills:generate -- --dry-run` reports the exact proposed paths and
before/after hashes without creating directories or overwriting files.
`npm run plugin:skills:check` checks the complete file set, inline local reference
paths, LF-normalized SHA256 parity and independent route-version increments
against the Git baseline. Raw-byte equality is reported separately. Only these
twenty common-file paths receive the LF Git policy.
Manual publication checks require a nonzero immutable `GITHUB_SHA` matching the
checkout; this validates that selected payload, not its change since a prior release.
PR and push checks retain their separate base/before content-version comparison.

This source candidate is Claude/Grok `1.0.10`; Codex remains `0.1.1`. A later change
to shared content requires each affected route's own version increment, not
synchronized version numbers. A source change does not alter a previously
reviewed or submitted bundle. Publisher review, strict client validation,
installation and publication are separate and are not established by this check.
Static plugin content is not a signed organization skill bundle, activation,
authenticated task use or loaded-context rollback. Neither a file hash nor an
identifier echo proves those states.
