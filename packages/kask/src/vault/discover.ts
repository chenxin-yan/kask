import { lstat, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import type { ParsedSource } from "../core/addressing";
import { mapWithConcurrency } from "../core/concurrency";
import { KaskError, throwIfAborted } from "../core/errors";
import { getTreeDir, toPosixPath } from "../core/paths";
import { extractSkillTags, parseSkillMarkdown, validateSkillDirectory } from "../core/spec";
import { putTree, verifyTree } from "../core/store";
import { getOwn } from "../schemas";
import { fetchGitRepoToTemp } from "./git/index";
import { isRootSkillsContainer, MAX_DISCOVERY_DEPTH, shouldSkipDiscoveryChild } from "./git/tree";
import {
  assertValidPinnedLocator,
  assertWellKnownArtifactTrusted,
  isGitRepositoryPath,
} from "./pinned";
import { parseWellKnownLocator } from "./site-pins";
import {
  errorMessage,
  loadWellKnownIndex,
  materializeWellKnownSkill,
  WELL_KNOWN_COMMIT,
  type AssertUrl,
  type WellKnownEntry,
  type WellKnownIndex,
} from "./well-known";
import type { KaskConfig, RuntimeEnv, SpecValidationResult, VaultSkillRecord } from "../types";

type FetchableSource = Extract<ParsedSource, { kind: "git" | "local" | "well-known" }>;

export interface DiscoveredSkill {
  name: string;
  sourcePath: string;
  absDir: string;
  description: string;
  hasScripts: boolean;
  hasNativeInvocationFeatures: boolean;
  nativeInvocationReasons: string[];
  tags: string[];
  body: string;
  warnings: string[];
  version?: string;
}

function toDiscoveredSkill(
  parsed: NonNullable<SpecValidationResult["parsed"]>,
  validation: SpecValidationResult,
  sourcePath: string,
  absDir: string,
) {
  return {
    name: parsed.frontmatter.name,
    sourcePath,
    absDir,
    description: parsed.frontmatter.description,
    hasScripts: validation.hasScripts,
    hasNativeInvocationFeatures: parsed.hasNativeInvocationFeatures,
    nativeInvocationReasons: parsed.nativeInvocationReasons,
    tags: extractSkillTags(parsed.frontmatter),
    body: parsed.body,
    warnings: validation.warnings,
  } satisfies DiscoveredSkill;
}

async function discoverSkillsInDirectory(rootDir: string, rootName?: string) {
  const skills: DiscoveredSkill[] = [];
  const invalid: Array<{ path: string; errors: string[]; name?: string }> = [];
  const warnings: string[] = [];
  const seenPaths = new Map<string, string>();
  const effectiveRootName = rootName ?? basename(rootDir);

  async function scan(dir: string, depth: number, insideSkillsContainer: boolean) {
    if (depth > MAX_DISCOVERY_DEPTH) return;

    const skillMd = join(dir, "SKILL.md");

    const hasSkillMd = await lstat(skillMd)
      .then((s) => s.isFile())
      .catch(() => false);

    if (hasSkillMd) {
      const relPath = toPosixPath(relative(rootDir, dir)) || ".";

      const validation = await validateSkillDirectory(dir, { checkDirNameMatch: false });

      if (validation.valid && validation.parsed) {
        const name = validation.parsed.frontmatter.name;
        const firstPath = seenPaths.get(name);

        if (firstPath !== undefined) {
          warnings.push(
            `Skipped "${relPath}": skill name "${name}" is already used by "${firstPath}".`,
          );
        } else {
          seenPaths.set(name, relPath);

          if (relPath !== "." && basename(dir) !== name) {
            warnings.push(`Added "${relPath}" as "${name}", the name its SKILL.md declares.`);
          }

          skills.push(toDiscoveredSkill(validation.parsed, validation, relPath, dir));
        }
      } else {
        invalid.push({ path: relPath, errors: validation.errors });
      }

      if (relPath !== ".") return;
    }

    let entries: string[];

    try {
      entries = (await readdir(dir)).sort();
    } catch {
      return;
    }

    let effectiveInsideSkills = insideSkillsContainer;

    if (depth === 0 && effectiveRootName.toLowerCase() === "skills") {
      const nested = entries.filter((e) => e.toLowerCase() === "skills");

      const nestedStats = await Promise.all(
        nested.map((e) => lstat(join(dir, e)).catch(() => null)),
      );

      effectiveInsideSkills = isRootSkillsContainer(
        effectiveRootName,
        nestedStats.some((st) => st?.isDirectory()),
      );
    }

    const childContext = {
      insideSkillsContainer: effectiveInsideSkills,
      parentHasSkillMd: hasSkillMd,
    };

    for (const entry of entries) {
      if (shouldSkipDiscoveryChild(entry, childContext)) continue;

      const full = join(dir, entry);

      const st = await lstat(full).catch(() => null);

      if (st?.isDirectory())
        await scan(full, depth + 1, effectiveInsideSkills || entry.toLowerCase() === "skills");
    }
  }

  await scan(rootDir, 0, false);

  skills.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  return { skills, invalid, warnings };
}

export async function detectInstalledRouterSkill(
  skills: Record<string, VaultSkillRecord>,
  owner: string | undefined,
  env: RuntimeEnv = process.env,
) {
  const records = Object.values(skills).sort((a, b) =>
    a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
  );

  if (records.length < 2) return null;

  const skillNames = records.map((s) => s.name);
  let bestCandidate: { name: string; score: number } | null = null;

  for (const rec of records) {
    const raw = await readFile(join(getTreeDir(rec.treeDigest, env), "SKILL.md"), "utf8").catch(
      () => null,
    );

    const parsed = raw ? parseSkillMarkdown(raw).parsed : undefined;
    const desc = parsed?.frontmatter.description ?? rec.description;
    const text = `${desc}\n${parsed?.body ?? ""}`.toLowerCase();
    const otherNames = skillNames.filter((n) => n !== rec.name);
    const referencedCount = otherNames.filter((other) => text.includes(other.toLowerCase())).length;
    let score = referencedCount >= 2 ? referencedCount * 10 : 0;

    if (
      rec.name.startsWith("ask-") ||
      rec.name.endsWith("-router") ||
      rec.name === "router" ||
      (owner && rec.name === owner.toLowerCase())
    )
      score += 15;

    if (rec.sourcePath === ".") score += 10;

    if (score >= 20 && (!bestCandidate || score > bestCandidate.score))
      bestCandidate = { name: rec.name, score };
  }

  return bestCandidate?.name ?? null;
}

interface FetchedRepoResult {
  repoKey: string;
  sourceType: "git" | "local" | "well-known";
  locator: string;
  host: string;
  owner: string;
  repo: string;
  ref: string;
  commitSha: string;
  skills: DiscoveredSkill[];
  availableSkills: string[];
  invalidSkills: Array<{ path: string; errors: string[]; name?: string }>;
  discoveryWarnings: string[];
  cleanup: () => Promise<void>;
}

interface FetchSourceOptions {
  sparsePaths?: string[];
  env?: RuntimeEnv;
  only?: string[];
  known?: Record<string, VaultSkillRecord>;
  config?: KaskConfig;
  skipFailedSkills?: boolean;
  exclude?: string[];
  preloadedIndex?: WellKnownIndex;
  signal?: AbortSignal | undefined;
}

interface WellKnownLoadContext {
  workDir: string;
  cachedByDigest: Map<string, VaultSkillRecord>;
  env: RuntimeEnv;
  assertUrl: AssertUrl;
  signal?: AbortSignal | undefined;
}

async function loadWellKnownSkill(entry: WellKnownEntry, ctx: WellKnownLoadContext) {
  throwIfAborted(ctx.signal);

  const cached = entry.digest ? ctx.cachedByDigest.get(entry.digest) : undefined;

  const reuse =
    cached?.name === entry.name && (await verifyTree(cached.treeDigest, ctx.env).then((v) => v.ok));

  const absDir = reuse ? getTreeDir(cached.treeDigest, ctx.env) : join(ctx.workDir, entry.name);

  const version = reuse
    ? cached.commitSha
    : await materializeWellKnownSkill(entry, absDir, ctx.assertUrl, ctx.signal);

  const validation = await validateSkillDirectory(absDir, { checkDirNameMatch: false });

  const declared = validation.parsed?.frontmatter.name;

  if (!validation.valid || !validation.parsed) return { errors: validation.errors };

  if (declared !== entry.name)
    return {
      errors: [`SKILL.md declares name "${declared}" but the index lists "${entry.name}".`],
    };

  return {
    skill: { ...toDiscoveredSkill(validation.parsed, validation, entry.pin, absDir), version },
  };
}

async function fetchWellKnownSource(
  parsed: Extract<ParsedSource, { kind: "well-known" }>,
  options: FetchSourceOptions,
) {
  const env = options.env ?? process.env;
  const locator = parseWellKnownLocator(parsed.locator).locator;
  const assertUrl = (url: string) => assertWellKnownArtifactTrusted(options.config, locator, url);

  const index =
    options.preloadedIndex ?? (await loadWellKnownIndex(locator, assertUrl, options.signal));

  const excluded = new Set(options.exclude ?? []);
  const only = options.only ? new Set(options.only) : null;
  const wanted = index.entries.filter((e) => (!only || only.has(e.name)) && !excluded.has(e.name));
  const cachedByDigest = new Map(Object.values(options.known ?? {}).map((s) => [s.commitSha, s]));

  const workDir = await mkdtemp(join(tmpdir(), "kask-well-known-"));

  const cleanup = () => rm(workDir, { recursive: true, force: true });
  const loadCtxBase = { workDir, cachedByDigest, env, assertUrl };

  const loadEntry = async (entry: WellKnownEntry, _index: number, workerSignal: AbortSignal) => {
    try {
      assertUrl(entry.url);

      return {
        entry,
        loaded: await loadWellKnownSkill(entry, { ...loadCtxBase, signal: workerSignal }),
      };
    } catch (err) {
      if (workerSignal.aborted || !options.skipFailedSkills) throw err;

      return { entry, loaded: { errors: [errorMessage(err)] } };
    }
  };

  try {
    const outcomes = await mapWithConcurrency(wanted, 6, loadEntry, options.signal);

    const skills = outcomes.flatMap(({ loaded }) =>
      "skill" in loaded && loaded.skill ? [loaded.skill] : [],
    );

    const invalid = outcomes.flatMap(({ entry, loaded }) =>
      "skill" in loaded && loaded.skill
        ? []
        : [{ path: entry.url, name: entry.name, errors: loaded.errors ?? [] }],
    );

    return {
      repoKey: parsed.repoKey,
      sourceType: "well-known",
      locator: parsed.locator,
      host: parsed.host,
      owner: parsed.owner,
      repo: parsed.repo,
      ref: index.version,
      commitSha: WELL_KNOWN_COMMIT,
      skills: skills.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)),
      availableSkills: index.entries.map((e) => e.name).sort(),
      invalidSkills: invalid,
      discoveryWarnings: index.warnings,
      cleanup,
    } satisfies FetchedRepoResult;
  } catch (err) {
    await cleanup();

    throw err;
  }
}

async function fetchAndDiscoverGitRepo(
  meta: {
    repoKey: string;
    locator: string;
    host: string;
    owner: string;
    repo: string;
    ref?: string | undefined;
  },
  options: FetchSourceOptions,
  env: RuntimeEnv,
) {
  await assertValidPinnedLocator(
    {
      type: "git",
      locator: meta.locator,
      host: meta.host,
      owner: meta.owner,
      repo: meta.repo,
    },
    options.config,
  );

  const localName = basename(meta.locator);

  const strippedLocal = localName.toLowerCase().endsWith(".git")
    ? localName.slice(0, -4)
    : localName;

  const rootName = meta.host === "local" ? strippedLocal || meta.repo : meta.repo;

  const fetched = await fetchGitRepoToTemp(
    meta.locator,
    meta.ref,
    options.sparsePaths,
    env,
    options.signal,
    { rootName, config: options.config },
  );

  try {
    throwIfAborted(options.signal);

    const { skills, invalid, warnings } = await discoverSkillsInDirectory(fetched.dir, rootName);

    return {
      ...meta,
      sourceType: "git",
      ref: fetched.resolvedRef,
      commitSha: fetched.commitSha,
      skills,
      availableSkills: skills.map((s) => s.name),
      invalidSkills: invalid,
      discoveryWarnings: warnings,
      cleanup: fetched.cleanup,
    } satisfies FetchedRepoResult;
  } catch (err) {
    await fetched.cleanup();

    throw err;
  }
}

export async function fetchSource(parsed: FetchableSource, options: FetchSourceOptions = {}) {
  const env = options.env ?? process.env;

  if (parsed.kind === "well-known") return fetchWellKnownSource(parsed, options);

  if (parsed.kind === "local") {
    const absPath = resolve(parsed.localPath);

    const exists = await stat(absPath)
      .then((s) => s.isDirectory())
      .catch(() => false);

    if (!exists)
      throw new KaskError(
        "NOT_FOUND",
        `Local skill source directory does not exist: "${absPath}".`,
      );

    if (await isGitRepositoryPath(absPath)) {
      const refOpt = parsed.ref && parsed.ref !== "local" ? parsed.ref : undefined;

      return fetchAndDiscoverGitRepo({ ...parsed, locator: absPath, ref: refOpt }, options, env);
    }

    const { skills, invalid, warnings } = await discoverSkillsInDirectory(absPath);

    return {
      repoKey: parsed.repoKey,
      sourceType: "local",
      locator: absPath,
      host: "local",
      owner: "_local",
      repo: parsed.repo || basename(absPath),
      ref: "local",
      commitSha: "local",
      skills,
      availableSkills: skills.map((s) => s.name),
      invalidSkills: invalid,
      discoveryWarnings: warnings,
      cleanup: async () => {},
    } satisfies FetchedRepoResult;
  }

  return fetchAndDiscoverGitRepo(parsed, options, env);
}

export async function storeDiscoveredSkills(
  discovered: ReadonlyArray<DiscoveredSkill>,
  commitSha: string,
  env: RuntimeEnv = process.env,
  existingSkills?: Record<string, VaultSkillRecord>,
  signal?: AbortSignal,
) {
  const now = new Date().toISOString();
  const stored: Record<string, VaultSkillRecord> = {};

  for (const skill of discovered) {
    throwIfAborted(signal);

    const { digest } = await putTree(skill.absDir, env);

    throwIfAborted(signal);

    const prev = existingSkills ? getOwn(existingSkills, skill.name) : undefined;

    stored[skill.name] = {
      name: skill.name,
      sourcePath: skill.sourcePath,
      commitSha: skill.version ?? commitSha,
      treeDigest: digest,
      description: skill.description,
      hasScripts: skill.hasScripts,
      hasNativeInvocationFeatures: skill.hasNativeInvocationFeatures,
      installedAt: prev?.installedAt ?? now,
      updatedAt:
        prev && prev.treeDigest === digest && prev.commitSha === (skill.version ?? commitSha)
          ? prev.updatedAt
          : now,
      ...(skill.tags.length > 0 ? { tags: skill.tags } : {}),
    };
  }

  return stored;
}
