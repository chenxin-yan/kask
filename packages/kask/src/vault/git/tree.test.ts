import { describe, expect, test } from "bun:test";
import {
  assertNoPathCollisions,
  decodeUtf8Strict,
  parseLsTreeOutput,
  selectRelevantTreeEntries,
  shouldSkipDiscoveryChild,
  type GitTreeEntry,
} from "./tree";

function encodeLsTree(
  entries: Array<{ mode: string; type: string; oid: string; path: string | Buffer }>,
) {
  const parts: Buffer[] = [];

  for (const entry of entries) {
    const header = Buffer.from(`${entry.mode} ${entry.type} ${entry.oid}\t`, "utf8");
    const pathBuf = Buffer.isBuffer(entry.path) ? entry.path : Buffer.from(entry.path, "utf8");

    parts.push(header, pathBuf, Buffer.from([0x00]));
  }

  return Buffer.concat(parts);
}

describe("git-tree parsing and selection", () => {
  test("parses git ls-tree -r -z output and ignores submodules and unrelated paths", () => {
    const oidA = "a".repeat(40);
    const oidB = "b".repeat(40);
    const oidC = "c".repeat(40);
    const oidD = "d".repeat(40);
    const oidE = "e".repeat(40);

    const payload = encodeLsTree([
      { mode: "100644", type: "blob", oid: oidA, path: "README.md" },
      { mode: "100644", type: "blob", oid: oidB, path: "skills/demo/SKILL.md" },
      { mode: "100755", type: "blob", oid: oidC, path: "skills/demo/scripts/run.sh" },
      { mode: "120000", type: "blob", oid: oidD, path: "skills/demo/references/alias.md" },
      { mode: "160000", type: "commit", oid: oidE, path: "skills/demo/submodule" },
      { mode: "100644", type: "blob", oid: oidA, path: "skills/demo/.DS_Store" },
      { mode: "100644", type: "blob", oid: oidA, path: "node_modules/ignored/SKILL.md" },
    ]);

    const parsed = parseLsTreeOutput(payload);

    expect(parsed).toHaveLength(6);

    const selected = selectRelevantTreeEntries(parsed, false);

    expect(selected.map((e) => [e.mode, e.path])).toEqual([
      ["100644", "skills/demo/SKILL.md"],
      ["100755", "skills/demo/scripts/run.sh"],
      ["120000", "skills/demo/references/alias.md"],
    ]);
  });

  test("ignores non-skill paths with backslashes, drive prefixes, or non-UTF-8 bytes", () => {
    const oidA = "a".repeat(40);
    const oidB = "b".repeat(40);

    const payload = encodeLsTree([
      { mode: "100644", type: "blob", oid: oidA, path: "other/weird\\name.txt" },
      { mode: "100644", type: "blob", oid: oidA, path: "c:notes.md" },
      {
        mode: "100644",
        type: "blob",
        oid: oidA,
        path: Buffer.concat([
          Buffer.from("other/bad-"),
          Buffer.from([0xff, 0xfe]),
          Buffer.from(".bin"),
        ]),
      },
      { mode: "100644", type: "blob", oid: oidB, path: "skills/clean/SKILL.md" },
    ]);

    const selected = selectRelevantTreeEntries(parseLsTreeOutput(payload), false);

    expect(selected.map((e) => e.path)).toEqual(["skills/clean/SKILL.md"]);
  });

  test("rejects unsafe or invalid UTF-8 paths inside selected skills", () => {
    const oid = "1".repeat(40);

    const invalidUtf8Skill = encodeLsTree([
      { mode: "100644", type: "blob", oid, path: "skills/bad/SKILL.md" },
      {
        mode: "100644",
        type: "blob",
        oid,
        path: Buffer.concat([
          Buffer.from("skills/bad/file-"),
          Buffer.from([0xff]),
          Buffer.from(".txt"),
        ]),
      },
    ]);

    expect(() => selectRelevantTreeEntries(parseLsTreeOutput(invalidUtf8Skill), false)).toThrow(
      /UTF-8/i,
    );

    const backslashInSkill = encodeLsTree([
      { mode: "100644", type: "blob", oid, path: "skills/bad/SKILL.md" },
      { mode: "100644", type: "blob", oid, path: "skills/bad/sub\\file.txt" },
    ]);

    expect(() => selectRelevantTreeEntries(parseLsTreeOutput(backslashInSkill), false)).toThrow(
      /unsafe git tree entry path/i,
    );

    const traversalInExplicit = encodeLsTree([
      { mode: "100644", type: "blob", oid, path: "../escape.txt" },
    ]);

    expect(() => selectRelevantTreeEntries(parseLsTreeOutput(traversalInExplicit), true)).toThrow(
      /unsafe git tree entry path/i,
    );

    const invalidUtf8InNonAsciiSkill = encodeLsTree([
      { mode: "100644", type: "blob", oid, path: "caf\u00e9/SKILL.md" },
      {
        mode: "100644",
        type: "blob",
        oid,
        path: Buffer.concat([
          Buffer.from("caf\u00e9/asset-", "utf8"),
          Buffer.from([0xff]),
          Buffer.from(".bin"),
        ]),
      },
    ]);

    expect(() =>
      selectRelevantTreeEntries(parseLsTreeOutput(invalidUtf8InNonAsciiSkill), false),
    ).toThrow(/UTF-8/i);

    expect(() =>
      selectRelevantTreeEntries(parseLsTreeOutput(invalidUtf8InNonAsciiSkill), true),
    ).toThrow(/UTF-8/i);
  });

  test.each([
    "skills/a/.git/config",
    "skills/a/.GIT/config",
    "skills/a/.git./config",
    "skills/a/.git /config",
    "skills/a/.\ufeffgit/config",
    "skills/a/.\u200cgit/config",
    "skills/a/git~1/config",
  ])("rejects dot-git variant path %s", (dotGitPath) => {
    const oid = "4".repeat(40);

    const payload = encodeLsTree([
      { mode: "100644", type: "blob", oid, path: "skills/a/SKILL.md" },
      { mode: "100644", type: "blob", oid, path: dotGitPath },
    ]);

    expect(() => selectRelevantTreeEntries(parseLsTreeOutput(payload), false)).toThrow(
      /forbidden path segments/i,
    );
  });

  test("preserves leading UTF-8 BOM in paths and symlink targets", () => {
    const bomBytes = Buffer.from("\uFEFFdemo/SKILL.md", "utf8");

    expect(decodeUtf8Strict(bomBytes, "tree entry path")).toBe("\uFEFFdemo/SKILL.md");

    const bomTarget = Buffer.from("\uFEFF../SKILL.md", "utf8");

    expect(decodeUtf8Strict(bomTarget, "symlink target")).toBe("\uFEFF../SKILL.md");
  });

  test("handles root SKILL.md repos and explicit sparse paths", () => {
    const oid = "2".repeat(40);

    const rootPayload = encodeLsTree([
      { mode: "100644", type: "blob", oid, path: "SKILL.md" },
      { mode: "100644", type: "blob", oid, path: "references/guide.md" },
      { mode: "100644", type: "blob", oid, path: ".DS_Store" },
    ]);

    expect(
      selectRelevantTreeEntries(parseLsTreeOutput(rootPayload), false).map((e) => e.path),
    ).toEqual(["SKILL.md", "references/guide.md"]);

    const explicitPayload = encodeLsTree([
      { mode: "100644", type: "blob", oid, path: "custom/my-skill/SKILL.md" },
      { mode: "100644", type: "blob", oid, path: "custom/my-skill/data.json" },
    ]);

    expect(
      selectRelevantTreeEntries(parseLsTreeOutput(explicitPayload), true).map((e) => e.path),
    ).toEqual(["custom/my-skill/SKILL.md", "custom/my-skill/data.json"]);
  });

  test("rejects case, Unicode NFC/NFD, file-vs-directory, and symlink-ancestor path collisions", () => {
    const oid = "3".repeat(40);

    const makeEntry = (mode: GitTreeEntry["mode"], path: string) =>
      ({
        mode,
        kind: mode === "120000" ? "symlink" : "file",
        executable: mode === "100755",
        oid,
        path,
      }) satisfies GitTreeEntry;

    expect(() =>
      assertNoPathCollisions([
        makeEntry("100644", "skills/a/notes.md"),
        makeEntry("100644", "skills/a/Notes.md"),
      ]),
    ).toThrow(/colliding paths/i);

    expect(() =>
      assertNoPathCollisions([
        makeEntry("100644", "skills/a/cafe\u0301.md"),
        makeEntry("100644", "skills/a/caf\u00e9.md"),
      ]),
    ).toThrow(/colliding paths/i);

    expect(() =>
      assertNoPathCollisions([
        makeEntry("100644", "skills/a/refs/one.md"),
        makeEntry("100644", "skills/a/Refs/two.md"),
      ]),
    ).toThrow(/case-colliding directories/i);

    expect(() =>
      assertNoPathCollisions([
        makeEntry("100644", "skills/a/docs"),
        makeEntry("100644", "skills/a/Docs/readme.md"),
      ]),
    ).toThrow(/collides with directory/i);

    expect(() =>
      assertNoPathCollisions([
        makeEntry("120000", "skills/a/linkdir"),
        makeEntry("100644", "skills/a/linkdir/file.txt"),
      ]),
    ).toThrow(/symlink|collides with directory/i);

    expect(() =>
      assertNoPathCollisions([
        makeEntry("100644", "skills/a/SKILL.md"),
        makeEntry("100644", "skills/a-extra/SKILL.md"),
      ]),
    ).not.toThrow();
  });

  test("discovers catalog dirs inside skills/ and root skills repos while skipping build/internal dirs", () => {
    const oid = "5".repeat(40);

    const paths = (list: string[], rootName?: string) =>
      selectRelevantTreeEntries(
        parseLsTreeOutput(
          encodeLsTree(list.map((path) => ({ mode: "100644", type: "blob", oid, path }))),
        ),
        false,
        rootName,
      ).map((e) => e.path);

    const mixed = [
      "skills/dist/a/SKILL.md",
      "Skills/target/b/SKILL.md",
      "skills/references/c/SKILL.md",
      "dist/ignored/SKILL.md",
      "skills/node_modules/pkg/SKILL.md",
    ];

    expect(paths(mixed)).toEqual(mixed.slice(0, 3));

    expect(paths(["dist/a/SKILL.md", "node_modules/p/SKILL.md"], "skills")).toEqual([
      "dist/a/SKILL.md",
    ]);

    expect(paths(["dist/a/SKILL.md"], "other")).toEqual([]);

    expect(paths(["dist/a/SKILL.md", "skills/dist/r/SKILL.md"], "skills")).toEqual([
      "skills/dist/r/SKILL.md",
    ]);

    expect(
      shouldSkipDiscoveryChild("references", {
        insideSkillsContainer: false,
        parentHasSkillMd: true,
      }),
    ).toBe(true);

    expect(
      shouldSkipDiscoveryChild("dist", { insideSkillsContainer: true, parentHasSkillMd: false }),
    ).toBe(false);
  });
});
