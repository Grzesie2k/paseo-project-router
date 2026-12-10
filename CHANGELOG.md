# Changelog

## Unreleased

- Metadata generation runs in an empty temporary directory with tools, hooks and MCP servers disabled, and stops the whole process group on timeout.
- Enforcement also checks provider switch, import, resume and reload.
- Profile `options` are applied when switching providers.
- Submodules, their worktrees and separate git dirs resolve to the right route.
- Settings screen: relative and duplicate paths are rejected, removed providers no longer block saving, unsaved edits survive outside changes, and the model field keeps typed ids.
- Composer pills work beyond 200 agents and after resuming an agent.

## 0.1.0

- Route agents and metadata generation to a provider profile by project path.
- Enforcement modes: off, switch to the profile, block.
- `metadata-router` provider for titles, branches, commit messages and PR text.
- Settings screen, composer pill and timeline note showing the applied route.
