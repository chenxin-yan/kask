import { describe, expect, test } from "bun:test";
import { parseAddress, resolveVaultRef } from "./addressing";
import { parseSubpathWellKnownCandidate } from "./well-known-address";

describe("Canonical addressing", () => {
  test("enforces # for skills and rejects ambiguous shorthands", () => {
    const ghRepo = parseAddress("emilkowalski/skills");

    expect(ghRepo).toMatchObject({
      kind: "git",
      repoKey: "github.com/emilkowalski/skills",
    });

    expect(ghRepo).not.toHaveProperty("skillName");

    const ghSkill = parseAddress("emilkowalski/skills@v1.0#animate");

    expect(ghSkill).toMatchObject({
      kind: "git",
      ref: "v1.0",
      skillName: "animate",
    });

    const gitlab = parseAddress("gitlab.com/org/repo#deploy");

    expect(gitlab).toMatchObject({
      kind: "git",
      repoKey: "gitlab.com/org/repo",
      skillName: "deploy",
    });

    const fakeVault = {
      version: 1 as const,
      repos: {
        "github.com/alice/skills": {
          source: "https://github.com/alice/skills.git",
          host: "github.com",
          owner: "alice",
          repo: "skills",
          ref: "main",
          selection: "all" as const,
          availableSkills: ["animate"],
          skills: {
            animate: {
              name: "animate",
              sourcePath: "skills/animate",
              commitSha: "aaa",
              treeDigest: "sha256:111",
              description: "Alice animate",
              hasScripts: false,
              hasNativeInvocationFeatures: false,
              installedAt: "2026-01-01T00:00:00Z",
              updatedAt: "2026-01-01T00:00:00Z",
            },
          },
        },
        "github.com/bob/skills": {
          source: "https://github.com/bob/skills.git",
          host: "github.com",
          owner: "bob",
          repo: "skills",
          ref: "main",
          selection: "all" as const,
          availableSkills: ["animate"],
          skills: {
            animate: {
              name: "animate",
              sourcePath: "skills/animate",
              commitSha: "bbb",
              treeDigest: "sha256:222",
              description: "Bob animate",
              hasScripts: false,
              hasNativeInvocationFeatures: false,
              installedAt: "2026-01-01T00:00:00Z",
              updatedAt: "2026-01-01T00:00:00Z",
            },
          },
        },
      },
    };

    expect(() => resolveVaultRef("animate", fakeVault)).toThrow(/Ambiguous/);

    expect(resolveVaultRef("alice#animate", fakeVault)).toEqual({
      kind: "skill",
      repoKey: "github.com/alice/skills",
      skillName: "animate",
    });

    expect(() => resolveVaultRef("alice/animate", fakeVault)).toThrow(
      /github\.com\/alice\/animate/,
    );

    const slashRef = parseAddress("acme/skills@release/next#deploy");

    expect(slashRef).toMatchObject({
      kind: "git",
      repoKey: "github.com/acme/skills",
      ref: "release/next",
      skillName: "deploy",
    });

    const sshUrl = parseAddress("ssh://git@github.com/acme/skills@release/next");

    expect(sshUrl).toMatchObject({
      kind: "git",
      locator: "ssh://git@github.com/acme/skills.git",
      ref: "release/next",
    });

    const fileUrl = parseAddress("file:///tmp/my%20skills#demo");

    expect(fileUrl).toMatchObject({
      kind: "local",
      localPath: "/tmp/my skills",
      skillName: "demo",
    });

    const winLocal = parseAddress("C:\\skills\\demo");

    expect(winLocal.kind).toBe("local");
  });

  test.each([
    ["cloudflare.com", "https://cloudflare.com", "cloudflare.com", {}],
    [
      "cloudflare.com#agents-sdk",
      "https://cloudflare.com",
      "cloudflare.com",
      { skillName: "agents-sdk" },
    ],
    ["https://Example.com/", "https://example.com", "example.com", {}],
    [
      "http://127.0.0.1:8787#demo",
      "http://127.0.0.1:8787",
      "127.0.0.1:8787",
      { skillName: "demo" },
    ],
    [
      "https://example.com/.well-known/agent-skills/index.json",
      "https://example.com",
      "example.com",
      {},
    ],
    [
      "example.com/.well-known/skills#demo",
      "https://example.com",
      "example.com",
      { skillName: "demo" },
    ],
  ])("parses %s as a well-known source", (input, locator, host, fragment) => {
    expect(parseAddress(input)).toEqual({
      kind: "well-known",
      repoKey: `${host}/.well-known/agent-skills`,
      host,
      owner: ".well-known",
      repo: "agent-skills",
      locator,
      ...fragment,
    });
  });

  test.each([
    [
      "https://craftwork.design/skills/swiftui-pro/.well-known/agent-skills/index.json",
      "https://craftwork.design/skills/swiftui-pro",
      "craftwork.design",
      "skills/swiftui-pro/.well-known",
      {},
    ],
    [
      "craftwork.design/skills/swiftui-pro/.well-known/agent-skills#swiftui-pro",
      "https://craftwork.design/skills/swiftui-pro",
      "craftwork.design",
      "skills/swiftui-pro/.well-known",
      { skillName: "swiftui-pro" },
    ],
    [
      "http://127.0.0.1:8787/skills/swiftui-pro/.well-known/skills/index.json#demo",
      "http://127.0.0.1:8787/skills/swiftui-pro",
      "127.0.0.1:8787",
      "skills/swiftui-pro/.well-known",
      { skillName: "demo" },
    ],
    ["https://example.com/docs", "https://example.com/docs", "example.com", "docs/.well-known", {}],
    [
      "https://example.com/docs/#guide",
      "https://example.com/docs",
      "example.com",
      "docs/.well-known",
      { skillName: "guide" },
    ],
    [
      "example.com/café/.well-known/agent-skills",
      "https://example.com/caf%C3%A9",
      "example.com",
      "caf%C3%A9/.well-known",
      {},
    ],
    [
      "https://example.com/café/.well-known/agent-skills",
      "https://example.com/caf%C3%A9",
      "example.com",
      "caf%C3%A9/.well-known",
      {},
    ],
    [
      "example.com/my docs/.well-known/agent-skills",
      "https://example.com/my%20docs",
      "example.com",
      "my%20docs/.well-known",
      {},
    ],
    [
      "[::1]:8080/docs/.well-known/agent-skills",
      "https://[::1]:8080/docs",
      "[::1]:8080",
      "docs/.well-known",
      {},
    ],
    ["[::1]:8080/.well-known/agent-skills", "https://[::1]:8080", "[::1]:8080", ".well-known", {}],
    [
      "intranet/docs/.well-known/agent-skills",
      "https://intranet/docs",
      "intranet",
      "docs/.well-known",
      {},
    ],
  ])("parses subpath %s as a well-known source", (input, locator, host, owner, fragment) => {
    expect(parseAddress(input)).toEqual({
      kind: "well-known",
      repoKey: `${host}/${owner}/agent-skills`,
      host,
      owner,
      repo: "agent-skills",
      locator,
      ...fragment,
    });
  });

  test("identifies subpath well-known candidates without breaking git URLs", () => {
    expect(parseSubpathWellKnownCandidate("https://craftwork.design/skills/swiftui-pro")).toEqual({
      kind: "well-known",
      repoKey: "craftwork.design/skills/swiftui-pro/.well-known/agent-skills",
      host: "craftwork.design",
      owner: "skills/swiftui-pro/.well-known",
      repo: "agent-skills",
      locator: "https://craftwork.design/skills/swiftui-pro",
    });

    expect(
      parseSubpathWellKnownCandidate("http://127.0.0.1:8787/skills/swiftui-pro/?tab=docs#pro"),
    ).toEqual({
      kind: "well-known",
      repoKey: "127.0.0.1:8787/skills/swiftui-pro/.well-known/agent-skills",
      host: "127.0.0.1:8787",
      owner: "skills/swiftui-pro/.well-known",
      repo: "agent-skills",
      locator: "http://127.0.0.1:8787/skills/swiftui-pro",
      skillName: "pro",
    });

    for (const nonCandidate of [
      "https://github.com/vercel-labs/agent-skills",
      "https://gitlab.com/org/sub/repo",
      "https://codeberg.org/org/repo",
      "https://bitbucket.org/org/repo",
      "https://craftwork.design/skills/swiftui-pro.git",
      "https://craftwork.design/skills/swiftui-pro@v1",
      "https://user:pass@git.example.com/org/repo",
      "ssh://git@example.com/org/repo",
      "https://craftwork.design/skills/swiftui-pro/.well-known/agent-skills/index.json",
      "https://example.com/docs",
      "https://example.com/",
      "craftwork.design/skills/swiftui-pro",
    ]) {
      expect(parseSubpathWellKnownCandidate(nonCandidate)).toBeNull();
    }
  });

  test("resolves subpath well-known vault entries by canonical key and original URL", () => {
    const repoKey = "127.0.0.1:8787/skills/swiftui-pro/.well-known/agent-skills";

    const fakeVault = {
      version: 1 as const,
      repos: {
        [repoKey]: {
          source: "http://127.0.0.1:8787/skills/swiftui-pro",
          sourceType: "well-known" as const,
          host: "127.0.0.1:8787",
          owner: "skills/swiftui-pro/.well-known",
          repo: "agent-skills",
          ref: "0.2.0",
          selection: "all" as const,
          availableSkills: ["swiftui-pro"],
          skills: {
            "swiftui-pro": {
              name: "swiftui-pro",
              sourcePath: "http://127.0.0.1:8787/api/download",
              commitSha: `sha256:${"a".repeat(64)}`,
              treeDigest: `sha256:${"b".repeat(64)}`,
              description: "SwiftUI Pro",
              hasScripts: false,
              hasNativeInvocationFeatures: false,
              installedAt: "2026-01-01T00:00:00Z",
              updatedAt: "2026-01-01T00:00:00Z",
            },
          },
        },
      },
    };

    expect(resolveVaultRef(repoKey, fakeVault)).toEqual({ kind: "repo", repoKey });

    expect(resolveVaultRef("http://127.0.0.1:8787/skills/swiftui-pro", fakeVault)).toEqual({
      kind: "repo",
      repoKey,
    });

    expect(
      resolveVaultRef("http://127.0.0.1:8787/skills/swiftui-pro#swiftui-pro", fakeVault),
    ).toEqual({
      kind: "skill",
      repoKey,
      skillName: "swiftui-pro",
    });

    const httpsKey = "craftwork.design/skills/swiftui-pro/.well-known/agent-skills";

    const httpsVault = {
      version: 1 as const,
      repos: {
        [httpsKey]: {
          ...fakeVault.repos[repoKey],
          source: "https://craftwork.design/skills/swiftui-pro",
          host: "craftwork.design",
        },
      },
    };

    expect(resolveVaultRef("https://craftwork.design/skills/swiftui-pro", httpsVault)).toEqual({
      kind: "repo",
      repoKey: httpsKey,
    });

    expect(resolveVaultRef("craftwork.design/skills/swiftui-pro", httpsVault)).toEqual({
      kind: "repo",
      repoKey: httpsKey,
    });

    for (const nonMatching of [
      "https://craftwork.design:9999/skills/swiftui-pro",
      "http://craftwork.design/skills/swiftui-pro",
      "https://craftwork.design/skills/swiftui-pro.git",
      "https://craftwork.design/skills/swiftui-pro@v9",
      "git@craftwork.design:skills/swiftui-pro.git",
      "ssh://git@craftwork.design/skills/swiftui-pro",
      "craftwork.design/skills/swiftui-pro.git",
      "craftwork.design/skills/swiftui-pro@v9",
    ]) {
      expect(() => resolveVaultRef(nonMatching, httpsVault)).toThrow(/is not in the local vault/);
    }

    const bothVault = {
      version: 1 as const,
      repos: {
        ...httpsVault.repos,
        "craftwork.design/skills/swiftui-pro": {
          ...httpsVault.repos[httpsKey],
          source: "https://craftwork.design/skills/swiftui-pro.git",
          sourceType: "git" as const,
          owner: "skills",
          repo: "swiftui-pro",
        },
      },
    };

    expect(() => resolveVaultRef("https://craftwork.design/skills/swiftui-pro", bothVault)).toThrow(
      /Ambiguous reference/,
    );

    expect(resolveVaultRef("https://craftwork.design/skills/swiftui-pro.git", bothVault)).toEqual({
      kind: "repo",
      repoKey: "craftwork.design/skills/swiftui-pro",
    });

    expect(resolveVaultRef(httpsKey, bothVault)).toEqual({
      kind: "repo",
      repoKey: httpsKey,
    });

    expect(() => resolveVaultRef("constructor", bothVault)).toThrow(/was not found/);

    expect(() => resolveVaultRef(`${httpsKey}#constructor`, bothVault)).toThrow(/is not installed/);
  });

  test("keeps repository URLs as git and rejects refs or unsafe paths on well-known sources", () => {
    expect(parseAddress("https://gitlab.com/org/repo").kind).toBe("git");

    expect(parseAddress("example.com/org/repo").kind).toBe("git");

    expect(parseAddress("localhost:8787/org/repo").kind).toBe("git");

    expect(parseAddress("https://craftwork.design/skills/swiftui-pro").kind).toBe("git");

    expect(() => parseAddress("https://github.com/vercel-labs")).toThrow(
      /must contain at least owner\/repo/,
    );

    expect(() => parseAddress("https://example.com/repo.git")).toThrow(
      /must contain at least owner\/repo/,
    );

    expect(parseAddress("https://github.com///acme/skills///")).toMatchObject({
      kind: "git",
      repoKey: "github.com/acme/skills",
      owner: "acme",
      repo: "skills",
    });

    expect(parseAddress("https://example.com///docs///")).toMatchObject({
      kind: "well-known",
      repoKey: "example.com/docs/.well-known/agent-skills",
      locator: "https://example.com/docs",
    });

    expect(() => parseAddress("https://example.com/.well-known/agent-skills@v1")).toThrow(
      /Cannot pin ref/,
    );

    expect(() =>
      parseAddress("https://craftwork.design/skills/swiftui-pro/.well-known/agent-skills@v1"),
    ).toThrow(/Cannot pin ref/);

    for (const unsafe of [
      "example.com/foo?bar/.well-known/agent-skills",
      "example.com?x=1/.well-known/agent-skills",
      "example.com/a/../b/.well-known/agent-skills",
      "example.com/.WELL-KNOWN/.well-known/agent-skills",
      "https://example.com/.WELL-KNOWN",
    ]) {
      expect(() => parseAddress(unsafe)).toThrow(/Invalid well-known source/);
    }
  });
});
