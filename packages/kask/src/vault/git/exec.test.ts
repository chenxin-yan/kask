import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertSafeGitRef, buildGitArgsWithAuth, buildSanitizedGitEnv } from "./exec";

const tempDirs: string[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop(true);

  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();

    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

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

  test("caches gh tokens per context, negatively caches failures, and isolates caller aborts", async () => {
    const hdr = (t: string) =>
      `http.https://github.com/.extraheader=Authorization: Basic ${Buffer.from(`x-access-token:${t}`).toString("base64")}`;

    const auth = (n: string, e: Record<string, string>, s?: AbortSignal) =>
      buildGitArgsWithAuth(`https://github.com/a/${n}.git`, e, undefined, s);

    const mkGh = async (script: string) => {
      const root = await mkdtemp(join(tmpdir(), "kask-gh-"));

      const [bin, log] = [join(root, "bin"), join(root, "gh.log")];

      tempDirs.push(root);

      await mkdir(bin, { recursive: true });

      await writeFile(join(bin, "gh"), `#!/bin/sh\nprintf '%s\\n' "$*" >> "${log}"\n${script}`);

      await chmod(join(bin, "gh"), 0o755);

      return {
        log,
        env: {
          PATH: `${bin}:/usr/bin:/bin`,
          HOME: join(root, "h"),
          GH_CONFIG_DIR: join(root, "c"),
        },
      };
    };

    const countLines = async (p: string) => (await readFile(p, "utf8")).trim().split("\n").length;

    const [ok, neg] = await Promise.all([
      mkGh(`printf 'tok_%s\\n' "\${GH_HOST:-def}"\n`),
      mkGh("exit 1\n"),
    ]);

    const [r1, r2, rHost, rEnv, n1, n2] = await Promise.all([
      auth("1", ok.env),
      auth("2", ok.env),
      auth("3", { ...ok.env, GH_HOST: "ghe.local" }),
      auth("4", { ...ok.env, GITHUB_TOKEN: "ghp_e" }),
      auth("n1", neg.env),
      auth("n2", neg.env),
    ]);

    expect(r1.prefixArgs).toEqual(expect.arrayContaining(["core.fsmonitor=false", hdr("tok_def")]));
    expect(r2.prefixArgs).toContain(hdr("tok_def"));
    expect(rHost.prefixArgs).toContain(hdr("tok_ghe.local"));
    expect(rEnv.prefixArgs).toContain(hdr("ghp_e"));
    expect(n1.prefixArgs.concat(n2.prefixArgs).some((a) => a.includes("extraheader"))).toBe(false);

    expect([await countLines(ok.log), await countLines(neg.log)]).toEqual([2, 1]);

    const [started, gate] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];

    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch() {
        started.resolve();

        await gate.promise;

        return new Response("gho_shared\n");
      },
    });

    servers.push(srv);

    const slow = await mkGh(
      `exec "${process.execPath}" -e 'process.stdout.write(await (await fetch("http://127.0.0.1:${srv.port}/")).text());'\n`,
    );

    const ctrl = new AbortController();
    const pA = auth("ca", slow.env, ctrl.signal).catch((e: unknown) => e);
    const pB = auth("cb", slow.env);

    try {
      await started.promise;

      ctrl.abort(new Error("caller-a"));

      expect(((await pA) as Error).message).toBe("caller-a");
    } finally {
      gate.resolve();
    }

    expect((await pB).prefixArgs).toContain(hdr("gho_shared"));

    expect(await countLines(slow.log)).toBe(1);
  });
});
