<img src="https://raw.githubusercontent.com/chocochu/kask/main/assets/icon.svg" width="64" height="64" alt="kask">

# kask

Local-first skill package manager and MCP server for AI coding agents, built with [Bun](https://bun.sh) and [CrustJS](https://crustjs.com).

`kask` keeps downloaded [Agent Skills](https://agentskills.io/specification) in a **passive, repo-grouped vault** (`~/.kask/`) instead of dumping them into global `~/.agents/skills/`, activates only the skills relevant to each project, symlinks **only** to coding agents actually installed on your machine, and exposes progressive-disclosure vault search and activation over MCP.

## Why kask

- **No implicit global pollution** — `kask add` fetches into the passive vault only; `~/.agents/skills/` is never modified unless you explicitly pass `-g` / `--global` or run `kask setup`.
- **Immutable content-addressed pins** — Every fetched skill snapshot lives under `~/.kask/store/trees/sha256-<digest>/`. Updating the vault or Project B never silently mutates Project A's pinned Markdown or binary assets.
- **Reproducible lockfiles** — `.agents/skills-lock.json` is self-sufficient for `kask install --frozen` on CI or a clean machine with an empty vault.
- **Zero phantom tool folders** — 23 universal agents (`codex`, `opencode`, `gemini-cli`, `cursor`, `github-copilot`, `antigravity`, `amp`, `windsurf`, `kiro-cli`, `zed`, `goose`, `openhands`, `qwen-code`, `junie`, `augment`, `pi`, `oh-my-pi`, `factory-droid`, `devin`, `grok-build`, `kimi`, `kilo`, `hermes`) read `.agents/skills/` directly. The 4 non-universal adapters (`.claude/skills`, `.cline/skills`, `.trae/skills`, `.continue/skills`) are linked only when detected or explicitly pinned.
- **Strict ownership & atomic writes** — Managed paths are tracked in git-excluded `.agents/.kask-state.json` and added as exact entries to `.git/info/exclude` (never mutating `.gitignore`). Unowned or locally modified files are never overwritten unless `--force` is passed.
- **Direct 6-tool MCP server** — Agents can list, search (including `SKILL.md` bodies), inspect, activate (with `includeContent: true` for same-turn use), and remove skills inside explicit `--allow-root` boundaries.

## Requirements & Install

Requires `git` and [Node.js](https://nodejs.org) >= 24 (or [Bun](https://bun.sh) >= 1.4).

```sh
# npm
npm install -g @chocockc/kask

# pnpm
pnpm add -g @chocockc/kask

# bun
bun add -g @chocockc/kask

# or run on demand
npx @chocockc/kask --help
```

Update later with `kask self-update`, which uses whichever package manager you installed with.

## Quick Start

```sh
# 1. Fetch skills into the passive vault (~/.kask/)
kask add vercel-labs/agent-skills
kask add vercel-labs/agent-skills -s web-design-guidelines     # fetch a single skill
kask add anthropics/skills --pick                           # interactive selection
kask add ./local-skill --use                                # add a local directory and activate

# 2. Activate skills in the current project
kask use vercel-labs/agent-skills#web-design-guidelines        # flat top-level skill
kask use anthropics/skills --pack                           # multi-skill repo as a router pack
kask use anthropics/skills#pdf --manual                     # explicit-invocation wrapper (disable-model-invocation)
kask use vercel-labs/agent-skills#web-design-guidelines --copy # self-contained git-trackable copy

# 3. Search the vault, inspect status and health
kask search react animation motion
kask status
kask doctor

# 4. Update the vault without mutating pinned projects, then upgrade per project
kask outdated
kask update --diff
kask upgrade --diff

# 5. Reproduce a project cleanly from .agents/skills-lock.json
kask install --frozen
```

Every command supports `--json` for machine-readable output. In an interactive terminal, commands such as `kask setup`, `kask migrate`, `kask use`, `kask unuse`, `kask inspect`, `kask remove`, and `kask agents --configure` also offer guided fuzzy pickers and confirmation prompts (`-y` / `--yes` skips confirmations; scripts, CI, and `--json` stay strictly non-interactive).

## MCP Server

`kask mcp` serves 6 direct tools over stdio (`vault_list`, `vault_search`, `vault_inspect`, `project_status`, `project_use`, `project_unuse`) and enforces canonical `realpath` checks against `--allow-root` (repeatable, or `KASK_MCP_ALLOWED_ROOTS`, defaulting to the server's launch `cwd`):

```sh
kask mcp --allow-root ~/workspace
kask mcp config --agent claude --allow-root ~/workspace
kask setup --mcp --allow-root ~/workspace
```

## Migration & Reroute Setup

Migrate existing Vercel `skills` (`.skill-lock.json`), Sentry `dotagents` (`agents.toml` / `agents.lock`), or unmanaged `~/.agents/skills/*` directories without guessing provenance:

```sh
kask migrate --dry-run         # inspect inventory and proposed plan
kask migrate --apply           # import observed bytes into the immutable store (preserves originals)
kask migrate --clean-links     # remove dangling legacy agent symlinks
```

Install `kask`'s bundled skills (`kask` and `kask-migrate-and-reroute`), MCP config, agent hooks (Claude Code, Cursor, Codex, Gemini CLI, OpenCode), and a zsh, bash, or fish shell shim (`npx|pnpx|bunx skills` → `kask`):

```sh
kask setup                           # guided interactive setup wizard in a terminal
kask setup --all                     # --skills, --mcp, and --hooks for detected agents
kask setup --shell <zsh|bash|fish>   # print shell shim (or add --write to update rc file)
```

Prefix any command with `KASK_BYPASS=1` to bypass hooks or shell shims intentionally.

## Documentation

Full guides, command reference, and architecture docs live at [kask.chocology.dev](https://kask.chocology.dev) and in the [chocochu/kask](https://github.com/chocochu/kask) repository.

## Credits

Built on the open [Agent Skills](https://agentskills.io) specification and inspired by [Vercel `skills`](https://github.com/vercel-labs/skills) and [Sentry `dotagents`](https://github.com/getsentry/dotagents). Powered by [CrustJS](https://crustjs.com), [Fumapress](https://press.fumadocs.dev), [Tegami](https://tegami.fuma-nama.dev), [Bun](https://bun.sh), and the [Model Context Protocol](https://modelcontextprotocol.io).

## License

[MIT](https://github.com/chocochu/kask/blob/main/LICENSE)
