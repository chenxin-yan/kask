import { afterEach, describe, expect, test } from "bun:test";
import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { execute } from "crustjs";
import { withEnv } from "crustjs/testing";
import { createApp } from "../src/app";
import {
  createBareGitSkillRepo,
  createTestSandbox,
  makeSkillMd,
  type TestSandbox,
} from "./sandbox.test-utils";

const sandboxes: TestSandbox[] = [];

async function makeSandbox() {
  const sb = await createTestSandbox();

  sandboxes.push(sb);

  return sb;
}

afterEach(async () => {
  while (sandboxes.length > 0) {
    const sb = sandboxes.pop();

    if (sb) await sb.cleanup();
  }
});

interface NdjsonLine {
  type: string;
  data: Record<string, unknown>;
}

function parseNdjson(raw: string) {
  return raw
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as NdjsonLine);
}

function parseJsonErrorCode(raw: string) {
  return (JSON.parse(raw) as { code: string }).code;
}

describe("Periodic vault auto-update runner (kask vault auto)", () => {
  test("runs single-pass preview and --apply by default without mutating pinned projects", async () => {
    const sb = await makeSandbox();

    const emptyRes = await sb.runCli(["vault", "auto", "--json"]);

    expect(emptyRes.exitCode).toBe(0);
    expect(emptyRes.stderr).toBe("");

    const emptyData = JSON.parse(emptyRes.stdout) as { pass: number; repos: unknown[] };

    expect(emptyData.pass).toBe(1);
    expect(emptyData.repos).toEqual([]);

    const fixture = await createBareGitSkillRepo(sb.root, "auto-repo", [
      {
        path: "skills/alpha/SKILL.md",
        content: makeSkillMd("alpha", "Alpha v1", "# Alpha v1\n"),
      },
    ]);

    const addRes = await sb.runCli(["add", fixture.bareDir, "--json"]);

    expect(addRes.exitCode).toBe(0);

    const repoKey = (JSON.parse(addRes.stdout) as { repoKey: string }).repoKey;

    const proj = await sb.makeProject("auto-proj", { git: true });

    expect((await sb.runCli(["use", `${repoKey}#alpha`, "--project", proj])).exitCode).toBe(0);

    const pinnedLockBefore = await readFile(join(proj, ".agents", "skills-lock.json"), "utf8");

    await fixture.commitFiles(
      [
        {
          path: "skills/alpha/SKILL.md",
          content: makeSkillMd("alpha", "Alpha v2", "# Alpha v2\n"),
        },
        {
          path: "skills/alpha/references/notes.md",
          content: "New reference notes\n",
        },
      ],
      "update alpha to v2",
    );

    const previewRes = await sb.runCli(["vault", "auto", "--json"]);

    expect(previewRes.exitCode).toBe(0);

    const previewData = JSON.parse(previewRes.stdout) as {
      pass: number;
      applied: boolean;
      repos: Array<{ status: string }>;
      updates: unknown[];
    };

    expect(previewData.pass).toBe(1);
    expect(previewData.applied).toBe(false);
    expect(previewData.repos[0]!.status).toBe("update-available");
    expect(previewData.updates).toEqual([]);

    const applyRes = await sb.runCli(["vault", "auto", "--apply", "--diff", "--json"]);

    expect(applyRes.exitCode).toBe(0);

    const applyData = JSON.parse(applyRes.stdout) as {
      pass: number;
      applied: boolean;
      updates: Array<{ change: string; fileDiff?: { added: string[]; modified: string[] } }>;
    };

    expect(applyData.pass).toBe(1);
    expect(applyData.applied).toBe(true);
    expect(applyData.updates).toHaveLength(1);
    expect(applyData.updates[0]!.change).toBe("updated");
    expect(applyData.updates[0]!.fileDiff?.added).toEqual(["references/notes.md"]);
    expect(applyData.updates[0]!.fileDiff?.modified).toEqual(["SKILL.md"]);

    const pinnedSkillText = await readFile(
      join(proj, ".agents", "skills", "alpha", "SKILL.md"),
      "utf8",
    );

    const pinnedLockAfter = await readFile(join(proj, ".agents", "skills-lock.json"), "utf8");

    expect(pinnedSkillText).toContain("# Alpha v1");
    expect(pinnedLockAfter).toBe(pinnedLockBefore);

    const secondPassRes = await sb.runCli(["vault", "auto", "--apply", "--json"]);

    expect(secondPassRes.exitCode).toBe(0);

    const secondData = JSON.parse(secondPassRes.stdout) as {
      repos: Array<{ status: string }>;
      updates: unknown[];
    };

    expect(secondData.repos[0]!.status).toBe("up-to-date");
    expect(secondData.updates).toEqual([]);
  });

  test("streams NDJSON events and emits a final result summary on signal shutdown with --interval", async () => {
    const sb = await makeSandbox();

    const fixture = await createBareGitSkillRepo(sb.root, "stream-repo", [
      {
        path: "skills/streamed/SKILL.md",
        content: makeSkillMd("streamed", "Streamed v1", "# Streamed v1\n"),
      },
    ]);

    expect((await sb.runCli(["add", fixture.bareDir])).exitCode).toBe(0);

    const controller = new AbortController();

    let stdout = "";
    let stderr = "";
    const previousExitCode = process.exitCode;

    try {
      const exitCode = await withEnv(sb.env, () =>
        execute(createApp(), {
          argv: ["vault", "auto", "--interval", "60s", "--json"],
          signal: controller.signal,
          io: {
            stdout: {
              write(chunk) {
                stdout += Buffer.from(chunk).toString();

                if (stdout.includes('"type":"event"')) controller.abort();
              },
            },
            stderr: {
              write(chunk) {
                stderr += Buffer.from(chunk).toString();
              },
            },
          },
        }),
      );

      expect(exitCode).toBe(0);
    } finally {
      process.exitCode = previousExitCode ?? 0;
    }

    expect(stderr).toBe("");

    const lines = parseNdjson(stdout);

    expect(lines.map((l) => l.type)).toEqual(["event", "result"]);
    expect(lines[0]!.data.pass).toBe(1);
    expect(lines[1]!.data.passes).toBe(1);
    expect(lines[1]!.data.intervalSeconds).toBe(60);
    expect(lines[1]!.data.stoppedBySignal).toBe(true);
  });

  test.each(["SIGINT", "SIGTERM"] as const)(
    "flushes final NDJSON result line and exits cleanly on real %s",
    async (signalName) => {
      const sb = await makeSandbox();

      const res = await sb.runSubprocessCliWithSignal(
        ["vault", "auto", "--interval", "60s", "--json"],
        { signalName, triggerOnStdout: '"type":"event"' },
      );

      const lines = parseNdjson(res.stdout);
      const expectedExit = signalName === "SIGINT" ? 130 : 143;

      expect(res.signalCode === signalName || res.exitCode === expectedExit).toBe(true);
      expect(lines.map((l) => l.type)).toEqual(["event", "result"]);
      expect(lines[1]!.data.passes).toBe(1);
      expect(lines[1]!.data.stoppedBySignal).toBe(true);
      expect(res.stderr).toBe("");
    },
  );

  test("validates flags and returns exit code 1 on single-pass upstream check errors", async () => {
    const sb = await makeSandbox();

    const badInterval = await sb.runCli(["vault", "auto", "--interval", "10s", "--json"]);

    expect(badInterval.exitCode).toBe(1);
    expect(parseJsonErrorCode(badInterval.stderr)).toBe("INVALID_ARGS");

    const diffWithoutApply = await sb.runCli(["vault", "auto", "--diff", "--json"]);

    expect(diffWithoutApply.exitCode).toBe(1);
    expect(parseJsonErrorCode(diffWithoutApply.stderr)).toBe("INVALID_ARGS");

    const untrustedWithoutApply = await sb.runCli(["vault", "auto", "--allow-untrusted", "--json"]);

    expect(untrustedWithoutApply.exitCode).toBe(1);
    expect(parseJsonErrorCode(untrustedWithoutApply.stderr)).toBe("INVALID_ARGS");

    const removedOnceFlag = await sb.runCli(["vault", "auto", "--once"]);

    expect(removedOnceFlag.exitCode).toBe(2);

    const fixture = await createBareGitSkillRepo(sb.root, "broken-repo", [
      {
        path: "skills/beta/SKILL.md",
        content: makeSkillMd("beta", "Beta v1", "# Beta v1\n"),
      },
    ]);

    expect((await sb.runCli(["add", fixture.bareDir])).exitCode).toBe(0);

    await rm(fixture.bareDir, { recursive: true, force: true });

    const errorOnceRes = await sb.runCli(["vault", "auto", "--json"]);

    expect(errorOnceRes.exitCode).toBe(1);

    const errorData = JSON.parse(errorOnceRes.stdout) as { errors: unknown[] };

    expect(errorData.errors).toHaveLength(1);
  });
});
