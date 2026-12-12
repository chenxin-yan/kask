---
packages:
  "@chocockc/kask": patch
---

## Fixes

- Support subpath well-known Agent Skills discovery URLs (such as `https://craftwork.design/skills/swiftui-pro`, single-segment non-git `http(s)://` URLs, and direct subpath `/.well-known/agent-skills/` or `/.well-known/skills/` URLs) across `add`, `use`, `unuse`, `outdated`, `update`, `upgrade`, `install --frozen`, `vault restore`, `doctor`, and router packs.
- For non-known-git-host `http(s)://` URLs without `.git`, `@ref`, or credentials, `kask add` probes `<url>/.well-known/agent-skills/index.json` (and `/.well-known/skills/index.json`) before falling back to `git clone`, while enforcing strict trust allowlists and subpath artifact scoping before network access.
