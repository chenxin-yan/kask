import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { computeTreeDigest } from "../core/digest";
import { KaskError, throwIfAborted } from "../core/errors";
import { isValidSpecSkillName } from "../core/spec";
import { trimEndChar } from "../core/text";
import { extractSkillArchive, MAX_UNPACKED_BYTES, sniffArchiveFormat } from "./archive";

const DISCOVERY_SCHEMA_V2 = "https://schemas.agentskills.io/discovery/0.2.0/schema.json";
export const WELL_KNOWN_COMMIT = "well-known";

export const LEGACY_VERSION = "0.1.0";
const CURRENT_VERSION = "0.2.0";
const PRIMARY_INDEX_PATH = "/.well-known/agent-skills/index.json";
const LEGACY_INDEX_PATH = "/.well-known/skills/index.json";
export const MAX_INDEX_BYTES = 5 * 1024 * 1024;
const MAX_ARTIFACT_BYTES = 50 * 1024 * 1024;
const FETCH_TIMEOUT_MS = 60_000;
const MAX_REDIRECTS = 10;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
export const SHA256_RE = /^sha256:[0-9a-f]{64}$/;

export interface WellKnownEntry {
  name: string;
  description: string;
  url: string;
  pin: string;
  type?: "skill-md" | "archive";
  digest?: string;
  files?: string[];
}

export interface WellKnownIndex {
  indexUrl: string;
  version: string;
  entries: WellKnownEntry[];
  warnings: string[];
}

const IndexSchema = z.object({ $schema: z.string().optional(), skills: z.array(z.unknown()) });

const CurrentEntrySchema = z.object({
  name: z.string(),
  type: z.string(),
  description: z.string(),
  url: z.string().min(1),
  digest: z.string().regex(SHA256_RE, "must be sha256:<64 lowercase hex>"),
});

const LegacyEntrySchema = z.object({
  name: z.string(),
  description: z.string(),
  files: z.array(z.string()).min(1).max(10_000),
});

export type AssertUrl = (url: string) => void;

export function errorMessage(err: unknown) {
  return err instanceof Error ? err.message : String(err);
}

export function isHttpUrl(url: URL) {
  return url.protocol === "https:" || url.protocol === "http:";
}

function fetchErr(message: string, details: Record<string, unknown>, cause?: unknown) {
  return new KaskError("FETCH_FAILED", message, {
    ...(cause !== undefined ? { cause } : {}),
    details,
  });
}

function schemaErr(message: string, details: Record<string, unknown>, cause?: unknown) {
  return new KaskError("INVALID_SCHEMA", message, {
    ...(cause !== undefined ? { cause } : {}),
    details,
  });
}

export async function fetchBytes(
  url: string,
  maxBytes: number,
  assertUrl?: AssertUrl,
  callerSignal?: AbortSignal,
  headers?: Record<string, string>,
) {
  throwIfAborted(callerSignal);

  const timeoutSignal = AbortSignal.timeout(FETCH_TIMEOUT_MS);
  const signal = callerSignal ? AbortSignal.any([timeoutSignal, callerSignal]) : timeoutSignal;
  let currentUrl = url;

  if (assertUrl) assertUrl(currentUrl);

  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    throwIfAborted(callerSignal);

    const res = await fetch(currentUrl, {
      redirect: "manual",
      signal,
      ...(headers ? { headers } : {}),
    }).catch((err: unknown) => {
      if (callerSignal?.aborted) throw callerSignal.reason ?? err;

      throw fetchErr(
        `Could not fetch "${currentUrl}": ${errorMessage(err)}`,
        { url: currentUrl },
        err,
      );
    });

    if (REDIRECT_STATUSES.has(res.status)) {
      const location = res.headers.get("location");

      await res.body?.cancel();

      if (!location)
        throw fetchErr(`GET ${currentUrl} returned HTTP ${res.status} without a Location header.`, {
          url: currentUrl,
          status: res.status,
        });

      if (redirects === MAX_REDIRECTS)
        throw fetchErr(`GET ${url} exceeded ${MAX_REDIRECTS} redirects (last: ${currentUrl}).`, {
          url,
          currentUrl,
        });

      const next = URL.parse(location, currentUrl);

      if (!next || !isHttpUrl(next))
        throw fetchErr(`GET ${currentUrl} redirected to non-http(s) URL "${location}".`, {
          url: currentUrl,
          location,
        });

      if (assertUrl) assertUrl(next.href);

      currentUrl = next.href;

      continue;
    }

    if (!res.ok) {
      await res.body?.cancel();

      throw fetchErr(`GET ${currentUrl} returned HTTP ${res.status}.`, {
        url: currentUrl,
        status: res.status,
      });
    }

    const bytes = res.body
      ? await readLimited(res.body, currentUrl, maxBytes, callerSignal)
      : new Uint8Array();

    return { bytes, url: res.url || currentUrl };
  }

  throw fetchErr(`GET ${url} exceeded ${MAX_REDIRECTS} redirects.`, { url });
}

async function readLimited(
  body: ReadableStream<Uint8Array>,
  url: string,
  maxBytes: number,
  callerSignal?: AbortSignal,
) {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    for (let next = await reader.read(); !next.done; next = await reader.read()) {
      if (callerSignal?.aborted) {
        await reader.cancel();

        throw callerSignal.reason ?? new Error("Operation aborted.");
      }

      total += next.value.byteLength;

      if (total > maxBytes) {
        await reader.cancel();

        throw fetchErr(`"${url}" is larger than ${maxBytes} bytes.`, { url, maxBytes });
      }

      chunks.push(next.value);
    }
  } catch (err) {
    if (callerSignal?.aborted) throw callerSignal.reason ?? err;

    if (err instanceof KaskError) throw err;

    throw fetchErr(`Could not read "${url}": ${errorMessage(err)}`, { url }, err);
  }

  return new Uint8Array(Buffer.concat(chunks));
}

function isSafeRelativeFile(path: string) {
  return (
    path.length > 0 &&
    !path.startsWith("/") &&
    !/^[a-zA-Z]:/.test(path) &&
    !path.includes("\\") &&
    !path.includes("\0") &&
    path.split("/").every((s) => s !== "" && s !== "." && s !== "..")
  );
}

const KNOWN_TYPES = new Set(["skill-md", "archive"]);

function parseCurrentEntry(raw: unknown, indexUrl: string) {
  const type = z.object({ type: z.string() }).safeParse(raw).data?.type;

  if (type !== undefined && !KNOWN_TYPES.has(type))
    return { error: [`unrecognized type "${type}"`] };

  const parsed = CurrentEntrySchema.safeParse(raw);

  if (!parsed.success)
    return { error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) };

  const { name, description, url, digest } = parsed.data;
  const resolved = URL.parse(url, indexUrl);

  if (!resolved || !isHttpUrl(resolved)) return { error: [`url "${url}" is not an http(s) URL`] };

  resolved.hash = "";

  return {
    entry: {
      name,
      description,
      url: resolved.href,
      pin: resolved.href,
      type: parsed.data.type === "archive" ? "archive" : "skill-md",
      digest,
    } satisfies WellKnownEntry,
  };
}

function parseLegacyEntry(raw: unknown, indexUrl: string) {
  const parsed = LegacyEntrySchema.safeParse(raw);

  if (!parsed.success)
    return { error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) };

  const { name, description, files } = parsed.data;
  const unsafe = files.filter((f) => !isSafeRelativeFile(f));

  if (unsafe.length > 0) return { error: [`unsafe file paths: ${unsafe.join(", ")}`] };

  if (!files.includes("SKILL.md")) return { error: ["files does not include SKILL.md"] };

  const url = new URL(`${encodeURIComponent(name)}/`, indexUrl).href;

  return {
    entry: { name, description, url, pin: `${indexUrl}#${name}`, files } satisfies WellKnownEntry,
  };
}

export function parseIndex(bytes: Uint8Array, indexUrl: string) {
  let json: unknown;

  try {
    json = JSON.parse(new TextDecoder().decode(bytes));
  } catch (err) {
    throw schemaErr(
      `${indexUrl} is not valid JSON: ${errorMessage(err)}`,
      { indexUrl, reason: "not-json" },
      err,
    );
  }

  const index = IndexSchema.safeParse(json);

  if (!index.success)
    throw schemaErr(`${indexUrl} is missing a "skills" array.`, {
      indexUrl,
      reason: "missing-skills",
    });

  const schema = index.data.$schema;

  if (schema !== undefined && schema !== DISCOVERY_SCHEMA_V2)
    throw schemaErr(
      `${indexUrl} uses unrecognized discovery $schema "${schema}"; kask supports ${DISCOVERY_SCHEMA_V2}.`,
      { indexUrl, schema },
    );

  const version = schema === undefined ? LEGACY_VERSION : CURRENT_VERSION;
  const warnings: string[] = [];
  const entries: WellKnownEntry[] = [];
  const seen = new Set<string>();

  if (version === LEGACY_VERSION)
    warnings.push(
      `${indexUrl} uses the legacy v${LEGACY_VERSION} discovery format, which has no digests; kask pins its skills by tree digest.`,
    );

  for (const [i, raw] of index.data.skills.entries()) {
    const result = (version === LEGACY_VERSION ? parseLegacyEntry : parseCurrentEntry)(
      raw,
      indexUrl,
    );

    const rawName = z.object({ name: z.string() }).safeParse(raw).data?.name;
    const label = rawName === undefined ? `skills[${i}]` : `"${rawName}"`;

    const skipReason = result.error
      ? result.error.join("; ")
      : !isValidSpecSkillName(result.entry.name)
        ? `invalid skill name "${result.entry.name}"`
        : seen.has(result.entry.name)
          ? `duplicate skill name "${result.entry.name}"`
          : null;

    if (skipReason || !result.entry) {
      warnings.push(`Skipped ${label} in ${indexUrl}: ${skipReason}.`);

      continue;
    }

    seen.add(result.entry.name);

    entries.push(result.entry);
  }

  return { indexUrl, version, entries, warnings } satisfies WellKnownIndex;
}

const MISSING_INDEX_STATUSES = new Set([403, 404, 410]);

function isMissingIndex(err: unknown) {
  return (
    err instanceof KaskError &&
    (MISSING_INDEX_STATUSES.has(Number(err.details?.["status"])) ||
      err.details?.["reason"] === "not-json" ||
      err.details?.["reason"] === "missing-skills")
  );
}

export async function loadWellKnownIndex(
  locator: string,
  assertUrl?: AssertUrl,
  signal?: AbortSignal,
) {
  throwIfAborted(signal);

  const base = trimEndChar(locator, "/");

  const probe = async (path: string, probeSignal?: AbortSignal) => {
    try {
      const fetched = await fetchBytes(`${base}${path}`, MAX_INDEX_BYTES, assertUrl, probeSignal);

      return { ok: true as const, index: parseIndex(fetched.bytes, fetched.url) };
    } catch (error) {
      return { ok: false as const, error };
    }
  };

  const legacyAbort = new AbortController();
  const legacySignal = signal ? AbortSignal.any([legacyAbort.signal, signal]) : legacyAbort.signal;
  const primaryPromise = probe(PRIMARY_INDEX_PATH, signal);
  const legacyPromise = probe(LEGACY_INDEX_PATH, legacySignal);

  const primary = await primaryPromise;

  throwIfAborted(signal);

  let index: WellKnownIndex;

  if (primary.ok || !isMissingIndex(primary.error)) {
    legacyAbort.abort();

    void legacyPromise;

    if (!primary.ok) throw primary.error;

    index = primary.index;
  } else {
    const legacy = await legacyPromise;

    throwIfAborted(signal);

    if (!legacy.ok) {
      if (!isMissingIndex(legacy.error)) throw legacy.error;

      throw new KaskError(
        "NOT_FOUND",
        `No Agent Skills discovery index found at ${base}${PRIMARY_INDEX_PATH} (${errorMessage(primary.error)} ${errorMessage(legacy.error)}).`,
        { details: { locator: base } },
      );
    }

    index = legacy.index;
  }

  if (base.startsWith("http:"))
    index.warnings.push(
      `${index.indexUrl} is served over plain HTTP, so its digests cannot detect tampering in transit.`,
    );

  return index;
}

function sha256Digest(bytes: Uint8Array) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

async function fetchVerifiedArtifact(
  entry: WellKnownEntry,
  expectedDigest: string,
  assertUrl?: AssertUrl,
  signal?: AbortSignal,
) {
  const first = await fetchBytes(entry.url, MAX_ARTIFACT_BYTES, assertUrl, signal);

  let reported = sha256Digest(first.bytes);

  if (reported === expectedDigest) return first.bytes;

  let cause: unknown;

  try {
    const retry = await fetchBytes(entry.url, MAX_ARTIFACT_BYTES, assertUrl, signal, {
      "Accept-Encoding": "identity",
    });

    reported = sha256Digest(retry.bytes);

    if (reported === expectedDigest) return retry.bytes;
  } catch (err) {
    if (signal?.aborted) throw err;

    cause = err;
  }

  throw new KaskError(
    "DIGEST_MISMATCH",
    `Artifact for "${entry.name}" at ${entry.url} has digest ${reported}, but the index publishes ${expectedDigest}.`,
    {
      ...(cause !== undefined ? { cause } : {}),
      details: { url: entry.url, expected: expectedDigest, actual: reported },
    },
  );
}

export async function materializeWellKnownSkill(
  entry: WellKnownEntry,
  destDir: string,
  assertUrl?: AssertUrl,
  signal?: AbortSignal,
) {
  throwIfAborted(signal);

  await mkdir(destDir, { recursive: true });

  if (entry.digest) {
    const bytes = await fetchVerifiedArtifact(entry, entry.digest, assertUrl, signal);

    const isArchive = entry.type ? entry.type === "archive" : sniffArchiveFormat(bytes) !== null;

    if (isArchive) await extractSkillArchive(bytes, destDir);
    else await writeFile(join(destDir, "SKILL.md"), bytes);

    return entry.digest;
  }

  let total = 0;

  for (const file of entry.files ?? []) {
    throwIfAborted(signal);

    const fileUrl = new URL(file.split("/").map(encodeURIComponent).join("/"), entry.url);
    const budget = Math.min(MAX_ARTIFACT_BYTES, MAX_UNPACKED_BYTES - total);

    if (fileUrl.origin !== new URL(entry.url).origin)
      throw new KaskError("SECURITY_VIOLATION", `Legacy skill file "${file}" leaves ${entry.url}.`);

    const { bytes } = await fetchBytes(fileUrl.href, budget, assertUrl, signal);

    total += bytes.byteLength;

    const target = join(destDir, ...file.split("/"));

    await mkdir(dirname(target), { recursive: true });

    await writeFile(target, bytes);
  }

  return computeTreeDigest(destDir);
}
