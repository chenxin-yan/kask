import { resolve } from "node:path";
import { formatCanonicalSkillId, parseAddress, resolveVaultRef } from "../core/addressing";
import { readConfig } from "../core/config";
import { KaskError } from "../core/errors";
import { getProjectLockPath, getScopeRoot } from "../core/paths";
import { BARE_DOMAIN_RE, resolveGitOrWellKnownKey } from "../core/well-known-address";
import { readVaultLock } from "../vault/catalog";
import { readProjectLock, withProjectLock } from "./io";
import { reconcileProject } from "./reconcile";
import type { ProjectLock, RuntimeEnv } from "../types";

export interface UnuseOptions {
  projectDir?: string | undefined;
  global?: boolean | undefined;
  unpromote?: boolean | undefined;
  fromPack?: boolean | undefined;
  force?: boolean | undefined;
  env?: RuntimeEnv | undefined;
}

interface UnuseResult {
  scopeRoot: string;
  global: boolean;
  deactivated: string[];
  removedPaths: string[];
}

type UnuseMatch =
  | { kind: "pack-whole"; entryIndex: number; label: string }
  | { kind: "pack-member"; entryIndex: number; memberIndex: number; label: string }
  | { kind: "skill"; entryIndex: number; label: string };

function findLockMatches(
  lock: ProjectLock,
  target: string,
  resolvedRepoKey: string | undefined,
  resolvedSkillName: string | undefined,
  ownerHint: string | undefined,
  options: UnuseOptions,
) {
  const matches: UnuseMatch[] = [];

  for (let i = 0; i < lock.entries.length; i++) {
    const entry = lock.entries[i];

    if (!entry) continue;

    if (ownerHint && entry.source.owner !== ownerHint && entry.id !== ownerHint) {
      continue;
    }

    if (entry.kind === "pack") {
      const matchesPackWhole =
        (!resolvedSkillName && (entry.id === resolvedRepoKey || entry.publicName === target)) ||
        (!resolvedRepoKey && !ownerHint && entry.publicName === target);

      if (matchesPackWhole && !options.unpromote && !options.fromPack) {
        matches.push({ kind: "pack-whole", entryIndex: i, label: entry.id });

        continue;
      }

      if (resolvedSkillName && (!resolvedRepoKey || entry.id === resolvedRepoKey)) {
        const memberIdx = entry.members.findIndex((m) => m.name === resolvedSkillName);

        if (memberIdx !== -1) {
          const member = entry.members[memberIdx];

          if (member) {
            matches.push({
              kind: "pack-member",
              entryIndex: i,
              memberIndex: memberIdx,
              label: formatCanonicalSkillId(entry.id, member.name),
            });
          }
        }
      }
    } else if (entry.kind === "skill") {
      const skillId =
        resolvedRepoKey && resolvedSkillName
          ? formatCanonicalSkillId(resolvedRepoKey, resolvedSkillName)
          : undefined;

      const matchesSkill =
        (!ownerHint && (entry.publicName === target || entry.id === target)) ||
        (skillId !== undefined && entry.id === skillId) ||
        (resolvedRepoKey !== undefined &&
          !resolvedSkillName &&
          entry.id.startsWith(`${resolvedRepoKey}#`)) ||
        (!resolvedRepoKey &&
          resolvedSkillName !== undefined &&
          (entry.publicName === resolvedSkillName || entry.id.endsWith(`#${resolvedSkillName}`)));

      if (matchesSkill) {
        matches.push({ kind: "skill", entryIndex: i, label: entry.id });
      }
    }
  }

  return matches;
}

export async function unuseTargets(rawTargets: ReadonlyArray<string>, options: UnuseOptions = {}) {
  const env = options.env ?? process.env;
  const globalScope = options.global ?? false;
  const scopeRoot = getScopeRoot(options.projectDir, globalScope, env);

  if (rawTargets.length === 0) {
    throw new KaskError("INVALID_ARGS", "Specify at least one skill or repo to deactivate.");
  }

  const config = await readConfig(env);

  const vault = await readVaultLock(env);

  return withProjectLock(scopeRoot, async () => {
    const lock = await readProjectLock(scopeRoot);

    if (!lock) {
      throw new KaskError(
        "NOT_FOUND",
        `No active skills lockfile found at "${getProjectLockPath(scopeRoot)}".`,
      );
    }

    const deactivated: string[] = [];

    for (const target of rawTargets) {
      let resolvedRepoKey: string | undefined;
      let resolvedSkillName: string | undefined;
      let ownerHint: string | undefined;

      try {
        const parsed = parseAddress(target, { cwd: scopeRoot, env });

        if (parsed.kind === "local" && parsed.localPath) {
          const targetLocator = resolve(parsed.localPath);

          const matchedEntry = lock.entries.find(
            (e) => e.source.host === "local" && resolve(e.source.locator) === targetLocator,
          );

          resolvedRepoKey = matchedEntry
            ? matchedEntry.kind === "pack"
              ? matchedEntry.id
              : matchedEntry.id.split("#")[0]
            : parsed.repoKey;

          resolvedSkillName = parsed.skillName;
        } else if (
          parsed.kind === "well-known" &&
          parsed.skillName &&
          BARE_DOMAIN_RE.test(target.trim().split("#")[0] ?? "") &&
          !lock.entries.some((e) => e.id.split("#")[0] === parsed.repoKey)
        ) {
          resolvedSkillName = parsed.skillName;

          ownerHint = target.trim().split("#")[0];
        } else if (parsed.kind === "git") {
          const hasRepo = (key: string, locator?: string) =>
            lock.entries.some(
              (e) =>
                (e.id === key || e.id.startsWith(`${key}#`)) &&
                (!locator || e.source.locator === locator),
            );

          resolvedRepoKey = resolveGitOrWellKnownKey(parsed.repoKey, target, hasRepo);

          resolvedSkillName = parsed.skillName;
        } else if (parsed.kind === "local" || parsed.kind === "well-known") {
          resolvedRepoKey = parsed.repoKey;

          resolvedSkillName = parsed.skillName;
        } else if (parsed.kind === "shorthand") {
          resolvedSkillName = parsed.skillName;

          ownerHint = parsed.ownerHint;
        }
      } catch (err) {
        if (err instanceof KaskError && err.code === "AMBIGUOUS_REF") throw err;
      }

      let matches = findLockMatches(
        lock,
        target,
        resolvedRepoKey,
        resolvedSkillName,
        ownerHint,
        options,
      );

      if (matches.length === 0 && !resolvedRepoKey && resolvedSkillName) {
        try {
          const fromVault = resolveVaultRef(target, vault, { cwd: scopeRoot, env });

          matches = findLockMatches(
            lock,
            target,
            fromVault.repoKey,
            fromVault.skillName,
            undefined,
            options,
          );
        } catch (err) {
          if (err instanceof KaskError && err.code === "AMBIGUOUS_REF") {
            throw err;
          }
        }
      }

      if (matches.length === 0) {
        throw new KaskError("NOT_FOUND", `Target "${target}" is not active in "${scopeRoot}".`, {
          details: { target, scopeRoot },
        });
      }

      const isWholeRepoRemoval = Boolean(resolvedRepoKey && !resolvedSkillName);

      if (matches.length > 1 && !isWholeRepoRemoval) {
        const candidates = matches.map((m) => m.label).sort();

        throw new KaskError(
          "AMBIGUOUS_REF",
          `Ambiguous target "${target}" matches multiple active entries:\n${candidates.map((c) => `  - ${c}`).join("\n")}\nSpecify the full <owner>/<repo>#<skill> reference.`,
          { details: { target, candidates } },
        );
      }

      const sortedMatches = [...matches].sort((a, b) => b.entryIndex - a.entryIndex);

      for (const match of sortedMatches) {
        const entry = lock.entries[match.entryIndex];

        if (!entry) continue;

        if (match.kind === "pack-whole") {
          lock.entries.splice(match.entryIndex, 1);

          deactivated.push(entry.id);
        } else if (match.kind === "skill") {
          lock.entries.splice(match.entryIndex, 1);

          deactivated.push(entry.id);
        } else if (entry.kind === "pack") {
          const member = entry.members[match.memberIndex];

          if (!member) continue;

          if (options.unpromote) {
            member.promoted = false;

            deactivated.push(`${entry.id}#${member.name} (unpromoted)`);
          } else if (options.fromPack) {
            entry.members.splice(match.memberIndex, 1);

            if (entry.members.length === 0) {
              lock.entries.splice(match.entryIndex, 1);
            }

            deactivated.push(`${entry.id}#${member.name} (removed from pack)`);
          } else {
            entry.members.splice(match.memberIndex, 1);

            if (entry.members.length === 0) {
              lock.entries.splice(match.entryIndex, 1);
            }

            deactivated.push(`${entry.id}#${member.name}`);
          }
        }
      }
    }

    const rec = await reconcileProject({
      scopeRoot,
      globalScope,
      nextLock: lock,
      config,
      force: options.force,
      env,
    });

    return {
      scopeRoot,
      global: globalScope,
      deactivated,
      removedPaths: rec.removedPaths,
    } satisfies UnuseResult;
  });
}
