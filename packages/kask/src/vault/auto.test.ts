import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addToVault } from "./add";
import {
  MAX_AUTO_INTERVAL_SECONDS,
  MIN_AUTO_INTERVAL_SECONDS,
  parseIntervalSeconds,
  runVaultAutoLoop,
  runVaultAutoPass,
  waitWithAbort,
  type VaultAutoPassResult,
} from "./auto";
import { removeFromVault } from "./maintain";
import { createBareGitSkillRepo, makeSkillMd } from "../../test/sandbox.test-utils";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();

    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("parseIntervalSeconds", () => {
  const validCases: ReadonlyArray<readonly [string, number]> = [
    ["60", MIN_AUTO_INTERVAL_SECONDS],
    ["60s", 60],
    ["5m", 300],
    ["1h", 3_600],
    ["24h", 86_400],
    ["1d", 86_400],
    ["7d", MAX_AUTO_INTERVAL_SECONDS],
    ["3600", 3_600],
    [" 2H ", 7_200],
  ];

  test.each(validCases)("parses %s -> %d seconds", (input, expected) => {
    expect(parseIntervalSeconds(input)).toBe(expected);
  });

  test.each(["", "0", "59", "59s", "8d", "604801", "-60", "1.5h", "10w", "abc"])(
    "rejects invalid or out-of-range interval %s",
    (input) => {
      expect(() => parseIntervalSeconds(input)).toThrow(/interval/i);
    },
  );
});

describe("waitWithAbort", () => {
  test("returns false immediately when signal is already aborted or aborts during wait", async () => {
    const alreadyAborted = new AbortController();

    alreadyAborted.abort();

    expect(await waitWithAbort(60_000, alreadyAborted.signal)).toBe(false);

    const controller = new AbortController();

    queueMicrotask(() => controller.abort());

    expect(await waitWithAbort(60_000, controller.signal)).toBe(false);
  });
});

describe("runVaultAutoLoop", () => {
  test("runs non-overlapping passes in continuous mode and stops cleanly on abort", async () => {
    const root = await mkdtemp(join(tmpdir(), "kask-auto-loop-"));

    tempDirs.push(root);

    const env = {
      HOME: join(root, "home"),
      KASK_HOME: join(root, "kask-home"),
      PATH: process.env.PATH ?? "/usr/bin:/bin",
    };

    const fixture = await createBareGitSkillRepo(root, "loop-repo", [
      {
        path: "skills/beta/SKILL.md",
        content: makeSkillMd("beta", "Beta v1", "# Beta v1\n"),
      },
    ]);

    await addToVault(fixture.bareDir, { env });

    const controller = new AbortController();
    const seenPasses: VaultAutoPassResult[] = [];

    const loop = runVaultAutoLoop({
      apply: true,
      intervalSeconds: 60,
      signal: controller.signal,
      env,
      wait: async () => {
        if (seenPasses.length === 1) {
          await fixture.commitFiles(
            [
              {
                path: "skills/beta/SKILL.md",
                content: makeSkillMd("beta", "Beta v2", "# Beta v2\n"),
              },
            ],
            "beta v2",
          );

          return true;
        }

        controller.abort();

        return false;
      },
    });

    let step = await loop.next();

    while (!step.done) {
      seenPasses.push(step.value);

      step = await loop.next();
    }

    expect(seenPasses).toHaveLength(2);
    expect(seenPasses[0]!.updates).toEqual([]);
    expect(seenPasses[1]!.updates).toHaveLength(1);
    expect(step.value.passes).toBe(2);
    expect(step.value.lastAvailable).toBe(1);
    expect(step.value.totalUpdated).toBe(1);
    expect(step.value.stoppedBySignal).toBe(true);
  });

  test("stays alive on an empty vault and recovers from pass-level filter errors in continuous mode", async () => {
    const root = await mkdtemp(join(tmpdir(), "kask-auto-resilient-"));

    tempDirs.push(root);

    const env = {
      HOME: join(root, "home"),
      KASK_HOME: join(root, "kask-home"),
      PATH: process.env.PATH ?? "/usr/bin:/bin",
    };

    const emptyPasses: VaultAutoPassResult[] = [];

    const emptyLoop = runVaultAutoLoop({
      apply: false,
      intervalSeconds: 60,
      maxPasses: 2,
      env,
      wait: async () => true,
    });

    let step = await emptyLoop.next();

    while (!step.done) {
      emptyPasses.push(step.value);

      step = await emptyLoop.next();
    }

    expect(emptyPasses).toHaveLength(2);
    expect(emptyPasses[0]!.repos).toEqual([]);
    expect(emptyPasses[1]!.repos).toEqual([]);
    expect(step.value.passes).toBe(2);

    const fixture = await createBareGitSkillRepo(root, "vanish-repo", [
      {
        path: "skills/gamma/SKILL.md",
        content: makeSkillMd("gamma", "Gamma v1", "# Gamma v1\n"),
      },
    ]);

    const added = await addToVault(fixture.bareDir, { env });

    const recoveredPasses: VaultAutoPassResult[] = [];

    const errorLoop = runVaultAutoLoop({
      repoFilter: added.repoKey,
      apply: false,
      intervalSeconds: 60,
      maxPasses: 3,
      env,
      wait: async () => {
        if (recoveredPasses.length === 1) {
          await removeFromVault(added.repoKey, { env });
        } else if (recoveredPasses.length === 2) {
          await addToVault(fixture.bareDir, { env });
        }

        return true;
      },
    });

    let errStep = await errorLoop.next();

    while (!errStep.done) {
      recoveredPasses.push(errStep.value);

      errStep = await errorLoop.next();
    }

    expect(recoveredPasses).toHaveLength(3);
    expect(recoveredPasses[0]!.errors).toEqual([]);
    expect(recoveredPasses[1]!.errors).toHaveLength(1);
    expect(recoveredPasses[2]!.errors).toEqual([]);
    expect(errStep.value.totalErrors).toBe(1);
  });

  test("does not repeatedly re-fetch an unchanged commit after the last selected skill is removed upstream", async () => {
    const root = await mkdtemp(join(tmpdir(), "kask-auto-empty-selection-"));

    tempDirs.push(root);

    const env = {
      HOME: join(root, "home"),
      KASK_HOME: join(root, "kask-home"),
      PATH: process.env.PATH ?? "/usr/bin:/bin",
    };

    const fixture = await createBareGitSkillRepo(root, "removed-skill-repo", [
      {
        path: "skills/solo/SKILL.md",
        content: makeSkillMd("solo", "Solo v1", "# Solo v1\n"),
      },
    ]);

    await addToVault(fixture.bareDir, { env });

    await fixture.removeFile("skills/solo/SKILL.md", "remove last skill");

    const seenPasses: VaultAutoPassResult[] = [];

    const loop = runVaultAutoLoop({
      apply: true,
      intervalSeconds: 60,
      maxPasses: 3,
      env,
      wait: async () => true,
    });

    let step = await loop.next();

    while (!step.done) {
      seenPasses.push(step.value);

      step = await loop.next();
    }

    expect(seenPasses).toHaveLength(3);
    expect(seenPasses[0]!.repos[0]!.status).toBe("update-available");
    expect(seenPasses[0]!.updates.map((u) => u.change)).toEqual(["removed"]);
    expect(seenPasses[1]!.repos[0]!.status).toBe("up-to-date");
    expect(seenPasses[1]!.updates).toEqual([]);
    expect(seenPasses[2]!.repos[0]!.status).toBe("up-to-date");
    expect(seenPasses[2]!.updates).toEqual([]);
  });

  test("aborts an in-flight apply pass cleanly without reporting the vault up to date", async () => {
    const root = await mkdtemp(join(tmpdir(), "kask-auto-abort-apply-"));

    tempDirs.push(root);

    const env = {
      HOME: join(root, "home"),
      KASK_HOME: join(root, "kask-home"),
      PATH: process.env.PATH ?? "/usr/bin:/bin",
    };

    const fixture = await createBareGitSkillRepo(root, "abort-apply-repo", [
      {
        path: "skills/delta/SKILL.md",
        content: makeSkillMd("delta", "Delta v1", "# Delta v1\n"),
      },
    ]);

    await addToVault(fixture.bareDir, { env });

    await fixture.commitFiles(
      [
        {
          path: "skills/delta/SKILL.md",
          content: makeSkillMd("delta", "Delta v2", "# Delta v2\n"),
        },
      ],
      "delta v2",
    );

    const aborted = new AbortController();

    aborted.abort(new Error("cancelled-apply"));

    let caught: unknown;

    try {
      await runVaultAutoPass({
        pass: 1,
        apply: true,
        signal: aborted.signal,
        env,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("cancelled-apply");
  });
});
