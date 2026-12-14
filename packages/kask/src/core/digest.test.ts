import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeSkillMd } from "../../test/sandbox.test-utils";
import {
  computeTreeDigest,
  computeTreeFileDiff,
  hasGitMetadata,
  isDotGitSegment,
  listSkillTreeFiles,
} from "./digest";
import { KaskError } from "./errors";

const tempDirs: string[] = [];

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), "kask-digest-test-"));

  tempDirs.push(dir);

  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;

    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Deterministic raw-byte tree digest", () => {
  test("preserves binary bytes, exec bit, ignores .git/.DS_Store, and rejects escaping symlinks", async () => {
    const root = await makeTempDir();

    const skillA = join(root, "tree-a");
    const skillB = join(root, "tree-b");

    await mkdir(join(skillA, "assets"), { recursive: true });

    await mkdir(join(skillB, "assets"), { recursive: true });

    const binV1 = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);
    const binLF = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0a, 0x1a, 0x0a, 0x00, 0xff]);

    await writeFile(join(skillA, "SKILL.md"), makeSkillMd("demo", "Demo"));

    await writeFile(join(skillA, "assets", "icon.png"), binV1);

    await writeFile(join(skillA, ".DS_Store"), "junk");

    await mkdir(join(skillA, ".git"), { recursive: true });

    await writeFile(join(skillA, ".git", "HEAD"), "ref: refs/heads/main\n");

    await writeFile(join(skillB, "SKILL.md"), makeSkillMd("demo", "Demo"));

    await writeFile(join(skillB, "assets", "icon.png"), binV1);

    const dA = await computeTreeDigest(skillA);

    const dB = await computeTreeDigest(skillB);

    expect(dA).toBe(dB);

    await writeFile(join(skillB, "assets", "icon.png"), binLF);

    const dBLf = await computeTreeDigest(skillB);

    expect(dBLf).not.toBe(dA);

    await writeFile(join(skillB, "assets", "icon.png"), binV1);

    await writeFile(join(skillB, "run.sh"), "#!/bin/sh\necho ok\n");

    const dNonExec = await computeTreeDigest(skillB);

    await chmod(join(skillB, "run.sh"), 0o755);

    const dExec = await computeTreeDigest(skillB);

    expect(dExec).not.toBe(dNonExec);

    await symlink("/etc/hosts", join(skillB, "escape-link"));

    let escapeError: unknown;

    try {
      await computeTreeDigest(skillB);
    } catch (err) {
      escapeError = err;
    }

    expect(escapeError).toBeInstanceOf(KaskError);

    expect(await hasGitMetadata(skillA)).toBe(true);

    expect(await hasGitMetadata(skillB)).toBe(false);

    const backslashDir = join(root, "backslash-skill");

    await mkdir(backslashDir, { recursive: true });

    await writeFile(join(backslashDir, "SKILL.md"), makeSkillMd("demo", "Demo"));

    await writeFile(join(backslashDir, "a\\b.txt"), "alias");

    let backslashErr: unknown;

    try {
      await computeTreeDigest(backslashDir);
    } catch (err) {
      backslashErr = err;
    }

    expect(backslashErr).toBeInstanceOf(KaskError);
    expect((backslashErr as KaskError).code).toBe("SECURITY_VIOLATION");
  });

  test("ignores case-variant dot-git directories and diffs executable bits and symlink identity accurately", async () => {
    expect(isDotGitSegment(".GIT")).toBe(true);
    expect(isDotGitSegment(".git.")).toBe(true);
    expect(isDotGitSegment(".\ufeffgit")).toBe(true);
    expect(isDotGitSegment("git~1")).toBe(true);
    expect(isDotGitSegment("git-notes")).toBe(false);

    const root = await makeTempDir();

    const dirA = join(root, "v1");
    const dirB = join(root, "v2");

    await mkdir(join(dirA, ".GIT"), { recursive: true });

    await mkdir(join(dirA, "scripts"), { recursive: true });

    await mkdir(join(dirB, "scripts"), { recursive: true });

    await writeFile(join(dirA, ".GIT", "config"), "ignored\n");

    await writeFile(join(dirA, "SKILL.md"), makeSkillMd("demo", "Demo v1"));

    await writeFile(join(dirA, "scripts", "run.sh"), "#!/bin/sh\necho ok\n");

    await chmod(join(dirA, "scripts", "run.sh"), 0o644);

    await symlink("SKILL.md", join(dirA, "same-link.md"));

    await symlink("SKILL.md", join(dirA, "moved-link.md"));

    await writeFile(join(dirB, "SKILL.md"), makeSkillMd("demo", "Demo v2"));

    await writeFile(join(dirB, "scripts", "run.sh"), "#!/bin/sh\necho ok\n");

    await chmod(join(dirB, "scripts", "run.sh"), 0o755);

    await symlink("SKILL.md", join(dirB, "same-link.md"));

    await symlink("scripts/run.sh", join(dirB, "moved-link.md"));

    const filesA = await listSkillTreeFiles(dirA);

    expect(filesA.some((f) => f.path.toLowerCase().includes(".git"))).toBe(false);

    expect(await hasGitMetadata(dirA)).toBe(true);

    expect(await hasGitMetadata(dirB)).toBe(false);

    const diff = await computeTreeFileDiff(dirA, dirB);

    expect(diff.added).toEqual([]);
    expect(diff.removed).toEqual([]);
    expect(diff.modified).toEqual(["SKILL.md", "moved-link.md", "scripts/run.sh"]);
  });
});
