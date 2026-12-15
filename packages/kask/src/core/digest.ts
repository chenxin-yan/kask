import { createHash } from "node:crypto";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { KaskError } from "./errors";
import { trimEndChars } from "./text";

const HFS_IGNORABLE_RE = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;

export function isDotGitSegment(segment: string) {
  const stripped = trimEndChars(segment.replace(HFS_IGNORABLE_RE, ""), ". ").toLowerCase();

  return stripped === ".git" || /^git~[0-9]+$/.test(stripped);
}

function isIgnoredEntryName(name: string) {
  return name.toLowerCase() === ".ds_store" || isDotGitSegment(name);
}

function assertPortableEntryName(name: string, parentDir: string) {
  if (name.includes("\\") || name.includes("/") || name.includes("\0")) {
    throw new KaskError(
      "SECURITY_VIOLATION",
      `Entry name "${name}" in "${parentDir}" contains a path separator or null byte and cannot be hashed portably.`,
      { details: { name, parentDir } },
    );
  }
}

interface TreeEntry {
  kind: "F" | "L";
  relPath: string;
  absPath: string;
  executable: boolean;
  symlinkTarget?: string;
}

function isPathInsideRoot(canonicalRoot: string, candidate: string) {
  const rel = relative(canonicalRoot, candidate);

  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function assertSymlinkWithinRoot(canonicalRoot: string, linkAbsPath: string, linkTarget: string) {
  const linkDir = dirname(linkAbsPath);

  const lexicalResolved = isAbsolute(linkTarget)
    ? resolve(linkTarget)
    : resolve(linkDir, linkTarget);

  if (!isPathInsideRoot(canonicalRoot, lexicalResolved)) {
    throw new KaskError(
      "SECURITY_VIOLATION",
      `Symlink "${relative(canonicalRoot, linkAbsPath)}" targets "${linkTarget}", which escapes the skill root "${canonicalRoot}".`,
      { details: { link: linkAbsPath, target: linkTarget, root: canonicalRoot } },
    );
  }
}

async function assertResolvedSymlinkWithinRoot(
  canonicalRoot: string,
  linkAbsPath: string,
  linkTarget: string,
) {
  assertSymlinkWithinRoot(canonicalRoot, linkAbsPath, linkTarget);

  try {
    const resolvedTarget = await realpath(linkAbsPath);

    if (!isPathInsideRoot(canonicalRoot, resolvedTarget)) {
      throw new KaskError(
        "SECURITY_VIOLATION",
        `Symlink "${relative(canonicalRoot, linkAbsPath)}" resolves to "${resolvedTarget}", which escapes the skill root "${canonicalRoot}".`,
        { details: { link: linkAbsPath, resolvedTarget, root: canonicalRoot } },
      );
    }
  } catch (err) {
    if (err instanceof KaskError) throw err;
  }
}

async function walkSkillTree(rootDir: string, options?: { allowExternalSymlinks?: boolean }) {
  const canonicalRoot = await realpath(rootDir);

  const entries: TreeEntry[] = [];

  async function walk(currentDir: string, relPrefix: string) {
    const names = await readdir(currentDir);

    for (const name of names) {
      if (isIgnoredEntryName(name)) continue;

      assertPortableEntryName(name, currentDir);

      const absPath = join(currentDir, name);
      const relPath = relPrefix === "" ? name : `${relPrefix}/${name}`;

      const st = await lstat(absPath);

      if (st.isSymbolicLink()) {
        const target = await readlink(absPath);

        if (!options?.allowExternalSymlinks) {
          await assertResolvedSymlinkWithinRoot(canonicalRoot, absPath, target);
        }

        entries.push({
          kind: "L",
          relPath,
          absPath,
          executable: false,
          symlinkTarget: target,
        });
      } else if (st.isDirectory()) {
        await walk(absPath, relPath);
      } else if (st.isFile()) {
        const executable = (st.mode & 0o100) !== 0;

        entries.push({
          kind: "F",
          relPath,
          absPath,
          executable,
        });
      }
    }
  }

  await walk(canonicalRoot, "");

  entries.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));

  return entries;
}

export async function computeTreeDigest(
  rootDir: string,
  options?: { allowExternalSymlinks?: boolean },
) {
  const entries = await walkSkillTree(rootDir, options);

  const hash = createHash("sha256");

  for (const entry of entries) {
    if (entry.kind === "F") {
      const rawBytes = await readFile(entry.absPath);

      const execBit = entry.executable ? "1" : "0";

      hash.update(`F\x00${entry.relPath}\x00${execBit}\x00${rawBytes.byteLength}\x00`);

      hash.update(rawBytes);

      hash.update("\x00");
    } else {
      const targetBytes = Buffer.from(entry.symlinkTarget ?? "", "utf8");

      hash.update(`L\x00${entry.relPath}\x000\x00${targetBytes.byteLength}\x00`);

      hash.update(targetBytes);

      hash.update("\x00");
    }
  }

  return `sha256:${hash.digest("hex")}`;
}

export async function copySkillTree(
  srcDir: string,
  destDir: string,
  options?: { dereferenceExternal?: boolean },
) {
  const canonicalSrc = await realpath(srcDir);

  await mkdir(destDir, { recursive: true });

  async function copyWalk(currentDir: string, relPrefix: string) {
    const names = await readdir(currentDir);

    for (const name of names) {
      if (isIgnoredEntryName(name)) continue;

      assertPortableEntryName(name, currentDir);

      const srcPath = join(currentDir, name);
      const relPath = relPrefix === "" ? name : `${relPrefix}/${name}`;
      const dstPath = join(destDir, relPath);

      const st = await lstat(srcPath);

      if (st.isSymbolicLink()) {
        const target = await readlink(srcPath);

        if (options?.dereferenceExternal) {
          const targetAbs = isAbsolute(target) ? target : resolve(dirname(srcPath), target);

          const resolved = await realpath(targetAbs);

          const targetStat = await lstat(resolved);

          if (targetStat.isDirectory()) {
            await mkdir(dstPath, { recursive: true });

            await copySkillTree(resolved, dstPath, { dereferenceExternal: true });
          } else if (targetStat.isFile()) {
            await mkdir(dirname(dstPath), { recursive: true });

            const rawBytes = await readFile(resolved);

            await writeFile(dstPath, rawBytes);

            if ((targetStat.mode & 0o100) !== 0) {
              await chmod(dstPath, 0o755);
            }
          }
        } else {
          await assertResolvedSymlinkWithinRoot(canonicalSrc, srcPath, target);

          await mkdir(dirname(dstPath), { recursive: true });

          await symlink(target, dstPath);
        }
      } else if (st.isDirectory()) {
        await mkdir(dstPath, { recursive: true });

        await copyWalk(srcPath, relPath);
      } else if (st.isFile()) {
        await mkdir(dirname(dstPath), { recursive: true });

        const rawBytes = await readFile(srcPath);

        await writeFile(dstPath, rawBytes);

        if ((st.mode & 0o100) !== 0) {
          await chmod(dstPath, 0o755);
        }
      }
    }
  }

  await copyWalk(canonicalSrc, "");

  const entries = await walkSkillTree(destDir);

  const digest = await computeTreeDigest(destDir);

  return { digest, fileCount: entries.length };
}

export async function computeMaterializedCopyDigest(
  sourceDir: string,
  dereferenceExternal: boolean,
) {
  if (!dereferenceExternal) {
    return computeTreeDigest(sourceDir);
  }

  const stage = await mkdtemp(join(tmpdir(), "kask-copy-digest-"));

  try {
    const { digest } = await copySkillTree(sourceDir, stage, { dereferenceExternal: true });

    return digest;
  } finally {
    await rm(stage, { recursive: true, force: true }).catch(() => {});
  }
}

export async function hasGitMetadata(rootDir: string) {
  async function scan(currentDir: string): Promise<boolean> {
    const names = await readdir(currentDir);

    for (const name of names) {
      if (isDotGitSegment(name)) {
        return true;
      }

      const absPath = join(currentDir, name);

      const st = await lstat(absPath);

      if (st.isDirectory() && !st.isSymbolicLink()) {
        if (await scan(absPath)) {
          return true;
        }
      }
    }

    return false;
  }

  return scan(rootDir);
}

export async function listSkillTreeFiles(
  rootDir: string,
  options?: { allowExternalSymlinks?: boolean },
) {
  const entries = await walkSkillTree(rootDir, options);

  return entries.map((e) =>
    e.kind === "F"
      ? { path: e.relPath, kind: "file" as const, executable: e.executable }
      : {
          path: e.relPath,
          kind: "symlink" as const,
          ...(e.symlinkTarget !== undefined ? { target: e.symlinkTarget } : {}),
        },
  );
}

export async function computeTreeFileDiff(oldDir: string, newDir: string) {
  const oldFiles = await listSkillTreeFiles(oldDir);

  const newFiles = await listSkillTreeFiles(newDir);

  const oldMap = new Map(oldFiles.map((f) => [f.path, f]));
  const newMap = new Map(newFiles.map((f) => [f.path, f]));

  const added = [...newMap.keys()].filter((p) => !oldMap.has(p)).sort();
  const removed = [...oldMap.keys()].filter((p) => !newMap.has(p)).sort();
  const modified: string[] = [];

  for (const p of [...oldMap.keys()].filter((x) => newMap.has(x)).sort()) {
    const oldEntry = oldMap.get(p);
    const newEntry = newMap.get(p);

    if (!oldEntry || !newEntry) continue;

    if (oldEntry.kind !== newEntry.kind) {
      modified.push(p);

      continue;
    }

    if (oldEntry.kind === "symlink" && newEntry.kind === "symlink") {
      if (oldEntry.target !== newEntry.target) modified.push(p);

      continue;
    }

    if (oldEntry.kind === "file" && newEntry.kind === "file") {
      if (oldEntry.executable !== newEntry.executable) {
        modified.push(p);

        continue;
      }

      try {
        const a = await readFile(join(oldDir, p));

        const b = await readFile(join(newDir, p));

        if (!a.equals(b)) modified.push(p);
      } catch {
        modified.push(p);
      }
    }
  }

  return { added, removed, modified };
}
