import { lstat, mkdir, readFile, readlink, realpath, rename, rm, rmdir } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { computeTreeDigest, copySkillTree, hasGitMetadata } from "../core/digest";
import { KaskError } from "../core/errors";
import { createDirSymlink, writeJsonAtomic } from "../core/fs";
import { withFileLock } from "../core/lock";
import {
  getProjectAdvisoryLockPath,
  getProjectAgentsDir,
  getProjectLockPath,
  getProjectStatePath,
  toPosixPath,
} from "../core/paths";
import { isValidSpecSkillName } from "../core/spec";
import { ProjectLockSchema, ProjectStateSchema, parsePersistedJson } from "../schemas";
import type { ProjectLock, ProjectState } from "../types";

export function emptyProjectLock() {
  const lock: ProjectLock = { version: 1, projectionVersion: 1, entries: [] };

  return lock;
}

function emptyProjectState() {
  const state: ProjectState = { version: 1, managed: {} };

  return state;
}

export { writeJsonAtomic };

export async function readProjectLock(scopeRoot: string) {
  const lockPath = getProjectLockPath(scopeRoot);

  await assertProjectMetadataWritable(scopeRoot, [lockPath]);

  try {
    const raw = await readFile(lockPath, "utf8");

    return parsePersistedJson(ProjectLockSchema, raw, "skills-lock.json", lockPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;

    if (code === "ENOENT") return null;

    throw err;
  }
}

export async function readProjectState(scopeRoot: string) {
  const statePath = getProjectStatePath(scopeRoot);

  await assertProjectMetadataWritable(scopeRoot, [statePath]);

  try {
    const raw = await readFile(statePath, "utf8");

    return parsePersistedJson(ProjectStateSchema, raw, ".kask-state.json", statePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;

    if (code === "ENOENT") return emptyProjectState();

    throw err;
  }
}

async function assertSafeProjectMetadataDir(scopeRoot: string) {
  await assertNoEscapingSymlinkAncestors(scopeRoot, getProjectAgentsDir(scopeRoot));
}

async function assertNotSymlinkLeaf(filePath: string) {
  const st = await lstat(filePath).catch(() => null);

  if (st?.isSymbolicLink()) {
    throw new KaskError(
      "SECURITY_VIOLATION",
      `Refusing to write project metadata through symlink "${filePath}".`,
      { details: { filePath } },
    );
  }
}

export async function withProjectLock<T>(scopeRoot: string, fn: () => Promise<T>) {
  await assertSafeProjectMetadataDir(scopeRoot);

  await mkdir(getProjectAgentsDir(scopeRoot), { recursive: true });

  await assertNotSymlinkLeaf(getProjectAdvisoryLockPath(scopeRoot));

  return withFileLock(getProjectAdvisoryLockPath(scopeRoot), fn);
}

export function makeStateKey(scopeRoot: string, absPath: string) {
  const rel = relative(scopeRoot, absPath);

  if (rel && !rel.startsWith("..") && !isAbsolute(rel)) {
    return toPosixPath(rel);
  }

  return toPosixPath(absPath);
}

export function resolveStateKeyPath(scopeRoot: string, stateKey: string) {
  return isAbsolute(stateKey) ? stateKey : resolve(scopeRoot, stateKey);
}

function isPathInsideBase(baseDir: string, candidate: string) {
  const rel = relative(baseDir, candidate);

  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

async function assertNoEscapingSymlinkAncestors(rootBase: string, targetDir: string) {
  const resolvedRoot = resolve(rootBase);
  const resolvedTarget = resolve(targetDir);

  if (!isPathInsideBase(resolvedRoot, resolvedTarget)) {
    return;
  }

  let canonicalRoot = resolvedRoot;

  try {
    canonicalRoot = await realpath(resolvedRoot);
  } catch {
    return;
  }

  const rel = relative(resolvedRoot, resolvedTarget);
  const parts = rel ? rel.split(/[\\/]/).filter(Boolean) : [];
  let cursor = resolvedRoot;

  for (const part of parts) {
    cursor = join(cursor, part);

    let st;

    try {
      st = await lstat(cursor);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;

      if (code === "ENOENT") return;

      throw err;
    }

    if (st.isSymbolicLink()) {
      const resolvedLink = await realpath(cursor).catch(() => null);

      if (!resolvedLink || !isPathInsideBase(canonicalRoot, resolvedLink)) {
        throw new KaskError(
          "SECURITY_VIOLATION",
          `Ancestor directory "${cursor}" is a symlink escaping "${resolvedRoot}".`,
          { details: { ancestor: cursor, root: resolvedRoot } },
        );
      }
    }
  }
}

export function isDestinationWithinAllowedRoots(
  absPath: string,
  allowedSkillRoots: ReadonlyArray<string>,
) {
  const parentDir = dirname(resolve(absPath));

  return allowedSkillRoots.some((root) => resolve(root) === parentDir);
}

export async function assertDestinationWithinAllowedRoots(
  absPath: string,
  scopeRoot: string,
  allowedSkillRoots: ReadonlyArray<string>,
) {
  const resolvedPath = resolve(absPath);
  const parentDir = dirname(resolvedPath);
  const leafName = basename(resolvedPath);

  if (!isValidSpecSkillName(leafName)) {
    throw new KaskError(
      "SECURITY_VIOLATION",
      `Destination "${absPath}" has invalid skill directory name "${leafName}".`,
      { details: { absPath, leafName } },
    );
  }

  if (!isDestinationWithinAllowedRoots(resolvedPath, allowedSkillRoots)) {
    throw new KaskError(
      "SECURITY_VIOLATION",
      `Destination "${absPath}" is outside allowed skill roots for scope "${scopeRoot}".`,
      { details: { absPath, scopeRoot, allowedSkillRoots } },
    );
  }

  if (isPathInsideBase(resolve(scopeRoot), parentDir)) {
    await assertNoEscapingSymlinkAncestors(scopeRoot, parentDir);
  } else {
    const parentStat = await lstat(parentDir).catch(() => null);

    if (parentStat?.isSymbolicLink()) {
      throw new KaskError(
        "SECURITY_VIOLATION",
        `Adapter skills parent "${parentDir}" is a symlink and cannot be mutated safely.`,
        { details: { parentDir } },
      );
    }
  }
}

export interface OwnershipConflict {
  path: string;
  stateKey: string;
  reason: string;
}

export async function checkDestinationOwnership(
  absPath: string,
  stateKey: string,
  currentState: ProjectState,
  options?: { adoptableCopyDigest?: string },
) {
  let st;

  try {
    st = await lstat(absPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;

    if (code === "ENOENT") return null;

    throw err;
  }

  const prev = currentState.managed[stateKey];

  if (!prev) {
    if (options?.adoptableCopyDigest && st.isDirectory() && !st.isSymbolicLink()) {
      if (await hasGitMetadata(absPath)) {
        return {
          path: absPath,
          stateKey,
          reason: `Destination "${stateKey}" contains .git metadata and cannot be adopted automatically.`,
        } satisfies OwnershipConflict;
      }

      const actualDigest = await computeTreeDigest(absPath).catch(() => null);

      if (actualDigest === options.adoptableCopyDigest) {
        return null;
      }
    }

    return {
      path: absPath,
      stateKey,
      reason: `Destination "${stateKey}" already exists and is not owned by kask.`,
    } satisfies OwnershipConflict;
  }

  if (prev.kind === "symlink" || prev.kind === "projection") {
    if (!st.isSymbolicLink()) {
      return {
        path: absPath,
        stateKey,
        reason: `Managed symlink "${stateKey}" was replaced on disk by a non-symlink (${st.isDirectory() ? "directory" : "file"}).`,
      } satisfies OwnershipConflict;
    }

    const currentTarget = await readlink(absPath);

    if (currentTarget !== prev.target) {
      const resolvedPrev = resolve(dirname(absPath), prev.target);
      const resolvedCurr = resolve(dirname(absPath), currentTarget);

      if (resolvedPrev !== resolvedCurr) {
        return {
          path: absPath,
          stateKey,
          reason: `Managed symlink "${stateKey}" points to "${currentTarget}" instead of expected "${prev.target}".`,
        } satisfies OwnershipConflict;
      }
    }

    return null;
  }

  if (prev.kind === "copy") {
    if (!st.isDirectory() || st.isSymbolicLink()) {
      return {
        path: absPath,
        stateKey,
        reason: `Managed copied skill "${stateKey}" was replaced on disk by a ${st.isSymbolicLink() ? "symlink" : "file"}.`,
      } satisfies OwnershipConflict;
    }

    if (await hasGitMetadata(absPath)) {
      return {
        path: absPath,
        stateKey,
        reason: `Managed copied skill "${stateKey}" contains local .git metadata; refusing to overwrite or remove without --force.`,
      } satisfies OwnershipConflict;
    }

    const actualDigest = await computeTreeDigest(absPath);

    if (actualDigest !== prev.treeDigest) {
      return {
        path: absPath,
        stateKey,
        reason: `Managed copied skill "${stateKey}" has local modifications (digest ${actualDigest} != ${prev.treeDigest}).`,
      } satisfies OwnershipConflict;
    }

    return null;
  }

  return null;
}

export async function ensureDirTrackingCreated(dirPath: string, scopeRoot: string) {
  const missing: string[] = [];
  let cursor = resolve(dirPath);
  const stop = resolve(scopeRoot);

  while (cursor !== stop && cursor !== dirname(cursor)) {
    try {
      await lstat(cursor);

      break;
    } catch {
      missing.push(cursor);

      cursor = dirname(cursor);
    }
  }

  await mkdir(dirPath, { recursive: true });

  return missing.reverse().map((d) => makeStateKey(scopeRoot, d));
}

export async function atomicReplaceWithSymlink(absPath: string, target: string) {
  const parent = dirname(absPath);

  await mkdir(parent, { recursive: true });

  const existing = await lstat(absPath).catch(() => null);

  if (existing?.isSymbolicLink()) {
    const current = await readlink(absPath);

    if (current === target || resolve(parent, current) === resolve(parent, target)) return;
  }

  const tmpLink = join(
    parent,
    `.kask-link-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );

  await createDirSymlink(target, tmpLink);

  const needsBackupSwap = Boolean(
    existing &&
    (process.platform === "win32" || (existing.isDirectory() && !existing.isSymbolicLink())),
  );

  if (needsBackupSwap) {
    const backup = join(
      parent,
      `.kask-bak-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );

    await rename(absPath, backup);

    try {
      await rename(tmpLink, absPath);
    } catch (err) {
      await rm(tmpLink, { force: true }).catch(() => {});

      await rename(backup, absPath).catch(() => {});

      throw err;
    }

    await rm(backup, { recursive: true, force: true }).catch(() => {});

    return;
  }

  try {
    await rename(tmpLink, absPath);
  } catch (err) {
    await rm(tmpLink, { force: true }).catch(() => {});

    throw err;
  }
}

export async function atomicReplaceWithCopy(
  absPath: string,
  sourceDir: string,
  dereferenceExternal: boolean,
) {
  const parent = dirname(absPath);

  await mkdir(parent, { recursive: true });

  const stageDir = join(
    parent,
    `.kask-stage-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );

  try {
    const { digest } = await copySkillTree(sourceDir, stageDir, { dereferenceExternal });

    const existing = await lstat(absPath).catch(() => null);

    if (!existing) {
      await rename(stageDir, absPath);

      return digest;
    }

    const backup = join(
      parent,
      `.kask-bak-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    );

    await rename(absPath, backup);

    try {
      await rename(stageDir, absPath);
    } catch (err) {
      await rm(stageDir, { recursive: true, force: true }).catch(() => {});

      await rename(backup, absPath).catch(() => {});

      throw err;
    }

    await rm(backup, { recursive: true, force: true }).catch(() => {});

    return digest;
  } catch (err) {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});

    throw err;
  }
}

export async function assertProjectMetadataWritable(
  scopeRoot: string,
  paths: ReadonlyArray<string>,
) {
  await assertSafeProjectMetadataDir(scopeRoot);

  for (const filePath of paths) {
    await assertNotSymlinkLeaf(filePath);
  }
}

export async function cleanupEmptyCreatedDirs(
  createdDirs: ReadonlyArray<string>,
  scopeRoot: string,
  allowedSkillRoots: ReadonlyArray<string>,
) {
  const sorted = [...createdDirs].sort((a, b) => b.length - a.length);
  const resolvedScope = resolve(scopeRoot);
  const resolvedAgentsDir = resolve(getProjectAgentsDir(scopeRoot));

  const adapterRoots = allowedSkillRoots
    .map((r) => resolve(r))
    .filter((r) => r !== resolvedAgentsDir && !isPathInsideBase(resolvedAgentsDir, r));

  for (const key of sorted) {
    const abs = resolve(resolveStateKeyPath(scopeRoot, key));

    if (abs === resolvedScope || abs === resolvedAgentsDir) continue;

    if (!isPathInsideBase(resolvedScope, abs)) continue;

    const isAdapterAncestor = adapterRoots.some((root) => isPathInsideBase(abs, root));

    if (!isAdapterAncestor) continue;

    try {
      await assertNoEscapingSymlinkAncestors(scopeRoot, abs);

      const st = await lstat(abs);

      if (!st.isDirectory() || st.isSymbolicLink()) continue;

      await rmdir(abs);
    } catch {
      continue;
    }
  }
}
