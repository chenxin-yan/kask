import { afterEach, describe, expect, test } from "bun:test";
import { lstat, mkdir, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readConfig } from "../src/core/config";
import {
  createBareGitSkillRepo,
  createTestSandbox,
  makeSkillMd,
  type TestSandbox,
} from "./sandbox.test-utils";
import { readVaultLock } from "../src/vault/catalog";
import { evaluateTrust } from "../src/vault/pinned";

const sandboxes: TestSandbox[] = [];

async function makeSandbox() {
  const sb = await createTestSandbox();

  sandboxes.push(sb);

  return sb;
}

afterEach(async () => {
  while (sandboxes.length > 0) {
    const sb = sandboxes.pop()!;

    await sb.cleanup();
  }
});

describe("Phase 1: Core invariants, incremental transitions, adapters, --copy, git exclude, presets & restore", () => {
  test("zero phantom tool folders + strict adapter detection + .git/info/exclude exact paths", async () => {
    const sb = await makeSandbox();

    const fixture = await createBareGitSkillRepo(sb.root, "tool-test", [
      { path: "skills/ui/SKILL.md", content: makeSkillMd("ui", "UI guidelines") },
    ]);

    const proj = await sb.makeProject("clean-tools", { git: true });

    expect((await sb.runCli(["add", fixture.bareDir])).exitCode).toBe(0);

    expect((await sb.runCli(["use", "ui"], { cwd: proj })).exitCode).toBe(0);

    expect(
      await lstat(join(proj, ".claude"))
        .then(() => true)
        .catch(() => false),
    ).toBe(false);

    expect(
      await lstat(join(proj, ".cursor"))
        .then(() => true)
        .catch(() => false),
    ).toBe(false);

    await mkdir(join(sb.home, ".claude"), { recursive: true });

    await writeFile(join(sb.home, ".claude", "settings.json"), "{}\n");

    await mkdir(join(sb.home, ".codex"), { recursive: true });

    await writeFile(join(sb.home, ".codex", "config.toml"), "");

    expect((await sb.runCli(["use", "ui"], { cwd: proj })).exitCode).toBe(0);

    const claudeLink = join(proj, ".claude", "skills", "ui");

    expect((await lstat(claudeLink)).isSymbolicLink()).toBe(true);

    expect(await readlink(claudeLink)).toBe("../../.agents/skills/ui");

    expect(
      await lstat(join(proj, ".cursor"))
        .then(() => true)
        .catch(() => false),
    ).toBe(false);

    expect(
      await lstat(join(proj, ".codex"))
        .then(() => true)
        .catch(() => false),
    ).toBe(false);

    const exclude = await readFile(join(proj, ".git", "info", "exclude"), "utf8");

    expect(exclude).toContain(".agents/.kask-state.json");
    expect(exclude).toContain(".agents/.kask.lock");
    expect(exclude).toContain(".agents/skills/ui");
    expect(exclude).toContain(".claude/skills/ui");
    expect(exclude).not.toContain(".agents/skills/*");

    expect(
      await lstat(join(proj, ".gitignore"))
        .then(() => true)
        .catch(() => false),
    ).toBe(false);

    expect((await sb.runCli(["unuse", "ui"], { cwd: proj })).exitCode).toBe(0);

    expect(
      await lstat(join(proj, ".claude"))
        .then(() => true)
        .catch(() => false),
    ).toBe(false);
  });

  test("incremental vault add, router promote/fold/unpromote/exclude, --copy self-containment, presets & vault restore", async () => {
    const sb = await makeSandbox();

    const fixture = await createBareGitSkillRepo(sb.root, "multi-pack", [
      { path: "skills/a/SKILL.md", content: makeSkillMd("a", "Skill A v1", "# A v1\n") },
      { path: "skills/b/SKILL.md", content: makeSkillMd("b", "Skill B v1", "# B v1\n") },
      {
        path: "skills/c/SKILL.md",
        content: makeSkillMd("c", "Skill C with fork", "# C\nUse $ARGUMENTS\n", "context: fork"),
      },
    ]);

    expect((await sb.runCli(["add", fixture.bareDir, "-s", "a"])).exitCode).toBe(0);

    const vaultAfterA = await readVaultLock(sb.env);

    const aCommitV1 = vaultAfterA.repos["_local/multi-pack"]?.skills["a"]?.commitSha;

    expect(aCommitV1).toBeDefined();
    expect(vaultAfterA.repos["_local/multi-pack"]?.selection).toEqual(["a"]);

    await fixture.commitFiles(
      [{ path: "skills/a/SKILL.md", content: makeSkillMd("a", "Skill A v2", "# A v2\n") }],
      "bump a to v2",
    );

    const addB = await sb.runCli(["add", fixture.bareDir, "-s", "b", "--json"]);

    expect(addB.exitCode).toBe(0);
    expect(addB.stderr).toContain("moved to");
    expect(addB.stderr).not.toContain("Added");
    expect(JSON.parse(addB.stdout)).toMatchObject({ repoKey: "_local/multi-pack" });

    const vaultAfterB = await readVaultLock(sb.env);

    expect(vaultAfterB.repos["_local/multi-pack"]?.selection).toEqual(["a", "b"]);
    expect(vaultAfterB.repos["_local/multi-pack"]?.skills["a"]?.commitSha).toBe(aCommitV1);

    expect((await sb.runCli(["add", fixture.bareDir, "--all"])).exitCode).toBe(0);

    const vaultAfterAll = await readVaultLock(sb.env);

    expect(vaultAfterAll.repos["_local/multi-pack"]?.selection).toBe("all");

    expect(Object.keys(vaultAfterAll.repos["_local/multi-pack"]?.skills ?? {}).sort()).toEqual([
      "a",
      "b",
      "c",
    ]);

    const proj = await sb.makeProject("router-proj", { git: true });

    expect((await sb.runCli(["use", "a"], { cwd: proj })).exitCode).toBe(0);

    expect((await sb.runCli(["use", "b"], { cwd: proj })).exitCode).toBe(0);

    const routerRes = await sb.runCli(["use", "_local/multi-pack", "--pack"], { cwd: proj });

    expect(routerRes.exitCode).toBe(0);
    expect(routerRes.stderr).toContain("native invocation-only features");

    expect((await lstat(join(proj, ".agents", "skills", "a"))).isSymbolicLink()).toBe(true);

    expect((await lstat(join(proj, ".agents", "skills", "b"))).isSymbolicLink()).toBe(true);

    expect(
      await readFile(join(proj, ".agents", "skills", "local-multi-pack", "SKILL.md"), "utf8"),
    ).toContain("./kask-skills/c/SKILL.md");

    expect((await sb.runCli(["unuse", "a", "--unpromote"], { cwd: proj })).exitCode).toBe(0);

    expect(
      await lstat(join(proj, ".agents", "skills", "a"))
        .then(() => true)
        .catch(() => false),
    ).toBe(false);

    expect(
      await readFile(join(proj, ".agents", "skills", "local-multi-pack", "SKILL.md"), "utf8"),
    ).toContain("./kask-skills/a/SKILL.md");

    expect((await sb.runCli(["unuse", "c", "--from-pack"], { cwd: proj })).exitCode).toBe(0);

    expect(
      await readFile(join(proj, ".agents", "skills", "local-multi-pack", "SKILL.md"), "utf8"),
    ).not.toContain("./kask-skills/c/SKILL.md");

    expect(
      (await sb.runCli(["use", "_local/multi-pack", "--pack", "--no-promote"], { cwd: proj }))
        .exitCode,
    ).toBe(0);

    expect(
      await lstat(join(proj, ".agents", "skills", "b"))
        .then(() => true)
        .catch(() => false),
    ).toBe(false);

    expect((await sb.runCli(["preset", "set", "core", "_local/multi-pack#a"])).exitCode).toBe(0);

    const presetList = await sb.runCli(["preset", "list", "--json"]);

    expect(presetList.stderr).toBe("");
    expect(JSON.parse(presetList.stdout).presets.core).toEqual(["_local/multi-pack#a"]);

    const searchRes = await sb.runCli(["search", "fork", "--json"]);

    expect(searchRes.stderr).toBe("");
    expect(JSON.parse(searchRes.stdout).matches[0].name).toBe("c");

    const inspectRes = await sb.runCli(["inspect", "c", "--body", "--json"]);

    expect(inspectRes.stderr).toBe("");
    expect(JSON.parse(inspectRes.stdout).hasNativeInvocationFeatures).toBe(true);

    const copyProj = await sb.makeProject("copy-proj", { git: true });

    expect((await sb.runCli(["use", "@core", "--copy"], { cwd: copyProj })).exitCode).toBe(0);

    const copiedDir = join(copyProj, ".agents", "skills", "a");

    expect((await lstat(copiedDir)).isSymbolicLink()).toBe(false);

    const copyExclude = await readFile(join(copyProj, ".git", "info", "exclude"), "utf8");

    expect(copyExclude).not.toContain(".agents/skills/a");

    await rm(join(sb.kaskHome, "store"), { recursive: true, force: true });

    expect(await readFile(join(copiedDir, "SKILL.md"), "utf8")).toContain("Skill A");

    const restoreRes = await sb.runCli(["vault", "restore", "--json"]);

    expect(restoreRes.exitCode).toBe(0);
    expect(JSON.parse(restoreRes.stdout).restored.length).toBe(3);
  });

  test("copy modification ownership guard, --into-router, agents --pin/--disable, trust strict mode, remove & gc", async () => {
    const sb = await makeSandbox();

    const fixture = await createBareGitSkillRepo(sb.root, "guard-pack", [
      { path: "skills/x/SKILL.md", content: makeSkillMd("x", "Skill X") },
      { path: "skills/y/SKILL.md", content: makeSkillMd("y", "Skill Y") },
    ]);

    expect((await sb.runCli(["add", fixture.bareDir])).exitCode).toBe(0);

    const copyProj = await sb.makeProject("copy-guard", { git: true });

    expect((await sb.runCli(["use", "x", "--copy"], { cwd: copyProj })).exitCode).toBe(0);

    await writeFile(join(copyProj, ".agents", "skills", "x", "LOCAL.md"), "hand-edited\n");

    const unuseRefused = await sb.runCli(["unuse", "x"], { cwd: copyProj });

    expect(unuseRefused.exitCode).not.toBe(0);
    expect(unuseRefused.stderr).toContain("local modifications");

    expect((await sb.runCli(["unuse", "x", "--force"], { cwd: copyProj })).exitCode).toBe(0);

    const routerProj = await sb.makeProject("into-router-proj", { git: true });

    expect(
      (await sb.runCli(["use", "_local/guard-pack#x", "--into-pack"], { cwd: routerProj }))
        .exitCode,
    ).toBe(0);

    expect(
      await lstat(join(routerProj, ".agents", "skills", "x"))
        .then(() => true)
        .catch(() => false),
    ).toBe(false);

    expect(
      await readFile(join(routerProj, ".agents", "skills", "local-guard-pack", "SKILL.md"), "utf8"),
    ).toContain("./kask-skills/x/SKILL.md");

    expect((await sb.runCli(["agents", "--pin", "cline", "--mode", "pinned"])).exitCode).toBe(0);

    const pinnedProj = await sb.makeProject("pinned-agent-proj", { git: true });

    expect((await sb.runCli(["use", "y"], { cwd: pinnedProj })).exitCode).toBe(0);

    expect((await lstat(join(pinnedProj, ".cline", "skills", "y"))).isSymbolicLink()).toBe(true);

    expect(
      await lstat(join(pinnedProj, ".claude"))
        .then(() => true)
        .catch(() => false),
    ).toBe(false);

    expect((await sb.runCli(["remove", "_local/guard-pack#y"])).exitCode).toBe(0);

    expect(
      await readFile(join(pinnedProj, ".agents", "skills", "y", "SKILL.md"), "utf8"),
    ).toContain("Skill Y");

    const gcRes = await sb.runCli(["gc", "--json"]);

    expect(gcRes.exitCode).toBe(0);

    expect(
      await readFile(join(pinnedProj, ".agents", "skills", "y", "SKILL.md"), "utf8"),
    ).toContain("Skill Y");

    const strictCfg = await readConfig(sb.env);

    strictCfg.trust.mode = "strict";

    const untrusted = evaluateTrust(
      {
        kind: "git",
        host: "evil.example.com",
        owner: "org",
        repo: "skills",
        repoKey: "evil.example.com/org/skills",
      },
      strictCfg,
    );

    expect(untrusted.action).toBe("deny");

    const trustedGh = evaluateTrust(
      {
        kind: "git",
        host: "github.com",
        owner: "emilkowalski",
        repo: "skills",
        repoKey: "github.com/emilkowalski/skills",
      },
      strictCfg,
    );

    expect(trustedGh.action).toBe("allow");
  });

  test("add reports a successful vault write even if --use fails, without polluting JSON", async () => {
    const sb = await makeSandbox();

    const source = await sb.makeProject("saved");

    await writeFile(join(source, "SKILL.md"), makeSkillMd("saved", "Saved skill"));

    const argv = ["add", source, "--use", "--pack", "--flat"];

    const human = await sb.runCli(argv);

    expect(human.exitCode).toBe(1);
    expect(human.stderr).toContain("Cannot combine --pack and --flat");

    expect((await readVaultLock(sb.env)).repos["_local/saved"]?.skills.saved).toBeDefined();

    expect(human.stdout).toContain("Added 1 skill from _local/saved");
    expect(human.stdout).toContain("Saved skill");

    const json = await sb.runCli([...argv, "--json"]);

    expect(json.exitCode).toBe(1);
    expect(json.stdout).toBe("");
    expect(JSON.parse(json.stderr)).toMatchObject({ code: "INVALID_ARGS" });
  });

  test("add --pick fails fast with INVALID_ARGS when non-interactive or combined with --json", async () => {
    const sb = await makeSandbox();

    const jsonPick = await sb.runCli(["add", "./missing-source", "--pick", "--json"]);

    expect(jsonPick.exitCode).not.toBe(0);
    expect(jsonPick.stdout).toBe("");

    expect(JSON.parse(jsonPick.stderr)).toMatchObject({
      code: "INVALID_ARGS",
    });

    const plainPick = await sb.runCli(["add", "./missing-source", "--pick"]);

    expect(plainPick.exitCode).not.toBe(0);
    expect(plainPick.stderr).toContain("--pick");
    expect(plainPick.stderr).toContain("-s <skill>");
  });
});
