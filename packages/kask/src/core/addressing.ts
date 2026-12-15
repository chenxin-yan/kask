import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { KaskError } from "./errors";
import { expandTilde } from "./paths";
import { sanitizeSkillName } from "./spec";
import { trimChar } from "./text";
import { getOwn } from "../schemas";
import {
  BARE_DOMAIN_RE,
  isHostLikeSegment,
  parseHttpWellKnown,
  parseSchemelessWellKnown,
  resolveGitOrWellKnownKey,
  WELL_KNOWN_REPO,
  wellKnownSource,
} from "./well-known-address";
import type { RuntimeEnv, VaultLock } from "../types";

export type ParsedSource =
  | {
      kind: "preset";
      presetName: string;
    }
  | {
      kind: "local";
      localPath: string;
      repoKey: string;
      owner: "_local";
      repo: string;
      host: "local";
      locator: string;
      ref: string;
      skillName?: string;
    }
  | {
      kind: "git";
      repoKey: string;
      host: string;
      owner: string;
      repo: string;
      locator: string;
      ref?: string;
      skillName?: string;
    }
  | {
      kind: "well-known";
      repoKey: string;
      host: string;
      owner: string;
      repo: typeof WELL_KNOWN_REPO;
      locator: string;
      skillName?: string;
    }
  | {
      kind: "shorthand";
      ownerHint?: string;
      skillName: string;
    };

function stripGitSuffix(name: string) {
  return name.endsWith(".git") ? name.slice(0, -4) : name;
}

function splitSkillFragment(input: string) {
  const hashIdx = input.indexOf("#");

  if (hashIdx === -1) return { base: input };

  const base = input.slice(0, hashIdx);
  const skillName = input.slice(hashIdx + 1).trim();

  if (!skillName) {
    throw new KaskError("INVALID_REF", `Empty skill name after "#" in "${input}".`);
  }

  return { base, skillName };
}

function splitRefSuffix(base: string) {
  const schemeEnd = base.indexOf("://");
  let searchFrom = 0;

  if (schemeEnd !== -1) {
    const pathStart = base.indexOf("/", schemeEnd + 3);

    if (pathStart === -1) return { target: base };

    searchFrom = pathStart;
  }

  const atIdx = base.indexOf("@", searchFrom);

  if (atIdx <= 0) return { target: base };

  const target = base.slice(0, atIdx);
  const ref = base.slice(atIdx + 1).trim();

  if (schemeEnd === -1 && !target.includes("/")) {
    return { target: base };
  }

  if (!ref) {
    throw new KaskError("INVALID_REF", `Empty ref after "@" in "${base}".`);
  }

  return { target, ref };
}

function isLocalPathSpec(base: string) {
  return (
    base.startsWith("./") ||
    base.startsWith("../") ||
    base === "." ||
    base === ".." ||
    base.startsWith("/") ||
    base.startsWith("~/") ||
    base.startsWith("~\\") ||
    base.startsWith("file://") ||
    /^[a-zA-Z]:[\\/]/.test(base)
  );
}

export function parseAddress(rawInput: string, options?: { cwd?: string; env?: RuntimeEnv }) {
  const raw = rawInput.trim();

  if (!raw) {
    throw new KaskError("INVALID_REF", "Reference cannot be empty.");
  }

  if (raw.startsWith("@")) {
    const presetName = raw.slice(1).trim();

    if (!presetName || presetName.includes("/") || presetName.includes("#")) {
      throw new KaskError(
        "INVALID_REF",
        `Invalid preset reference "${raw}". Expected "@<preset-name>".`,
      );
    }

    return { kind: "preset", presetName } satisfies ParsedSource;
  }

  const { base, skillName } = splitSkillFragment(raw);
  const cwd = options?.cwd ?? process.cwd();
  const env = options?.env ?? process.env;

  if (isLocalPathSpec(base)) {
    const { target, ref } = base.startsWith("file://")
      ? splitRefSuffix(base)
      : { target: base, ref: undefined };

    let withoutScheme: string;

    if (target.startsWith("file://")) {
      try {
        withoutScheme = fileURLToPath(target);
      } catch {
        throw new KaskError("INVALID_REF", `Invalid file URL reference "${raw}".`);
      }
    } else {
      withoutScheme = expandTilde(target, env);
    }

    const absPath = resolve(cwd, withoutScheme);
    const slug = sanitizeSkillName(basename(absPath).replace(/\.git$/, ""));

    return {
      kind: "local",
      localPath: absPath,
      repoKey: `_local/${slug}`,
      owner: "_local",
      repo: slug,
      host: "local",
      locator: absPath,
      ref: ref ?? "local",
      ...(skillName !== undefined ? { skillName } : {}),
    } satisfies ParsedSource;
  }

  const scpMatch = /^([^@\s/]+)@([^:\s/]+):([^/\s]+)\/([^\s@#]+?)(?:@([^\s#]+))?$/.exec(base);

  if (scpMatch) {
    const [, user, rawHost, owner, rawRepo, ref] = scpMatch;

    if (user && rawHost && owner && rawRepo) {
      const host = rawHost.toLowerCase();
      const repo = stripGitSuffix(rawRepo);
      const locator = `${user}@${host}:${owner}/${repo}.git`;

      return {
        kind: "git",
        repoKey: `${host}/${owner}/${repo}`,
        host,
        owner,
        repo,
        locator,
        ...(ref !== undefined ? { ref } : {}),
        ...(skillName !== undefined ? { skillName } : {}),
      } satisfies ParsedSource;
    }
  }

  if (BARE_DOMAIN_RE.test(base)) {
    return wellKnownSource(URL.parse(`https://${base}`), raw, undefined, skillName);
  }

  if (/^(?:https?|ssh|git):\/\//i.test(base)) {
    const { target, ref } = splitRefSuffix(base);
    let url: URL;

    try {
      url = new URL(target);
    } catch {
      throw new KaskError("INVALID_REF", `Invalid URL reference "${raw}".`);
    }

    const wellKnown = parseHttpWellKnown(url, raw, ref, skillName);

    if (wellKnown) return wellKnown;

    const host = url.hostname.toLowerCase();

    const segments = trimChar(url.pathname, "/").split("/").filter(Boolean);

    const lastSegment = segments.at(-1);

    if (segments.length < 2 || !lastSegment) {
      throw new KaskError("INVALID_REF", `Git URL "${raw}" must contain at least owner/repo.`);
    }

    const repo = stripGitSuffix(lastSegment);
    const owner = segments.slice(0, -1).join("/");

    const userInfo = url.username
      ? `${url.username}${url.password ? `:${url.password}` : ""}@`
      : "";

    const cleanUrl = `${url.protocol}//${userInfo}${url.host}/${owner}/${repo}.git`;

    return {
      kind: "git",
      repoKey: `${host}/${owner}/${repo}`,
      host,
      owner,
      repo,
      locator: cleanUrl,
      ...(ref !== undefined ? { ref } : {}),
      ...(skillName !== undefined ? { skillName } : {}),
    } satisfies ParsedSource;
  }

  if (!base.includes("/") && skillName) {
    return {
      kind: "shorthand",
      ownerHint: base,
      skillName,
    } satisfies ParsedSource;
  }

  if (!base.includes("/") && !skillName) {
    if (base.includes("@")) {
      throw new KaskError(
        "INVALID_REF",
        `Cannot pin ref "@..." on a bare skill shorthand "${raw}". Specify <owner>/<repo>@<ref>#<skill>.`,
      );
    }

    return {
      kind: "shorthand",
      skillName: base,
    } satisfies ParsedSource;
  }

  const { target, ref } = splitRefSuffix(base);
  const parts = target.split("/").filter(Boolean);

  if (parts.length === 2) {
    const [owner, rawRepo] = parts as [string, string];
    const repo = stripGitSuffix(rawRepo);

    if (owner === "_local") {
      return {
        kind: "local",
        localPath: "",
        repoKey: `_local/${repo}`,
        owner: "_local",
        repo,
        host: "local",
        locator: `_local/${repo}`,
        ref: ref ?? "local",
        ...(skillName !== undefined ? { skillName } : {}),
      } satisfies ParsedSource;
    }

    return {
      kind: "git",
      repoKey: `github.com/${owner}/${repo}`,
      host: "github.com",
      owner,
      repo,
      locator: `https://github.com/${owner}/${repo}.git`,
      ...(ref !== undefined ? { ref } : {}),
      ...(skillName !== undefined ? { skillName } : {}),
    } satisfies ParsedSource;
  }

  if (parts.length >= 3) {
    const first = parts[0];
    const last = parts.at(-1);

    const wellKnown = parseSchemelessWellKnown(parts, raw, ref, skillName);

    if (wellKnown) return wellKnown;

    if (first && last && isHostLikeSegment(first)) {
      const host = first.toLowerCase();
      const repo = stripGitSuffix(last);
      const owner = parts.slice(1, -1).join("/");

      return {
        kind: "git",
        repoKey: `${host}/${owner}/${repo}`,
        host,
        owner,
        repo,
        locator: `https://${host}/${owner}/${repo}.git`,
        ...(ref !== undefined ? { ref } : {}),
        ...(skillName !== undefined ? { skillName } : {}),
      } satisfies ParsedSource;
    }

    throw new KaskError(
      "INVALID_REF",
      `Invalid reference "${raw}". Use "<owner>/<repo>#<skill>" (use "#" to separate skill name from repo, not "/").`,
    );
  }

  throw new KaskError("INVALID_REF", `Could not parse reference "${raw}".`);
}

interface ResolvedVaultTarget {
  kind: "skill" | "repo";
  repoKey: string;
  skillName?: string;
}

export function resolveVaultRef(
  rawRef: string,
  vault: VaultLock,
  options?: { cwd?: string; env?: RuntimeEnv },
) {
  let parsed: ParsedSource = parseAddress(rawRef, options);

  if (
    parsed.kind === "well-known" &&
    parsed.skillName &&
    !getOwn(vault.repos, parsed.repoKey) &&
    BARE_DOMAIN_RE.test(rawRef.trim().split("#")[0] ?? "")
  ) {
    parsed = {
      kind: "shorthand",
      ownerHint: rawRef.trim().split("#")[0] ?? "",
      skillName: parsed.skillName,
    };
  }

  if (parsed.kind === "preset") {
    throw new KaskError("INVALID_REF", `Preset "${rawRef}" must be expanded before vault lookup.`);
  }

  if (parsed.kind === "shorthand") {
    const matches: Array<{ repoKey: string; skillName: string }> = [];

    for (const [repoKey, repoRec] of Object.entries(vault.repos)) {
      if (parsed.ownerHint && repoRec.owner !== parsed.ownerHint && repoKey !== parsed.ownerHint) {
        continue;
      }

      if (getOwn(repoRec.skills, parsed.skillName)) {
        matches.push({ repoKey, skillName: parsed.skillName });
      }
    }

    if (matches.length === 0 && !parsed.ownerHint) {
      const localKey = `_local/${parsed.skillName}`;
      const localRepo = getOwn(vault.repos, localKey);

      if (localRepo && getOwn(localRepo.skills, parsed.skillName)) {
        return {
          kind: "skill",
          repoKey: localKey,
          skillName: parsed.skillName,
        } satisfies ResolvedVaultTarget;
      }

      throw new KaskError(
        "NOT_FOUND",
        `Skill "${rawRef}" was not found in the local vault. Run \`kask list\` to see available skills.`,
      );
    }

    if (matches.length === 1) {
      const match = matches[0];

      if (match) {
        return {
          kind: "skill",
          repoKey: match.repoKey,
          skillName: match.skillName,
        } satisfies ResolvedVaultTarget;
      }
    }

    if (matches.length > 1) {
      const candidates = matches.map((m) => `${m.repoKey}#${m.skillName}`).sort();

      throw new KaskError(
        "AMBIGUOUS_REF",
        `Ambiguous reference "${rawRef}" matches multiple skills in the vault:\n${candidates.map((c) => `  - ${c}`).join("\n")}\nSpecify the full <owner>/<repo>#<skill> reference.`,
        { details: { ref: rawRef, candidates } },
      );
    }

    throw new KaskError("NOT_FOUND", `Skill "${rawRef}" was not found in the local vault.`);
  }

  let matchedRepoKey = parsed.repoKey;

  if (parsed.kind === "local" && parsed.localPath) {
    const targetLocator = resolve(parsed.localPath);

    for (const [key, rec] of Object.entries(vault.repos)) {
      if (rec.host === "local" && resolve(rec.source) === targetLocator) {
        matchedRepoKey = key;

        break;
      }
    }
  }

  if (parsed.kind === "git") {
    matchedRepoKey = resolveGitOrWellKnownKey(matchedRepoKey, rawRef, (key, locator) => {
      const rec = getOwn(vault.repos, key);

      return Boolean(rec && (!locator || rec.source === locator));
    });
  }

  const repoRec = getOwn(vault.repos, matchedRepoKey);

  if (!repoRec) {
    throw new KaskError(
      "NOT_FOUND",
      `Repository "${matchedRepoKey}" is not in the local vault. Run \`kask add ${rawRef}\` first.`,
      { details: { repoKey: matchedRepoKey } },
    );
  }

  if (parsed.skillName) {
    if (!getOwn(repoRec.skills, parsed.skillName)) {
      const available = Object.keys(repoRec.skills).sort();

      throw new KaskError(
        "NOT_FOUND",
        `Skill "${parsed.skillName}" is not installed in vault repo "${matchedRepoKey}". Installed: ${available.join(", ") || "(none)"}.`,
        { details: { repoKey: matchedRepoKey, skillName: parsed.skillName, available } },
      );
    }

    return {
      kind: "skill",
      repoKey: matchedRepoKey,
      skillName: parsed.skillName,
    } satisfies ResolvedVaultTarget;
  }

  return { kind: "repo", repoKey: matchedRepoKey } satisfies ResolvedVaultTarget;
}

export function formatCanonicalSkillId(repoKey: string, skillName: string) {
  return `${repoKey}#${skillName}`;
}
