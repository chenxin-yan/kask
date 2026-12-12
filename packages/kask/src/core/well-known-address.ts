import type { ParsedSource } from "./addressing";
import { KaskError } from "./errors";

export const WELL_KNOWN_OWNER = ".well-known";
export const WELL_KNOWN_REPO = "agent-skills";

const WELL_KNOWN_SUBPATH_RE = /^(.*?)\/\.well-known\/(?:agent-)?skills(?:\/|$)/;

export const BARE_DOMAIN_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9](?::\d+)?$/i;

const KNOWN_GIT_HOSTS = new Set([
  "github.com",
  "www.github.com",
  "gitlab.com",
  "www.gitlab.com",
  "bitbucket.org",
  "www.bitbucket.org",
  "codeberg.org",
  "www.codeberg.org",
  "git.sr.ht",
]);

function isKnownGitHost(hostname: string) {
  return KNOWN_GIT_HOSTS.has(hostname.toLowerCase());
}

export function isHostLikeSegment(segment: string) {
  return (
    segment.includes(".") ||
    segment.toLowerCase() === "localhost" ||
    /^localhost:\d+$/i.test(segment)
  );
}

export function isWellKnownOwner(owner: string) {
  return owner === WELL_KNOWN_OWNER || owner.endsWith(`/${WELL_KNOWN_OWNER}`);
}

export function wellKnownSubpathPrefix(owner: string) {
  if (owner === WELL_KNOWN_OWNER) return "";

  if (owner.endsWith(`/${WELL_KNOWN_OWNER}`)) {
    return owner.slice(0, -(WELL_KNOWN_OWNER.length + 1));
  }

  return "";
}

function isSafeWellKnownSegment(segment: string) {
  if (
    !segment ||
    segment === "." ||
    segment === ".." ||
    segment.toLowerCase() === WELL_KNOWN_OWNER ||
    segment.includes("/") ||
    segment.includes("\\") ||
    segment.includes("\0") ||
    segment.includes("?")
  ) {
    return false;
  }

  try {
    const decoded = decodeURIComponent(segment);

    return (
      decoded !== "" &&
      decoded !== "." &&
      decoded !== ".." &&
      decoded.toLowerCase() !== WELL_KNOWN_OWNER &&
      !decoded.includes("/") &&
      !decoded.includes("\\") &&
      !decoded.includes("\0")
    );
  } catch {
    return false;
  }
}

export function normalizeWellKnownSegments(pathname: string) {
  const trimmed = pathname.replace(/^\/+|\/+$/g, "");

  if (!trimmed) return [] as string[];

  const segments = trimmed.split("/").filter(Boolean);

  if (!segments.every(isSafeWellKnownSegment)) return null;

  return segments;
}

function extractWellKnownSubpath(pathname: string) {
  if (pathname === "/") return "";

  const match = WELL_KNOWN_SUBPATH_RE.exec(pathname);

  if (!match) return null;

  return match[1] ?? "";
}

function isDirectWellKnownSingleSegment(url: URL, segments: ReadonlyArray<string>) {
  const seg = segments[0];

  return Boolean(
    segments.length === 1 &&
    seg &&
    !url.username &&
    !url.password &&
    !isKnownGitHost(url.hostname) &&
    !seg.toLowerCase().endsWith(".git"),
  );
}

export function parseHttpWellKnown(
  url: URL,
  raw: string,
  ref: string | undefined,
  skillName?: string,
) {
  if (!/^https?:$/.test(url.protocol)) return null;

  const subpath = extractWellKnownSubpath(url.pathname);

  if (subpath !== null) {
    return wellKnownSource(url, raw, ref, skillName, subpath);
  }

  const segments = url.pathname
    .replace(/^\/+|\/+$/g, "")
    .split("/")
    .filter(Boolean);

  if (isDirectWellKnownSingleSegment(url, segments)) {
    return wellKnownSource(url, raw, ref, skillName, `/${segments[0]}`);
  }

  return null;
}

export function parseSchemelessWellKnown(
  parts: ReadonlyArray<string>,
  raw: string,
  ref: string | undefined,
  skillName?: string,
) {
  const first = parts[0];

  if (!first) return null;

  const rawRest = `/${parts.slice(1).join("/")}`;
  const rawSubpath = extractWellKnownSubpath(rawRest);

  if (rawSubpath === null) return null;

  const originUrl = URL.parse(`https://${first}`);

  if (
    !originUrl ||
    originUrl.pathname !== "/" ||
    originUrl.search ||
    originUrl.hash ||
    originUrl.username ||
    originUrl.password
  ) {
    throw new KaskError("INVALID_REF", `Invalid well-known source "${raw}": expected a host name.`);
  }

  if (rawRest.includes("?") || normalizeWellKnownSegments(rawSubpath) === null) {
    throw new KaskError(
      "INVALID_REF",
      `Invalid well-known source "${raw}": path contains unsafe segments.`,
    );
  }

  const fullUrl = URL.parse(`https://${first}${rawSubpath || "/"}`);

  if (!fullUrl || fullUrl.search || fullUrl.hash) {
    throw new KaskError("INVALID_REF", `Invalid well-known source "${raw}": expected a host name.`);
  }

  const canonicalSubpath = fullUrl.pathname === "/" ? "" : fullUrl.pathname;

  return wellKnownSource(fullUrl, raw, ref, skillName, canonicalSubpath);
}

export function wellKnownSource(
  url: URL | null,
  raw: string,
  ref: string | undefined,
  skillName?: string,
  basePath = "",
) {
  if (ref !== undefined) {
    throw new KaskError(
      "INVALID_REF",
      `Cannot pin ref "@${ref}" on well-known source "${raw}"; skills are pinned by their published digest.`,
    );
  }

  if (!url || url.username || url.password) {
    throw new KaskError("INVALID_REF", `Invalid well-known source "${raw}": expected a host name.`);
  }

  const segments = normalizeWellKnownSegments(basePath);

  if (segments === null) {
    throw new KaskError(
      "INVALID_REF",
      `Invalid well-known source "${raw}": path contains unsafe segments.`,
    );
  }

  const host = url.host.toLowerCase();
  const prefix = segments.join("/");
  const owner = prefix ? `${prefix}/${WELL_KNOWN_OWNER}` : WELL_KNOWN_OWNER;
  const locator = prefix ? `${url.protocol}//${host}/${prefix}` : `${url.protocol}//${host}`;

  return {
    kind: "well-known",
    repoKey: `${host}/${owner}/${WELL_KNOWN_REPO}`,
    host,
    owner,
    repo: WELL_KNOWN_REPO,
    locator,
    ...(skillName !== undefined ? { skillName } : {}),
  } satisfies ParsedSource;
}

export function parseSubpathWellKnownCandidate(rawInput: string) {
  const raw = rawInput.trim();

  if (!raw) return null;

  const hashIdx = raw.indexOf("#");
  const base = hashIdx === -1 ? raw : raw.slice(0, hashIdx);
  const skillName = hashIdx === -1 ? undefined : raw.slice(hashIdx + 1).trim();

  if (hashIdx !== -1 && !skillName) return null;

  if (!/^https?:\/\//i.test(base)) return null;

  const schemeEnd = base.indexOf("://");
  const pathStart = base.indexOf("/", schemeEnd + 3);

  if (pathStart === -1 || base.indexOf("@", pathStart) > 0) return null;

  const url = URL.parse(base);

  if (
    !url ||
    (url.protocol !== "https:" && url.protocol !== "http:") ||
    url.username ||
    url.password ||
    isKnownGitHost(url.hostname) ||
    extractWellKnownSubpath(url.pathname) !== null
  ) {
    return null;
  }

  const segments = normalizeWellKnownSegments(url.pathname);

  if (!segments || segments.length < 2) return null;

  const lastSegment = segments.at(-1);

  if (!lastSegment || lastSegment.toLowerCase().endsWith(".git")) return null;

  return wellKnownSource(url, raw, undefined, skillName, `/${segments.join("/")}`);
}

function isSchemelessHostPath(rawInput: string) {
  const raw = rawInput.trim();

  if (!raw) return false;

  const hashIdx = raw.indexOf("#");
  const base = hashIdx === -1 ? raw : raw.slice(0, hashIdx);

  if (base.includes("://") || base.includes("@")) return false;

  const parts = base.split("/").filter(Boolean);
  const first = parts[0];
  const last = parts.at(-1);

  if (parts.length < 3 || !first || !last) return false;

  if (last.toLowerCase().endsWith(".git")) return false;

  const hostOnly = first.replace(/:\d+$/, "");

  if (isKnownGitHost(hostOnly)) return false;

  return isHostLikeSegment(first);
}

function findWellKnownFallbackKey(
  gitRepoKey: string,
  rawInput: string,
  matchRepo: (key: string, expectedLocator?: string) => boolean,
) {
  const candidate = parseSubpathWellKnownCandidate(rawInput);

  if (candidate) {
    return matchRepo(candidate.repoKey, candidate.locator) ? candidate.repoKey : null;
  }

  if (!isSchemelessHostPath(rawInput)) {
    return null;
  }

  const suffixed = `${gitRepoKey}/${WELL_KNOWN_OWNER}/${WELL_KNOWN_REPO}`;

  return matchRepo(suffixed) ? suffixed : null;
}

export function resolveGitOrWellKnownKey(
  gitRepoKey: string,
  rawInput: string,
  matchRepo: (key: string, expectedLocator?: string) => boolean,
) {
  const hasGit = matchRepo(gitRepoKey);
  const wellKnownKey = findWellKnownFallbackKey(gitRepoKey, rawInput, matchRepo);

  if (wellKnownKey && hasGit) {
    const candidates = [gitRepoKey, wellKnownKey].sort();

    throw new KaskError(
      "AMBIGUOUS_REF",
      `Ambiguous reference "${rawInput}" matches both a git repository and a well-known source:\n${candidates.map((c) => `  - ${c}`).join("\n")}\nSpecify the explicit ".git" URL or full well-known reference.`,
      { details: { ref: rawInput, candidates } },
    );
  }

  return wellKnownKey ?? gitRepoKey;
}
