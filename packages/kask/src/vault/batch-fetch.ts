import { mapWithConcurrency } from "../core/concurrency";
import { readConfig } from "../core/config";
import { KaskError, throwIfAborted } from "../core/errors";
import { putTree, verifyTree } from "../core/store";
import { readVaultLock, rebuildVaultCatalog, withVaultLock } from "./catalog";
import { fetchGitRepoToTemp } from "./git/index";
import {
  assertSafeSourcePath,
  assertValidPinnedLocator,
  assertWellKnownArtifactTrusted,
  isGitRepositoryPath,
  resolveContainedSkillDir,
} from "./pinned";
import { fetchPinnedWellKnownTree, parseWellKnownLocator } from "./site-pins";
import type { KaskConfig, RuntimeEnv } from "../types";

export interface PinnedSkillFetchRequest {
  source: {
    type: "git" | "local" | "well-known";
    locator: string;
    host?: string;
    owner?: string;
    repo?: string;
    ref: string;
    commitSha: string;
    sourcePath: string;
  };
  expectedDigest: string;
}

type GitGroup = {
  kind: "git-group";
  locator: string;
  targetRef: string;
  items: PinnedSkillFetchRequest[];
};

type FetchTask =
  | { kind: "well-known"; item: PinnedSkillFetchRequest }
  | { kind: "local"; item: PinnedSkillFetchRequest }
  | GitGroup;

async function runGitGroup(
  task: GitGroup,
  env: RuntimeEnv,
  options?: {
    config?: KaskConfig | undefined;
    repair?: boolean | undefined;
    signal?: AbortSignal | undefined;
  },
) {
  const hasRoot = task.items.some((i) => !i.source.sourcePath || i.source.sourcePath === ".");
  const sparse = hasRoot ? undefined : [...new Set(task.items.map((i) => i.source.sourcePath))];

  const fetched = await fetchGitRepoToTemp(
    task.locator,
    task.targetRef,
    sparse,
    env,
    options?.signal,
    { config: options?.config },
  );

  try {
    for (const item of task.items) {
      throwIfAborted(options?.signal);

      const dir = await resolveContainedSkillDir(fetched.dir, item.source.sourcePath);

      try {
        await putTree(dir, env, {
          expectedDigest: item.expectedDigest,
          ...(options?.repair ? { repair: true } : {}),
        });
      } catch (err) {
        if (err instanceof KaskError && err.code === "DIGEST_MISMATCH") {
          throw new KaskError(
            "DIGEST_MISMATCH",
            `${err.message} kask hashes raw Git blobs without .gitattributes, core.autocrlf, or LFS smudge filters.`,
            { cause: err, ...(err.details ? { details: err.details } : {}) },
          );
        }

        throw err;
      }
    }
  } finally {
    await fetched.cleanup();
  }
}

export async function fetchPinnedSkillsToStore(
  items: ReadonlyArray<PinnedSkillFetchRequest>,
  env: RuntimeEnv = process.env,
  options?: { config?: KaskConfig; repair?: boolean; signal?: AbortSignal },
) {
  const { config, repair, signal } = options ?? {};

  throwIfAborted(signal);

  if (items.length === 0) return [] as string[];

  const seen = new Set<string>();
  const tasks: FetchTask[] = [];
  const gitGroups = new Map<string, GitGroup>();
  const localGit = new Map<string, boolean>();
  const digests: string[] = [];

  for (const item of items) {
    throwIfAborted(signal);

    await assertValidPinnedLocator(item.source, config);

    if (item.source.type !== "well-known") assertSafeSourcePath(item.source.sourcePath);

    if (seen.has(item.expectedDigest)) continue;

    seen.add(item.expectedDigest);

    digests.push(item.expectedDigest);

    if (item.source.type === "well-known") {
      tasks.push({ kind: "well-known", item });

      continue;
    }

    if (item.source.type === "local") {
      const isGit =
        localGit.get(item.source.locator) ?? (await isGitRepositoryPath(item.source.locator));

      localGit.set(item.source.locator, isGit);

      if (!isGit) {
        tasks.push({ kind: "local", item });

        continue;
      }
    }

    const targetRef =
      item.source.commitSha && item.source.commitSha !== "local"
        ? item.source.commitSha
        : item.source.ref;

    const key = `${item.source.locator}\0${targetRef}`;
    const existing = gitGroups.get(key);

    if (existing) existing.items.push(item);
    else {
      const group: GitGroup = {
        kind: "git-group",
        locator: item.source.locator,
        targetRef,
        items: [item],
      };

      gitGroups.set(key, group);

      tasks.push(group);
    }
  }

  const repairOpt = repair ? { repair: true } : {};

  await mapWithConcurrency(
    tasks,
    4,
    async (task, _i, sig) => {
      throwIfAborted(sig);

      if (task.kind === "well-known") {
        const { source, expectedDigest } = task.item;
        const site = parseWellKnownLocator(source.locator).locator;

        await fetchPinnedWellKnownTree(source, expectedDigest, env, {
          ...repairOpt,
          signal: sig,
          assertUrl: (url) => assertWellKnownArtifactTrusted(config, site, url),
        });
      } else if (task.kind === "local") {
        const dir = await resolveContainedSkillDir(
          task.item.source.locator,
          task.item.source.sourcePath,
        );

        throwIfAborted(sig);

        await putTree(dir, env, { expectedDigest: task.item.expectedDigest, ...repairOpt });
      } else await runGitGroup(task, env, { config, repair, signal: sig });
    },
    signal,
  );

  return digests;
}

export async function restoreVault(
  env: RuntimeEnv = process.env,
  options?: { signal?: AbortSignal | undefined },
) {
  const [config, signal] = [await readConfig(env), options?.signal];

  return withVaultLock(async () => {
    const vault = await readVaultLock(env);

    const restored: string[] = [];
    const alreadyPresent: string[] = [];
    const missing: Array<PinnedSkillFetchRequest & { id: string }> = [];

    for (const [repoKey, r] of Object.entries(vault.repos)) {
      const type = r.sourceType ?? (r.host === "local" ? "local" : "git");

      const base = {
        type,
        locator: r.source,
        host: r.host,
        owner: r.owner,
        repo: r.repo,
        ref: r.ref,
      };

      for (const s of Object.values(r.skills)) {
        throwIfAborted(signal);

        const id = `${repoKey}#${s.name}`;

        if ((await verifyTree(s.treeDigest, env)).ok) alreadyPresent.push(id);
        else {
          const source = { ...base, commitSha: s.commitSha, sourcePath: s.sourcePath };

          missing.push({ id, expectedDigest: s.treeDigest, source });
        }
      }
    }

    if (missing.length > 0) {
      const fetchOpts = { config, repair: true, ...(signal ? { signal } : {}) };

      await fetchPinnedSkillsToStore(missing, env, fetchOpts);

      for (const item of missing) {
        throwIfAborted(signal);

        const v = await verifyTree(item.expectedDigest, env);

        if (!v.ok) {
          throw new KaskError(
            "DIGEST_MISMATCH",
            v.reason ?? `Restored tree ${item.expectedDigest} failed verification.`,
          );
        }

        restored.push(item.id);
      }
    }

    throwIfAborted(signal);

    await rebuildVaultCatalog(vault, env);

    return { restored, alreadyPresent };
  }, env);
}
