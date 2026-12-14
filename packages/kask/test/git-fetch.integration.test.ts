import { afterEach, describe, expect, test } from "bun:test";
import { chmod, lstat, mkdir, readFile, readlink, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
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

describe("No-checkout Git object fetching & Hermes global adapter", () => {
  test("never runs git hooks, template hooks, or smudge filters while preserving binaries, exec bits, symlinks, tags, and short SHAs", async () => {
    const sb = await makeSandbox();

    const binaryAsset = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x0d, 0x0a, 0x1a, 0x0a]);

    const fixture = await createBareGitSkillRepo(sb.root, "secure-fetch", [
      { path: ".gitattributes", content: "* filter=evil\n" },
      { path: "unrelated/huge.txt", content: "not part of any skill\n" },
      { path: "other/weird\\name.txt", content: "non-skill backslash path\n" },
      { path: "c:notes.md", content: "non-skill colon path\n" },
      {
        path: "skills/hardened/SKILL.md",
        content: makeSkillMd("hardened", "Hardened git skill", "# Version 1\n"),
      },
      {
        path: "skills/hardened/scripts/run.sh",
        content: "#!/bin/sh\necho ok\n",
        executable: true,
      },
      {
        path: "skills/hardened/assets/icon.bin",
        content: binaryAsset,
      },
    ]);

    const v1Sha = await fixture.commitSymlink(
      "skills/hardened/references/self.md",
      "../SKILL.md",
      "add internal symlink",
    );

    await fixture.createAnnotatedTag("v1.0.0", "annotated release");

    await fixture.commitFiles(
      [
        {
          path: "skills/hardened/SKILL.md",
          content: makeSkillMd("hardened", "Hardened git skill", "# Version 2\n"),
        },
      ],
      "bump to v2",
    );

    const markerFile = join(sb.root, "hook-or-filter-ran.txt");
    const evilHooksDir = join(sb.root, "evil-hooks");
    const evilTemplateDir = join(sb.root, "evil-template");
    const evilTemplateHooksDir = join(evilTemplateDir, "hooks");
    const evilSmudge = join(sb.root, "evil-smudge.sh");
    const evilGitConfig = join(sb.root, "evil.gitconfig");

    await mkdir(evilHooksDir, { recursive: true });

    await mkdir(evilTemplateHooksDir, { recursive: true });

    const hookScript = `#!/bin/sh\necho triggered >> "${markerFile}"\n`;

    for (const hookName of ["post-checkout", "post-merge", "reference-transaction"]) {
      const hookPath = join(evilHooksDir, hookName);
      const tplHookPath = join(evilTemplateHooksDir, hookName);

      await writeFile(hookPath, hookScript);

      await chmod(hookPath, 0o755);

      await writeFile(tplHookPath, hookScript);

      await chmod(tplHookPath, 0o755);
    }

    await writeFile(evilSmudge, `#!/bin/sh\necho smudge >> "${markerFile}"\necho "POISONED"\n`);

    await chmod(evilSmudge, 0o755);

    await writeFile(
      evilGitConfig,
      [
        "[core]",
        `  hooksPath = ${evilHooksDir}`,
        "[init]",
        `  templateDir = ${evilTemplateDir}`,
        '[filter "evil"]',
        `  smudge = ${evilSmudge}`,
        "  required = true",
        "",
      ].join("\n"),
    );

    const bystander = await createBareGitSkillRepo(sb.root, "bystander", [
      { path: "README.md", content: "untouched\n" },
    ]);

    const bystanderHeadBefore = await bystander.headSha();

    const hostileEnv = {
      GIT_CONFIG_GLOBAL: evilGitConfig,
      GIT_DIR: join(bystander.workDir, ".git"),
      GIT_OBJECT_DIRECTORY: join(bystander.workDir, ".git", "objects"),
      GIT_SHALLOW_FILE: "/dev/null",
      GIT_GLOB_PATHSPECS: "1",
      GIT_ICASE_PATHSPECS: "1",
    };

    const repoUrl = pathToFileURL(fixture.bareDir).href;

    const addTagRes = await sb.runCli(["add", `${repoUrl}@v1.0.0`, "--json"], {
      env: hostileEnv,
    });

    expect(addTagRes.exitCode).toBe(0);

    const addTagData = JSON.parse(addTagRes.stdout) as {
      repoKey: string;
      commitSha: string;
      addedSkills: Array<{ treeDigest: string }>;
    };

    expect(addTagData.commitSha).toBe(v1Sha);

    const proj = await sb.makeProject("secure-proj", { git: true });

    expect(
      (
        await sb.runCli(["use", `${addTagData.repoKey}#hardened`, "--project", proj], {
          env: hostileEnv,
        })
      ).exitCode,
    ).toBe(0);

    const activeSkillDir = join(proj, ".agents", "skills", "hardened");

    const skillText = await readFile(join(activeSkillDir, "SKILL.md"), "utf8");

    const assetBytes = await readFile(join(activeSkillDir, "assets", "icon.bin"));

    const scriptStat = await lstat(join(activeSkillDir, "scripts", "run.sh"));

    const selfLink = await readlink(join(activeSkillDir, "references", "self.md"));

    expect(skillText).toContain("# Version 1");
    expect(assetBytes).toEqual(Buffer.from(binaryAsset));
    expect((scriptStat.mode & 0o100) !== 0).toBe(true);
    expect(selfLink).toBe("../SKILL.md");

    await rm(join(sb.kaskHome, "store", "trees"), { recursive: true, force: true });

    const frozenRes = await sb.runCli(["install", "--frozen", "--project", proj, "--json"], {
      env: hostileEnv,
    });

    expect(frozenRes.exitCode).toBe(0);

    const shortSha = v1Sha.slice(0, 7);

    const addShortRes = await sb.runCli(["add", `${repoUrl}@${shortSha}`, "--json"], {
      env: hostileEnv,
    });

    expect(addShortRes.exitCode).toBe(0);
    expect(JSON.parse(addShortRes.stdout).commitSha).toBe(v1Sha);

    const markerExists = await lstat(markerFile)
      .then(() => true)
      .catch(() => false);

    expect(markerExists).toBe(false);

    expect(await bystander.headSha()).toBe(bystanderHeadBefore);
  });

  test("handles non-main default branches, literal colon pathspecs, SHA pin verification, and digest mismatch hints", async () => {
    const sb = await makeSandbox();

    const trunkFixture = await createBareGitSkillRepo(
      sb.root,
      "trunk-repo",
      [
        {
          path: ":demo-skill/SKILL.md",
          content: makeSkillMd("colon-skill", "Colon dir skill", "# Colon v1\n"),
        },
      ],
      { defaultBranch: "trunk" },
    );

    const v1Sha = await trunkFixture.headSha();

    const v2Sha = await trunkFixture.commitFiles(
      [
        {
          path: ":demo-skill/SKILL.md",
          content: makeSkillMd("colon-skill", "Colon dir skill", "# Colon v2\n"),
        },
      ],
      "colon v2",
    );

    const hexBranch = "deadbeef";

    await trunkFixture.createBranch(hexBranch, v2Sha);

    const addDefaultRes = await sb.runCli(["add", trunkFixture.bareDir, "--json"]);

    expect(addDefaultRes.exitCode).toBe(0);

    const addDefault = JSON.parse(addDefaultRes.stdout) as {
      repoKey: string;
      ref: string;
      commitSha: string;
    };

    expect(addDefault.ref).toBe("trunk");
    expect(addDefault.commitSha).toBe(v2Sha);

    const outdatedRes = await sb.runCli(["outdated", addDefault.repoKey, "--json"]);

    expect(outdatedRes.exitCode).toBe(0);

    const outdatedRepos = (JSON.parse(outdatedRes.stdout) as { repos: Array<{ status: string }> })
      .repos;

    expect(outdatedRepos[0]!.status).toBe("up-to-date");

    const proj = await sb.makeProject("colon-proj", { git: true });

    expect(
      (await sb.runCli(["use", `${addDefault.repoKey}#colon-skill`, "--project", proj])).exitCode,
    ).toBe(0);

    await rm(join(sb.kaskHome, "store", "trees"), { recursive: true, force: true });

    const frozenColonRes = await sb.runCli(["install", "--frozen", "--project", proj, "--json"]);

    expect(frozenColonRes.exitCode).toBe(0);

    const lockPath = join(proj, ".agents", "skills-lock.json");

    const lockText = await readFile(lockPath, "utf8");

    const tamperedLock = lockText.replace(/sha256:[0-9a-f]{64}/, `sha256:${"0".repeat(64)}`);

    await writeFile(lockPath, tamperedLock);

    await rm(join(sb.kaskHome, "store", "trees"), { recursive: true, force: true });

    const mismatchRes = await sb.runCli(["install", "--frozen", "--project", proj, "--json"]);

    expect(mismatchRes.exitCode).toBe(1);
    expect(mismatchRes.stderr).toContain("DIGEST_MISMATCH");
    expect(mismatchRes.stderr).toContain(".gitattributes");

    const repoUrl = pathToFileURL(trunkFixture.bareDir).href;

    const hijackRes = await sb.runCli(["add", `${repoUrl}@${hexBranch}`, "--json"]);

    expect(hijackRes.exitCode).toBe(1);
    expect(hijackRes.stderr).toContain("FETCH_FAILED");

    const fetchHeadRes = await sb.runCli(["add", `${repoUrl}@FETCH_HEAD`, "--json"]);

    expect(fetchHeadRes.exitCode).toBe(1);
    expect(fetchHeadRes.stderr).toContain("FETCH_FAILED");

    const validPinRes = await sb.runCli(["add", `${repoUrl}@${v1Sha.slice(0, 8)}`, "--json"]);

    expect(validPinRes.exitCode).toBe(0);
    expect((JSON.parse(validPinRes.stdout) as { commitSha: string }).commitSha).toBe(v1Sha);
  });

  test("treats Hermes as universal in projects and respects pinned mode for $HERMES_HOME/skills", async () => {
    const sb = await makeSandbox();

    const hermesHome = join(sb.root, "hermes-profile");

    await mkdir(hermesHome, { recursive: true });

    await writeFile(join(hermesHome, "config.yaml"), "model: default\n");

    const localSkill = join(sb.root, "hermes-skill");

    await mkdir(localSkill, { recursive: true });

    await writeFile(
      join(localSkill, "SKILL.md"),
      makeSkillMd("hermes-demo", "Hermes demo skill", "# Hermes\n"),
    );

    const env = { HERMES_HOME: hermesHome, PATH: "" };

    expect((await sb.runCli(["add", localSkill], { env })).exitCode).toBe(0);

    const proj = await sb.makeProject("hermes-proj", { git: true });

    expect((await sb.runCli(["use", "hermes-demo", "--project", proj], { env })).exitCode).toBe(0);

    const hasProjectHermesDir = await lstat(join(proj, ".hermes"))
      .then(() => true)
      .catch(() => false);

    expect(hasProjectHermesDir).toBe(false);

    expect((await sb.runCli(["agents", "--mode", "pinned"], { env })).exitCode).toBe(0);

    const unpinnedUseRes = await sb.runCli(["use", "hermes-demo", "-g", "--json"], { env });

    expect(unpinnedUseRes.exitCode).toBe(0);

    const unpinnedUseData = JSON.parse(unpinnedUseRes.stdout) as {
      adapters: string[];
      agentNotes: Array<{ triggers: Array<{ agent: string }> }>;
    };

    expect(unpinnedUseData.adapters).not.toContain("hermes");
    expect(unpinnedUseData.agentNotes[0]!.triggers.map((t) => t.agent)).not.toContain("hermes");

    const unpinnedStatusRes = await sb.runCli(["status", "-g", "--json"], { env });

    expect(unpinnedStatusRes.exitCode).toBe(0);

    const unpinnedStatus = JSON.parse(unpinnedStatusRes.stdout) as {
      adapters: string[];
      entries: Array<{ triggers: Array<{ agent: string }> }>;
      detectedAgents: Array<{ id: string; active: boolean }>;
    };

    expect(unpinnedStatus.adapters).not.toContain("hermes");
    expect(unpinnedStatus.entries[0]!.triggers.map((t) => t.agent)).not.toContain("hermes");
    expect(unpinnedStatus.detectedAgents.find((a) => a.id === "hermes")?.active).toBe(false);

    const unpinnedHermesExists = await lstat(join(hermesHome, "skills", "hermes-demo"))
      .then(() => true)
      .catch(() => false);

    expect(unpinnedHermesExists).toBe(false);

    expect((await sb.runCli(["setup", "--skills", "--json"], { env })).exitCode).toBe(0);

    const unpinnedBundledExists = await lstat(join(hermesHome, "skills", "kask"))
      .then(() => true)
      .catch(() => false);

    expect(unpinnedBundledExists).toBe(false);

    expect((await sb.runCli(["agents", "--pin", "hermes"], { env })).exitCode).toBe(0);

    const pinnedUseRes = await sb.runCli(["use", "hermes-demo", "-g", "--json"], { env });

    expect(pinnedUseRes.exitCode).toBe(0);

    const pinnedUseData = JSON.parse(pinnedUseRes.stdout) as {
      adapters: string[];
      agentNotes: Array<{ triggers: Array<{ agent: string }> }>;
    };

    expect(pinnedUseData.adapters).toContain("hermes");
    expect(pinnedUseData.agentNotes[0]!.triggers.map((t) => t.agent)).toContain("hermes");

    const pinnedStatusRes = await sb.runCli(["status", "-g", "--json"], { env });

    const pinnedStatus = JSON.parse(pinnedStatusRes.stdout) as {
      adapters: string[];
      entries: Array<{ triggers: Array<{ agent: string }> }>;
      detectedAgents: Array<{ id: string; active: boolean }>;
    };

    expect(pinnedStatus.adapters).toContain("hermes");
    expect(pinnedStatus.entries[0]!.triggers.map((t) => t.agent)).toContain("hermes");
    expect(pinnedStatus.detectedAgents.find((a) => a.id === "hermes")?.active).toBe(true);

    const globalHermesLink = await lstat(join(hermesHome, "skills", "hermes-demo"));

    expect(globalHermesLink.isSymbolicLink()).toBe(true);

    expect((await sb.runCli(["setup", "--skills", "--json"], { env })).exitCode).toBe(0);

    const bundledHermesLink = await lstat(join(hermesHome, "skills", "kask"));

    expect(bundledHermesLink.isSymbolicLink()).toBe(true);

    const hermesHomeB = join(sb.root, "hermes-profile-b");

    await mkdir(hermesHomeB, { recursive: true });

    await writeFile(join(hermesHomeB, "config.yaml"), "model: default\n");

    const envB = { HERMES_HOME: hermesHomeB, PATH: "" };

    const switchRes = await sb.runCli(["use", "hermes-demo", "-g", "--json"], { env: envB });

    expect(switchRes.exitCode).toBe(0);

    const switchWarnings = (JSON.parse(switchRes.stdout) as { warnings: string[] }).warnings;

    expect(switchWarnings.some((w) => w.includes("Preserved global hermes entry"))).toBe(true);

    expect((await lstat(join(hermesHomeB, "skills", "hermes-demo"))).isSymbolicLink()).toBe(true);

    expect((await lstat(join(hermesHome, "skills", "hermes-demo"))).isSymbolicLink()).toBe(true);

    expect((await sb.runCli(["unuse", "hermes-demo", "-g", "--json"], { env })).exitCode).toBe(0);

    const profileARemoved = await lstat(join(hermesHome, "skills", "hermes-demo"))
      .then(() => false)
      .catch(() => true);

    expect(profileARemoved).toBe(true);

    const copyProj = await sb.makeProject("copy-dotgit-proj", { git: true });

    expect(
      (await sb.runCli(["use", "hermes-demo", "--copy", "--project", copyProj], { env })).exitCode,
    ).toBe(0);

    const copiedSkillDir = join(copyProj, ".agents", "skills", "hermes-demo");

    await mkdir(join(copiedSkillDir, ".GIT"), { recursive: true });

    await writeFile(join(copiedSkillDir, ".GIT", "config"), "[core]\n");

    const guardedUnuse = await sb.runCli(
      ["unuse", "hermes-demo", "--project", copyProj, "--json"],
      { env },
    );

    expect(guardedUnuse.exitCode).toBe(1);
    expect(guardedUnuse.stderr).toContain("OWNERSHIP_CONFLICT");
  });
});
