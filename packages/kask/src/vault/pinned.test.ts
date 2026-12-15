import { describe, expect, test } from "bun:test";
import { parseAddress } from "../core/addressing";
import { assertWellKnownArtifactTrusted, evaluateTrust, isTrustAllowlisted } from "./pinned";
import { parseWellKnownLocator } from "./site-pins";

const trust = {
  mode: "strict" as const,
  hosts: ["git.example.com", "skills.example.org:8443"],
  orgs: ["code.example.net/acme"],
  repos: [
    "repo.example.io/team/skills",
    "craftwork.design/skills/swiftui-pro/.well-known/agent-skills",
    "raw.example.com/Acme/skills/.well-known/agent-skills",
  ],
};

describe("isTrustAllowlisted", () => {
  test.each([
    ["https://git.example.com/o/r", true],
    ["https://git.example.com:8443/o/r", true],
    ["https://skills.example.org:8443/o/r", true],
    ["ssh://git@skills.example.org:8443/o/r.git", true],
    ["https://skills.example.org:8443", true],
    ["https://skills.example.org/o/r", false],
    ["https://skills.example.org:9000/o/r", false],
    ["https://skills.example.org", false],
    ["https://code.example.net:2222/acme/x", true],
    ["https://code.example.net/other/x", false],
    ["https://repo.example.io:8080/team/skills", true],
    ["https://repo.example.io/team/other", false],
    ["https://skills.example.org:8443/docs/.well-known/agent-skills", true],
    ["https://craftwork.design/skills/swiftui-pro/.well-known/agent-skills", true],
    ["https://craftwork.design:8443/skills/swiftui-pro/.well-known/agent-skills", true],
    ["https://craftwork.design/skills/other/.well-known/agent-skills", false],
    ["https://RAW.EXAMPLE.COM/Acme/skills/.well-known/agent-skills", true],
    ["https://raw.example.com/acme/skills/.well-known/agent-skills", false],
    ["https://evil.example.com/o/r", false],
  ])("%s → %p", (address, expected) => {
    const source = parseAddress(address) as Parameters<typeof isTrustAllowlisted>[1];

    expect(isTrustAllowlisted(trust, source)).toBe(expected);
  });
});

describe("parseWellKnownLocator", () => {
  test("accepts canonical root and subpath http(s) locators", () => {
    expect(parseWellKnownLocator("https://cloudflare.com")).toMatchObject({
      host: "cloudflare.com",
      owner: ".well-known",
      repoKey: "cloudflare.com/.well-known/agent-skills",
      locator: "https://cloudflare.com",
    });

    expect(parseWellKnownLocator("https://craftwork.design/skills/swiftui-pro")).toMatchObject({
      host: "craftwork.design",
      owner: "skills/swiftui-pro/.well-known",
      repoKey: "craftwork.design/skills/swiftui-pro/.well-known/agent-skills",
      locator: "https://craftwork.design/skills/swiftui-pro",
    });
  });

  test.each([
    "https://craftwork.design/skills/swiftui-pro/",
    "https://craftwork.design/skills/swiftui-pro?a=1",
    "https://craftwork.design/skills/swiftui-pro#frag",
    "https://user:pass@craftwork.design/skills/swiftui-pro",
    "https://craftwork.design/skills/../other",
    "https://craftwork.design/skills/%2e%2e/other",
    "https://craftwork.design/skills/a%2fb",
    "https://craftwork.design/skills/a%5cb",
    "https://craftwork.design/skills/a%00b",
    "https://craftwork.design/.well-known/agent-skills",
    "https://craftwork.design/.WELL-KNOWN",
    "https://craftwork.design/skills/%2eWELL-KNOWN",
    "file:///tmp/skills",
  ])("rejects non-canonical or unsafe locator %s", (locator) => {
    expect(() => parseWellKnownLocator(locator)).toThrow(/Invalid well-known source locator/);
  });
});

describe("assertWellKnownArtifactTrusted", () => {
  const baseConfig = {
    version: 1 as const,
    vaultDir: "~/.kask",
    agents: { mode: "auto" as const, pinned: [], disabled: [] },
    presets: {},
    defaults: {
      wholeRepoMode: "router" as const,
      routerStrategy: "generate" as const,
      copy: false,
      gitExclude: true,
    },
  };

  test("scopes path-only strict trust to the locator subpath and allows host-wide artifacts when host is trusted", () => {
    const pathOnlyConfig = {
      ...baseConfig,
      trust: {
        mode: "strict" as const,
        hosts: [],
        orgs: [],
        repos: ["raw.example.com/acme/skills/.well-known/agent-skills"],
      },
    };

    const siteLocator = "https://raw.example.com/acme/skills";

    expect(() =>
      assertWellKnownArtifactTrusted(
        pathOnlyConfig,
        siteLocator,
        "https://raw.example.com/acme/skills/.well-known/agent-skills/alpha/SKILL.md",
      ),
    ).not.toThrow();

    expect(() =>
      assertWellKnownArtifactTrusted(
        pathOnlyConfig,
        "https://raw.example.com/acme/skills///",
        "https://raw.example.com/acme/skills/.well-known/agent-skills/alpha/SKILL.md",
      ),
    ).not.toThrow();

    for (const outOfScope of [
      "https://raw.example.com/evil/payload/SKILL.md",
      "https://raw.example.com/acme/skills-evil/SKILL.md",
      "https://raw.example.com/api/download",
      "http://raw.example.com/acme/skills/SKILL.md",
    ]) {
      expect(() => assertWellKnownArtifactTrusted(pathOnlyConfig, siteLocator, outOfScope)).toThrow(
        /not in trust allowlist/,
      );
    }

    const hostConfig = {
      ...baseConfig,
      trust: {
        mode: "strict" as const,
        hosts: ["raw.example.com"],
        orgs: [],
        repos: [],
      },
    };

    expect(() =>
      assertWellKnownArtifactTrusted(
        hostConfig,
        siteLocator,
        "https://raw.example.com/api/download",
      ),
    ).not.toThrow();

    expect(() =>
      assertWellKnownArtifactTrusted(
        hostConfig,
        siteLocator,
        "https://cdn.example.net/download.zip",
      ),
    ).toThrow(/not in trust allowlist/);

    const revoked = {
      ...baseConfig,
      trust: { mode: "strict" as const, hosts: [], orgs: [], repos: [] },
    };

    const wkIdx = "https://raw.example.com/acme/skills/.well-known/agent-skills/index.json";

    expect(() => assertWellKnownArtifactTrusted(revoked, siteLocator, wkIdx)).toThrow(
      /not in trust allowlist/,
    );

    const localHost = {
      kind: "git" as const,
      host: "local",
      owner: "team",
      repo: "repo",
      repoKey: "_local/repo",
      locator: "http://127.0.0.1:8080/team/repo.git",
    };

    expect(evaluateTrust(parseAddress("https://local/org/repo") as never, revoked).action).toBe(
      "deny",
    );

    expect(evaluateTrust(localHost, revoked).action).toBe("deny");

    expect(evaluateTrust(parseAddress("/tmp/my-local-skills") as never, revoked).action).toBe(
      "allow",
    );
  });
});
