import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { watch } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSyntheticLargeBareRepo, makeSkillMd } from "../../../test/sandbox.test-utils";
import { KaskError } from "../../core/errors";
import { buildSanitizedGitEnv } from "./exec";
import { extractGitTreeFromBareRepo } from "./objects";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();

    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("git cat-file streaming extraction", () => {
  test("settles promptly without hanging on early missing-object failure under stdin backpressure", async () => {
    const root = await mkdtemp(join(tmpdir(), "kask-catfile-missing-"));

    tempDirs.push(root);

    const { bareDir, commitSha } = await createSyntheticLargeBareRepo(
      root,
      "missing-blob-repo",
      19_500,
      16,
      { dropFirstBlob: true },
    );

    const destDir = join(root, "out");
    const gitEnv = buildSanitizedGitEnv(process.env);
    let caught: unknown;

    try {
      await extractGitTreeFromBareRepo(bareDir, commitSha, destDir, {
        prefixArgs: [],
        gitEnv,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(KaskError);
    expect((caught as KaskError).code).toBe("FETCH_FAILED");
  });

  test("settles promptly without hanging when aborted via signal under stdin backpressure", async () => {
    const root = await mkdtemp(join(tmpdir(), "kask-catfile-abort-"));

    tempDirs.push(root);

    const { bareDir, commitSha } = await createSyntheticLargeBareRepo(
      root,
      "abort-blob-repo",
      19_500,
      16,
    );

    const destDir = join(root, "out");
    const skillOutDir = join(destDir, "skills", "big");

    await mkdir(skillOutDir, { recursive: true });

    const controller = new AbortController();

    const watcher = watch(skillOutDir, () => {
      controller.abort(new Error("user-aborted-extraction"));
    });

    const gitEnv = buildSanitizedGitEnv(process.env);
    let caught: unknown;

    try {
      await extractGitTreeFromBareRepo(bareDir, commitSha, destDir, {
        prefixArgs: [],
        gitEnv,
        signal: controller.signal,
      });
    } catch (err) {
      caught = err;
    } finally {
      watcher.close();
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("user-aborted-extraction");
  });
});

describe("git ls-tree large explicit pathspec filtering", () => {
  const prefix = "p".repeat(100);
  const collisionDir = `${prefix}-000-extra`;
  const requestedPaths: string[] = [];
  let [root, bareDir, commitSha] = ["", "", ""];
  let gitEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "kask-many-paths-"));

    bareDir = join(root, "many.git");

    await mkdir(bareDir, { recursive: true });

    const id = {
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@l",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@l",
    };

    gitEnv = buildSanitizedGitEnv({ ...process.env, ...id });

    const git = (args: string[], input?: string) => {
      const opts = {
        cwd: bareDir,
        env: gitEnv,
        stdin: input !== undefined ? Buffer.from(input) : undefined,
      };

      const r = Bun.spawnSync(["git", ...args], opts);

      if (r.exitCode !== 0) throw new Error(r.stderr.toString());

      return r.stdout.toString().trim();
    };

    git(["init", "--bare", "-b", "main"]);

    const oid = git(["hash-object", "-w", "--stdin"], makeSkillMd("req", "Req", "# Req\n"));
    const tree = git(["mktree"], `100644 blob ${oid}\tSKILL.md\n`);

    const entries = Array.from({ length: 320 }, (_, i) => {
      const dir = `${prefix}-${String(i).padStart(3, "0")}`;

      requestedPaths.push(i % 2 === 0 ? `skills/${dir}/` : `skills/${dir}`);

      return `040000 tree ${tree}\t${dir}`;
    });

    entries.push(`040000 tree ${tree}\t${collisionDir}`);

    const skillsTree = git(["mktree"], `${entries.join("\n")}\n`);
    const rootTree = git(["mktree"], `040000 tree ${skillsTree}\tskills\n`);

    commitSha = git(["commit-tree", rootTree, "-m", "many"], "");

    git(["update-ref", "refs/heads/main", commitSha]);
  });

  afterAll(async () => {
    if (root) await rm(root, { recursive: true, force: true });
  });

  test("filters large explicit sparsePaths (> 300 paths and > 32 KiB) in-process without E2BIG", async () => {
    const dest = join(root, "out");
    const opts = { sparsePaths: requestedPaths, prefixArgs: [], gitEnv };

    expect(await extractGitTreeFromBareRepo(bareDir, commitSha, dest, opts)).toBe(320);

    const okPath = join(dest, "skills", `${prefix}-000`, "SKILL.md");
    const badPath = join(dest, "skills", collisionDir, "SKILL.md");

    expect(await readFile(okPath, "utf8")).toContain("# Req");

    expect(
      await lstat(badPath).then(
        () => true,
        () => false,
      ),
    ).toBe(false);
  });
});
