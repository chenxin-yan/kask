import { lstat, readdir, readlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { getProjectSkillsDir, getScopeRoot, getTreeDir } from "../core/paths";
import { validateSkillDirectory } from "../core/spec";
import { hasTree, verifyTree } from "../core/store";
import { getOwn } from "../schemas";
import { readVaultLock } from "../vault/catalog";
import {
  checkDestinationOwnership,
  makeStateKey,
  readProjectLock,
  readProjectState,
  resolveStateKeyPath,
} from "./io";
import type { RuntimeEnv } from "../types";

interface DoctorIssue {
  severity: "error" | "warning";
  category: "spec" | "dangling-link" | "ownership" | "store" | "drift";
  path?: string;
  message: string;
}

interface DoctorReport {
  ok: boolean;
  scopeRoot: string;
  issues: DoctorIssue[];
  summary: {
    errors: number;
    warnings: number;
    checkedSkills: number;
    checkedLinks: number;
  };
}

export async function runDoctor(options?: {
  projectDir?: string | undefined;
  global?: boolean | undefined;
  env?: RuntimeEnv | undefined;
}) {
  const env = options?.env ?? process.env;
  const globalScope = options?.global ?? false;
  const scopeRoot = getScopeRoot(options?.projectDir, globalScope, env);
  const issues: DoctorIssue[] = [];
  let checkedSkills = 0;
  let checkedLinks = 0;

  const vault = await readVaultLock(env);

  const lock = await readProjectLock(scopeRoot);

  const state = await readProjectState(scopeRoot);

  for (const [repoKey, repoRec] of Object.entries(vault.repos)) {
    for (const skill of Object.values(repoRec.skills)) {
      checkedSkills++;

      const treeDir = getTreeDir(skill.treeDigest, env);

      const verified = await verifyTree(skill.treeDigest, env);

      if (!verified.ok) {
        issues.push({
          severity: "error",
          category: "store",
          path: treeDir,
          message: `Vault skill "${repoKey}#${skill.name}": ${verified.reason}`,
        });

        continue;
      }

      const spec = await validateSkillDirectory(treeDir, {
        expectedName: skill.name,
        checkDirNameMatch: false,
      });

      if (!spec.valid) {
        issues.push({
          severity: "error",
          category: "spec",
          path: treeDir,
          message: `Vault skill "${repoKey}#${skill.name}" failed spec validation: ${spec.errors.join("; ")}`,
        });
      }
    }
  }

  for (const [stateKey] of Object.entries(state.managed)) {
    checkedLinks++;

    const absPath = resolveStateKeyPath(scopeRoot, stateKey);

    const conflict = await checkDestinationOwnership(absPath, stateKey, state);

    if (conflict) {
      issues.push({
        severity: "error",
        category: "ownership",
        path: stateKey,
        message: conflict.reason,
      });

      continue;
    }

    const st = await lstat(absPath).catch(() => null);

    if (!st) {
      issues.push({
        severity: "error",
        category: "drift",
        path: stateKey,
        message: `Managed path "${stateKey}" is recorded in .kask-state.json but missing on disk.`,
      });

      continue;
    }

    if (st.isSymbolicLink()) {
      const target = await readlink(absPath);

      const resolvedTarget = resolve(dirname(absPath), target);

      const targetExists = await lstat(resolvedTarget)
        .then(() => true)
        .catch(() => false);

      if (!targetExists) {
        issues.push({
          severity: "error",
          category: "dangling-link",
          path: stateKey,
          message: `Dangling symlink at "${stateKey}" -> "${target}".`,
        });
      }
    }
  }

  const projectSkillsDir = getProjectSkillsDir(scopeRoot);

  const diskSkills = await readdir(projectSkillsDir).catch(() => [] as string[]);

  for (const name of diskSkills) {
    if (name.startsWith(".")) continue;

    const absPath = join(projectSkillsDir, name);
    const key = makeStateKey(scopeRoot, absPath);

    const st = await lstat(absPath).catch(() => null);

    if (!st) continue;

    if (st.isSymbolicLink()) {
      const target = await readlink(absPath);

      const resolvedTarget = resolve(dirname(absPath), target);

      const exists = await lstat(resolvedTarget)
        .then(() => true)
        .catch(() => false);

      if (!exists) {
        if (!state.managed[key]) {
          issues.push({
            severity: "warning",
            category: "dangling-link",
            path: key,
            message: `Unmanaged dangling symlink at "${key}" -> "${target}".`,
          });
        }

        continue;
      }
    }

    const spec = await validateSkillDirectory(absPath, {
      expectedName: name,
      checkDirNameMatch: true,
    });

    const isManaged = Boolean(state.managed[key]);

    if (!spec.valid) {
      issues.push({
        severity: isManaged ? "error" : "warning",
        category: "spec",
        path: key,
        message: isManaged
          ? `Active skill "${key}" failed Agent Skills spec check: ${spec.errors.join("; ")}`
          : `[external] Unmanaged skill "${key}" failed Agent Skills spec check: ${spec.errors.join("; ")}`,
      });
    } else if (spec.frontmatterWarnings.length > 0) {
      issues.push({
        severity: "warning",
        category: "spec",
        path: key,
        message: isManaged
          ? `Active skill "${key}" has non-strict SKILL.md frontmatter: ${spec.frontmatterWarnings.join("; ")}`
          : `[external] Unmanaged skill "${key}" has non-strict SKILL.md frontmatter: ${spec.frontmatterWarnings.join("; ")}`,
      });
    }
  }

  if (lock) {
    const expectedCanonicalKeys = new Set<string>();

    for (const entry of lock.entries) {
      const key = makeStateKey(scopeRoot, join(projectSkillsDir, entry.publicName));
      const managedRec = state.managed[key];

      expectedCanonicalKeys.add(key);

      if (!managedRec) {
        issues.push({
          severity: "warning",
          category: "drift",
          path: key,
          message: `Lockfile entry "${entry.publicName}" is not materialized on disk. Run \`kask install\`.`,
        });
      } else {
        const expectedDeliveryKind = entry.delivery === "copy" ? "copy" : null;

        if (
          (expectedDeliveryKind === "copy" && managedRec.kind !== "copy") ||
          (expectedDeliveryKind === null && managedRec.kind === "copy")
        ) {
          issues.push({
            severity: "warning",
            category: "drift",
            path: key,
            message: `Materialized "${entry.publicName}" uses ${managedRec.kind} delivery, but lockfile specifies ${entry.delivery}. Run \`kask install\`.`,
          });
        }
      }

      if (entry.kind === "skill") {
        if (!(await hasTree(entry.treeDigest, env))) {
          issues.push({
            severity: "error",
            category: "store",
            path: key,
            message: `Pinned tree ${entry.treeDigest} for "${entry.publicName}" is missing from ~/.kask/store/trees/. Run \`kask install\`.`,
          });
        }

        if (
          managedRec &&
          entry.mode === "flat" &&
          managedRec.kind === "symlink" &&
          managedRec.treeDigest &&
          managedRec.treeDigest !== entry.treeDigest
        ) {
          issues.push({
            severity: "warning",
            category: "drift",
            path: key,
            message: `Materialized "${entry.publicName}" points to ${managedRec.treeDigest.slice(0, 19)}, but lockfile pins ${entry.treeDigest.slice(0, 19)}. Run \`kask install\`.`,
          });
        }

        const [repoKey, skillName] = entry.id.split("#");

        const vaultSkill =
          repoKey && skillName
            ? getOwn(getOwn(vault.repos, repoKey)?.skills, skillName)
            : undefined;

        if (vaultSkill && vaultSkill.treeDigest !== entry.treeDigest) {
          issues.push({
            severity: "warning",
            category: "drift",
            path: key,
            message: `Active skill "${entry.publicName}" is pinned to ${entry.treeDigest.slice(0, 19)} while vault has ${vaultSkill.treeDigest.slice(0, 19)}. Run \`kask upgrade\` to update.`,
          });
        }
      } else {
        if (
          managedRec &&
          entry.projectionDigest &&
          managedRec.kind === "projection" &&
          managedRec.treeDigest !== entry.projectionDigest
        ) {
          issues.push({
            severity: "warning",
            category: "drift",
            path: key,
            message: `Materialized pack "${entry.publicName}" uses projection ${managedRec.treeDigest.slice(0, 19)}, but lockfile pins ${entry.projectionDigest.slice(0, 19)}. Run \`kask install\`.`,
          });
        }

        for (const m of entry.members) {
          if (!(await hasTree(m.treeDigest, env))) {
            issues.push({
              severity: "error",
              category: "store",
              path: key,
              message: `Pinned member tree ${m.treeDigest} for "${entry.publicName}/${m.name}" is missing from store.`,
            });
          }

          if (m.promoted) {
            const memberKey = makeStateKey(scopeRoot, join(projectSkillsDir, m.name));
            const memberRec = state.managed[memberKey];

            expectedCanonicalKeys.add(memberKey);

            if (!memberRec) {
              issues.push({
                severity: "warning",
                category: "drift",
                path: memberKey,
                message: `Promoted member "${m.name}" from pack "${entry.publicName}" is not materialized on disk. Run \`kask install\`.`,
              });
            } else if (
              memberRec.kind === "symlink" &&
              memberRec.treeDigest &&
              memberRec.treeDigest !== m.treeDigest
            ) {
              issues.push({
                severity: "warning",
                category: "drift",
                path: memberKey,
                message: `Promoted member "${m.name}" points to ${memberRec.treeDigest.slice(0, 19)}, but lockfile pins ${m.treeDigest.slice(0, 19)}. Run \`kask install\`.`,
              });
            }
          }
        }
      }
    }

    for (const [stateKey, rec] of Object.entries(state.managed)) {
      if (!rec.adapter && !expectedCanonicalKeys.has(stateKey)) {
        issues.push({
          severity: "warning",
          category: "drift",
          path: stateKey,
          message: `Managed skill "${stateKey}" is present in .kask-state.json but absent from skills-lock.json. Run \`kask install\`.`,
        });
      }
    }
  }

  const errors = issues.filter((i) => i.severity === "error").length;
  const warnings = issues.filter((i) => i.severity === "warning").length;

  return {
    ok: errors === 0,
    scopeRoot,
    issues,
    summary: {
      errors,
      warnings,
      checkedSkills,
      checkedLinks,
    },
  } satisfies DoctorReport;
}
