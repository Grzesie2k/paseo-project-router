# Project router

**Problem:** when you run AI coding agents across several projects, each project may need a different provider or account, and it is easy to start an agent on the wrong one by accident. **Solution:** this [Paseo](https://paseo.sh) plugin picks the provider profile from the project path, so each project always uses the profile you assigned to it, and it can switch or block a mismatched provider before the agent starts. It also routes the auto-generated titles, branch names, commit messages and PR descriptions to the same project's provider.

A [Paseo](https://paseo.sh) plugin that routes agents, and the text Paseo generates for them (titles, branches, commit messages, PR descriptions), to a provider profile chosen by project path.

With no routes and no fallback configured the plugin does nothing. A route can also name the git email its repository must use, see [Git email](#git-email).

## Installation

Requires Paseo 0.15.1 or later.

```
paseo plugin add git:Grzesie2k/paseo-project-router
```

A local checkout works too: `paseo plugin add /path/to/paseo-project-router`. Plugins are trusted, unsandboxed code, so review it before installing. The plugin id is `paseo-project-router`.

## How routing works

1. The working directory is mapped to its main checkout using `git rev-parse --git-common-dir`. Git worktrees resolve to the checkout they were created from, also when the repository keeps its git dir elsewhere. A submodule, including one inside a superproject worktree, resolves to its place in the superproject's main checkout, and so do worktrees of that submodule. A bare repository is its own root. Outside git the working directory itself is used. Inherited `GIT_DIR`, `GIT_WORK_TREE` and `GIT_COMMON_DIR` are ignored. If `git` is not on the `PATH`, or a `.git` file leads to no valid repository (such as an orphaned worktree), the working directory is used as outside git and a warning is logged.
2. Among the routes, the one with the **longest matching path prefix** wins (prefixes match on whole path segments; `~` is expanded; existing paths are compared by their real path and, on a case-insensitive filesystem, in their on-disk letter case). If none match, the `fallback` is used; if there is no fallback, nothing is routed.
3. A route points at a profile by `profileId`. Profiles are read from `daemon.agentProfiles` in the Paseo config (`$PASEO_HOME/config.json`, default `~/.paseo/config.json`), so profiles stay defined in one place. Only `daemon.agentProfiles` and `agents.providers` are read from that file.

## Settings screen

Open Paseo's plugin settings, open the plugin's actions menu and choose **Settings**.

![Project router settings: enforcement select and a table of routes with name, paths, profile, allowed providers and metadata model](docs/images/settings-routes.png)

The main view has **Enforcement** (a select: Off, Switch to the profile, Block) and a compact table: one row per route plus one for the fallback, with name, paths (first one and `+N`), profile, allowed providers and metadata provider/model. Rows with validation errors are marked after a failed save. Paths must be absolute or start with `~`, and one path cannot belong to two routes (paths are compared as written). **Add route** sits under the table.

Click a row for its detail view: name, project paths (one row each, with a remove button), profile, allowed providers (the selected ones with a remove button, plus an **Add provider** select), and metadata provider and model. The model field is a search box over the provider's models (matches id or label, any case; arrows, Enter and Esc work). While you search, the first entry is what the typed text stands for: the model it names exactly, otherwise a custom id. Enter or leaving the field keeps that entry; use the arrows or a click for another match. Esc cancels. A saved model missing from the catalog stays in the field marked "(not in catalog)". **Back** returns to the table, **Delete** removes the route, and **Discard** reverts that route only. Switching between rows keeps unsaved edits, and if the settings are changed elsewhere while you have edits, you choose between loading the new ones and keeping yours; **Save** validates and writes the whole set, and nothing is written until validation passes.

![Route detail view: name, project paths, profile, allowed providers and metadata provider and model](docs/images/settings-route-details.png)

Selects offer the providers from the daemon's list (built-in ones included) and any configured in `agents.providers`, except those disabled with `enabled: false`. A saved provider that is no longer on the list stays selectable, is labelled "not configured" and does not block saving.

The screen reads its choices through the `routing.list-choices` RPC, which only uses `daemon.agentProfiles` and `agents.providers` from the Paseo config plus the provider snapshot.

## Settings

Stored by Paseo under the settings id `routing` of the plugin `paseo-project-router`.

| Field | Meaning |
| --- | --- |
| `routes[].name` | Label used in logs |
| `routes[].paths` | Project path prefixes |
| `routes[].profileId` | Profile that agents in this project should use |
| `routes[].allowedProviders` | Providers allowed for agents here; empty means only the profile's provider |
| `routes[].metadataProvider` / `metadataModel` | Provider and model that generate metadata for this project |
| `routes[].gitEmail` | Optional. The git `user.email` required here, see [Git email](#git-email); without it git is left alone |
| `fallback` | Same fields as a route, without `paths` |
| `enforcement` | `"off"` (default), `"provider"` (switch) or `"block"` |

## Enforcement

With `enforcement: "provider"`, every new agent is checked before it is created. If the requested provider is not in the route's `allowedProviders`, its provider, model, mode, thinking option and provider options are replaced with those of the route's profile (the profile's `options`, or the older `featureValues`). Allowed providers are left untouched. Each replacement is logged (route name and provider ids only, never prompts).

With `enforcement: "block"` the same check refuses the new agent instead: creation fails with "Provider X is not allowed in this project (route R). Use profile P."

Switching the provider of an existing agent, importing, resuming and reloading do not create an agent. They are checked when the session opens, where the provider cannot be replaced: `block` refuses the open with the same message and `provider` only logs a warning. Loading history is not checked.

If git fails in any other way (for example a corrupt repository config or a timeout), the route of the working directory itself is applied. Where the directory may belong to a repository elsewhere (the nearest `.git` is a file) and any route or the fallback would not allow the provider, `block` also refuses the agent and `provider` logs a warning.

If a matching route cannot be verified because the profile is missing or `config.json` cannot be read, `block` refuses the agent with the reason and `provider` logs a warning and lets the agent through. If the plugin's settings become invalid while the last mode it read was `block`, agents are refused. The plugin's own `metadata-router` provider is never enforced.

## Git email

A route or the fallback with `gitEmail` also has the agent's repository checked, under the same `enforcement` setting. A route does not inherit the fallback's `gitEmail`. The value compared is the effective `git config user.email` in the agent's working directory (so `includeIf` and per-worktree config count), and the comparison is exact, including letter case.

- `off`: nothing happens.
- `provider`: if the email is empty or different, the plugin runs `git config --local user.email <gitEmail>` and the timeline note shows the previous value. The repository config is shared, so this also applies to the main checkout and all its worktrees. In a submodule only the submodule's config is written.
- `block`: an empty or different email refuses the agent, naming the expected and the current address. Nothing is written.

`author.email` and `committer.email` outrank `user.email`, so either one holding another address counts as a mismatch. The plugin never writes them: `block` refuses, and `provider` still sets `user.email` and reports "git email NOT set".

It applies to new agents and to provider switch, import, resume and reload. After those, the note appears at the agent's next turn. A provider refused by `block` is reported first, and a provider that `provider` mode cannot replace (see [Enforcement](#enforcement)) does not stop the email from being set. History loading and `metadata-router` are skipped. Directories outside a git repository are left alone and never refused because of `gitEmail`, even when git itself fails there. In a repository where git cannot be run or read, `block` refuses.

If the email cannot be set (for example `config.worktree` overrides it, or the config holds several values), the repository config is restored, and `provider` mode lets the agent through with a warning and a "git email NOT set" note; `block` mode never writes. The same warning, without a write, applies in `provider` mode when git cannot tell which repository the directory belongs to. A missing profile or unreadable Paseo config does not stop `provider` mode from setting the email.

The plugin does not set `GIT_AUTHOR_EMAIL` or `GIT_COMMITTER_EMAIL`. If those variables, `git -c` or `git commit --author` are in effect, commits can still carry another address. Other repositories the agent commits in during a session are not checked.

## Metadata generation

Paseo runs metadata generation as internal agents, which skip the creation hook. The plugin therefore registers its own provider, `metadata-router` (model `auto`). Select it in Paseo's metadata generation settings; it then runs the `metadataProvider`/`metadataModel` of the matching route (or the fallback), and fails if neither exists.

Supported provider types, taken from `agents.providers`:

- `claude`, and providers with `extends: "claude"`: runs `claude -p --model <model>` with the provider's `env` (for example a separate config directory), with `--tools ""`, `--strict-mcp-config`, `--no-session-persistence` and hooks disabled through `--settings`. This needs a Claude Code version that has these flags.
- `opencode`: runs the provider's configured `command` (default `opencode`) with `run -m <model>` and every permission denied (through `OPENCODE_CONFIG_CONTENT` and an `opencode.json` in the run directory). Nothing else is restricted: MCP servers and plugins from your global opencode config are not disabled.

A configured `command` may have several elements (for example `["docker", "run", "-i", "img", "claude"]`); the extra elements are kept and the flags above are appended.

Each run starts in a new, empty temporary directory, so project files and project-level CLI configuration do not apply. A run that times out or is cancelled has its whole process group stopped.

Other providers are not supported for metadata. The prompt is passed on stdin and the final text is returned. When Paseo asks for structured output, the schema is added to the prompt and the plugin extracts the JSON from the reply (code fences and surrounding prose are stripped; of several candidates the one with the most required keys wins, then the last) before Paseo validates it against the schema.

## Seeing what the router did

When a route applies to a new agent (enforcement on, route or fallback matched), the plugin records the route, the profile and the effective provider, never prompts. It then shows:

- a composer pill, e.g. `Route: acme · Provider A`, or `Switched → Provider A` after a switch, with a popover listing route, profile, provider and the original provider;
- a one-line timeline note, `Project router: …`, at the start of the agent.

Agents with no matching route, or created with enforcement off, show neither. The route is matched to its agent with a one-off token the plugin adds to the creation request's environment and removes again when the session opens, so concurrent creations in the same directory cannot mix up. The records live in memory, so agents created before the plugin was last reloaded have no pill. A closed and resumed agent keeps its record; switching its provider drops it, although a pill already on screen may stay until the agent closes. The new-agent screen (model picker, Send button) is not reachable from plugins, so the choice there is not changed; the pill appears once the agent exists.

## Limitations

- Internal agents skip the creation hook, so enforcement does not apply to them.
- Provider switch, import, resume and reload cannot be redirected: `provider` mode only logs them, and `block` mode also refuses to resume existing agents that run on a provider which is no longer allowed.
- If the settings are already invalid when the daemon starts, the enforcement mode is unknown and agents are let through with a warning.
- A linked worktree of a repository with a separate git dir and no `core.worktree` cannot be traced to the main checkout; the git dir is used for matching.
- opencode keeps a session for each metadata run. Permissions set for a specific agent in your global opencode config may take precedence over the plugin's deny rule.
- Terminal profiles are outside Paseo's agents and are not routed.
- Metadata adapters run the provider CLIs directly; they do not use a Paseo session, so settings Paseo applies to its agents are not available there.

## Development

```
npm install
npm test
npm run typecheck
```
