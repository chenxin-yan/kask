import { afterEach, describe, expect, test } from "bun:test";
import { lstat, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import YAML from "yaml";
import { computeTreeDigest } from "../src/core/digest";
import { getTreeDir } from "../src/core/paths";
import { parseSkillMarkdown } from "../src/core/spec";
import { putTree } from "../src/core/store";
import { buildAliasProjection, buildManualProjection } from "../src/project/projections";
import { readVaultLock } from "../src/vault/catalog";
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
    const sb = sandboxes.pop()!;

    await sb.cleanup();
  }
});

describe("Phase 3: --manual wrappers and --pack=upstream", () => {
  test("--manual wrapper injects disable-model-invocation & merges agents/openai.yaml without mutating immutable vault tree", async () => {
    const sb = await makeSandbox();

    const originalOpenAiYaml = [
      "# Keep this custom comment",
      "interface:",
      '  display_name: "Deploy Helper"',
      "policy:",
      "  allow_implicit_invocation: true",
      "  custom_flag: keep-me",
      "",
    ].join("\n");

    const fixture = await createBareGitSkillRepo(sb.root, "manual-pack", [
      {
        path: "skills/deploy/SKILL.md",
        content: [
          "---",
          "name: deploy",
          'description: "Production deployment checklist"',
          "license: MIT",
          "---",
          "",
          "# Deploy",
          "",
          "Run preflight checks before deploying.",
          "",
        ].join("\n"),
      },
      {
        path: "skills/deploy/references/checklist.md",
        content: "# Checklist\n- Verify migrations\n",
      },
      {
        path: "skills/deploy/agents/openai.yaml",
        content: originalOpenAiYaml,
      },
      {
        path: "skills/deploy/agents/extra.json",
        content: '{"keep":true}\n',
      },
      {
        path: "skills/simple/SKILL.md",
        content: makeSkillMd("simple", "Simple skill with no agents dir"),
      },
    ]);

    expect((await sb.runCli(["add", fixture.bareDir])).exitCode).toBe(0);

    const vaultBefore = await readVaultLock(sb.env);

    const deployDigest = vaultBefore.repos["_local/manual-pack"]?.skills["deploy"]?.treeDigest;

    if (!deployDigest) throw new Error("Expected deploy skill digest in vault");

    const deployTreeDir = getTreeDir(deployDigest, sb.env);

    await mkdir(join(sb.home, ".claude"), { recursive: true });

    await writeFile(join(sb.home, ".claude", "settings.json"), "{}\n");

    await mkdir(join(sb.home, ".codex"), { recursive: true });

    await writeFile(join(sb.home, ".codex", "config.toml"), "");

    await mkdir(join(sb.home, ".config", "opencode"), { recursive: true });

    await writeFile(join(sb.home, ".config", "opencode", "opencode.json"), "{}\n");

    const proj = await sb.makeProject("manual-proj", { git: true });

    const useRes = await sb.runCli(["use", "deploy", "simple", "--manual", "--json"], {
      cwd: proj,
    });

    expect(useRes.exitCode).toBe(0);

    const useData = JSON.parse(useRes.stdout) as {
      agentNotes: Array<{ manualHonoredBy: string[]; manualIgnoredBy: string[] }>;
    };

    expect(useData.agentNotes[0]?.manualHonoredBy).toContain("claude-code");
    expect(useData.agentNotes[0]?.manualHonoredBy).toContain("codex");
    expect(useData.agentNotes[0]?.manualIgnoredBy).toContain("opencode");

    const projSkillDir = join(proj, ".agents", "skills", "deploy");

    const projectedSkillMd = await readFile(join(projSkillDir, "SKILL.md"), "utf8");

    expect(projectedSkillMd).toContain("disable-model-invocation: true");
    expect(projectedSkillMd).toContain("license: MIT");
    expect(projectedSkillMd).toContain("Run preflight checks before deploying.");

    const projectedOpenAiYaml = await readFile(join(projSkillDir, "agents", "openai.yaml"), "utf8");

    expect(projectedOpenAiYaml).toContain("# Keep this custom comment");

    const parsedYaml = YAML.parse(projectedOpenAiYaml) as {
      interface: { display_name: string };
      policy: { allow_implicit_invocation: boolean; custom_flag: string };
    };

    expect(parsedYaml.interface.display_name).toBe("Deploy Helper");
    expect(parsedYaml.policy.allow_implicit_invocation).toBe(false);
    expect(parsedYaml.policy.custom_flag).toBe("keep-me");

    expect((await lstat(join(projSkillDir, "references"))).isSymbolicLink()).toBe(true);

    expect((await lstat(join(projSkillDir, "agents", "extra.json"))).isSymbolicLink()).toBe(true);

    expect(await readFile(join(projSkillDir, "agents", "extra.json"), "utf8")).toContain(
      '"keep":true',
    );

    const simpleOpenAi = await readFile(
      join(proj, ".agents", "skills", "simple", "agents", "openai.yaml"),
      "utf8",
    );

    expect(YAML.parse(simpleOpenAi)).toEqual({
      policy: { allow_implicit_invocation: false },
    });

    expect(await computeTreeDigest(deployTreeDir)).toBe(deployDigest);

    expect(await readFile(join(deployTreeDir, "SKILL.md"), "utf8")).not.toContain(
      "disable-model-invocation",
    );

    expect(await readFile(join(deployTreeDir, "agents", "openai.yaml"), "utf8")).toBe(
      originalOpenAiYaml,
    );
  });

  test("--pack=upstream preserves detected upstream router verbatim, appends fenced index, and aborts on kask-skills collision", async () => {
    const sb = await makeSandbox();

    const fixture = await createBareGitSkillRepo(sb.root, "upstream-router-repo", [
      {
        path: "skills/ask-emil/SKILL.md",
        content: [
          "---",
          "name: ask-emil",
          'description: "Router that picks between animate and choreograph"',
          "license: Apache-2.0",
          "---",
          "",
          "# Ask Emil",
          "",
          "Choose animate for springs and choreograph for sequences.",
          "",
        ].join("\n"),
      },
      {
        path: "skills/ask-emil/references/notes.md",
        content: "# Upstream Router Notes\n",
      },
      {
        path: "skills/animate/SKILL.md",
        content: makeSkillMd("animate", "Spring animations"),
      },
      {
        path: "skills/choreograph/SKILL.md",
        content: makeSkillMd("choreograph", "Multi-step animation choreography"),
      },
    ]);

    expect((await sb.runCli(["add", fixture.bareDir])).exitCode).toBe(0);

    const vault = await readVaultLock(sb.env);

    expect(vault.repos["_local/upstream-router-repo"]?.detectedRouter).toBe("ask-emil");

    const proj = await sb.makeProject("upstream-proj", { git: true });

    const useRes = await sb.runCli(["use", "_local/upstream-router-repo", "--pack=upstream"], {
      cwd: proj,
    });

    expect(useRes.exitCode).toBe(0);

    const packDir = join(proj, ".agents", "skills", "ask-emil");

    const routerMd = await readFile(join(packDir, "SKILL.md"), "utf8");

    expect(routerMd).toContain("license: Apache-2.0");
    expect(routerMd).toContain("Choose animate for springs and choreograph for sequences.");
    expect(routerMd).toContain("<!-- kask:router-index -->");
    expect(routerMd).toContain("./kask-skills/animate/SKILL.md");
    expect(routerMd).toContain("./kask-skills/choreograph/SKILL.md");

    expect((await lstat(join(packDir, "references"))).isSymbolicLink()).toBe(true);

    expect(await readFile(join(packDir, "kask-skills", "animate", "SKILL.md"), "utf8")).toContain(
      "Spring animations",
    );

    const collidingFixture = await createBareGitSkillRepo(sb.root, "colliding-router", [
      {
        path: "skills/ask-bot/SKILL.md",
        content: makeSkillMd("ask-bot", "Router for alpha and beta", "Pick alpha or beta.\n"),
      },
      {
        path: "skills/ask-bot/kask-skills/conflict.txt",
        content: "already here\n",
      },
      {
        path: "skills/alpha/SKILL.md",
        content: makeSkillMd("alpha", "Alpha skill"),
      },
      {
        path: "skills/beta/SKILL.md",
        content: makeSkillMd("beta", "Beta skill"),
      },
    ]);

    expect((await sb.runCli(["add", collidingFixture.bareDir])).exitCode).toBe(0);

    const colProj = await sb.makeProject("collision-proj");

    const colRes = await sb.runCli(["use", "_local/colliding-router", "--pack=upstream"], {
      cwd: colProj,
    });

    expect(colRes.exitCode).not.toBe(0);
    expect(colRes.stderr).toContain("kask-skills");
  });

  test("warns in doctor for tolerant frontmatter, quotes YAML-ambiguous router names, and protects store immutability", async () => {
    const sb = await makeSandbox();

    const fixture = await createBareGitSkillRepo(sb.root, "edge-proj-repo", [
      {
        path: "skills/prefixed/SKILL.md",
        content:
          "<!-- gen -->\n\n---\nname: prefixed\ndescription: Summary: unquoted colon\n---\n\n# P\n",
      },
      {
        path: "skills/ask-case/SKILL.md",
        content: makeSkillMd("ask-case", "Router for one and prefixed", "Pick one.\n"),
      },
      { path: "skills/ask-case/Kask-Skills/existing.txt", content: "keep\n" },
      { path: "skills/one/SKILL.md", content: makeSkillMd("one", "One") },
      {
        path: "skills/one/Agents/openai.yaml",
        content: "policy:\n  allow_implicit_invocation: true\n",
      },
    ]);

    expect((await sb.runCli(["add", fixture.bareDir, "--all"])).exitCode).toBe(0);

    const skills = (await readVaultLock(sb.env)).repos["_local/edge-proj-repo"]?.skills ?? {};

    const proj = await sb.makeProject("edge-proj", { git: true });

    const run = (argv: string[]) => sb.runCli(argv, { cwd: proj });

    expect((await run(["use", "prefixed"])).exitCode).toBe(0);

    const doc = JSON.parse((await run(["doctor", "--json"])).stdout) as {
      ok: boolean;
      issues: Array<{ category: string; severity: string }>;
    };

    expect(doc.ok).toBe(true);
    expect(doc.issues.some((i) => i.category === "spec" && i.severity === "warning")).toBe(true);

    expect((await run(["use", "prefixed", "--name", "p-alias", "--manual"])).exitCode).toBe(0);

    const projMd = await readFile(join(proj, ".agents", "skills", "p-alias", "SKILL.md"), "utf8");

    expect(projMd.startsWith("---\n")).toBe(true);
    expect(projMd).toContain("<!-- gen -->");

    expect(parseSkillMarkdown(projMd)).toMatchObject({
      warnings: [],
      parsed: { frontmatter: { name: "p-alias", description: "Summary: unquoted colon" } },
    });

    expect(
      (await run(["use", "_local/edge-proj-repo", "--pack=generate", "--name", "true"])).exitCode,
    ).toBe(0);

    expect(await readFile(join(proj, ".agents", "skills", "true", "SKILL.md"), "utf8")).toContain(
      'name: "true"',
    );

    expect((await run(["use", "_local/edge-proj-repo", "--pack=upstream"])).stderr).toContain(
      "Kask-Skills",
    );

    expect((await run(["use", "one", "--manual"])).stderr).toContain("Agents");

    const lowerDir = join(sb.root, "lower-src");

    await mkdir(lowerDir, { recursive: true });

    await writeFile(join(lowerDir, "skill.md"), makeSkillMd("lower", "Lowercase"));

    const lower = await putTree(lowerDir, sb.env);

    const aliasP = await buildAliasProjection({
      treeDigest: lower.digest,
      publicName: "l-alias",
      env: sb.env,
    });

    const manualP = await buildManualProjection({ treeDigest: lower.digest, env: sb.env });

    for (const dir of [aliasP.dir, manualP.dir])
      expect((await readdir(dir)).filter((e) => e.toLowerCase() === "skill.md")).toEqual([
        "SKILL.md",
      ]);

    for (const d of [
      skills["prefixed"]!.treeDigest,
      skills["ask-case"]!.treeDigest,
      skills["one"]!.treeDigest,
      lower.digest,
    ])
      expect(await computeTreeDigest(getTreeDir(d, sb.env))).toBe(d);
  });
});
