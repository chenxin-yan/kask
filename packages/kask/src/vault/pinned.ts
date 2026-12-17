import { lstat, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { parseAddress, type ParsedSource } from "../core/addressing";
import { isWellKnownOwner, WELL_KNOWN_OWNER } from "../core/well-known-address";
import { KaskError } from "../core/errors";
import { trimEndChar } from "../core/text";
import { parseWellKnownLocator } from "./site-pins";
import type { KaskConfig } from "../types";

export async function isGitRepositoryPath(absPath: string) {
  try {
    const st = await stat(absPath);

    if (!st.isDirectory()) return false;

    const dotGit = await lstat(join(absPath, ".git")).catch(() => null);

    if (dotGit) return true;

    const head = await lstat(join(absPath, "HEAD")).catch(() => null);

    const objects = await lstat(join(absPath, "objects")).catch(() => null);

    return Boolean(head?.isFile() && objects?.isDirectory());
  } catch {
    return false;
  }
}

const SAFE_GIT_REMOTE_RE = /^(?:https?:\/\/|ssh:\/\/|git:\/\/|[^@\s/]+@[^:\s/]+:)/i;

function isPathInsideDir(canonicalRoot: string, candidate: string) {
  const rel = relative(canonicalRoot, candidate);

  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

export function assertSafeSourcePath(sourcePath: string) {
  if (sourcePath === ".") return;

  if (
    !sourcePath ||
    sourcePath.startsWith("/") ||
    sourcePath.includes("\\") ||
    sourcePath.includes("\0") ||
    isAbsolute(sourcePath)
  ) {
    throw new KaskError(
      "SECURITY_VIOLATION",
      `Invalid pinned sourcePath "${sourcePath}": must be "." or a relative POSIX path inside the source root.`,
      { details: { sourcePath } },
    );
  }

  const segments = sourcePath.split("/");

  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    throw new KaskError(
      "SECURITY_VIOLATION",
      `Invalid pinned sourcePath "${sourcePath}": path traversal segments are not allowed.`,
      { details: { sourcePath } },
    );
  }
}

export async function resolveContainedSkillDir(rootDir: string, sourcePath: string) {
  assertSafeSourcePath(sourcePath);

  const canonicalRoot = await realpath(rootDir);

  const candidate = sourcePath === "." ? canonicalRoot : resolve(canonicalRoot, sourcePath);

  if (!isPathInsideDir(canonicalRoot, candidate)) {
    throw new KaskError(
      "SECURITY_VIOLATION",
      `Pinned sourcePath "${sourcePath}" escapes source root "${canonicalRoot}".`,
      { details: { sourcePath, rootDir: canonicalRoot } },
    );
  }

  let canonicalSkillDir: string;

  try {
    canonicalSkillDir = await realpath(candidate);
  } catch {
    throw new KaskError(
      "NOT_FOUND",
      `Pinned skill path "${sourcePath}" was not found inside "${canonicalRoot}".`,
      { details: { sourcePath, rootDir: canonicalRoot } },
    );
  }

  if (!isPathInsideDir(canonicalRoot, canonicalSkillDir)) {
    throw new KaskError(
      "SECURITY_VIOLATION",
      `Pinned sourcePath "${sourcePath}" resolves to "${canonicalSkillDir}", which escapes source root "${canonicalRoot}".`,
      { details: { sourcePath, resolved: canonicalSkillDir, rootDir: canonicalRoot } },
    );
  }

  return canonicalSkillDir;
}

function normalizeAllowlistPathEntry(entry: string, caseSensitivePath: boolean) {
  if (!caseSensitivePath) return entry.toLowerCase();

  const slash = entry.indexOf("/");

  return slash === -1
    ? entry.toLowerCase()
    : `${entry.slice(0, slash).toLowerCase()}${entry.slice(slash)}`;
}

export function isTrustAllowlisted(
  trust: KaskConfig["trust"],
  source: { host: string; owner: string; repoKey: string; locator?: string | undefined },
) {
  const host = source.host.toLowerCase();
  const authority = (source.locator && URL.parse(source.locator)?.host.toLowerCase()) || host;
  const hosts = [...new Set([host, authority, URL.parse(`https://${host}`)?.hostname ?? host])];
  const caseSensitivePath = isWellKnownOwner(source.owner);
  const repoKey = normalizeAllowlistPathEntry(source.repoKey, caseSensitivePath);
  const repoPath = repoKey.startsWith(`${host}/`) ? repoKey.slice(host.length) : null;
  const owner = caseSensitivePath ? source.owner : source.owner.toLowerCase();

  const listed = (entries: string[], keys: string[], preservePathCase = false) =>
    entries.some((entry) => keys.includes(normalizeAllowlistPathEntry(entry, preservePathCase)));

  return (
    listed(trust.hosts, hosts) ||
    listed(
      trust.orgs,
      hosts.map((h) => `${h}/${owner}`),
      caseSensitivePath,
    ) ||
    listed(
      trust.repos,
      [repoKey, ...(repoPath ? hosts.map((h) => `${h}${repoPath}`) : [])],
      caseSensitivePath,
    )
  );
}

type FetchableSource = Extract<ParsedSource, { kind: "git" | "local" | "well-known" }>;

interface TrustDecision {
  trusted: boolean;
  action: "allow" | "warn" | "deny";
  reason?: string;
}

export function isLocalFilesystemLocator(locator: string | undefined) {
  if (!locator) return false;

  const trimmed = locator.trim();

  return isAbsolute(trimmed) && !SAFE_GIT_REMOTE_RE.test(trimmed);
}

export function evaluateTrust(
  source: Pick<FetchableSource, "kind" | "host" | "owner" | "repo" | "repoKey"> & {
    locator?: string | undefined;
  },
  config: KaskConfig,
) {
  if (
    ((source.kind === "local" || source.host === "local") &&
      isLocalFilesystemLocator(source.locator)) ||
    config.trust.mode === "open" ||
    isTrustAllowlisted(config.trust, source)
  ) {
    return { trusted: true, action: "allow" } satisfies TrustDecision;
  }

  const reason = `Source "${source.repoKey}" is not in trust allowlist (mode: ${config.trust.mode}).`;
  const action = config.trust.mode === "strict" ? "deny" : "warn";

  return { trusted: false, action, reason } satisfies TrustDecision;
}

function assertStrictlyTrusted(
  config: KaskConfig | undefined,
  source: { host: string; owner: string; repoKey: string; locator: string },
) {
  if (!config || config.trust.mode !== "strict") return;

  const isTrusted = isTrustAllowlisted(config.trust, source);

  if (!isTrusted) {
    throw new KaskError(
      "TRUST_DENIED",
      `Pinned source "${source.repoKey}" is not in trust allowlist (mode: strict).`,
      { details: { repoKey: source.repoKey, locator: source.locator } },
    );
  }
}

function isWithinLocatorScope(siteUrl: URL, artifactUrl: URL) {
  if (artifactUrl.origin !== siteUrl.origin) return false;

  const base = trimEndChar(siteUrl.pathname, "/");

  if (!base) return true;

  return artifactUrl.pathname === base || artifactUrl.pathname.startsWith(`${base}/`);
}

export function assertWellKnownArtifactTrusted(
  config: KaskConfig | undefined,
  siteLocator: string,
  artifactUrl: string,
) {
  if (!config || config.trust.mode !== "strict") return;

  const url = URL.parse(artifactUrl);
  const site = URL.parse(siteLocator);

  if (!url) return;

  if (site && isWithinLocatorScope(site, url)) {
    const base = trimEndChar(site.pathname, "/");
    const parsedSite = parseWellKnownLocator(base ? `${site.origin}${base}` : site.origin);

    assertStrictlyTrusted(config, {
      host: parsedSite.host,
      owner: parsedSite.owner,
      repoKey: parsedSite.repoKey,
      locator: parsedSite.locator,
    });

    return;
  }

  assertStrictlyTrusted(config, {
    host: url.host,
    owner: WELL_KNOWN_OWNER,
    repoKey: url.href,
    locator: artifactUrl,
  });
}

export async function assertValidPinnedLocator(
  source: {
    type: "git" | "local" | "well-known";
    locator: string;
    sourcePath?: string;
    host?: string;
    owner?: string;
    repo?: string;
  },
  config?: KaskConfig,
) {
  const trimmed = source.locator.trim();

  if (!trimmed || trimmed.startsWith("-") || trimmed.includes("\0")) {
    throw new KaskError(
      "SECURITY_VIOLATION",
      `Invalid pinned source locator "${source.locator}".`,
      { details: { locator: source.locator } },
    );
  }

  if (source.type === "well-known") {
    const parsed = parseWellKnownLocator(trimmed);

    assertStrictlyTrusted(config, {
      host: parsed.host,
      owner: parsed.owner,
      repoKey: parsed.repoKey,
      locator: source.locator,
    });

    if (source.sourcePath) {
      assertWellKnownArtifactTrusted(config, parsed.locator, source.sourcePath.split("#")[0] ?? "");
    }

    return;
  }

  if (source.type === "local") {
    if (!isLocalFilesystemLocator(trimmed)) {
      throw new KaskError(
        "SECURITY_VIOLATION",
        `Local pinned source locator "${source.locator}" must be an absolute path.`,
        { details: { locator: source.locator } },
      );
    }

    return;
  }

  if (!SAFE_GIT_REMOTE_RE.test(trimmed)) {
    if (isAbsolute(trimmed) && (await isGitRepositoryPath(trimmed))) {
      return;
    }

    throw new KaskError(
      "SECURITY_VIOLATION",
      `Unsupported git locator transport "${source.locator}". Only https://, http://, ssh://, git://, and SCP SSH locators are allowed.`,
      { details: { locator: source.locator } },
    );
  }

  const parsed = parseAddress(trimmed);

  if (parsed.kind !== "git") {
    throw new KaskError(
      "SECURITY_VIOLATION",
      `Pinned git locator "${source.locator}" did not parse as a git repository.`,
      { details: { locator: source.locator } },
    );
  }

  assertStrictlyTrusted(config, { ...parsed, locator: source.locator });
}
