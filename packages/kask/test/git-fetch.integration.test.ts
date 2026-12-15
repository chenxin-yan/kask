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
const servers: Array<ReturnType<typeof Bun.serve>> = [];

async function makeSandbox() {
  const sb = await createTestSandbox();

  sandboxes.push(sb);

  return sb;
}

function serveBareGitRepo(bareDir: string, repoPath: string) {
  const requests: string[] = [];

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const { pathname } = new URL(req.url);

      requests.push(pathname);

      const prefix = `${repoPath}/`;

      if (pathname.startsWith(prefix)) {
        try {
          return new Response(await readFile(join(bareDir, pathname.slice(prefix.length))));
        } catch {
          return new Response("not found", { status: 404 });
        }
      }

      return new Response("not found", { status: 404 });
    },
  });

  servers.push(server);

  return { origin: `http://127.0.0.1:${server.port}`, requests };
}

afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop(true);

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

  test("skips unchanged update, repairs corrupt trees, deduplicates restore/install, and handles auth/prototype/removed-git edge cases", async () => {
    const sb = await makeSandbox();

    const run = (argv: string[], opts?: Parameters<TestSandbox["runCli"]>[1]) =>
      sb.runCli(argv, opts);

    const runJson = async (argv: string[], opts?: Parameters<TestSandbox["runCli"]>[1]) =>
      JSON.parse((await run([...argv, "--json"], opts)).stdout);

    const fixture = await createBareGitSkillRepo(sb.root, "pack-opt", [
      { path: "skills/alpha/SKILL.md", content: makeSkillMd("alpha", "Alpha v1", "# Alpha v1\n") },
      { path: "skills/dist/beta/SKILL.md", content: makeSkillMd("beta", "Beta v1", "# Beta v1\n") },
      {
        path: "skills/constructor/SKILL.md",
        content: makeSkillMd("constructor", "Ctor", "# Ctor\n"),
      },
    ]);

    const { origin, requests } = serveBareGitRepo(fixture.bareDir, "/team/pack.git");
    const packUrl = `${origin}/team/pack.git`;
    const refHits = () => requests.filter((p) => p === "/team/pack.git/info/refs").length;

    const addData = await runJson(["add", packUrl, "--all"]);

    const repoKey = addData.repoKey as string;
    const vaultPath = join(sb.kaskHome, "vault-lock.json");

    requests.length = 0;

    expect((await runJson(["update"])).updates).toEqual([]);

    expect(requests.some((p) => p.includes("/objects/"))).toBe(false);

    const added = addData.addedSkills as Array<{ name: string; treeDigest: string }>;
    const alphaDig = added.find((s) => s.name === "alpha")!.treeDigest;
    const alphaDir = join(sb.kaskHome, "store", "trees", alphaDig.replace(":", "-"));
    const alphaMd = join(alphaDir, "SKILL.md");

    await Promise.all([chmod(alphaDir, 0o755), chmod(alphaMd, 0o644)]);

    await writeFile(alphaMd, "CORRUPT\n");

    expect((await run(["update", repoKey, "--json"])).exitCode).toBe(0);

    expect(await readFile(alphaMd, "utf8")).toContain("# Alpha v1");

    const legacy = JSON.parse(await readFile(vaultPath, "utf8"));

    const lRec = legacy.repos[repoKey];

    delete lRec.discoveryVersion;

    lRec.availableSkills = ["alpha", "constructor"];

    delete lRec.skills.beta;

    await writeFile(vaultPath, JSON.stringify(legacy));

    expect((await runJson(["update", repoKey])).updates).toEqual([
      expect.objectContaining({ skillName: "beta", change: "added" }),
    ]);

    const [proj, cleanProj, ctorProj] = await Promise.all([
      sb.makeProject("pack-proj", { git: true }),
      sb.makeProject("pack-clean", { git: true }),
      sb.makeProject("ctor-proj"),
    ]);

    expect((await run(["use", repoKey, "--pack", "--project", proj])).exitCode).toBe(0);

    await rm(join(sb.kaskHome, "store", "trees"), { recursive: true, force: true });

    requests.length = 0;

    expect((await runJson(["vault", "restore"])).restored).toHaveLength(3);

    const restoreRefs = refHits();

    expect(restoreRefs).toBeLessThanOrEqual(2);

    await mkdir(join(cleanProj, ".agents"), { recursive: true });

    await writeFile(
      join(cleanProj, ".agents", "skills-lock.json"),
      await readFile(join(proj, ".agents", "skills-lock.json"), "utf8"),
    );

    requests.length = 0;

    const frozen = await runJson(["install", "--frozen", "--project", cleanProj], {
      env: { KASK_HOME: join(sb.root, "empty-home") },
    });

    expect([frozen.fetchedTrees.length, refHits()]).toEqual([3, restoreRefs]);

    expect((await run(["use", `${repoKey}#constructor`], { cwd: ctorProj })).exitCode).toBe(0);

    await fixture.commitFiles(
      [
        { path: "skills/delta/SKILL.md", content: makeSkillMd("delta", "Delta", "# Delta\n") },
        { path: "skills/alpha/SKILL.md", content: `<!-- c -->\n${makeSkillMd("alpha", "A2")}` },
      ],
      "add delta and update alpha",
    );

    expect((await run(["add", packUrl, "-s", "alpha", "--json"])).exitCode).toBe(0);

    await fixture.removeFile("skills/constructor/SKILL.md", "drop constructor");

    const upd = await runJson(["update", repoKey]);

    expect(upd.updates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ skillName: "delta", change: "added" }),
        expect.objectContaining({ skillName: "constructor", change: "removed" }),
      ]),
    );

    expect((upd.warnings as string[]).some((w) => w.includes("leading blank lines"))).toBe(true);

    expect(await runJson(["status"], { cwd: ctorProj })).toMatchObject({
      entries: [expect.objectContaining({ publicName: "constructor", drift: "not-in-vault" })],
    });

    expect((await runJson(["doctor"], { cwd: ctorProj })).ok).toBe(true);

    expect((await runJson(["upgrade"], { cwd: ctorProj })).changes).toEqual([]);

    const authSrv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        const { pathname, search } = new URL(req.url);

        if (pathname.startsWith("/redir/pack.git/")) {
          return Response.redirect(`${origin}/team/pack.git/${pathname.slice(16)}${search}`, 302);
        }

        return new Response("Repository not found.", {
          status: 401,
          headers: { "WWW-Authenticate": 'Basic realm="GitHub"' },
        });
      },
    });

    servers.push(authSrv);

    const gitCfg = join(sb.root, "gh.gitconfig");

    await writeFile(
      gitCfg,
      `[url "http://127.0.0.1:${authSrv.port}/"]\n  insteadOf = https://github.com/\n`,
    );

    const authFail = await run(["add", "https://github.com/missing-org/private-skills", "--json"], {
      env: { GIT_CONFIG_GLOBAL: gitCfg, GITHUB_TOKEN: "ghp_bad" },
    });

    expect(authFail.stderr).toContain("private, renamed, or deleted");
    expect(authFail.stderr).toContain("gh auth login");

    const sshFail = await run(["add", "git@github.com:missing-org/private-skills.git", "--json"], {
      env: { GIT_SSH_COMMAND: "sh -c 'echo Permission denied \\(publickey\\) >&2; exit 128'" },
    });

    expect(sshFail.stderr).toContain("check your SSH key");

    await writeFile(
      join(sb.kaskHome, "config.json"),
      JSON.stringify({
        version: 1,
        trust: { mode: "strict", hosts: [`127.0.0.1:${authSrv.port}`], orgs: [], repos: [] },
      }),
    );

    const redirUrl = `http://127.0.0.1:${authSrv.port}/redir/pack.git`;

    requests.length = 0;

    expect((await run(["add", redirUrl, "--json"])).exitCode).not.toBe(0);

    expect(requests).toEqual([]);

    expect((await run(["add", redirUrl, "--allow-untrusted", "--json"])).exitCode).toBe(0);

    requests.length = 0;

    expect((await run(["outdated", redirUrl, "--json"])).stdout).toContain('"status":"error"');

    expect(requests).toEqual([]);

    const { repoKey: rmKey } = await runJson(["add", fixture.workDir, "--all"]);

    await rm(join(fixture.workDir, ".git"), { recursive: true, force: true });

    expect((await run(["update", rmKey, "--json"])).exitCode).not.toBe(0);

    expect(JSON.parse(await readFile(vaultPath, "utf8")).repos[rmKey].commitSha).not.toBe("local");
  });
});
