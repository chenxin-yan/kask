import { describe, expect, test } from "bun:test";
import {
  applySkillExclusions,
  isGlobPattern,
  matchSkillPatterns,
  parseSkillPatterns,
} from "./skill-match";

describe("skill-match", () => {
  test("parses, validates, matches, and excludes skill globs", () => {
    expect(isGlobPattern("react-hooks")).toBe(false);
    expect(isGlobPattern("react-*")).toBe(true);
    expect(parseSkillPatterns(undefined)).toEqual([]);

    expect(
      parseSkillPatterns(["legacy-{a,b},draft-*", " foo , bar ", "draft-*", "skill-[a,b]"]),
    ).toEqual(["legacy-{a,b}", "draft-*", "foo", "bar", "skill-[a,b]"]);

    for (const [bad, re] of [
      [["react-[ab"], /react-\[ab/],
      [["{foo,bar"], /\{foo,bar/],
      [["foo}"], /foo\}/],
      [[""], /cannot be empty/],
      [[","], /cannot be empty/],
    ] as const) {
      expect(() => parseSkillPatterns(bad)).toThrow(re);
    }

    const avail = ["draft-1", "draft-2", "legacy-a", "legacy-b", "react-hooks", "react-legacy"];

    expect(matchSkillPatterns(avail, ["react-*", "legacy-{a,b}", "draft-[12]", "missing"])).toEqual(
      {
        matched: ["draft-1", "draft-2", "legacy-a", "legacy-b", "react-hooks", "react-legacy"],
        unmatched: ["missing"],
      },
    );

    expect(applySkillExclusions(["react-hooks", "react-legacy"], avail, ["*-legacy"])).toEqual({
      kept: ["react-hooks"],
      excluded: ["react-legacy"],
    });

    expect(applySkillExclusions(["react-hooks"], avail, ["react-*"])).toEqual({
      kept: [],
      excluded: ["react-hooks", "react-legacy"],
    });
  });
});
