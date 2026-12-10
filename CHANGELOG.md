# Changelog

## Unreleased

- Routes and the fallback accept an optional `gitEmail`. Depending on the enforcement mode the repository's `user.email` is set to it, or an agent with another email is refused.
- Metadata generation runs in an empty temporary directory and stops the whole process group on timeout. Claude providers get tools, hooks and MCP servers disabled; opencode gets every permission denied, while its global MCP servers and plugins still load.
- Enforcement also checks provider switch, import, resume and reload.
- Profile `options` are applied when switching providers.
- Submodules, their worktrees and separate git dirs resolve to the right route.
- Settings screen: relative and duplicate paths are rejected, removed providers no longer block saving, unsaved edits survive outside changes, and the model field keeps typed ids.
- Composer pills work beyond 200 agents and after resuming an agent.
- Block mode no longer refuses agents on git failures that cannot change the outcome; a missing git binary or a broken `.git` file is treated as a plain directory.
- "Discard" restores the right route after a rename and a settings conflict.
- Structured metadata replies prefer the JSON with the schema's required keys over examples in the prose.

## 0.1.0

- Route agents and metadata generation to a provider profile by project path.
- Enforcement modes: off, switch to the profile, block.
- `metadata-router` provider for titles, branches, commit messages and PR text.
- Settings screen, composer pill and timeline note showing the applied route.
