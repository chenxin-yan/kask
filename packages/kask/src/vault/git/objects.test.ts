import { afterEach, describe, expect, test } from "bun:test";
import { watch } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSyntheticLargeBareRepo } from "../../../test/sandbox.test-utils";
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
