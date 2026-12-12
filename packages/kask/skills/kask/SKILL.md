---
name: kask
description: "Manage Agent Skills with kask — fetch skill repos into the passive ~/.kask/ vault, activate pinned skills or router packs per project, discover and load vault skills over MCP, update and upgrade pins safely, reproduce projects with kask install --frozen, and configure agent adapters, presets, or setup. Use this skill whenever the user wants to add, search, inspect, activate, deactivate, update, upgrade, reproduce, troubleshoot, or configure skills with kask (CLI or MCP), even if they only mention skill lockfiles, router packs, or project skills."
---

# kask

`kask` separates **fetching** from **activating**:

- **Passive vault (`~/.kask/`, overridable via `KASK_HOME`)**: stores immutable content-addressed trees (`store/trees/sha256-<digest>/`) and catalog pins (`vault-lock.json`). Fetching never touches `~/.agents/skills/`.
- **Project scope (`<project>/.agents/`)**: pins exact trees in committed `.agents/skills-lock.json`, links entries into `.agents/skills/` (plus detected/pinned non-universal adapters only), tracks ownership in `.agents/.kask-state.json`, and writes exact ignored paths to `.git/info/exclude`.
- **Global scope (`-g` / `--global`)**: touches `~/.agents/skills/` only on explicit user request or `kask setup --skills`.

## Default Workflow

### 1. When `kask` MCP tools are available (preferred for discovery & project activation)

Use the 6 direct MCP tools instead of shelling out for vault inspection or project activation:

1. Check what is already active: `project_status`.
2. Read the project's manifests and the task yourself, then find candidates with `vault_search`. Terms are OR-combined across names, tags, descriptions, repos, and `SKILL.md` bodies, so put every synonym and technology into one query (e.g. `react motion animation framer spring`). Use `matchedTerms` and `snippet` to judge relevance; pass `projectDir` to flag skills already `active`. `vault_list` (optional `group`) browses everything.
3. Inspect metadata, scripts, and files before activating: `vault_inspect` (`includeBody: false` first; set `includeBody: true` only when you need the full `SKILL.md`).
4. Activate in the project: `project_use` — pass `includeContent: true` if you need to follow the newly activated skill in the same turn (host prompt pickers update separately).
5. Deactivate with `project_unuse`.

Use the CLI for vault network/maintenance operations (`add`, `outdated`, `update`, `upgrade`, `install`, `remove`, `gc`, `doctor`, `agents`, `preset`, `setup`, `migrate`), which are intentionally outside MCP.

### 2. Core CLI procedures

**Fetch into vault, then activate per project**

```sh
kask add <owner>/<repo>                      # fetch whole repo into passive vault
kask add <owner>/<repo> -s <skill>           # fetch one skill without moving existing pins
kask add <domain>[/<path>]#<skill>           # fetch from a site or subpath /.well-known/agent-skills/ index
kask use <owner>/<repo>#<skill>              # activate single skill (flat, symlink)
kask use <owner>/<repo> --pack               # activate multi-skill repo as one router pack
```

**Update vault and upgrade a project safely**

```sh
kask outdated                                # fast upstream check (git ls-remote)
kask update --diff                           # refresh vault snapshots (never mutates projects)
kask upgrade --diff --dry-run                # preview pin changes for this project
kask upgrade --diff --yes                    # advance this project's skills-lock.json
```

**Reproduce a project cleanly (CI or fresh machine with empty vault)**

```sh
kask install --frozen                        # restores exact digests; fails on mismatch/missing lockfile
```

**Diagnose and clean up**

```sh
kask status                                  # active entries, linked adapters, drift vs vault
kask doctor                                  # read-only check: spec, links, ownership, drift
kask gc --dry-run                            # preview unreferenced store trees/projections
```

## Addressing Rules

Slashes always identify a repository; `#` always identifies a skill inside a repository.

- **GitHub repo**: `owner/repo` (or `owner/repo@ref`)
- **Non-GitHub repo**: `host/owner/repo`, `https://...`, or `git@...`
- **Local directory**: `./path` or `/abs/path` (stored under `_local/<name>`)
- **Specific skill**: `<repo>#<skill-name>` (e.g. `vercel-labs/agent-skills#web-design-guidelines`)
- **Shorthand**: `<skill>` or `<owner>#<skill>` — resolves only when unambiguous in the vault
- **Preset**: `@<preset-name>` (managed via `kask preset set|list|remove`), expanded into concrete entries when written to `.agents/skills-lock.json`

## Activation Mode Defaults

Choose the default that fits the target instead of combining conflicting flags:

- **Single skill**: flat symlink — `kask use <repo>#<skill>`
- **Multi-skill repo**: generated router pack (default) — `kask use <repo> --pack` (keeps prior flat skills promoted unless `--no-promote` is passed). Use `--flat` only when every skill should appear top-level.
- **Explicit user-only skill**: `kask use <repo>#<skill> --manual` — builds an immutable wrapper under `~/.kask/store/projections/` setting `disable-model-invocation: true` and `agents/openai.yaml` `allow_implicit_invocation: false`.
- **Self-contained git-trackable skill**: add `--copy` — copies files into `.agents/skills/` and omits them from `.git/info/exclude`.

## Gotchas

- **Interactive vs. non-interactive shells**: Many commands (`setup`, `use`, `unuse`, `inspect`, `remove`, `search`, `migrate`, `agents --configure`, `preset set|remove`, `gc`, `upgrade`) run guided prompts or confirmations in an interactive TTY. When running commands as an agent or in scripts, always pass explicit targets/flags, pass `--yes` (`-y`) where confirming mutations, pass `--json` for structured output, and never pass `--pick` or `--configure` without a TTY.
- **Never pollute global scope implicitly**: Do not pass `-g` / `--global` unless the user explicitly asks for global `~/.agents/skills/` activation. Note that `kask setup --skills` installs kask's own bundled skills globally; preview with `kask setup --dry-run` before applying.
- **Vault updates do not mutate projects**: `kask update` only updates `~/.kask/vault-lock.json` and adds new immutable trees. Projects stay pinned until `kask upgrade` runs in each project.
- **`kask remove` keeps store trees until `kask gc`**: Removing a skill from the vault catalog leaves immutable trees on disk so pinned projects keep working. Run `kask gc` to prune unreferenced trees.
- **Incremental `kask add -s` preserves old commits**: Adding a second `-s <skill>` from an already-fetched repo keeps previously added skills at their original commit; run `kask update <repo>` to align them.
- **Never edit `.gitignore` for kask links**: `kask` writes exact symlink paths to `.git/info/exclude` and tracks ownership in `.agents/.kask-state.json`. Unowned or hand-edited files cause an `OWNERSHIP_CONFLICT` refusal unless `--force` is explicitly requested.
- **`--pack=upstream` requires a detected router**: If the repo has no detected upstream router skill, `--pack=upstream` fails; use `--pack` (`--pack=generate`) instead.
- **MCP `--allow-root` and project root boundaries**: `kask mcp` enforces `realpath` ancestor checks against `--allow-root` / `KASK_MCP_ALLOWED_ROOTS` (defaulting to server launch `cwd`). Both MCP and non-global CLI project commands reject `$HOME` and `/` as project scopes—pass `--allow-root <workspace>` when launching MCP from `$HOME`/`/`, and pass `-g` / `--global` when intentionally targeting global skills from `$HOME`.

## References

Load these on demand rather than upfront:

- Read `references/cli-reference.md` when looking up exact flags, aliases, exit behavior, or guided interactive options for a specific `kask` command.
- Read `references/modes-and-mcp.md` when editing router pack membership (`--into-pack`, `--unpromote`, `--from-pack`, `--no-promote`), configuring non-universal adapters (`kask agents`), checking file/lockfile contracts, or calling the 6 MCP tools.
