import { lstat, mkdir, readdir, readlink, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadPackagedSkills } from "@crustjs/skills";
import { resolveAgentGlobalSkillsDir } from "../agents/capabilities";
import { filterActiveAdapters } from "../agents/detect";
import { computeTreeDigest, copySkillTree } from "../core/digest";
import { KaskError } from "../core/errors";
import { createDirSymlink, resolveCanonicalPath } from "../core/fs";
import { digestToDirName, getBundledSkillsDir, getGlobalSkillsDir } from "../core/paths";
import type { SetupActionRecord } from "./fs";
import type { DetectedAgent, KaskConfig, RuntimeEnv } from "../types";

function resolveBundledSkillSources() {
  try {
    const packaged = loadPackagedSkills();

    if (packaged.length > 0) {
      return packaged.map((s) => ({ name: s.name, sourceDir: s.sourceDir }));
    }
  } catch {
    // WARNING: source dev runs have no staged .crust/root/skills artifact yet
  }

  const devSkillsRoot = fileURLToPath(new URL("../../skills", import.meta.url));

  return loadPackagedSkills(devSkillsRoot).map((s) => ({
    name: s.name,
    sourceDir: s.sourceDir,
  }));
}

async function pathExists(p: string) {
  try {
    await lstat(p);

    return true;
  } catch {
    return false;
  }
}

async function materializeBundledSkill(
  name: string,
  sourceDir: string,
  env: RuntimeEnv,
  dryRun: boolean,
) {
  const digest = await computeTreeDigest(sourceDir);

  const activeDirName = digestToDirName(digest);
  const skillRoot = join(getBundledSkillsDir(env), name);
  const targetDir = join(skillRoot, activeDirName);

  if (dryRun || (await pathExists(targetDir))) {
    return { targetDir, skillRoot, activeDirName };
  }

  await mkdir(skillRoot, { recursive: true });

  const stageDir = join(
    skillRoot,
    `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );

  try {
    await copySkillTree(sourceDir, stageDir);

    try {
      await rename(stageDir, targetDir);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;

      if ((code === "EEXIST" || code === "ENOTEMPTY") && (await pathExists(targetDir))) {
        await rm(stageDir, { recursive: true, force: true });
      } else {
        throw err;
      }
    }
  } catch (err) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});

    throw err;
  }

  return { targetDir, skillRoot, activeDirName };
}

async function pruneStaleBundledVersions(skillRoot: string, activeDirName: string) {
  const entries = await readdir(skillRoot).catch(() => [] as string[]);

  for (const entry of entries) {
    if (entry === activeDirName || !entry.startsWith("sha256-")) continue;

    await rm(join(skillRoot, entry), { recursive: true, force: true }).catch(() => {});
  }
}

function isInsideDir(base: string, candidate: string) {
  const rel = relative(resolve(base), resolve(candidate));

  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function linkGlobalSkillSafely(
  linkPath: string,
  target: string,
  options: { dryRun: boolean; force: boolean; ownedRoots: ReadonlyArray<string> },
) {
  const existing = await lstat(linkPath).catch(() => null);

  if (existing) {
    if (existing.isSymbolicLink()) {
      const currentTarget = await readlink(linkPath);

      const resolvedCurrent = resolve(dirname(linkPath), currentTarget);
      const resolvedDesired = resolve(dirname(linkPath), target);

      const pointsToSame = currentTarget === target || resolvedCurrent === resolvedDesired;

      if (pointsToSame && (await pathExists(resolvedDesired))) {
        return "up-to-date" as const;
      }

      const ownedByKask = options.ownedRoots.some((root) => isInsideDir(root, resolvedCurrent));

      if (!options.force && !ownedByKask) {
        throw new KaskError(
          "OWNERSHIP_CONFLICT",
          `Refusing to overwrite non-kask symlink at "${linkPath}" -> "${currentTarget}". Pass --force to replace.`,
        );
      }
    } else if (!options.force) {
      throw new KaskError(
        "OWNERSHIP_CONFLICT",
        `Refusing to overwrite existing non-symlink at "${linkPath}". Pass --force to replace.`,
      );
    }
  }

  if (options.dryRun) {
    return "planned" as const;
  }

  await mkdir(dirname(linkPath), { recursive: true });

  if (existing && !existing.isSymbolicLink()) {
    await rm(linkPath, { recursive: true, force: true });
  }

  const tmpLink = `${linkPath}.kask-tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;

  await createDirSymlink(target, tmpLink);

  if (existing && process.platform === "win32" && existing.isSymbolicLink()) {
    const backup = `${linkPath}.kask-bak-${process.pid}-${Math.random().toString(36).slice(2)}`;

    await rename(linkPath, backup);

    try {
      await rename(tmpLink, linkPath);
    } catch (err) {
      await rm(tmpLink, { force: true }).catch(() => {});

      await rename(backup, linkPath).catch(() => {});

      throw err;
    }

    await rm(backup, { recursive: true, force: true }).catch(() => {});
  } else {
    try {
      await rename(tmpLink, linkPath);
    } catch (err) {
      await rm(tmpLink, { force: true }).catch(() => {});

      throw err;
    }
  }

  return existing ? ("updated" as const) : ("installed" as const);
}

export async function setupBundledSkills(
  detected: DetectedAgent[],
  options: { config: KaskConfig; dryRun: boolean; force: boolean; env: RuntimeEnv },
) {
  const actions: SetupActionRecord[] = [];
  const skills = resolveBundledSkillSources();
  const sharedDir = getGlobalSkillsDir(options.env);

  const canonicalSharedDir = await resolveCanonicalPath(sharedDir);

  const globalAdapters = filterActiveAdapters(detected, options.config, true);

  for (const skill of skills) {
    const materialized = await materializeBundledSkill(
      skill.name,
      skill.sourceDir,
      options.env,
      options.dryRun,
    );

    const sharedLink = join(sharedDir, skill.name);
    const ownedRoots = [getBundledSkillsDir(options.env), sharedLink];

    const status = await linkGlobalSkillSafely(sharedLink, materialized.targetDir, {
      dryRun: options.dryRun,
      force: options.force,
      ownedRoots,
    });

    if (!options.dryRun) {
      await pruneStaleBundledVersions(materialized.skillRoot, materialized.activeDirName);
    }

    actions.push({
      component: "skills",
      target: `shared:${skill.name}`,
      path: sharedLink,
      status,
    });

    for (const adapter of globalAdapters) {
      const agentSkillsDir = resolveAgentGlobalSkillsDir(adapter, options.env);

      if (!agentSkillsDir || (await resolveCanonicalPath(agentSkillsDir)) === canonicalSharedDir) {
        continue;
      }

      const agentLink = join(agentSkillsDir, skill.name);
      const relTarget = relative(dirname(agentLink), sharedLink);

      const agentStatus = await linkGlobalSkillSafely(agentLink, relTarget, {
        dryRun: options.dryRun,
        force: options.force,
        ownedRoots,
      });

      actions.push({
        component: "skills",
        target: `${adapter.id}:${skill.name}`,
        path: agentLink,
        status: agentStatus,
      });
    }
  }

  return actions;
}
