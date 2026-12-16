## @chocockc/kask@0.4.1

### Improvements

- **Faster Git & well-known fetches**: `kask update` skips full repository fetches when upstream `HEAD` is unchanged and trees are healthy; `kask vault restore` and `kask install --frozen` deduplicate pinned skills by digest and share per-repo bare fetches; `kask outdated`, `kask update`, and well-known index probing/downloads run with bounded concurrency; `gh auth token` is cached per auth context with negative caching and abort isolation.
- **Glob selectors & `--exclude` on `kask add`**: Support glob patterns (`*`, `?`, `[]`, `{a,b}`) in `--skill`/`-s` and `--exclude`, persisting exclusions for whole-repo updates while preserving explicit selections under `--pick`.
- **New `kask config` command**: Inspect and update `~/.kask/config.json` via `list`/`ls`, `get`, `set` (with `--empty`), `unset`, `path`, and `schema` (JSON Schema export).
- **Interactive & CLI polish**: Added `Ctrl+P`/`Ctrl+N` navigation in interactive prompts, clearer GitHub HTTPS vs. SSH authentication error hints, and non-blocking TTY prompt suppression under `--json`.

### Fixes

- **Well-known `Accept-Encoding: identity` retry**: Retry well-known artifact downloads once with `Accept-Encoding: identity` on `DIGEST_MISMATCH` to recover from proxy/CDN recompression.
- **Antigravity detection**: Fixed false positives/negatives across Antigravity config layouts and kept global-only adapter linking strictly scoped to global mode.
- **Terminal escape sanitization**: Sanitize ANSI/OSC/control sequences across human-facing CLI output, spinners, errors, and unknown-command diagnostics while keeping `--json` and MCP output raw.
- **Discovery, frontmatter & immutability hardening**: Tolerate leading HTML comments/blank lines and unquoted colons in `SKILL.md` frontmatter (surfacing active-skill warnings in `kask doctor`), align catalog-directory discovery (`skills/dist/`, `skills/target/`, root `skills` repos) between Git and local scans, quote YAML-ambiguous generated router names, protect immutable store trees against case-variant collisions (`Kask-Skills/`, `Agents/`, lowercase `skill.md`), and enforce strict trust on Git HTTP redirects (`http.followRedirects=false`) and `Object.hasOwn` key lookups.

## @chocockc/kask@0.4.0

### Features

- **Hardened no-checkout Git fetching**: `kask add`, `kask update`, `kask install --frozen`, and `kask vault restore` now fetch commits into an isolated temporary bare Git repository (`git init --bare` + `git fetch --no-tags`) and stream only relevant skill blobs out of the object database via `git --literal-pathspecs ls-tree -r -z` and `git cat-file --batch`, without ever populating a Git working tree. Repo-local Git environment variables and conflicting pathspec variables are stripped, hooks and templates are neutralized, commit SHA pins are verified against the resolved commit, case/Unicode/symlink-ancestor path collisions and `.git` variants (`.GIT`, `.git.`, `git~N`, HFS+ ignorable characters) are rejected before writing.
- **Expanded agent harness catalog (27 agents)**: Added built-in detection, trigger prefixes (`/skill:<name>` for Pi, Oh My Pi, and Kimi), manual-mode metadata, and capability entries for Pi Coding Agent (`pi`), Oh My Pi (`oh-my-pi`), Factory Droid CLI (`factory-droid`), Devin CLI (`devin`), Grok Build CLI (`grok-build`), Kimi Code CLI (`kimi`), Kilo Code CLI (`kilo`), and Hermes Agent (`hermes`, universal in projects and global-adapter under `$HERMES_HOME/skills/`). Global-only adapters (`antigravity`, `hermes`) now honor `agents.mode === "pinned"` across `use -g`, `setup --skills`, `status -g`, and `agents --configure`.
- **Periodic vault update runner (`kask vault auto`)**: Added `kask vault auto [repo]` for vault-only update checks and updates (`--apply`, `--diff`, `--allow-untrusted`, `--interval <duration>`). Runs a single pass by default (returning one JSON object under `--json`), loops continuously with O(1)-memory NDJSON streaming only when `--interval` is passed, never modifies pinned project lockfiles, and skips plain non-git local folders.

### Migration Notes

- **Raw Git blob hashing & Git LFS**: Because skills are now extracted directly from Git tree objects rather than a checked-out working tree, `.gitattributes` working-tree conversions (`eol=crlf`, `ident`, `working-tree-encoding`), `core.autocrlf`, and Git LFS smudge filters are no longer applied—Git LFS files arrive as their raw pointer text. Tree hashing also now skips `.DS_Store` case-insensitively and rejects/ignores `.git` variants (`.GIT`, `.git.`, `git~N`, HFS+ ignorable characters). Existing `.agents/skills-lock.json` entries pinned for repositories relying on those filters (or created on Windows with `core.autocrlf=true`) may report `DIGEST_MISMATCH` during `kask install --frozen` or `kask vault restore`; run `kask update` and `kask upgrade` to re-pin against deterministic raw Git blob digests.
- **Windows symlinks**: On Windows without Developer Mode or symlink privileges, symlink entries in a Git skill fall back to plain text files containing the target path, which hash differently from POSIX symlinks. Enable Windows Developer Mode to reproduce cross-platform lockfiles containing symlinks instead of re-pinning from Windows.

## @chocockc/kask@0.3.2

### Fixes

- Support subpath well-known Agent Skills discovery URLs (such as `https://craftwork.design/skills/swiftui-pro`, single-segment non-git `http(s)://` URLs, and direct subpath `/.well-known/agent-skills/` or `/.well-known/skills/` URLs) across `add`, `use`, `unuse`, `outdated`, `update`, `upgrade`, `install --frozen`, `vault restore`, `doctor`, and router packs.
- For non-known-git-host `http(s)://` URLs without `.git`, `@ref`, or credentials, `kask add` probes `<url>/.well-known/agent-skills/index.json` (and `/.well-known/skills/index.json`) before falling back to `git clone`, while enforcing strict trust allowlists and subpath artifact scoping before network access.

## @chocockc/kask@0.3.1

### Fixes

- `kask add`, `kask update`, and `kask migrate` now reject skills containing a symlink whose target is missing or loops, instead of storing a broken link. Skills already pinned in a lockfile still install.
- `trust.hosts`, `trust.orgs`, and `trust.repos` entries without a port now match the same host on any port (for example `git.example.com` trusts `git.example.com:8443`). Entries with a port match only that port, including for git URLs.

## @chocockc/kask@0.3.0

### Add skills from well-known discovery sites

`kask add <domain>` (or `https://<domain>`) installs skills that sites publish at `/.well-known/agent-skills/index.json`, following the [Agent Skills Discovery RFC](https://github.com/cloudflare/agent-skills-discovery-rfc) v0.2.0.

- Downloads only the selected skills and rejects artifacts whose SHA-256 differs from the index digest.
- Unpacks `.tar.gz` and `.zip` skill archives, refusing path traversal, escaping symlinks, hard links, and oversized payloads.
- Pins skills by their published digest; `skills-lock.json` records the artifact URL so `kask install --frozen` works on a clean machine.
- `kask outdated` and `kask update` compare index digests and reuse unchanged skills without downloading them again.
- Falls back to legacy v0.1.0 indexes at `/.well-known/skills/` with a warning.

## @chocockc/kask@0.2.0

### Search replaces suggest

- **Breaking:** removed `kask suggest` and the `project_suggest` MCP tool. Its manifest heuristics were less accurate than an agent reading the project itself; agents should read the project, then call `vault_search` with several terms. `kask mcp` now serves 6 tools.
- `kask search` and `vault_search` now also search `SKILL.md` bodies (exact terms, weighted below names, tags, and descriptions).
- Search results include `matchedTerms` and, for body hits, a one-line `snippet`. `kask search` shows the snippet for body-only hits.
- Skills already active in a project are flagged: `vault_search` takes an optional `projectDir` and returns `active`; `kask search` marks active skills in the current project (or `--project <dir>`).

## @chocockc/kask@0.1.1

### `kask add` asks which skills to add

In an interactive terminal, adding a multi-skill repository without `-s`, `#skill`, or `--all` now asks whether to add every skill (same as `--all`, following new skills on `kask update`) or choose skills in a fuzzy picker. Scripts, CI, and `--json` runs still add every skill without asking.

### Cleaner interactive output

- `add`, `list`, and `search` show one aligned line per skill with descriptions trimmed to the terminal width, instead of full descriptions and tree digests.
- `use` shows how to invoke each activated skill in one compact block instead of a prompt-picker line per skill per agent.
- `status` drops the per-agent discovery notes and digest column, and `outdated` shows short commits.
- `add`, `update`, `outdated`, `install`, and `vault restore` show a spinner while they fetch (interactive terminals only; `--json` output is unchanged).

### `kask list` and `kask search` collapse identical skills

When several repositories in your vault ship byte-identical copies of a skill, `kask list` and `kask search` now show it once and note the other sources (`also in owner/repo`). In `kask list`, repository headers say how many of their skills are already listed above; in `kask search`, `--limit` counts distinct skills. `--json` output still returns every entry.

### Add `kask self-update`

`kask self-update` updates kask to the latest npm release using the package manager it was installed with (npm, pnpm, Bun, or Yarn global installs). Pass `--dry-run` to preview the detected install method and command. Runs through `npx`, source checkouts, and project-local installs fail with `SELF_UPDATE_FAILED` and a hint on how to update instead.

### `kask add` accepts skills whose folder name differs from their `name`

Skills are now added under the `name` their `SKILL.md` declares, even when the source folder is named differently (for example, `skills/react-best-practices` declaring `vercel-react-best-practices`), matching `npx skills`. Previously kask skipped these as invalid, so `kask add vercel-labs/agent-skills` found 5 of its 9 skills. Projected folders in `.agents/skills/` are still named after the skill, and `kask add` notes each renamed folder and warns when two folders declare the same name.
