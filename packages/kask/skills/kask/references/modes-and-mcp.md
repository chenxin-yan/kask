# Router Packs, Adapters, Filesystem Contracts & MCP Tools

## Router Pack Lifecycle

Multi-skill repositories default to a router pack when activated whole (`kask use <repo> --pack`). Members live inside `<pack>/kask-skills/<member>/` behind a single top-level `SKILL.md`.

| Operation | Command | Effect |
| --- | --- | --- |
| Pack whole repo (generated navigator) | `kask use owner/repo --pack` | Creates generated router `SKILL.md`; keeps previously active flat skills from that repo promoted top-level. |
| Pack and fold existing flat skills | `kask use owner/repo --pack --no-promote` | Folds previously active flat skills into `kask-skills/` and removes their top-level links. |
| Pack with upstream router verbatim | `kask use owner/repo --pack=upstream` | Preserves detected upstream router skill verbatim and appends a fenced member index (aborts if repo contains a conflicting `kask-skills/` entry or lacks a detected router). |
| Add a skill inside pack only | `kask use owner/repo#skill --into-pack` | Adds member to the pack without creating a top-level symlink. |
| Promote an existing pack member | `kask use owner/repo#skill` | Promotes the member top-level while keeping it in the pack. |
| Drop top-level promotion only | `kask unuse owner/repo#skill --unpromote` | Removes top-level symlink; keeps member inside the pack. |
| Remove member from pack | `kask unuse owner/repo#skill --from-pack` | Removes member from the pack (and removes the pack if empty). |
| Switch pack to flat skills | `kask use owner/repo --flat` | Replaces the pack with individual top-level skill entries. |

Notes:
- `--manual` cannot be combined with `--pack`, and `--pack` cannot be combined with `--flat`.
- Skills using native invocation-only features (`context: fork`, `$ARGUMENTS`, `` !`...` ``) emit a warning when folded into a router pack because agents only trigger those features on top-level skills. Keep such skills promoted or flat.

## Agent Adapters & Capability Boundaries

Universal agents (23 total: `codex`, `opencode`, `gemini-cli`, `cursor`, `github-copilot`, `antigravity`, `amp`, `windsurf`, `kiro-cli`, `zed`, `goose`, `openhands`, `qwen-code`, `junie`, `augment`, `pi`, `oh-my-pi`, `factory-droid`, `devin`, `grok-build`, `kimi`, `kilo`, `hermes`) read `.agents/skills/` directly — kask creates **zero** extra project folders for them.

Non-universal adapters are symlinked (`<adapter>/skills/<name>` -> `../../.agents/skills/<name>`) only when detected on this machine or pinned in `~/.kask/config.json`:

| Agent ID | Project Dir | Global Dir | `--manual` Mechanism |
| --- | --- | --- | --- |
| `claude-code` | `.claude/skills` | `~/.claude/skills` (or `$CLAUDE_CONFIG_DIR/skills`) | `disable-model-invocation: true` |
| `cline` | `.cline/skills` | `~/.cline/skills` | — |
| `trae` | `.trae/skills` | `~/.trae/skills` | — |
| `continue` | `.continue/skills` | `~/.continue/skills` | — |

Global exceptions: `antigravity` (global `~/.gemini/config/skills`) and `hermes` (global `~/.hermes/skills` or `$HERMES_HOME/skills`) read `.agents/skills/` in projects, and receive global symlinks on `-g` and `kask setup --skills` when detected or pinned (honoring `agents.mode`, `--pin`, and `--disable`).

Override adapter detection when needed:

```sh
kask agents --all                              # inspect all 27 supported agents
kask agents --pin claude-code --mode pinned    # link only pinned adapters
kask agents --disable cline                    # suppress an auto-detected adapter
```

## Filesystem & Ownership Contracts

- `~/.kask/store/trees/sha256-<digest>/` and `~/.kask/store/projections/sha256-<digest>/` are immutable. Never edit files inside them.
- `<project>/.agents/skills-lock.json` is committed and self-sufficient for `kask install --frozen`.
- `<project>/.agents/.kask-state.json` and `<project>/.agents/.kask.lock` are local-only and added to `.git/info/exclude`.
- Symlinked skills are added as exact paths to `.git/info/exclude`. Copied skills (`--copy`) are excluded from `.git/info/exclude` so git tracks them.
- `kask` never writes to `.gitignore`.

## Direct MCP Tools (`kask mcp`)

Server flags: `kask mcp --allow-root <dir>` (repeatable; or env `KASK_MCP_ALLOWED_ROOTS` delimited by PATH separator; defaults to server launch `cwd` unless `cwd` is `$HOME` or `/`, which are rejected as project scopes).

| Tool | Input Parameters | Returns / Behavior |
| --- | --- | --- |
| `vault_list` | `group?: string` | Compact summary of vault skills (`id`, `name`, `repoKey`, `description`, `treeDigest`, `hasScripts`, `hasNativeInvocationFeatures`). |
| `vault_search` | `query: string`, `limit?: number` (1–100, default 20), `projectDir?: string` | Ranked matches across names, tags, descriptions, repos, and `SKILL.md` bodies (terms OR-combined; metadata matches are prefix/fuzzy, body matches exact). Each match has `matchedFields`, `matchedTerms`, an optional body `snippet`, and `active` when `projectDir` is passed. |
| `vault_inspect` | `ref: string`, `includeBody?: boolean` (default `false`) | Metadata, `treeDigest`, `commitSha`, file inventory (`scripts`, `references`, `assets`), and optional `SKILL.md` body. |
| `project_status` | `projectDir?: string` | Active managed entries, drift, linked adapters, external unmanaged entries, and host prompt picker triggers. |
| `project_use` | `targets: string[]`, `projectDir?: string`, `mode?: "auto"\|"flat"\|"pack"\|"manual"`, `packStrategy?: "generate"\|"upstream"`, `copy?: boolean`, `noPromote?: boolean`, `intoPack?: boolean`, `name?: string`, `includeContent?: boolean` | Activates targets and returns `filesystem`, `agentPromptPickers`, `warnings`, and (when `includeContent: true`) `contents` map of `SKILL.md` text for immediate same-turn use. |
| `project_unuse` | `targets: string[]`, `projectDir?: string`, `unpromote?: boolean`, `fromPack?: boolean` | Deactivates targets and returns `deactivated` and `removedPaths`. |
