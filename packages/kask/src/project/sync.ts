import { formatCanonicalSkillId } from "../core/addressing";
import { readConfig } from "../core/config";
import { computeTreeFileDiff } from "../core/digest";
import { KaskError, throwIfAborted } from "../core/errors";
import { getProjectLockPath, getScopeRoot, getTreeDir } from "../core/paths";
import { hasTree, verifyTree } from "../core/store";
import { getOwn } from "../schemas";
import { readVaultLock, registerKnownProjectUnlocked, withVaultLock } from "../vault/catalog";
import { fetchPinnedSkillsToStore, type PinnedSkillFetchRequest } from "../vault/batch-fetch";
import { readProjectLock, withProjectLock } from "./io";
import { reconcileProject } from "./reconcile";
import type { ProjectLock, RuntimeEnv } from "../types";

export interface SyncChange {
  id: string;
  publicName: string;
  fromDigest: string;
  toDigest: string;
  fromCommit: string;
  toCommit: string;
  fileDiff?: {
    added: string[];
    removed: string[];
    modified: string[];
  };
}

async function diffTreeFiles(oldDigest: string, newDigest: string, env: RuntimeEnv) {
  if (!(await hasTree(oldDigest, env)) || !(await hasTree(newDigest, env))) return undefined;

  return computeTreeFileDiff(getTreeDir(oldDigest, env), getTreeDir(newDigest, env));
}

export async function syncProject(options?: {
  projectDir?: string | undefined;
  global?: boolean | undefined;
  dryRun?: boolean | undefined;
  diff?: boolean | undefined;
  force?: boolean | undefined;
  env?: RuntimeEnv | undefined;
}) {
  const env = options?.env ?? process.env;
  const globalScope = options?.global ?? false;
  const scopeRoot = getScopeRoot(options?.projectDir, globalScope, env);

  const config = await readConfig(env);

  const vault = await readVaultLock(env);

  return withProjectLock(scopeRoot, async () => {
    const lock = await readProjectLock(scopeRoot);

    if (!lock) {
      return { scopeRoot, changes: [] as SyncChange[], applied: false, warnings: [] as string[] };
    }

    const nextLock: ProjectLock = structuredClone(lock);
    const changes: SyncChange[] = [];

    for (const entry of nextLock.entries) {
      if (entry.kind === "skill") {
        const [repoKey, skillName] = entry.id.split("#");

        const vaultSkill =
          repoKey && skillName
            ? getOwn(getOwn(vault.repos, repoKey)?.skills, skillName)
            : undefined;

        if (!vaultSkill) continue;

        if (
          vaultSkill.treeDigest !== entry.treeDigest ||
          vaultSkill.commitSha !== entry.source.commitSha ||
          vaultSkill.sourcePath !== entry.source.sourcePath
        ) {
          const fileDiff = options?.diff
            ? await diffTreeFiles(entry.treeDigest, vaultSkill.treeDigest, env)
            : undefined;

          changes.push({
            id: entry.id,
            publicName: entry.publicName,
            fromDigest: entry.treeDigest,
            toDigest: vaultSkill.treeDigest,
            fromCommit: entry.source.commitSha,
            toCommit: vaultSkill.commitSha,
            ...(fileDiff ? { fileDiff } : {}),
          });

          entry.treeDigest = vaultSkill.treeDigest;

          entry.source.commitSha = vaultSkill.commitSha;
          entry.source.sourcePath = vaultSkill.sourcePath;

          entry.source.ref =
            (repoKey ? getOwn(vault.repos, repoKey)?.ref : undefined) ?? entry.source.ref;
        }
      } else if (entry.kind === "pack") {
        const repoRec = getOwn(vault.repos, entry.id);

        if (!repoRec) continue;

        for (const member of entry.members) {
          const vaultSkill = getOwn(repoRec.skills, member.name);

          if (!vaultSkill) continue;

          if (
            vaultSkill.treeDigest !== member.treeDigest ||
            vaultSkill.commitSha !== member.commitSha ||
            vaultSkill.sourcePath !== member.sourcePath
          ) {
            const fileDiff = options?.diff
              ? await diffTreeFiles(member.treeDigest, vaultSkill.treeDigest, env)
              : undefined;

            changes.push({
              id: formatCanonicalSkillId(entry.id, member.name),
              publicName: `${entry.publicName}/${member.name}`,
              fromDigest: member.treeDigest,
              toDigest: vaultSkill.treeDigest,
              fromCommit: member.commitSha,
              toCommit: vaultSkill.commitSha,
              ...(fileDiff ? { fileDiff } : {}),
            });

            entry.source.ref = repoRec.ref;

            member.treeDigest = vaultSkill.treeDigest;
            member.commitSha = vaultSkill.commitSha;
            member.sourcePath = vaultSkill.sourcePath;
            member.description = vaultSkill.description;
          }
        }
      }
    }

    if (changes.length === 0 || options?.dryRun) {
      return { scopeRoot, changes, applied: false, warnings: [] as string[] };
    }

    const rec = await reconcileProject({
      scopeRoot,
      globalScope,
      nextLock,
      config,
      force: options?.force,
      env,
    });

    return { scopeRoot, changes, applied: true, warnings: rec.warnings };
  });
}

export async function installFromLockfile(options?: {
  projectDir?: string | undefined;
  global?: boolean | undefined;
  frozen?: boolean | undefined;
  force?: boolean | undefined;
  signal?: AbortSignal | undefined;
  env?: RuntimeEnv | undefined;
}) {
  const env = options?.env ?? process.env;
  const globalScope = options?.global ?? false;
  const scopeRoot = getScopeRoot(options?.projectDir, globalScope, env);

  const config = await readConfig(env);

  return withProjectLock(scopeRoot, async () => {
    const lock = await readProjectLock(scopeRoot);

    if (!lock) {
      if (options?.frozen) {
        throw new KaskError(
          "FROZEN_LOCKFILE",
          `Cannot run --frozen install: missing lockfile "${getProjectLockPath(scopeRoot)}".`,
        );
      }

      return {
        scopeRoot,
        restored: [] as string[],
        fetchedTrees: [] as string[],
        adapters: [] as string[],
        warnings: [] as string[],
      };
    }

    const workingLock: ProjectLock = structuredClone(lock);
    const requests: PinnedSkillFetchRequest[] = [];

    for (const entry of workingLock.entries) {
      if (entry.kind === "skill") {
        requests.push({ source: entry.source, expectedDigest: entry.treeDigest });
      } else if (entry.kind === "pack") {
        for (const member of entry.members) {
          requests.push({
            source: {
              type: entry.source.type,
              locator: entry.source.locator,
              host: entry.source.host,
              owner: entry.source.owner,
              repo: entry.source.repo,
              ref: entry.source.ref,
              commitSha: member.commitSha,
              sourcePath: member.sourcePath,
            },
            expectedDigest: member.treeDigest,
          });
        }
      }
    }

    const fetchedTrees: string[] = [];

    if (requests.length > 0) {
      await withVaultLock(async () => {
        if (!globalScope) {
          await registerKnownProjectUnlocked(scopeRoot, env);
        }

        const missing: PinnedSkillFetchRequest[] = [];

        for (const request of requests) {
          throwIfAborted(options?.signal);

          if (await hasTree(request.expectedDigest, env)) {
            const verified = await verifyTree(request.expectedDigest, env);

            if (!verified.ok) {
              throw new KaskError(
                "DIGEST_MISMATCH",
                verified.reason ?? `Corrupt store tree ${request.expectedDigest}.`,
              );
            }

            continue;
          }

          missing.push(request);
        }

        if (missing.length > 0) {
          const fetched = await fetchPinnedSkillsToStore(missing, env, {
            config,
            ...(options?.signal ? { signal: options.signal } : {}),
          });

          fetchedTrees.push(...fetched);
        }
      }, env);
    }

    throwIfAborted(options?.signal);

    const rec = await reconcileProject({
      scopeRoot,
      globalScope,
      nextLock: workingLock,
      config,
      force: options?.force,
      frozen: options?.frozen,
      allowCopyAdoption: true,
      writeLockfile: !options?.frozen,
      env,
    });

    return {
      scopeRoot,
      restored: workingLock.entries.map((e) => e.publicName),
      fetchedTrees,
      adapters: rec.adapters,
      warnings: rec.warnings,
    };
  });
}
