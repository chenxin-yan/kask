import { resolve } from "node:path";
import { parseAddress, resolveVaultRef } from "../core/addressing";
import { readConfig } from "../core/config";
import { computeTreeDigest, computeTreeFileDiff } from "../core/digest";
import { KaskError, throwIfAborted } from "../core/errors";
import { getTreeDir } from "../core/paths";
import { hasTree, verifyTree } from "../core/store";
import { resolveGitOrWellKnownKey, WELL_KNOWN_REPO } from "../core/well-known-address";
import { readVaultLock, rebuildVaultCatalog, withVaultLock, writeVaultLock } from "./catalog";
import { evaluateTrust, fetchSource, storeDiscoveredSkills } from "./discover";
import { checkUpstreamHead, fetchPinnedSkillToStore } from "./git/index";
import type { RuntimeEnv, VaultRepoRecord, VaultSkillRecord } from "../types";

export interface CheckRepoResult {
  repoKey: string;
  ref: string;
  status: "up-to-date" | "update-available" | "local" | "error";
  currentShas: string[];
  latestSha: string | null;
  error?: string;
}

function filterRepoKeys(repos: Record<string, VaultRepoRecord>, filter?: string) {
  const all = Object.keys(repos).sort();

  if (!filter) return all;

  try {
    const parsed = parseAddress(filter);

    if (parsed.kind === "local" && parsed.localPath) {
      const targetLocator = resolve(parsed.localPath);

      for (const [key, rec] of Object.entries(repos)) {
        if (rec.host === "local" && resolve(rec.source) === targetLocator) {
          return [key];
        }
      }
    }

    if (parsed.kind === "git") {
      const resolvedKey = resolveGitOrWellKnownKey(parsed.repoKey, filter, (key, locator) => {
        const rec = repos[key];

        return Boolean(rec && (!locator || rec.source === locator));
      });

      if (repos[resolvedKey]) return [resolvedKey];
    } else if (parsed.kind !== "preset" && parsed.kind !== "shorthand" && repos[parsed.repoKey]) {
      return [parsed.repoKey];
    }
  } catch (err) {
    if (err instanceof KaskError && err.code === "AMBIGUOUS_REF") throw err;
  }

  const lower = filter.toLowerCase();

  const matched = all.filter((key) => {
    const rec = repos[key];

    if (!rec) return false;

    return (
      key.toLowerCase() === lower ||
      `${rec.owner}/${rec.repo}`.toLowerCase() === lower ||
      key.toLowerCase().includes(lower)
    );
  });

  if (matched.length === 0) {
    throw new KaskError("NOT_FOUND", `No vault repository matches "${filter}".`);
  }

  return matched;
}

export async function checkVaultUpdates(
  repoFilter?: string,
  env: RuntimeEnv = process.env,
  options?: { signal?: AbortSignal | undefined },
) {
  const vault = await readVaultLock(env);

  const repoKeys = filterRepoKeys(vault.repos, repoFilter);
  const results: CheckRepoResult[] = [];

  for (const repoKey of repoKeys) {
    throwIfAborted(options?.signal);

    const repoRec = vault.repos[repoKey];

    if (!repoRec) continue;

    const skillShas = Object.values(repoRec.skills).map((s) => s.commitSha);

    const currentShas = [
      ...new Set(skillShas.length > 0 ? skillShas : repoRec.commitSha ? [repoRec.commitSha] : []),
    ].sort();

    try {
      const check = await checkUpstreamHead(repoRec, env, { signal: options?.signal });

      results.push({
        repoKey,
        ref: repoRec.ref,
        status: check.status,
        currentShas,
        latestSha: check.latestSha,
        ...("error" in check && check.error ? { error: check.error } : {}),
      });
    } catch (err) {
      if (options?.signal?.aborted) throw err;

      results.push({
        repoKey,
        ref: repoRec.ref,
        status: "error",
        currentShas,
        latestSha: null,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return results;
}

export interface VaultSkillUpdateDiff {
  repoKey: string;
  skillName: string;
  change: "added" | "updated" | "removed" | "unchanged";
  fromDigest?: string;
  toDigest?: string;
  fromCommit?: string;
  toCommit?: string;
  hasScripts?: boolean;
  fileDiff?: {
    added: string[];
    removed: string[];
    modified: string[];
  };
}

export async function updateVault(
  repoFilter?: string,
  options?: {
    diff?: boolean | undefined;
    dryRun?: boolean | undefined;
    allowUntrusted?: boolean | undefined;
    exactRepoKey?: boolean | undefined;
    signal?: AbortSignal | undefined;
    env?: RuntimeEnv | undefined;
  },
) {
  const env = options?.env ?? process.env;
  const dryRun = options?.dryRun ?? false;

  const config = await readConfig(env);

  const warnings: string[] = [];
  const updates: VaultSkillUpdateDiff[] = [];

  return withVaultLock(async () => {
    const vault = await readVaultLock(env);

    let repoKeys: string[];

    if (options?.exactRepoKey && repoFilter !== undefined) {
      if (!vault.repos[repoFilter]) {
        throw new KaskError(
          "NOT_FOUND",
          `Repository "${repoFilter}" not found in the local vault.`,
        );
      }

      repoKeys = [repoFilter];
    } else {
      repoKeys = filterRepoKeys(vault.repos, repoFilter);
    }

    for (const repoKey of repoKeys) {
      throwIfAborted(options?.signal);

      const repoRec = vault.repos[repoKey];

      if (!repoRec) continue;

      const sourceKind =
        repoRec.sourceType === "well-known"
          ? "well-known"
          : repoRec.host === "local"
            ? "local"
            : "git";

      const baseSource = {
        repoKey,
        host: repoRec.host,
        owner: repoRec.owner,
        locator: repoRec.source,
      };

      const trust = evaluateTrust({ ...baseSource, kind: sourceKind, repo: repoRec.repo }, config);

      if (trust.action === "deny" && !options?.allowUntrusted) {
        throw new KaskError("TRUST_DENIED", trust.reason ?? `Untrusted repo "${repoKey}".`);
      }

      if (trust.action === "warn" && trust.reason) {
        warnings.push(trust.reason);
      }

      const parsedSource =
        sourceKind === "well-known"
          ? ({ ...baseSource, kind: "well-known", repo: WELL_KNOWN_REPO } as const)
          : sourceKind === "local"
            ? ({
                ...baseSource,
                kind: "local",
                localPath: repoRec.source,
                owner: "_local",
                repo: repoRec.repo,
                host: "local",
                ref: repoRec.ref,
              } as const)
            : ({ ...baseSource, kind: "git", repo: repoRec.repo, ref: repoRec.ref } as const);

      const fetched = await fetchSource(parsedSource, {
        env,
        ...(options?.allowUntrusted ? {} : { config }),
        ...(options?.signal ? { signal: options.signal } : {}),
        known: repoRec.skills,
        ...(repoRec.selection === "all"
          ? { exclude: repoRec.excludedSkills ?? [] }
          : { only: repoRec.selection }),
      });

      try {
        const excludedSet = new Set(repoRec.excludedSkills ?? []);

        const selectedNames =
          repoRec.selection === "all"
            ? fetched.skills.map((s) => s.name).filter((n) => !excludedSet.has(n))
            : repoRec.selection.filter((n) => fetched.skills.some((s) => s.name === n));

        const selectedDiscovered = fetched.skills.filter((s) => selectedNames.includes(s.name));
        const discoveredByName = new Map(selectedDiscovered.map((s) => [s.name, s]));
        let nextSkills: Record<string, VaultSkillRecord>;

        throwIfAborted(options?.signal);

        if (dryRun) {
          const now = new Date().toISOString();

          nextSkills = {};

          for (const skill of selectedDiscovered) {
            throwIfAborted(options?.signal);

            const digest = await computeTreeDigest(skill.absDir);

            const prev = repoRec.skills[skill.name];

            nextSkills[skill.name] = {
              name: skill.name,
              sourcePath: skill.sourcePath,
              commitSha: skill.version ?? fetched.commitSha,
              treeDigest: digest,
              description: skill.description,
              hasScripts: skill.hasScripts,
              hasNativeInvocationFeatures: skill.hasNativeInvocationFeatures,
              installedAt: prev?.installedAt ?? now,
              updatedAt: now,
              ...(skill.tags.length > 0 ? { tags: skill.tags } : {}),
            };
          }
        } else {
          nextSkills = await storeDiscoveredSkills(
            selectedDiscovered,
            fetched.commitSha,
            env,
            repoRec.skills,
            options?.signal,
          );
        }

        const prevNames = new Set(Object.keys(repoRec.skills));
        const nextNames = new Set(Object.keys(nextSkills));

        for (const name of [...nextNames].sort()) {
          const prev = repoRec.skills[name];
          const next = nextSkills[name];

          if (!next) continue;

          if (next.hasScripts && (!prev || prev.treeDigest !== next.treeDigest)) {
            warnings.push(
              `Skill "${repoKey}#${name}" contains scripts/ (${prev ? "updated" : "new"}); review before syncing.`,
            );
          }

          if (!prev) {
            updates.push({
              repoKey,
              skillName: name,
              change: "added",
              toDigest: next.treeDigest,
              toCommit: next.commitSha,
              hasScripts: next.hasScripts,
            });
          } else if (prev.treeDigest !== next.treeDigest || prev.commitSha !== next.commitSha) {
            let fileDiff: { added: string[]; removed: string[]; modified: string[] } | undefined;

            if (options?.diff && (await hasTree(prev.treeDigest, env))) {
              throwIfAborted(options?.signal);

              const newDir = dryRun
                ? discoveredByName.get(name)?.absDir
                : getTreeDir(next.treeDigest, env);

              if (newDir) {
                fileDiff = await computeTreeFileDiff(getTreeDir(prev.treeDigest, env), newDir);
              }
            }

            updates.push({
              repoKey,
              skillName: name,
              change: "updated",
              fromDigest: prev.treeDigest,
              toDigest: next.treeDigest,
              fromCommit: prev.commitSha,
              toCommit: next.commitSha,
              hasScripts: next.hasScripts,
              ...(fileDiff ? { fileDiff } : {}),
            });
          }
        }

        for (const name of [...prevNames].sort()) {
          const prev = !nextNames.has(name) ? repoRec.skills[name] : undefined;

          if (!prev) continue;

          updates.push({
            repoKey,
            skillName: name,
            change: "removed",
            fromDigest: prev.treeDigest,
            fromCommit: prev.commitSha,
          });
        }

        if (!dryRun) {
          vault.repos[repoKey] = {
            ...repoRec,
            ref: fetched.ref,
            commitSha: fetched.commitSha,
            ...(fetched.detectedRouter === undefined
              ? {}
              : { detectedRouter: fetched.detectedRouter }),
            availableSkills: fetched.availableSkills,
            skills: nextSkills,
          };
        }
      } finally {
        await fetched.cleanup();
      }
    }

    throwIfAborted(options?.signal);

    if (!dryRun) {
      await writeVaultLock(vault, env);
    }

    return { dryRun, updates, warnings };
  }, env);
}

export async function removeFromVault(
  rawRef: string,
  options?: { cwd?: string; env?: RuntimeEnv },
) {
  const env = options?.env ?? process.env;
  const cwd = options?.cwd ?? process.cwd();

  return withVaultLock(async () => {
    const vault = await readVaultLock(env);

    const resolved = resolveVaultRef(rawRef, vault, { cwd, env });
    const repoRec = vault.repos[resolved.repoKey];

    if (!repoRec) {
      throw new KaskError(
        "NOT_FOUND",
        `Repository "${resolved.repoKey}" was not found in the local vault.`,
      );
    }

    const removed: string[] = [];
    let repoRemoved = false;

    if (resolved.kind === "repo") {
      for (const name of Object.keys(repoRec.skills).sort()) {
        removed.push(`${resolved.repoKey}#${name}`);
      }

      delete vault.repos[resolved.repoKey];

      repoRemoved = true;
    } else if (resolved.skillName) {
      delete repoRec.skills[resolved.skillName];

      removed.push(`${resolved.repoKey}#${resolved.skillName}`);

      if (Array.isArray(repoRec.selection)) {
        repoRec.selection = repoRec.selection.filter((n) => n !== resolved.skillName);
      } else if (repoRec.selection === "all") {
        const nextExcluded = new Set(repoRec.excludedSkills ?? []);

        nextExcluded.add(resolved.skillName);

        repoRec.excludedSkills = [...nextExcluded].sort();
      }

      if (Object.keys(repoRec.skills).length === 0) {
        delete vault.repos[resolved.repoKey];

        repoRemoved = true;
      }
    }

    await writeVaultLock(vault, env);

    return { removed, repoRemoved };
  }, env);
}

export async function restoreVault(env: RuntimeEnv = process.env) {
  const config = await readConfig(env);

  return withVaultLock(async () => {
    const vault = await readVaultLock(env);

    const restored: string[] = [];
    const alreadyPresent: string[] = [];

    for (const [repoKey, repoRec] of Object.entries(vault.repos)) {
      for (const skill of Object.values(repoRec.skills)) {
        const id = `${repoKey}#${skill.name}`;

        if (
          (await hasTree(skill.treeDigest, env)) &&
          (await verifyTree(skill.treeDigest, env)).ok
        ) {
          alreadyPresent.push(id);

          continue;
        }

        await fetchPinnedSkillToStore(
          {
            type: repoRec.sourceType ?? (repoRec.host === "local" ? "local" : "git"),
            locator: repoRec.source,
            host: repoRec.host,
            owner: repoRec.owner,
            repo: repoRec.repo,
            ref: repoRec.ref,
            commitSha: skill.commitSha,
            sourcePath: skill.sourcePath,
          },
          skill.treeDigest,
          env,
          { config, repair: true },
        );

        const verified = await verifyTree(skill.treeDigest, env);

        if (!verified.ok) {
          throw new KaskError(
            "DIGEST_MISMATCH",
            verified.reason ?? `Restored tree ${skill.treeDigest} for "${id}" failed verification.`,
          );
        }

        restored.push(id);
      }
    }

    await rebuildVaultCatalog(vault, env);

    return { restored, alreadyPresent };
  }, env);
}
