<img src="assets/icon.svg" width="64" height="64" alt="kask">

# kask

Local-first skill package manager and MCP server for AI coding agents, built with [Bun](https://bun.sh) and [CrustJS](https://crustjs.com).

**Documentation:** [kask.chocology.dev](https://kask.chocology.dev)

`kask` keeps downloaded [Agent Skills](https://agentskills.io/specification) in a **passive, repo-grouped vault** (`~/.kask/`) instead of dumping them into global `~/.agents/skills/`, activates only the skills relevant to each project, symlinks **only** to coding agents actually installed on your machine, and exposes progressive-disclosure vault search and activation over MCP.

## Why kask

- **No implicit global pollution** — `kask add` fetches into the passive vault only; `~/.agents/skills/` is never modified unless you explicitly pass `-g` / `--global` or run `kask setup`.
- **Immutable content-addressed pins** — Every fetched skill snapshot lives under `~/.kask/store/trees/sha256-<digest>/`. Updating the vault or Project B never silently mutates Project A's pinned Markdown or binary assets.
- **Reproducible lockfiles** — `.agents/skills-lock.json` is self-sufficient for `kask install --frozen` on CI or a clean machine with an empty vault.
- **Zero phantom tool folders** — Universal agents (Codex, OpenCode, Gemini CLI, Cursor, GitHub Copilot, Zed, and more) read `.agents/skills/` directly. Non-universal adapters (`.claude/skills`, `.cline/skills`, etc.) are linked only when detected or explicitly pinned.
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

To build or link from source:

```sh
bun install
bun run build
node packages/kask/.crust/root/bin/kask.js --help
```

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

## Addressing & Activation Modes

- **Repository**: `owner/repo` (GitHub shorthand), `host/owner/repo`, full git URL (`https://...`, `git@...`), or local path (`./path`, `/abs/path`).
- **Well-known skills site**: `<domain>` or `https://<domain>[/<path>]` for sites publishing [`/.well-known/agent-skills/`](https://github.com/cloudflare/agent-skills-discovery-rfc) at the root or under a subpath (e.g., `kask add cloudflare.com` or `kask add https://craftwork.design/skills/swiftui-pro`). Artifacts are verified against the index digest and pinned by it.
- **Skill**: `<repo>#<skill-name>` (e.g., `vercel-labs/agent-skills#web-design-guidelines`). Slashes always mean `owner/repo`, never a skill name.
- **Ref pinning**: `<repo>@<ref>` or `<repo>@<ref>#<skill-name>`.
- **Shorthand**: `<skill>` or `<owner>#<skill>` resolves only when unambiguous in the local vault.
- **Presets**: `@<preset-name>` (managed via `kask preset set|list|remove`), expanded into concrete entries when written to `.agents/skills-lock.json`.

### Router Packs & Wrappers

- **Generated router pack (`--pack` / `--pack=generate`)**: Packs a multi-skill repository behind a single generated navigator `SKILL.md` with members under `kask-skills/<member>/`. Previously active flat skills stay promoted top-level unless `--no-promote` is passed.
- **Upstream router pack (`--pack=upstream`)**: Preserves a repository's own router skill verbatim and appends a fenced member index.
- **Incremental pack edits**: Use `kask use <repo>#<skill> --into-pack` to add inside a pack without top-level promotion, `kask unuse <repo>#<skill> --unpromote` to keep it inside the pack, or `--from-pack` to remove it from the pack.
- **Manual invocation (`--manual`)**: Creates an immutable wrapper under `~/.kask/store/projections/` setting `disable-model-invocation: true` in `SKILL.md` and `policy.allow_implicit_invocation: false` in `agents/openai.yaml` without mutating the vault tree.

## Supported Agents

`kask` ships built-in capability metadata and machine detection for **27 coding agents** — 23 universal agents that read `.agents/skills/` directly, and 4 adapter-linked agents whose adapter directories are symlinked **only** when detected on your machine or pinned in config.

### Universal Agents (read `.agents/skills/` directly)

No extra project folders are created for these agents. Global (`-g`) installs land in `~/.agents/skills`, which they also read.

| Agent | ID | Picker | `--manual` Support | `kask setup` Automation |
| --- | --- | --- | --- | --- |
| **Codex** | `codex` | `$` | `agents/openai.yaml` | MCP (`$CODEX_HOME/config.toml`), Hooks (`$CODEX_HOME/hooks.json`, trust once via `/hooks`) |
| **OpenCode** | `opencode` | `/` | — | MCP (`opencode.json` / `.jsonc`: `mcp.kask` on 1.x, `mcp.servers.kask` on 2.x), Hooks (`plugins/kask-reroute.ts`, 2.x) |
| **Gemini CLI** | `gemini-cli` | `/` | — | MCP & Hooks (`~/.gemini/settings.json`) |
| **Cursor** | `cursor` | `/` | `disable-model-invocation` | MCP (`~/.cursor/mcp.json`), Hooks (`~/.cursor/hooks.json`) |
| **GitHub Copilot** | `github-copilot` | `/` | `disable-model-invocation` (VS Code) | — |
| **Antigravity**<sup>1</sup> | `antigravity` | `/` | — | — |
| **Amp** | `amp` | `/` | — | — |
| **Windsurf (Devin Desktop)** | `windsurf` | `/` | — | — |
| **Kiro CLI** | `kiro-cli` | `/` | — | — |
| **Zed** | `zed` | `/` | — | — |
| **Goose** | `goose` | — | — | — |
| **OpenHands** | `openhands` | — | — | — |
| **Qwen Code** | `qwen-code` | `/` | — | — |
| **Junie** | `junie` | — | — | — |
| **Augment** | `augment` | `/` | — | — |
| **Pi Coding Agent** | `pi` | `/skill:` | `disable-model-invocation` | — |
| **Oh My Pi** | `oh-my-pi` | `/skill:` | `disable-model-invocation` | — |
| **Factory Droid CLI** | `factory-droid` | `/` | `disable-model-invocation` | — |
| **Devin CLI** | `devin` | `/` | — | — |
| **Grok Build CLI** | `grok-build` | `/` | `disable-model-invocation` | — |
| **Kimi Code CLI** | `kimi` | `/skill:` | `disable-model-invocation` | — |
| **Kilo Code CLI** | `kilo` | `/` | — | — |
| **Hermes Agent**<sup>2</sup> | `hermes` | `/` | — | — |

<sup>1</sup> Antigravity does not read `~/.agents/skills`, so global installs are also linked into `~/.gemini/config/skills` when detected or pinned (respecting `agents.mode`).
<sup>2</sup> Hermes Agent reads project `.agents/skills` directly (in trusted projects), and reads global skills from `~/.hermes/skills` (or `$HERMES_HOME/skills`), so global installs are also linked there when detected or pinned (respecting `agents.mode`).

### Adapter-Linked Agents (symlinked only when detected or pinned)

Each active adapter links `<adapter-skills-dir>/<skill>` → `../../.agents/skills/<skill>` and cleans up empty kask-created directories when unused.

| Agent | ID | Project Skills Dir | Global Skills Dir | Picker | `--manual` Support | `kask setup` Automation |
| --- | --- | --- | --- | --- | --- | --- |
| **Claude Code** | `claude-code` | `.claude/skills` | `~/.claude/skills`<sup>3</sup> | `/` | `disable-model-invocation` | MCP (`~/.claude.json`<sup>3</sup>), Hooks (`~/.claude/settings.json`<sup>3</sup>) |
| **Cline** | `cline` | `.cline/skills` | `~/.cline/skills` | `/` | — | — |
| **Trae** | `trae` | `.trae/skills` | `~/.trae/skills` | `/` | — | — |
| **Continue** | `continue` | `.continue/skills` | `~/.continue/skills` | `/` | — | — |

<sup>3</sup> Relocated into `$CLAUDE_CONFIG_DIR` when set.

Run `kask agents` (or `kask agents --all`) to inspect detection on your machine, and override automatic detection with `kask agents --pin <id>`, `--disable <id>`, or `--mode pinned`.

## MCP Server

`kask mcp` serves 6 direct tools over stdio and enforces canonical `realpath` checks against `--allow-root` (repeatable, or `KASK_MCP_ALLOWED_ROOTS`, defaulting to the server's launch `cwd`):

| Tool | Purpose |
| --- | --- |
| `vault_list` | List skills stored in the local vault |
| `vault_search` | Search vault skills by name, tags, description, repo, and `SKILL.md` body (OR-combined terms, matched terms, body snippet, optional `active` flag for a project) |
| `vault_inspect` | Inspect metadata, files, digest, and optional `SKILL.md` body |
| `project_status` | Show active skills, linked adapters, prompt pickers, and vault drift |
| `project_use` | Activate skills/repos/`@presets` in an allowed project (`includeContent: true` returns `SKILL.md` for same-turn use) |
| `project_unuse` | Deactivate skills or router packs from an allowed project |

Print ready-to-paste agent config or register automatically for detected agents:

```sh
kask mcp --allow-root ~/workspace
kask mcp config --agent claude --allow-root ~/workspace
kask setup --mcp --allow-root ~/workspace
```

## Migration & Reroute Setup

Migrate existing Vercel `skills` (`.skill-lock.json`), Sentry `dotagents` (`agents.toml` / `agents.lock`), or unmanaged `~/.agents/skills/*` directories safely without guessing provenance:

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

## Command Reference

| Group | Commands |
| --- | --- |
| **Vault** | `add`, `list` (`ls`), `search`, `inspect`, `outdated`, `update`, `remove` (`rm`), `vault restore`, `vault auto`, `gc` |
| **Project** | `use`, `unuse`, `upgrade`, `install` (`i`), `status`, `doctor` |
| **Integration & Migration** | `migrate`, `setup`, `mcp` (`mcp config`) |
| **Configuration** | `agents`, `preset` (`list`, `set`, `remove`), `self-update` |
| **Utilities** | `help`, `completion`, `skills` |

## Filesystem Layout

```text
~/.kask/                                 # Overridable via KASK_HOME
├── config.json                          # Preferences, pinned/disabled agents, trust policy, presets
├── vault-lock.json                      # Vault catalog: repos, selections, commits, tree digests
├── projects.json                        # Known project directories tracked for `kask gc`
├── vault.lock                           # Advisory write lock
├── bundled/<name>/sha256-<digest>/      # Immutable snapshots of bundled skills (`kask setup --skills`)
├── store/
│   ├── trees/sha256-<digest>/           # Immutable skill snapshots
│   └── projections/sha256-<digest>/     # Immutable router & --manual wrappers
└── vault/<owner>/<repo>/<skill>         # Human-browsable symlinks -> store/trees/<latest> (non-GitHub: <host>/<owner>/<repo>)

<project>/
├── .agents/
│   ├── skills-lock.json                 # Committed, self-sufficient project lockfile
│   ├── .kask-state.json                 # Local ownership state (in .git/info/exclude)
│   ├── .kask.lock                       # Advisory write lock (in .git/info/exclude)
│   └── skills/<name>                    # Symlinks, projections, or --copy directories
└── .claude/skills/<name>                # Only for detected/pinned non-universal adapters
```

## Development

Full documentation, architecture concepts, and file schemas live at [kask.chocology.dev](https://kask.chocology.dev).

```sh
bun run format    # Format with bun fmt
bun run lint      # Type-aware oxlint (--deny-warnings)
bun run test      # Run packages/kask test suite
bun run build     # Build package artifacts via CrustJS
bun run publint   # Verify built package layout
bun run check     # Run format check, lint, typecheck, knip, tests, and publint
```

## Credits

`kask` stands on the shoulders of the projects and open specs that shaped the Agent Skills ecosystem:

- [Agent Skills](https://agentskills.io) — the open `SKILL.md` format that `kask` validates and manages.
- [Vercel `skills`](https://github.com/vercel-labs/skills) — pioneered the `npx skills` CLI and `.agents/skills/` convention that inspired `kask` and its migration path.
- [Sentry `dotagents`](https://github.com/getsentry/dotagents) — early inspiration for project-scoped agent configuration and lockfile workflows.
- [CrustJS](https://crustjs.com), [Fumadocs](https://fumadocs.dev) / [Fumapress](https://press.fumadocs.dev), [Tegami](https://tegami.fuma-nama.dev), [Bun](https://bun.sh), and the [Model Context Protocol](https://modelcontextprotocol.io) — the CLI, documentation, release, runtime, and MCP foundations powering `kask`.
- [@lobehub/icons](https://github.com/lobehub/lobe-icons) and [Simple Icons](https://simpleicons.org) — coding-agent icons on the documentation site.

## License

[MIT](LICENSE)
