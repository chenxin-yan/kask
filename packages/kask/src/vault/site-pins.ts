import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KaskError, throwIfAborted } from "../core/errors";
import { putTree } from "../core/store";
import {
  normalizeWellKnownSegments,
  WELL_KNOWN_OWNER,
  WELL_KNOWN_REPO,
} from "../core/well-known-address";
import { assertValidPinnedLocator, assertWellKnownArtifactTrusted } from "./pinned";
import {
  type AssertUrl,
  errorMessage,
  fetchBytes,
  isHttpUrl,
  LEGACY_VERSION,
  loadWellKnownIndex,
  MAX_INDEX_BYTES,
  materializeWellKnownSkill,
  parseIndex,
  SHA256_RE,
  type WellKnownEntry,
} from "./well-known";
import type { KaskConfig, RuntimeEnv, VaultRepoRecord } from "../types";

export function parseWellKnownLocator(locator: string) {
  const url = URL.parse(locator);

  if (!url || !isHttpUrl(url) || url.username || url.password || url.search || url.hash) {
    throw new KaskError(
      "SECURITY_VIOLATION",
      `Invalid well-known source locator "${locator}": expected an http(s) origin or subpath URL.`,
      { details: { locator } },
    );
  }

  const segments = normalizeWellKnownSegments(url.pathname);

  if (segments === null) {
    throw new KaskError(
      "SECURITY_VIOLATION",
      `Invalid well-known source locator "${locator}": path contains unsafe segments.`,
      { details: { locator } },
    );
  }

  const prefix = segments.join("/");
  const canonical = prefix ? `${url.origin}/${prefix}` : url.origin;

  if (canonical !== locator) {
    throw new KaskError(
      "SECURITY_VIOLATION",
      `Invalid well-known source locator "${locator}": expected a canonical http(s) URL.`,
      { details: { locator } },
    );
  }

  const host = url.host.toLowerCase();
  const owner = prefix ? `${prefix}/${WELL_KNOWN_OWNER}` : WELL_KNOWN_OWNER;

  return {
    url,
    host,
    owner,
    repoKey: `${host}/${owner}/${WELL_KNOWN_REPO}`,
    locator: canonical,
  };
}

function isLegacySourcePath(sourcePath: string) {
  return sourcePath.includes("#");
}

function invalidPin(sourcePath: string, commitSha: string) {
  return new KaskError(
    "SECURITY_VIOLATION",
    `Invalid pinned well-known artifact "${sourcePath}" (${commitSha}).`,
    { details: { sourcePath, commitSha } },
  );
}

async function resolvePinnedEntry(
  source: { commitSha: string; sourcePath: string },
  assertUrl: AssertUrl | undefined,
  signal?: AbortSignal,
) {
  const [base = "", name = ""] = source.sourcePath.split("#");
  const url = URL.parse(base);

  if (!url || !isHttpUrl(url) || !SHA256_RE.test(source.commitSha)) {
    throw invalidPin(source.sourcePath, source.commitSha);
  }

  if (!isLegacySourcePath(source.sourcePath)) {
    return {
      name: url.href,
      description: "",
      url: url.href,
      pin: url.href,
      digest: source.commitSha,
    } satisfies WellKnownEntry;
  }

  const fetched = await fetchBytes(url.href, MAX_INDEX_BYTES, assertUrl, signal);

  const index = parseIndex(fetched.bytes, fetched.url);
  const entry = index.version === LEGACY_VERSION && index.entries.find((e) => e.name === name);

  if (!entry) {
    throw new KaskError(
      "NOT_FOUND",
      `Pinned skill "${name}" is no longer listed in ${index.indexUrl}.`,
      { details: { sourcePath: source.sourcePath } },
    );
  }

  return entry;
}

export async function fetchPinnedWellKnownTree(
  source: { locator: string; commitSha: string; sourcePath: string },
  expectedDigest: string | undefined,
  env: RuntimeEnv,
  options?: { repair?: boolean; assertUrl?: AssertUrl; signal?: AbortSignal },
) {
  parseWellKnownLocator(source.locator);

  const entry = await resolvePinnedEntry(source, options?.assertUrl, options?.signal);

  const workDir = await mkdtemp(join(tmpdir(), "kask-well-known-"));

  try {
    const skillDir = join(workDir, "skill");

    await materializeWellKnownSkill(entry, skillDir, options?.assertUrl, options?.signal);

    return await putTree(skillDir, env, {
      ...(expectedDigest ? { expectedDigest } : {}),
      ...(options?.repair ? { repair: true } : {}),
    });
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

async function latestLegacyDigests(
  entries: WellKnownEntry[],
  names: string[],
  assertUrl?: AssertUrl,
  signal?: AbortSignal,
) {
  const workDir = await mkdtemp(join(tmpdir(), "kask-well-known-"));

  try {
    const digests = new Map<string, string>();

    for (const entry of entries.filter((e) => names.includes(e.name))) {
      throwIfAborted(signal);

      digests.set(
        entry.name,
        await materializeWellKnownSkill(entry, join(workDir, entry.name), assertUrl, signal),
      );
    }

    return digests;
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

export async function checkWellKnownUpstream(
  repoRec: VaultRepoRecord,
  options?: { config?: KaskConfig | undefined; signal?: AbortSignal | undefined },
) {
  try {
    await assertValidPinnedLocator(
      { type: "well-known", locator: repoRec.source },
      options?.config,
    );

    const locator = parseWellKnownLocator(repoRec.source).locator;

    const assertUrl: AssertUrl = (url) =>
      assertWellKnownArtifactTrusted(options?.config, locator, url);

    const index = await loadWellKnownIndex(locator, assertUrl, options?.signal);

    const installed = Object.values(repoRec.skills);
    const pins = new Map(index.entries.map((e) => [e.name, e.pin]));

    const latest =
      index.version === LEGACY_VERSION
        ? await latestLegacyDigests(
            index.entries,
            installed.map((s) => s.name),
            assertUrl,
            options?.signal,
          )
        : new Map(index.entries.map((e) => [e.name, e.digest ?? ""]));

    const excluded = new Set(repoRec.excludedSkills ?? []);

    const unseen =
      repoRec.selection === "all" &&
      index.entries.some((e) => !Object.hasOwn(repoRec.skills, e.name) && !excluded.has(e.name));

    const upToDate =
      !unseen &&
      index.version === repoRec.ref &&
      installed.every(
        (s) => latest.get(s.name) === s.commitSha && pins.get(s.name) === s.sourcePath,
      );

    return {
      latestSha: null as string | null,
      status: upToDate ? ("up-to-date" as const) : ("update-available" as const),
    };
  } catch (err) {
    if (options?.signal?.aborted) throw err;

    return {
      latestSha: null as string | null,
      status: "error" as const,
      error: errorMessage(err),
    };
  }
}
