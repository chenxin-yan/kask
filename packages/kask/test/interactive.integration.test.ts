import { afterEach, describe, expect, test } from "bun:test";
import { lstat, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { captureExecute } from "crustjs/testing";
import type { InteractiveRun } from "crustjs/testing/interactive";
import { createApp } from "../src/app";
import { readConfig } from "../src/core/config";
import { readVaultLock } from "../src/vault/catalog";
import {
  createBareGitSkillRepo,
  createTestSandbox,
  makeSkillMd,
  type TestSandbox,
} from "./sandbox.test-utils";

const sandboxes: TestSandbox[] = [];
const activeRuns: InteractiveRun[] = [];

async function makeSandbox() {
  const sb = await createTestSandbox();

  sandboxes.push(sb);

  return sb;
}

function trackRun(run: InteractiveRun) {
  activeRuns.push(run);

  return run;
}

afterEach(async () => {
  while (activeRuns.length > 0) {
    const run = activeRuns.pop()!;

    run.cancel();

    await run.done;
  }

  while (sandboxes.length > 0) {
    const sb = sandboxes.pop()!;

    await sb.cleanup();
  }
});

describe("Guided interactive modes, prompts, confirmation & nextSteps", () => {
  test("guided setup previews planned writes, aborts cleanly on decline, applies on confirm, and skips confirm with --yes", async () => {
    const sb = await makeSandbox();

    await mkdir(join(sb.home, ".claude"), { recursive: true });

    await writeFile(join(sb.home, ".claude", "settings.json"), "{}\n");

    await writeFile(join(sb.home, ".claude.json"), "{}\n");

    const declinedRun = trackRun(sb.runInteractiveCli(["setup"]));

    await declinedRun.waitFor(/Select kask integrations to configure/);

    declinedRun.keys("return");

    await declinedRun.waitFor(/Restrict MCP project tools/);

    declinedRun.keys("return");

    await declinedRun.waitFor(/Apply these setup changes/);

    declinedRun.keys("return");

    const declinedRes = await declinedRun.done;

    expect(declinedRes.exitCode).toBe(1);
    expect(declinedRes.stderr).toContain("Not confirmed");

    expect(
      await lstat(join(sb.home, ".agents", "skills", "kask"))
        .then(() => true)
        .catch(() => false),
    ).toBe(false);

    const confirmedRun = trackRun(sb.runInteractiveCli(["setup"]));

    await confirmedRun.waitFor(/Select kask integrations to configure/);

    confirmedRun.keys("return");

    await confirmedRun.waitFor(/Restrict MCP project tools/);

    confirmedRun.keys("return");

    await confirmedRun.waitFor(/Apply these setup changes/);

    confirmedRun.type("y");

    confirmedRun.keys("return");

    const confirmedRes = await confirmedRun.done;

    expect(confirmedRes.exitCode).toBe(0);

    expect((await lstat(join(sb.home, ".agents", "skills", "kask"))).isSymbolicLink()).toBe(true);

    expect(
      (
        await lstat(join(sb.home, ".agents", "skills", "kask-migrate-and-reroute"))
      ).isSymbolicLink(),
    ).toBe(true);

    const claudeJson = JSON.parse(await readFile(join(sb.home, ".claude.json"), "utf8")) as {
      mcpServers?: Record<string, unknown>;
    };

    expect(claudeJson.mcpServers?.kask).toBeDefined();

    const sbYes = await makeSandbox();

    await mkdir(join(sbYes.home, ".claude"), { recursive: true });

    await writeFile(join(sbYes.home, ".claude", "settings.json"), "{}\n");

    await writeFile(join(sbYes.home, ".claude.json"), "{}\n");

    const yesRun = trackRun(sbYes.runInteractiveCli(["setup", "-y"]));

    await yesRun.waitFor(/Select kask integrations to configure/);

    yesRun.keys("return");

    await yesRun.waitFor(/Restrict MCP project tools/);

    yesRun.keys("return");

    const yesRes = await yesRun.done;

    expect(yesRes.exitCode).toBe(0);

    expect((await lstat(join(sbYes.home, ".agents", "skills", "kask"))).isSymbolicLink()).toBe(
      true,
    );
  });

  test("guided add prompts for missing source, supports --pick multifilter, and emits nextSteps", async () => {
    const sb = await makeSandbox();

    const singleFixture = await createBareGitSkillRepo(sb.root, "single-skill", [
      { path: "skills/solo/SKILL.md", content: makeSkillMd("solo", "Solo skill description") },
    ]);

    const addRun = trackRun(sb.runInteractiveCli(["add"]));

    await addRun.waitFor(/Skill repository/);

    addRun.type(singleFixture.bareDir);

    addRun.keys("return");

    const addRes = await addRun.done;

    expect(addRes.exitCode).toBe(0);
    expect(addRes.stdout).toContain("solo");
    expect(addRes.stderr).toContain("Next steps:");
    expect(addRes.stderr).toContain("kask use");

    const multiFixture = await createBareGitSkillRepo(sb.root, "multi-pick", [
      { path: "skills/alpha/SKILL.md", content: makeSkillMd("alpha", "Alpha guidelines") },
      { path: "skills/beta/SKILL.md", content: makeSkillMd("beta", "Beta guidelines") },
    ]);

    const pickRun = trackRun(sb.runInteractiveCli(["add", multiFixture.bareDir, "--pick"]));

    await pickRun.waitFor(/Select skills to add/);

    pickRun.type("beta");

    pickRun.keys("space", "return");

    const pickRes = await pickRun.done;

    expect(pickRes.exitCode).toBe(0);

    const vault = await readVaultLock(sb.env);

    expect(Object.keys(vault.repos["_local/multi-pick"]?.skills ?? {})).toEqual(["beta"]);

    const allFixture = await createBareGitSkillRepo(sb.root, "multi-all", [
      { path: "skills/gamma/SKILL.md", content: makeSkillMd("gamma", "Gamma guidelines") },
      { path: "skills/delta/SKILL.md", content: makeSkillMd("delta", "Delta guidelines") },
    ]);

    const allRun = trackRun(sb.runInteractiveCli(["add", allFixture.bareDir]));

    await allRun.waitFor(/Add all 2 skills/);

    allRun.keys("return");

    expect((await allRun.done).exitCode).toBe(0);

    const allVault = await readVaultLock(sb.env);

    expect(allVault.repos["_local/multi-all"]?.selection).toBe("all");
  });

  test("guided use, inspect, unuse, remove, gc, and Ctrl+C cancellation work end-to-end", async () => {
    const sb = await makeSandbox();

    const fixture = await createBareGitSkillRepo(sb.root, "guided-pack", [
      { path: "skills/react-ui/SKILL.md", content: makeSkillMd("react-ui", "React UI patterns") },
      { path: "skills/sql-ops/SKILL.md", content: makeSkillMd("sql-ops", "SQL query tuning") },
    ]);

    const proj = await sb.makeProject("guided-proj", { git: true });

    expect((await sb.runCli(["add", fixture.bareDir])).exitCode).toBe(0);

    const useRun = trackRun(sb.runInteractiveCli(["use"], { cwd: proj }));

    await useRun.waitFor(/Select skills, repositories, or @presets to activate/);

    useRun.type("react-ui");

    useRun.keys("space", "return");

    const useRes = await useRun.done;

    expect(useRes.exitCode).toBe(0);

    expect((await lstat(join(proj, ".agents", "skills", "react-ui"))).isSymbolicLink()).toBe(true);

    const inspectRun = trackRun(sb.runInteractiveCli(["inspect"], { cwd: proj }));

    await inspectRun.waitFor(/Select a vault skill to inspect/);

    inspectRun.type("sql-ops");

    inspectRun.keys("return");

    const inspectRes = await inspectRun.done;

    expect(inspectRes.exitCode).toBe(0);
    expect(inspectRes.stdout).toContain("_local/guided-pack#sql-ops");

    const cancelRun = trackRun(sb.runInteractiveCli(["unuse"], { cwd: proj }));

    await cancelRun.waitFor(/Select skills or packs to deactivate/);

    cancelRun.cancel();

    const cancelRes = await cancelRun.done;

    expect(cancelRes.exitCode).toBe(130);
    expect(cancelRes.stderr).not.toContain("Error:");

    expect((await lstat(join(proj, ".agents", "skills", "react-ui"))).isSymbolicLink()).toBe(true);

    const unuseRun = trackRun(sb.runInteractiveCli(["unuse"], { cwd: proj }));

    await unuseRun.waitFor(/Select skills or packs to deactivate/);

    unuseRun.keys("space", "return");

    const unuseRes = await unuseRun.done;

    expect(unuseRes.exitCode).toBe(0);

    expect(
      await lstat(join(proj, ".agents", "skills", "react-ui"))
        .then(() => true)
        .catch(() => false),
    ).toBe(false);

    const removeRun = trackRun(sb.runInteractiveCli(["remove"], { cwd: proj }));

    await removeRun.waitFor(/Select repositories or skills to remove/);

    removeRun.type("sql-ops");

    removeRun.keys("space", "return");

    await removeRun.waitFor(/Remove 1 entry from the vault catalog/);

    removeRun.type("y");

    removeRun.keys("return");

    const removeRes = await removeRun.done;

    expect(removeRes.exitCode).toBe(0);
    expect(removeRes.stderr).toContain("kask gc --dry-run");

    const gcRun = trackRun(sb.runInteractiveCli(["gc"], { cwd: proj }));

    await gcRun.waitFor(/Delete 1 unreferenced tree/);

    gcRun.type("y");

    gcRun.keys("return");

    const gcRes = await gcRun.done;

    expect(gcRes.exitCode).toBe(0);
    expect(gcRes.stdout).toContain("Pruned 1 tree(s)");
  });

  test("guided migrate, agents --configure, preset set/remove, and upgrade confirm work interactively", async () => {
    const sb = await makeSandbox();

    const globalSkills = join(sb.home, ".agents", "skills");

    await mkdir(join(globalSkills, "legacy-one"), { recursive: true });

    await writeFile(
      join(globalSkills, "legacy-one", "SKILL.md"),
      makeSkillMd("legacy-one", "Legacy skill to migrate"),
    );

    await mkdir(join(sb.home, ".claude", "skills"), { recursive: true });

    const dangling = join(sb.home, ".claude", "skills", "broken-link");

    await symlink(join(globalSkills, "missing-target"), dangling);

    const migrateRun = trackRun(sb.runInteractiveCli(["migrate"]));

    await migrateRun.waitFor(/Select migration actions to apply/);

    migrateRun.keys("down", "space", "return");

    await migrateRun.waitFor(/Proceed to import 1 skill/);

    migrateRun.type("y");

    migrateRun.keys("return");

    const migrateRes = await migrateRun.done;

    expect(migrateRes.exitCode).toBe(0);

    const vaultAfterMigrate = await readVaultLock(sb.env);

    expect(vaultAfterMigrate.repos["_local/legacy-one"]).toBeDefined();

    expect(
      await lstat(dangling)
        .then(() => true)
        .catch(() => false),
    ).toBe(false);

    const agentsRun = trackRun(sb.runInteractiveCli(["agents", "--configure"]));

    await agentsRun.waitFor(/Adapter linking mode/);

    agentsRun.keys("down", "return");

    await agentsRun.waitFor(/Pin adapters/);

    agentsRun.keys("space", "return");

    const agentsRes = await agentsRun.done;

    expect(agentsRes.exitCode).toBe(0);

    const cfgAfterAgents = await readConfig(sb.env);

    expect(cfgAfterAgents.agents.mode).toBe("pinned");
    expect(cfgAfterAgents.agents.pinned).toContain("claude-code");

    const presetSetRun = trackRun(sb.runInteractiveCli(["preset", "set"]));

    await presetSetRun.waitFor(/Preset name/);

    presetSetRun.type("starter");

    presetSetRun.keys("return");

    await presetSetRun.waitFor(/Select vault skills or repositories for @starter/);

    presetSetRun.keys("space", "return");

    const presetSetRes = await presetSetRun.done;

    expect(presetSetRes.exitCode).toBe(0);
    expect(presetSetRes.stderr).toContain("kask use @starter");

    const cfgAfterPreset = await readConfig(sb.env);

    expect(cfgAfterPreset.presets.starter).toEqual(["_local/legacy-one#legacy-one"]);

    const presetRemoveRun = trackRun(sb.runInteractiveCli(["preset", "remove"]));

    await presetRemoveRun.waitFor(/Select a preset to remove/);

    presetRemoveRun.keys("return");

    await presetRemoveRun.waitFor(/Remove preset @starter/);

    presetRemoveRun.type("y");

    presetRemoveRun.keys("return");

    const presetRemoveRes = await presetRemoveRun.done;

    expect(presetRemoveRes.exitCode).toBe(0);

    const cfgAfterRemove = await readConfig(sb.env);

    expect(cfgAfterRemove.presets.starter).toBeUndefined();

    const upgFixture = await createBareGitSkillRepo(sb.root, "upg-pack", [
      { path: "skills/up/SKILL.md", content: makeSkillMd("up", "Up v1", "# V1\n") },
    ]);

    const proj = await sb.makeProject("upg-proj", { git: true });

    expect((await sb.runCli(["add", upgFixture.bareDir])).exitCode).toBe(0);

    expect((await sb.runCli(["use", "up"], { cwd: proj })).exitCode).toBe(0);

    await upgFixture.commitFiles(
      [{ path: "skills/up/SKILL.md", content: makeSkillMd("up", "Up v2", "# V2\n") }],
      "bump to v2",
    );

    expect((await sb.runCli(["update"])).exitCode).toBe(0);

    const upgradeRun = trackRun(sb.runInteractiveCli(["upgrade"], { cwd: proj }));

    await upgradeRun.waitFor(/Upgrade 1 pinned skill/);

    upgradeRun.type("y");

    upgradeRun.keys("return");

    const upgradeRes = await upgradeRun.done;

    expect(upgradeRes.exitCode).toBe(0);

    expect(await readFile(join(proj, ".agents", "skills", "up", "SKILL.md"), "utf8")).toContain(
      "V2",
    );
  });

  test("non-interactive runs fail fast without hanging and suppress nextSteps under --json", async () => {
    const sb = await makeSandbox();

    for (const argv of [
      ["use"],
      ["unuse"],
      ["inspect"],
      ["remove"],
      ["search"],
      ["preset", "set", "demo"],
      ["preset", "remove"],
      ["agents", "--configure"],
      ["agents", "--configure", "--json"],
    ]) {
      const res = await sb.runCli(argv);

      expect(res.exitCode).not.toBe(0);
    }

    const fixture = await createBareGitSkillRepo(sb.root, "json-clean", [
      { path: "skills/clean/SKILL.md", content: makeSkillMd("clean", "Clean skill") },
    ]);

    const addJson = await sb.runCli(["add", fixture.bareDir, "--json"]);

    expect(addJson.exitCode).toBe(0);
    expect(addJson.stderr).toBe("");
    expect(JSON.parse(addJson.stdout)).toMatchObject({ repoKey: "_local/json-clean" });

    for (const argv of [
      ["add", "--json"],
      ["preset", "set", "--json"],
    ]) {
      const run = trackRun(sb.runInteractiveCli(argv));

      await run.waitFor(/VALIDATION/);

      const res = await run.done;

      expect(res.stdout).toBe("");
      expect(res.exitCode).toBe(2);
      expect(JSON.parse(res.stderr)).toMatchObject({ code: "VALIDATION" });
    }

    const install = trackRun(sb.runInteractiveCli(["skills", "install", "--json"]));

    await install.waitFor(/NON_INTERACTIVE/);

    const missingScope = await install.done;

    expect(missingScope.exitCode).toBe(1);
    expect(missingScope.stdout).toBe("");
    expect(JSON.parse(missingScope.stderr)).toMatchObject({ code: "NON_INTERACTIVE" });

    const pick = trackRun(sb.runInteractiveCli(["add", fixture.bareDir, "--pick", "--json"]));

    await pick.waitFor(/INVALID_ARGS/);

    const rejected = await pick.done;

    expect(rejected.exitCode).toBe(1);
    expect(rejected.stdout).toBe("");
    expect(JSON.parse(rejected.stderr)).toMatchObject({ code: "INVALID_ARGS" });
  });

  test("Ctrl+N/Ctrl+P navigate prompts and upgrade --diff sanitizes ANSI filenames while keeping --json raw", async () => {
    const sb = await makeSandbox();

    const agentsRun = trackRun(sb.runInteractiveCli(["agents", "--configure"]));

    await agentsRun.waitFor(/Adapter linking mode/);

    agentsRun.keys("ctrl+n", "ctrl+p", "ctrl+n", "return");

    await agentsRun.waitFor(/Pin adapters/);

    agentsRun.keys("ctrl+n", "ctrl+n", "ctrl+p", "space", "return");

    expect((await agentsRun.done).exitCode).toBe(0);

    expect((await readConfig(sb.env)).agents).toMatchObject({ mode: "pinned", pinned: ["cline"] });

    const ansiFile = "references/evil-\x1b[31mred\x1b[0m.md";

    const fixture = await createBareGitSkillRepo(sb.root, "ctrl-nav", [
      { path: "skills/panel-a/SKILL.md", content: makeSkillMd("panel-a", "A") },
      { path: "skills/panel-b/SKILL.md", content: makeSkillMd("panel-b", "B", "# B\n") },
      { path: "skills/panel-c/SKILL.md", content: makeSkillMd("panel-c", "C") },
    ]);

    const pickRun = trackRun(sb.runInteractiveCli(["add", fixture.bareDir, "--pick"]));

    await pickRun.waitFor(/Select skills to add/);

    pickRun.type("pn");

    pickRun.keys("ctrl+n", "ctrl+n", "ctrl+p", "space", "return");

    expect((await pickRun.done).exitCode).toBe(0);

    expect(
      Object.keys((await readVaultLock(sb.env)).repos["_local/ctrl-nav"]?.skills ?? {}),
    ).toEqual(["panel-b"]);

    const proj = await sb.makeProject("diff  ansi-proj", { git: true });

    expect((await sb.runCli(["use", "panel-b"], { cwd: proj })).exitCode).toBe(0);

    await fixture.commitFiles(
      [
        { path: "skills/panel-b/SKILL.md", content: makeSkillMd("panel-b", "B2", "# B2\n") },
        { path: `skills/panel-b/${ansiFile}`, content: "p\n" },
        { path: "skills/panel-b/references/two  spaces.md", content: "2\n" },
      ],
      "ansi file",
    );

    expect((await sb.runCli(["update"])).exitCode).toBe(0);

    const runCap = (argv: string[]) =>
      captureExecute(createApp(), argv, { cwd: proj, env: sb.env, raw: true });

    const diffHuman = await runCap(["upgrade", "--diff", "--dry-run"]);

    const diffJson = await runCap(["upgrade", "--diff", "--dry-run", "--json"]);

    expect(diffHuman.stdout).not.toContain("\x1b[31m");
    expect(diffHuman.stdout).toContain("references/evil-\\x1b[31mred\\x1b[0m.md");
    expect(diffHuman.stdout).toContain("references/two  spaces.md");
    expect(JSON.parse(diffJson.stdout).changes[0]?.fileDiff?.added).toContain(ansiFile);
  });
});
