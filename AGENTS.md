# AGENTS.md

Guidance for coding agents working in the `kask` repository.

## Overview

`kask` is a local-first Agent Skills package manager and MCP server built with Bun, TypeScript, and CrustJS.

- `packages/kask/` — CLI + MCP server package (`kask`), colocated unit tests (`packages/kask/src/**/*.test.ts`), cross-functional integration tests (`packages/kask/test/*.integration.test.ts`), and bundled skills (`packages/kask/skills/`).
- `apps/docs/` — Fumapress documentation site (`https://kask.chocology.dev`), covering architecture, file schemas, addressing rules, projection semantics, and CLI/MCP reference (`apps/docs/content/docs/`).
- `packages/kask/.crust/` — Generated CrustJS build output (gitignored; rebuilt via `bun run build`).

## Commands

Run from the repository root:

- `bun run check` — Full verification gate (`bun fmt --check`, `lint`, `typecheck`, `knip`, `test`, `publint`).
- `bun run format` — Format files with `bun fmt` (`printWidth = 100` in `bunfig.toml`).
- `bun run lint` — `oxlint --type-aware --deny-warnings` (includes type checking and `@interfere/landmines` rules).
- `bun run knip` — `knip --no-progress --treat-config-hints-as-errors` (unused files, exports, types, and dependencies across all workspaces; `knip.json`).
- `bun run test` — Run `bun test packages/kask`.
- `bun run build` — Build `packages/kask` via `crust build --no-typecheck`.
- `bun run publint` — Build and validate `packages/kask/.crust/root` with `publint --strict`.
- `bun run release` — Run [Tegami](https://tegami.fuma-nama.dev) (`tegami.config.mts`) for changelogs, versioning, and publishing (`version`, `publish`, `ci`, `npm pretrust`, `pr preview`).
- `bun packages/kask/src/cli.ts <args>` — Run the CLI directly from source.

## Code & Lint Conventions

`oxlint.config.ts` enforces type-aware TypeScript checks and `@interfere/landmines` rules as errors:

- **TypeScript & ESM**: `strict: true`, `verbatimModuleSyntax: true`, extensionless relative imports (`moduleResolution: "bundler"`).
- **Node-compatible runtime**: `packages/kask` builds for `crust.runtime: "node"` (`engines.node >= 24`); use standard Node/ESM APIs in `src/` production code (no `Bun.*` or `import.meta.dir`).
- **No comments & no explicit return types**: `landmines/no-comments` and `landmines/no-explicit-return-types` are enabled—write self-documenting code and rely on inferred return types unless an interface/type alias is needed.
- **Clean structure & error handling**: Respect `max-file-lines`, `max-files-per-directory`, `padding-between-statements`, `no-silent-catch`, `no-parameter-branch`, `no-prefix-cluster`, and `no-imported-mutation`.
- **Testing rules**: Keep unit tests colocated (`colocated-tests`) and reserve `test/` for cross-functional tests (`test-dir-only-cross-functional`). Follow `test-file-names`, `no-test-doubles`, `no-fixed-sleep`, `no-unsignaled-poll`, `no-conditional-expect`, `no-cold-start-in-test`, `no-cold-import-in-test`, and `declared-test-inputs`.
- **Formatting**: `bunfig.toml` ignores `packages/kask/skills/**`, `README.md`, and generated/content paths in `apps/docs/`, while checking all other source and Markdown files (including this file).

## Core Invariants

Preserve these contracts whenever changing `packages/kask`:

1. **No implicit global pollution** — Vault operations touch only `~/.kask/` (overridable via `KASK_HOME`). Never modify `~/.agents/skills/` without explicit `-g`/`--global` or `kask setup`.
2. **Immutable content-addressed store** — Never mutate trees in `store/trees/sha256-<digest>` or projections in `store/projections/sha256-<digest>`. Tree digests hash normalized POSIX paths, user-exec bit, byte lengths, and raw file/symlink bytes (rejecting symlinks that escape the skill root).
3. **Self-sufficient lockfiles & strict ownership** — `.agents/skills-lock.json` must reproduce a project on a clean machine with an empty vault (`kask install --frozen`). Track managed entries in git-excluded `.agents/.kask-state.json`, use `lstat` preflight, atomic staging/renames, per-scope advisory locks, and exact entries in `.git/info/exclude` (never edit `.gitignore`).
4. **Zero phantom tool folders** — Universal agents read `.agents/skills/` directly. Only link non-universal adapter directories when detected on the machine or pinned in `config.json`.
5. **MCP boundary & stdout hygiene** — `kask mcp` exposes the 6 direct tools (`vault_list`, `vault_search`, `vault_inspect`, `project_status`, `project_use`, `project_unuse`), enforces `realpath` ancestor checks against `--allow-root` / `KASK_MCP_ALLOWED_ROOTS`, and must never leak non-JSON-RPC output to `process.stdout`.
6. **Agent Skills spec compliance & bundled skills** — All bundled and projected skills must conform to the Agent Skills specification (`SKILL.md` YAML frontmatter, valid lowercase `[a-z0-9-]` `name` matching directory name). Source skills need valid frontmatter, but their source folder may be named differently: kask keys them by the declared `name` and projects them under it. `packages/kask/skills/` ships both hand-authored bundled skills (`kask` and `kask-migrate-and-reroute`, packaged via `crustjs/skills` with `generated: false`), which require single-line `name` and `description` YAML scalars (no `|` / `>-` block scalars).
7. **Interactive TTY gating** — Guided prompts (`@crustjs/prompts`, `crustjs/extensions/prompts`), confirmations (`confirmation()`), and `nextSteps()` must never block or pollute non-TTY shells, CI, or `--json` runs. Gate interactive flows with `canGuide(stdout)` / `canPrompt()` and suppress `nextSteps` under `--json`.

## Release & Changelog Workflow (Tegami)

Versioning, changelogs, and npm/GitHub releases are managed with [Tegami](https://tegami.fuma-nama.dev) via `tegami.config.mts` (which builds and publishes `packages/kask/.crust/root` through `crust publish`).

- Add pending release notes as `.tegami/YYYY-MM-DD-<slug>.md` with YAML frontmatter (`packages: { "@chocockc/kask": patch | minor | major }`) and at least one `#` / `##` / `###` heading with user-facing notes, or run `bun run release` interactively.
- Never edit `.tegami/publish-lock.yaml` or `packages/kask/CHANGELOG.md` directly.
- Never run raw `npm publish` inside `packages/kask/`; publish through `bun run release` / `.github/workflows/publish.yml`.
- `publish.yml` pushes and opens the version PR with the `RELEASE_TOKEN` secret (a fine-grained PAT with Contents and Pull requests write on this repo) so the PR's CI runs without manual approval; it falls back to `GITHUB_TOKEN`, whose PRs need "Approve workflows to run".
