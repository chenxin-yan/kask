import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadPackagedSkills } from "@crustjs/skills";
import { makeSkillMd } from "../../test/sandbox.test-utils";
import {
  extractFrontmatterParts,
  parseSkillMarkdown,
  prependLeadingCommentsToBody,
  sanitizeSkillName,
  validateSkillDirectory,
} from "./spec";

const tempDirs: string[] = [];

async function makeTempDir() {
  const dir = await mkdtemp(join(tmpdir(), "kask-spec-test-"));

  tempDirs.push(dir);

  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;

    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("Spec parser and validator", () => {
  test("validates Agent Skills spec rules and detects native invocation features & scripts", async () => {
    const root = await makeTempDir();

    const goodDir = join(root, "skills", "my-skill");

    await mkdir(join(goodDir, "scripts"), { recursive: true });

    await writeFile(
      join(goodDir, "SKILL.md"),
      makeSkillMd(
        "my-skill",
        "Helps with CSS animations",
        "Run with $ARGUMENTS and !`git status`.\n",
        "context: fork",
      ),
    );

    await writeFile(join(goodDir, "scripts", "run.sh"), "#!/bin/sh\necho hi\n");

    const res = await validateSkillDirectory(goodDir);

    expect(res.valid).toBe(true);
    expect(res.hasScripts).toBe(true);
    expect(res.parsed?.hasNativeInvocationFeatures).toBe(true);
    expect(res.parsed?.nativeInvocationReasons.length).toBe(3);

    const wrongDir = join(root, "skills", "wrong-folder");

    await mkdir(wrongDir, { recursive: true });

    await writeFile(join(wrongDir, "SKILL.md"), makeSkillMd("other-name", "Desc"));

    const badRes = await validateSkillDirectory(wrongDir);

    expect(badRes.valid).toBe(false);
    expect(badRes.errors.some((e) => e.includes("must match directory name"))).toBe(true);

    await symlink("missing.md", join(goodDir, "dangling.md"));

    await symlink("loop-b", join(goodDir, "loop-a"));

    await symlink("loop-a", join(goodDir, "loop-b"));

    const linkRes = await validateSkillDirectory(goodDir);

    expect(linkRes.valid).toBe(false);

    expect(linkRes.errors.toSorted()).toEqual([
      'Symlink "dangling.md" targets "missing.md", which does not resolve (ENOENT).',
      'Symlink "loop-a" targets "loop-b", which does not resolve (ELOOP).',
      'Symlink "loop-b" targets "loop-a", which does not resolve (ELOOP).',
    ]);

    const badParse = parseSkillMarkdown(
      `---\nname: Bad_Name\ndescription: "${"x".repeat(1025)}"\n---\nbody`,
    );

    expect(badParse.errors.length).toBe(2);

    const recoveredParse = parseSkillMarkdown(
      "---\nname: supercomputer\ndescription: Speak as the supercomputer: brief, no narration.\n---\nbody",
    );

    expect(recoveredParse.errors).toEqual([]);
    expect(recoveredParse.warnings.length).toBe(1);

    expect(recoveredParse.parsed?.frontmatter.description).toBe(
      "Speak as the supercomputer: brief, no narration.",
    );
  });

  test("bundled kask and kask-migrate-and-reroute skills conform strictly to Agent Skills spec and @crustjs/skills loader", async () => {
    const skillsRoot = resolve(import.meta.dir, "../../skills");

    const packaged = loadPackagedSkills(skillsRoot);

    expect(packaged.map((s) => s.name).sort()).toEqual(["kask", "kask-migrate-and-reroute"]);

    for (const skill of packaged) {
      const validation = await validateSkillDirectory(skill.sourceDir, {
        checkDirNameMatch: true,
      });

      expect(validation.valid).toBe(true);
      expect(validation.parsed?.frontmatter.name).toBe(skill.name);
      expect(skill.description.length).toBeGreaterThan(40);
      expect(skill.description.length).toBeLessThanOrEqual(1024);

      const skillMd = await readFile(join(skill.sourceDir, "SKILL.md"), "utf8");

      expect(skillMd.split("\n").length).toBeLessThan(500);
      expect(skillMd).toContain("## Gotchas");
    }

    const kaskSkillDir = join(skillsRoot, "kask");

    const cliRefText = await readFile(join(kaskSkillDir, "references", "cli-reference.md"), "utf8");

    expect(cliRefText).toContain("kask add");
    expect(cliRefText).toContain("kask setup");
    expect(cliRefText).toContain("kask install");

    const modesRefText = await readFile(
      join(kaskSkillDir, "references", "modes-and-mcp.md"),
      "utf8",
    );

    expect(modesRefText).toContain("project_use");
    expect(modesRefText).toContain("--pack=upstream");

    const rerouteDir = join(skillsRoot, "kask-migrate-and-reroute");

    const rerouteValidation = await validateSkillDirectory(rerouteDir, {
      checkDirNameMatch: true,
    });

    expect(rerouteValidation.parsed?.frontmatter.description).toContain("npx skills");
    expect(rerouteValidation.parsed?.frontmatter.description).toContain("~/.agents/skills");

    const refPath = join(rerouteDir, "references", "command-mapping.md");

    const refText = await readFile(refPath, "utf8");

    expect(refText).toContain("kask add");
    expect(refText).toContain("kask install --frozen");
    expect(refText).toContain("KASK_BYPASS=1");
  });

  test("sanitizes skill names and tolerates leading HTML comments/blank lines before frontmatter", () => {
    expect(sanitizeSkillName("---My__Skill---")).toBe("my-skill");
    expect(sanitizeSkillName(`${"a".repeat(63)}-trailing`)).toBe("a".repeat(63));
    expect(sanitizeSkillName(`${"-".repeat(5000)}demo${"-".repeat(5000)}`)).toBe("demo");

    const bom = parseSkillMarkdown("\uFEFF---\nname: bom\ndescription: BOM\n---\nBody");

    expect(bom.warnings).toEqual([]);

    const prefixed = [
      "<!-- one -->\n---\nname: a\ndescription: One\n---\n\nHello\n",
      "\n  <!-- first -->\n\n<!-- second\nline -->\n---\nname: b\ndescription: Stacked\n---\nBody",
      "\n\n---\nname: c\ndescription: Blanks\n---\nBody",
      "<!-- crlf -->\r\n\r\n---\r\nname: d\r\ndescription: CRLF\r\n---\r\nBody\r\n",
    ];

    for (const raw of prefixed) {
      const res = parseSkillMarkdown(raw);

      expect(res.errors).toEqual([]);
      expect(res.warnings[0]).toContain("leading blank lines or HTML comments");
    }

    const parts = extractFrontmatterParts(prefixed[1]!);
    const body = prependLeadingCommentsToBody(parts.body, parts.leadingPrefix);

    expect(parts.skippedLeadingPrefix).toBe(true);
    expect(body).toBe("\n<!-- first -->\n<!-- second\nline -->\n\nBody");

    const bad = [
      "<!-- unclosed\n---\nname: x\ndescription: Y\n---\nBody",
      "<!-- comment only -->\n# No frontmatter\n",
    ];

    for (const raw of bad) {
      const res = parseSkillMarkdown(raw);

      expect([res.parsed, res.errors.length, res.warnings]).toEqual([undefined, 1, []]);
    }
  });
});
