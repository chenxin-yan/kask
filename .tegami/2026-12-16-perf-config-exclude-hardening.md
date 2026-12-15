---
packages:
  "@chocockc/kask": patch
---

## Improvements

- **Faster Git & well-known fetches**: `kask update` skips full repository fetches when upstream `HEAD` is unchanged and trees are healthy; `kask vault restore` and `kask install --frozen` deduplicate pinned skills by digest and share per-repo bare fetches; `kask outdated`, `kask update`, and well-known index probing/downloads run with bounded concurrency; `gh auth token` is cached per auth context with negative caching and abort isolation.
- **Glob selectors & `--exclude` on `kask add`**: Support glob patterns (`*`, `?`, `[]`, `{a,b}`) in `--skill`/`-s` and `--exclude`, persisting exclusions for whole-repo updates while preserving explicit selections under `--pick`.
- **New `kask config` command**: Inspect and update `~/.kask/config.json` via `list`/`ls`, `get`, `set` (with `--empty`), `unset`, `path`, and `schema` (JSON Schema export).
- **Interactive & CLI polish**: Added `Ctrl+P`/`Ctrl+N` navigation in interactive prompts, clearer GitHub HTTPS vs. SSH authentication error hints, and non-blocking TTY prompt suppression under `--json`.

## Fixes

- **Well-known `Accept-Encoding: identity` retry**: Retry well-known artifact downloads once with `Accept-Encoding: identity` on `DIGEST_MISMATCH` to recover from proxy/CDN recompression.
- **Antigravity detection**: Fixed false positives/negatives across Antigravity config layouts and kept global-only adapter linking strictly scoped to global mode.
- **Terminal escape sanitization**: Sanitize ANSI/OSC/control sequences across human-facing CLI output, spinners, errors, and unknown-command diagnostics while keeping `--json` and MCP output raw.
- **Discovery, frontmatter & immutability hardening**: Tolerate leading HTML comments/blank lines and unquoted colons in `SKILL.md` frontmatter (surfacing active-skill warnings in `kask doctor`), align catalog-directory discovery (`skills/dist/`, `skills/target/`, root `skills` repos) between Git and local scans, quote YAML-ambiguous generated router names, protect immutable store trees against case-variant collisions (`Kask-Skills/`, `Agents/`, lowercase `skill.md`), and enforce strict trust on Git HTTP redirects (`http.followRedirects=false`) and `Object.hasOwn` key lookups.
