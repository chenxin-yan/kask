# kask CLI Reference

Every runnable command accepts global flags `--json` (structured stdout, JSON errors on stderr), `--color` / `--no-color`, and `-h` / `--help`.

When running in a non-interactive shell or agent tool call, pass explicit positional arguments and flags (plus `--yes` / `-y` on confirmation-enabled commands when needed).

## Vault Commands

| Command | Usage & Key Flags | Guided TTY Behavior |
| --- | --- | --- |
| `add` | `kask add <source> [-s <skill-or-glob>...] [--exclude <pattern>...] [--all] [--pick] [-u\|--use] [-g\|--global] [--copy] [--flat] [--pack\|--pack=generate\|--pack=upstream] [--manual] [--name <name>] [--project <dir>] [--allow-untrusted] [--force]` | Missing `<source>` prompts for repo/path; a multi-skill repo without `-s`/`#skill`/`--all` asks "add all" vs "choose skills"; `--pick` jumps straight to the fuzzy `multifilter`. Non-TTY/`--json` adds all skills. |
| `list` (`ls`) | `kask list [group]` | Read-only table of local vault skills. |
| `search` | `kask search [query...] [--limit <1..100>] [--project <dir>]` | Searches names, tags, descriptions, repos, and `SKILL.md` bodies; marks skills active in the project. Missing query prompts for search input. |
| `inspect` | `kask inspect [ref] [--body\|--full]` | Missing `<ref>` or multi-skill repo ref opens fuzzy `filter` picker. |
| `outdated` | `kask outdated [repo]` | Read-only upstream check via `git ls-remote`. |
| `update` | `kask update [repo] [--diff] [--dry-run] [--allow-untrusted]` | Refreshes vault snapshots only; never mutates projects. |
| `remove` (`rm`) | `kask remove [ref] [-y\|--yes]` | Missing `<ref>` opens fuzzy `multifilter`; confirms removal on TTY unless `-y`. |
| `vault restore` | `kask vault restore` | Re-hydrates missing/corrupt store trees and catalog links from `vault-lock.json`. |
| `vault auto` | `kask vault auto [repo] [--apply] [--interval <duration>] [--diff] [--allow-untrusted]` | Single pass by default (one JSON object under `--json`; exits `1` on errors); loops with NDJSON streaming only when `--interval` is passed (vault-only; plain local folders are skipped). |
| `gc` | `kask gc [--dry-run] [--project <dir>...] [-y\|--yes]` | Previews unreferenced trees/projections and confirms deletion on TTY unless `-y`. |

## Project Commands

| Command | Usage & Key Flags | Guided TTY Behavior |
| --- | --- | --- |
| `use` | `kask use [targets...] [--pack\|--pack=generate\|--pack=upstream] [--flat] [--manual] [--copy] [--promote\|--no-promote] [--into-pack] [--name <name>] [-g\|--global] [--project <dir>] [--force]` | Missing targets opens fuzzy `multifilter` over presets, repos, and skills, then prompts router pack vs. flat for multi-skill repos. |
| `unuse` | `kask unuse [targets...] [--unpromote] [--from-pack] [-g\|--global] [--project <dir>] [--force]` | Missing targets opens fuzzy `multifilter` over active entries (filtered for `--unpromote` / `--from-pack`). |
| `upgrade` | `kask upgrade [--diff] [--dry-run] [-g\|--global] [--project <dir>] [--force] [-y\|--yes]` | Previews pending pin upgrades and confirms on TTY unless `-y`. |
| `install` (`i`) | `kask install [--frozen] [-g\|--global] [--project <dir>] [--force]` | Restores exact pinned trees from `.agents/skills-lock.json` even with an empty vault. `--frozen` fails on missing lockfile or digest mismatch. |
| `status` | `kask status [-g\|--global] [--project <dir>]` | Shows managed entries, linked adapters, drift vs. vault, and external unmanaged entries. |
| `doctor` | `kask doctor [-g\|--global] [--project <dir>]` | Exits `0` when clean or warnings-only; exits `1` on spec, link, or ownership errors. |

## Integration, Migration & Configuration Commands

| Command | Usage & Key Flags | Guided TTY Behavior |
| --- | --- | --- |
| `setup` | `kask setup [--skills] [--mcp] [--hooks] [--shell <auto\|zsh\|bash\|fish>] [--write] [--all] [--allow-root <dir>...] [--dry-run] [--force] [-y\|--yes]` | Bare `kask setup` shows detected agents, lets you pick components (skills, MCP + allow-roots, hooks, shell shim), shows dry-run paths, and confirms before writing. |
| `migrate` | `kask migrate [--dry-run] [--apply] [--clean-links] [--include-external] [--project <dir>] [-y\|--yes]` | Bare `kask migrate` scans first, lets you choose import and/or clean-links, and confirms before applying. |
| `mcp` | `kask mcp [--allow-root <dir>...]` | Serves 6 direct MCP tools over stdio (never pollutes stdout). |
| `mcp config` | `kask mcp config [--agent <claude\|cursor\|vscode>] [--allow-root <dir>...]` | Prints client MCP JSON (and a `claude mcp add` hint on stderr for Claude unless `--json` is set). |
| `config` | `kask config [list\|ls\|get <key>\|set <key> <val...> [--empty]\|unset <key>\|path\|schema]` | Inspect or update `~/.kask/config.json` (and print its JSON Schema); no prompts. |
| `agents` | `kask agents [--configure] [--pin <id>...] [--unpin <id>...] [--disable <id>...] [--enable <id>...] [--mode <auto\|pinned>] [--all]` | `--configure` walks through adapter mode, pinned adapters, and disabled adapters interactively. |
| `preset list` (`ls`) | `kask preset list` | Lists named `@presets` in `~/.kask/config.json`. |
| `preset set` | `kask preset set <name> [targets...]` | Missing `<name>` prompts for a preset name; missing targets opens fuzzy `multifilter` over vault. |
| `preset remove` (`rm`) | `kask preset remove [name] [-y\|--yes]` | Missing `<name>` opens preset `select`; confirms deletion on TTY unless `-y`. |
| `self-update` | `kask self-update [--dry-run]` | Updates kask via the package manager it was globally installed with (npm, pnpm, bun, yarn); no prompts. |
| `completion` | `kask completion <bash\|zsh\|fish\|powershell>` | Generates shell tab-completion scripts. |
| `skills install` | `kask skills install --scope project --all` | Non-interactive project links. For targeted installs, replace `--all` with `--agent <id>` and `--skill <name>` (both repeatable). For a structured setup report, run `kask setup --skills --json`. |
| `skills repair` | `kask skills repair --scope project` | Explicit scope skips the scope prompt. |
| `skills uninstall` | `kask skills uninstall --scope project --all` | Replace `--all` with one or more `--skill <name>` flags to remove only selected skills. |

`--json` alone does not suppress prompts for `skills install`, `skills repair`, or `skills uninstall`. The examples above target the project; use `--scope global` only when explicitly requested.

## Error Codes (`--json` stderr)

`INVALID_REF`, `AMBIGUOUS_REF`, `NOT_FOUND`, `SPEC_INVALID`, `SECURITY_VIOLATION`, `TRUST_DENIED`, `OWNERSHIP_CONFLICT`, `COLLISION`, `FROZEN_LOCKFILE`, `DIGEST_MISMATCH`, `LOCK_TIMEOUT`, `FETCH_FAILED`, `BOUNDARY_VIOLATION`, `INVALID_ARGS`, `INVALID_SCHEMA`, `SELF_UPDATE_FAILED`, `CONFIRMATION_REQUIRED`.
