import { describe, expect, test } from "bun:test";
import { isValidSpecSkillName } from "../core/spec";
import { defaultPackPublicName } from "./pack-name";

describe("defaultPackPublicName", () => {
  test("names root and subpath well-known packs and disambiguates collisions", () => {
    expect(
      defaultPackPublicName(
        {
          host: "cloudflare.com",
          owner: ".well-known",
          repo: "agent-skills",
          sourceType: "well-known",
        },
        new Set(),
      ),
    ).toBe("cloudflare");

    expect(
      defaultPackPublicName(
        {
          host: "craftwork.design",
          owner: "skills/swiftui-pro/.well-known",
          repo: "agent-skills",
          sourceType: "well-known",
        },
        new Set(),
      ),
    ).toBe("craftwork-skills-swiftui-pro");

    expect(
      defaultPackPublicName(
        {
          host: "craftwork.design",
          owner: "skills/swiftui-pro/.well-known",
          repo: "agent-skills",
          sourceType: "well-known",
        },
        new Set(["craftwork-skills-swiftui-pro"]),
      ),
    ).toBe("craftwork-design-skills-swiftui-pro");

    const longPrefix = "very-long-organization-segment/another-deep-nested-namespace-path";

    const first = defaultPackPublicName(
      {
        host: "docs.example.com",
        owner: `${longPrefix}/alpha/.well-known`,
        repo: "agent-skills",
        sourceType: "well-known",
      },
      new Set(),
    );

    const second = defaultPackPublicName(
      {
        host: "docs.example.com",
        owner: `${longPrefix}/beta/.well-known`,
        repo: "agent-skills",
        sourceType: "well-known",
      },
      new Set([first]),
    );

    expect(second).not.toBe(first);

    expect(isValidSpecSkillName(first)).toBe(true);

    expect(isValidSpecSkillName(second)).toBe(true);
  });

  test("does not apply well-known naming to git repositories", () => {
    expect(
      defaultPackPublicName(
        {
          host: "git.example.com",
          owner: "team/.well-known",
          repo: "tools",
          sourceType: "git",
        },
        new Set(),
      ),
    ).toBe("team-well-known-tools");
  });
});
