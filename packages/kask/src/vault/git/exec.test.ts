import { describe, expect, test } from "bun:test";
import { assertSafeGitRef, buildSanitizedGitEnv } from "./exec";

describe("git-exec safety helpers", () => {
  test.each(["main", "trunk", "v1.0.0", "feat/my-branch", "refs/tags/v1.0.0", "0123456789abcdef"])(
    "accepts valid git ref %s",
    (ref) => {
      expect(() => assertSafeGitRef(ref)).not.toThrow();
    },
  );

  test.each([
    "",
    "-u",
    "+main",
    "main:refs/heads/x",
    "main~1",
    "main^",
    "a..b",
    "HEAD@{0}",
    "foo*",
    "foo?",
    "foo[0]",
    "foo\\bar",
    "foo bar",
    "branch.lock",
    "/main",
    "main/",
    "a//b",
    "a/.hidden",
    "main\nnext",
  ])("rejects unsafe git ref %s", (ref) => {
    expect(() => assertSafeGitRef(ref)).toThrow(/invalid git ref/i);
  });

  test("strips repo-local and pathspec git environment variables while keeping auth, proxy, and GIT_CONFIG_COUNT/PARAMETERS", () => {
    const sanitized = buildSanitizedGitEnv({
      HOME: "/tmp/home",
      PATH: "/usr/bin",
      GITHUB_TOKEN: "ghp_example",
      SSH_AUTH_SOCK: "/tmp/agent.sock",
      HTTPS_PROXY: "http://127.0.0.1:8080",
      GIT_DIR: "/host/repo/.git",
      GIT_WORK_TREE: "/host/repo",
      GIT_COMMON_DIR: "/host/repo/.git",
      GIT_INDEX_FILE: "/host/repo/.git/index",
      GIT_OBJECT_DIRECTORY: "/host/repo/.git/objects",
      GIT_ALTERNATE_OBJECT_DIRECTORIES: "/host/other/objects",
      GIT_GRAFT_FILE: "/host/grafts",
      GIT_NAMESPACE: "ns",
      GIT_SUPER_PREFIX: "sub/",
      GIT_SHALLOW_FILE: "/dev/null",
      GIT_CONFIG: "/host/repo/.git/config",
      GIT_IMPLICIT_WORK_TREE: "1",
      GIT_REPLACE_REF_BASE: "refs/other/",
      GIT_PREFIX: "packages/",
      GIT_GLOB_PATHSPECS: "1",
      GIT_NOGLOB_PATHSPECS: "1",
      GIT_ICASE_PATHSPECS: "1",
      GIT_LITERAL_PATHSPECS: "1",
      GIT_CONFIG_PARAMETERS: "'http.extraHeader=Authorization: Bearer tok'",
      GIT_CONFIG_COUNT: "1",
    });

    expect(sanitized.HOME).toBe("/tmp/home");
    expect(sanitized.GITHUB_TOKEN).toBe("ghp_example");
    expect(sanitized.SSH_AUTH_SOCK).toBe("/tmp/agent.sock");
    expect(sanitized.HTTPS_PROXY).toBe("http://127.0.0.1:8080");
    expect(sanitized.GIT_CONFIG_PARAMETERS).toBe("'http.extraHeader=Authorization: Bearer tok'");
    expect(sanitized.GIT_CONFIG_COUNT).toBe("1");
    expect(sanitized.GIT_TERMINAL_PROMPT).toBe("0");
    expect(sanitized.GIT_NO_REPLACE_OBJECTS).toBe("1");

    expect(sanitized.GIT_DIR).toBeUndefined();
    expect(sanitized.GIT_WORK_TREE).toBeUndefined();
    expect(sanitized.GIT_COMMON_DIR).toBeUndefined();
    expect(sanitized.GIT_INDEX_FILE).toBeUndefined();
    expect(sanitized.GIT_OBJECT_DIRECTORY).toBeUndefined();
    expect(sanitized.GIT_ALTERNATE_OBJECT_DIRECTORIES).toBeUndefined();
    expect(sanitized.GIT_GRAFT_FILE).toBeUndefined();
    expect(sanitized.GIT_NAMESPACE).toBeUndefined();
    expect(sanitized.GIT_SUPER_PREFIX).toBeUndefined();
    expect(sanitized.GIT_SHALLOW_FILE).toBeUndefined();
    expect(sanitized.GIT_CONFIG).toBeUndefined();
    expect(sanitized.GIT_IMPLICIT_WORK_TREE).toBeUndefined();
    expect(sanitized.GIT_REPLACE_REF_BASE).toBeUndefined();
    expect(sanitized.GIT_PREFIX).toBeUndefined();
    expect(sanitized.GIT_GLOB_PATHSPECS).toBeUndefined();
    expect(sanitized.GIT_NOGLOB_PATHSPECS).toBeUndefined();
    expect(sanitized.GIT_ICASE_PATHSPECS).toBeUndefined();
    expect(sanitized.GIT_LITERAL_PATHSPECS).toBeUndefined();
  });
});
