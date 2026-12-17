import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { zipSync } from "fflate";
import { packTar } from "modern-tar";
import {
  createBareGitSkillRepo,
  createTestSandbox,
  makeSkillMd,
  type TestSandbox,
} from "./sandbox.test-utils";

const sandboxes: TestSandbox[] = [];
const servers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.stop(true);

  for (const sb of sandboxes.splice(0)) await sb.cleanup();
});

function sha256(bytes: Uint8Array) {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

async function startPublisher() {
  const alphaV1 = new TextEncoder().encode(makeSkillMd("alpha", "Alpha skill", "# Alpha v1\n"));
  const betaBody = makeSkillMd("beta", "Beta skill", "# Beta\n\nSee references/guide.md.\n");

  const betaArchive = new Uint8Array(
    gzipSync(
      await packTar([
        { header: { name: "SKILL.md", size: Buffer.byteLength(betaBody) }, body: betaBody },
        { header: { name: "references/guide.md", size: 5 }, body: "Guide" },
      ]),
    ),
  );

  const state = {
    artifacts: new Map<string, Uint8Array>([
      ["/.well-known/agent-skills/alpha/SKILL.md", alphaV1],
      ["/.well-known/agent-skills/beta.tar.gz", betaArchive],
    ]),
    digests: new Map([
      ["alpha", sha256(alphaV1)],
      ["beta", sha256(betaArchive)],
    ]),
    requests: [] as string[],
    schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
    serveCurrentIndex: true,
    redirectTo: "",
  };

  const legacyFiles = new Map([
    ["/.well-known/skills/legacy/SKILL.md", makeSkillMd("legacy", "Legacy skill", "# Legacy\n")],
    ["/.well-known/skills/legacy/references/notes.md", "Notes"],
  ]);

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const { pathname } = new URL(req.url);

      state.requests.push(pathname);

      if (pathname.startsWith("/r/")) {
        return Response.redirect(`${state.redirectTo}${pathname.slice(2)}`, 302);
      }

      if (pathname === "/.well-known/skills/index.json") {
        return Response.json({
          skills: [
            {
              name: "legacy",
              description: "Legacy skill",
              files: ["SKILL.md", "references/notes.md"],
            },
          ],
        });
      }

      const legacyFile = legacyFiles.get(pathname);

      if (legacyFile !== undefined) return new Response(legacyFile);

      if (pathname === "/.well-known/agent-skills/index.json" && state.serveCurrentIndex) {
        return Response.json({
          $schema: state.schema,
          skills: [
            {
              name: "alpha",
              type: "skill-md",
              description: "Alpha skill",
              url: "/.well-known/agent-skills/alpha/SKILL.md",
              digest: state.digests.get("alpha"),
            },
            {
              name: "beta",
              type: "archive",
              description: "Beta skill",
              url: "beta.tar.gz",
              digest: state.digests.get("beta"),
            },
            { name: "gamma", type: "future-format", description: "Gamma", url: "/g", digest: "" },
          ],
        });
      }

      const artifact = state.artifacts.get(pathname);

      return artifact ? new Response(artifact) : new Response("not found", { status: 404 });
    },
  });

  servers.push(server);

  return { origin: `http://127.0.0.1:${server.port}`, state, alphaV1 };
}

async function startSubpathPublisher() {
  const enc = new TextEncoder();

  const zipV1 = zipSync({
    "SKILL.md": enc.encode(makeSkillMd("swiftui-pro", "SwiftUI Pro", "# SwiftUI Pro v1\n")),
    "references/views.md": enc.encode("Views v1"),
  });

  const zipV2 = zipSync({
    "SKILL.md": enc.encode(makeSkillMd("swiftui-pro", "SwiftUI Pro", "# SwiftUI Pro v2\n")),
    "references/views.md": enc.encode("Views v2"),
  });

  const docSkill = enc.encode(makeSkillMd("doc-guide", "Docs guide", "# Docs\n"));
  const packOne = enc.encode(makeSkillMd("pack-one", "Pack skill one", "# Pack One\n"));
  const packTwo = enc.encode(makeSkillMd("pack-two", "Pack skill two", "# Pack Two\n"));
  const rootSkill = enc.encode(makeSkillMd("root-only", "Root skill", "# Root\n"));
  const legacySkill = makeSkillMd("legacy-sub", "Legacy subpath skill", "# Legacy sub\n");

  const state = {
    currentArchivePath: "/api/download?v=1",
    currentArchiveDigest: sha256(zipV1),
    subpathStatus: 200,
    subpathSchema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
    redirectIndexTo: "",
    requests: [] as string[],
  };

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      const { pathname } = url;

      state.requests.push(pathname);

      if (pathname === "/.well-known/agent-skills/index.json") {
        return Response.json({
          $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
          skills: [
            {
              name: "root-only",
              type: "skill-md",
              description: "Root skill",
              url: "/root/SKILL.md",
              digest: sha256(rootSkill),
            },
          ],
        });
      }

      if (pathname === "/root/SKILL.md") return new Response(rootSkill);

      if (pathname === "/skills/swiftui-pro/.well-known/agent-skills/index.json") {
        if (state.redirectIndexTo) {
          return Response.redirect(state.redirectIndexTo, 302);
        }

        if (state.subpathStatus !== 200) {
          return new Response("upstream error", { status: state.subpathStatus });
        }

        return Response.json({
          $schema: state.subpathSchema,
          skills: [
            {
              name: "swiftui-pro",
              type: "archive",
              description: "SwiftUI Pro",
              url: `${url.origin}${state.currentArchivePath}`,
              digest: state.currentArchiveDigest,
            },
          ],
        });
      }

      if (pathname === "/api/download") {
        const version = url.searchParams.get("v");

        return Response.redirect(`${url.origin}/cdn/swiftui-pro-v${version}.zip`, 302);
      }

      if (pathname === "/cdn/swiftui-pro-v1.zip") return new Response(zipV1);

      if (pathname === "/cdn/swiftui-pro-v2.zip") return new Response(zipV2);

      if (pathname === "/docs/.well-known/agent-skills/index.json") {
        return Response.json({
          $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
          skills: [
            {
              name: "doc-guide",
              type: "skill-md",
              description: "Docs guide",
              url: "doc-guide/SKILL.md",
              digest: sha256(docSkill),
            },
          ],
        });
      }

      if (pathname === "/docs/.well-known/agent-skills/doc-guide/SKILL.md") {
        return new Response(docSkill);
      }

      if (pathname === "/suites/ios/.well-known/agent-skills/index.json") {
        return Response.json({
          $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
          skills: [
            {
              name: "pack-one",
              type: "skill-md",
              description: "Pack skill one",
              url: "pack-one/SKILL.md",
              digest: sha256(packOne),
            },
            {
              name: "pack-two",
              type: "skill-md",
              description: "Pack skill two",
              url: "pack-two/SKILL.md",
              digest: sha256(packTwo),
            },
          ],
        });
      }

      if (pathname === "/suites/ios/.well-known/agent-skills/pack-one/SKILL.md") {
        return new Response(packOne);
      }

      if (pathname === "/suites/ios/.well-known/agent-skills/pack-two/SKILL.md") {
        return new Response(packTwo);
      }

      if (pathname === "/legacy-sub/team/.well-known/agent-skills/index.json") {
        return Response.json({ error: "not found" });
      }

      if (pathname === "/legacy-sub/team/.well-known/skills/index.json") {
        return Response.json({
          skills: [
            {
              name: "legacy-sub",
              description: "Legacy subpath skill",
              files: ["SKILL.md", "references/info.md"],
            },
          ],
        });
      }

      if (pathname === "/legacy-sub/team/.well-known/skills/legacy-sub/SKILL.md") {
        return new Response(legacySkill);
      }

      if (pathname === "/legacy-sub/team/.well-known/skills/legacy-sub/references/info.md") {
        return new Response("Legacy info");
      }

      if (pathname === "/broken/site/.well-known/agent-skills/index.json") {
        return new Response("server down", { status: 500 });
      }

      return new Response("not found", { status: 404 });
    },
  });

  servers.push(server);

  const origin = `http://127.0.0.1:${server.port}`;

  return { origin, host: new URL(origin).host, state, zipV1, zipV2 };
}

describe("well-known Agent Skills discovery sources", () => {
  test("adds, pins, updates, and reproduces skills from /.well-known/agent-skills/", async () => {
    const sb = await createTestSandbox();

    sandboxes.push(sb);

    const { origin, state, alphaV1 } = await startPublisher();

    const repoKey = `${new URL(origin).host}/.well-known/agent-skills`;

    const addAlpha = await sb.runCli(["add", `${origin}#alpha`]);

    expect(addAlpha.exitCode).toBe(0);

    expect(addAlpha.stderr).toContain("gamma");

    expect(state.requests).not.toContain("/.well-known/agent-skills/beta.tar.gz");

    const missing = await sb.runCli(["add", `${origin}#nope`]);

    expect(missing.exitCode).not.toBe(0);

    expect(missing.stderr).toContain(
      `Skill "nope" not found in "${repoKey}". Available: alpha, beta.`,
    );

    expect((await sb.runCli(["add", origin, "--all"])).exitCode).toBe(0);

    const proj = await sb.makeProject("proj", { git: true });

    expect(
      (await sb.runCli(["use", `${repoKey}#alpha`, `${repoKey}#beta`], { cwd: proj })).exitCode,
    ).toBe(0);

    expect(await readFile(join(proj, ".agents/skills/beta/references/guide.md"), "utf8")).toBe(
      "Guide",
    );

    const lockBytes = await readFile(join(proj, ".agents/skills-lock.json"), "utf8");

    expect(JSON.parse(lockBytes).entries[1].source).toMatchObject({
      type: "well-known",
      locator: origin,
      ref: "0.2.0",
      commitSha: state.digests.get("beta"),
      sourcePath: `${origin}/.well-known/agent-skills/beta.tar.gz`,
    });

    const alphaV2 = new TextEncoder().encode(makeSkillMd("alpha", "Alpha skill", "# Alpha v2\n"));

    state.artifacts.set("/.well-known/agent-skills/alpha/SKILL.md", alphaV2);

    state.digests.set("alpha", sha256(alphaV2));

    const outdated = await sb.runCli(["outdated", "--json"]);

    expect(JSON.parse(outdated.stdout)).toMatchObject({
      repos: [{ repoKey, status: "update-available" }],
    });

    expect((await sb.runCli(["update"])).exitCode).toBe(0);

    const vault = JSON.parse(await readFile(join(sb.kaskHome, "vault-lock.json"), "utf8"));

    expect(vault.repos[repoKey].skills.alpha.commitSha).toBe(sha256(alphaV2));

    const clean = await sb.makeProject("clean", { git: true });

    await mkdir(join(clean, ".agents"), { recursive: true });

    await writeFile(join(clean, ".agents/skills-lock.json"), lockBytes);

    const tampered = await sb.runCli(["install", "--frozen"], {
      cwd: clean,
      env: { KASK_HOME: join(sb.root, "empty-home-1") },
    });

    expect(tampered.exitCode).not.toBe(0);

    expect(tampered.stderr).toContain(`but the index publishes ${sha256(alphaV1)}`);

    state.artifacts.set("/.well-known/agent-skills/alpha/SKILL.md", alphaV1);

    const reproduced = await sb.runCli(["install", "--frozen"], {
      cwd: clean,
      env: { KASK_HOME: join(sb.root, "empty-home-2") },
    });

    expect(reproduced.exitCode).toBe(0);

    expect(await readFile(join(clean, ".agents/skills/alpha/SKILL.md"), "utf8")).toContain(
      "Alpha v1",
    );
  });

  test("rejects unknown discovery schemas and falls back to legacy v0.1.0 indexes", async () => {
    const sb = await createTestSandbox();

    sandboxes.push(sb);

    const { origin, state } = await startPublisher();

    state.schema = "https://schemas.agentskills.io/discovery/9.0.0/schema.json";

    const unknownSchema = await sb.runCli(["add", origin]);

    expect(unknownSchema.exitCode).not.toBe(0);

    expect(unknownSchema.stderr).toContain("unrecognized discovery $schema");

    state.serveCurrentIndex = false;

    const legacy = await sb.runCli(["add", `${origin}#legacy`]);

    expect(legacy.exitCode).toBe(0);

    expect(legacy.stderr).toContain("legacy v0.1.0 discovery format");

    const proj = await sb.makeProject("legacy-proj", { git: true });

    const repoKey = `${new URL(origin).host}/.well-known/agent-skills`;

    expect((await sb.runCli(["use", `${repoKey}#legacy`], { cwd: proj })).exitCode).toBe(0);

    const clean = await sb.makeProject("legacy-clean", { git: true });

    await mkdir(join(clean, ".agents"), { recursive: true });

    const legacyLock = await readFile(join(proj, ".agents/skills-lock.json"), "utf8");

    expect(JSON.parse(legacyLock).entries[0].source.sourcePath).toBe(
      `${origin}/.well-known/skills/index.json#legacy`,
    );

    await writeFile(join(clean, ".agents/skills-lock.json"), legacyLock);

    state.schema = "https://schemas.agentskills.io/discovery/0.2.0/schema.json";

    state.serveCurrentIndex = true;

    const reproduced = await sb.runCli(["install", "--frozen"], {
      cwd: clean,
      env: { KASK_HOME: join(sb.root, "legacy-empty-home") },
    });

    expect(reproduced.exitCode).toBe(0);

    expect(await readFile(join(clean, ".agents/skills/legacy/references/notes.md"), "utf8")).toBe(
      "Notes",
    );
  });

  test("strict trust refuses lockfile artifacts hosted on untrusted origins", async () => {
    const sb = await createTestSandbox();

    sandboxes.push(sb);

    const trusted = await startPublisher();

    const untrusted = await startPublisher();

    const trustedHost = new URL(trusted.origin).host;

    expect((await sb.runCli(["add", `${trusted.origin}#alpha`])).exitCode).toBe(0);

    const proj = await sb.makeProject("strict-proj", { git: true });

    expect(
      (await sb.runCli(["use", `${trustedHost}/.well-known/agent-skills#alpha`], { cwd: proj }))
        .exitCode,
    ).toBe(0);

    const lock = JSON.parse(await readFile(join(proj, ".agents/skills-lock.json"), "utf8"));

    async function installWith(sourcePath: string, home: string) {
      const dir = await sb.makeProject(home, { git: true });

      const kaskHome = join(sb.root, `${home}-kask`);

      lock.entries[0].source.sourcePath = sourcePath;

      await mkdir(join(dir, ".agents"), { recursive: true });

      await mkdir(kaskHome, { recursive: true });

      await writeFile(join(dir, ".agents/skills-lock.json"), JSON.stringify(lock));

      await writeFile(
        join(kaskHome, "config.json"),
        JSON.stringify({ version: 1, trust: { mode: "strict", hosts: [trustedHost] } }),
      );

      return sb.runCli(["install", "--frozen"], { cwd: dir, env: { KASK_HOME: kaskHome } });
    }

    const forged = await installWith(
      `${untrusted.origin}/.well-known/agent-skills/alpha/SKILL.md`,
      "forged",
    );

    expect(forged.exitCode).not.toBe(0);

    expect(forged.stderr).toContain("not in trust allowlist (mode: strict)");

    trusted.state.redirectTo = untrusted.origin;

    untrusted.state.requests.length = 0;

    const redirected = await installWith(
      `${trusted.origin}/r/.well-known/agent-skills/alpha/SKILL.md`,
      "redirected",
    );

    expect(redirected.exitCode).not.toBe(0);

    expect(redirected.stderr).toContain("not in trust allowlist (mode: strict)");

    expect(untrusted.state.requests).toEqual([]);

    const genuine = await installWith(
      `${trusted.origin}/.well-known/agent-skills/alpha/SKILL.md`,
      "genuine",
    );

    expect(genuine.exitCode).toBe(0);
  });

  test("discovers, pins, updates, restores, and reproduces subpath well-known indexes alongside root indexes", async () => {
    const sb = await createTestSandbox();

    sandboxes.push(sb);

    const { origin, host, state, zipV1, zipV2 } = await startSubpathPublisher();

    const subpathUrl = `${origin}/skills/swiftui-pro`;
    const subpathRepoKey = `${host}/skills/swiftui-pro/.well-known/agent-skills`;
    const rootRepoKey = `${host}/.well-known/agent-skills`;
    const docsRepoKey = `${host}/docs/.well-known/agent-skills`;

    expect((await sb.runCli(["add", subpathUrl])).exitCode).toBe(0);

    expect((await sb.runCli(["add", origin])).exitCode).toBe(0);

    expect((await sb.runCli(["add", `${origin}/docs`])).exitCode).toBe(0);

    expect(
      (await sb.runCli(["add", `${subpathUrl}/.well-known/agent-skills/index.json`])).exitCode,
    ).toBe(0);

    const vaultAfterAdd = JSON.parse(await readFile(join(sb.kaskHome, "vault-lock.json"), "utf8"));

    expect(Object.keys(vaultAfterAdd.repos[subpathRepoKey].skills)).toEqual(["swiftui-pro"]);

    expect(vaultAfterAdd.repos[subpathRepoKey]).toMatchObject({
      source: subpathUrl,
      sourceType: "well-known",
      host,
      owner: "skills/swiftui-pro/.well-known",
      repo: "agent-skills",
      ref: "0.2.0",
    });

    expect(Object.keys(vaultAfterAdd.repos[rootRepoKey].skills)).toEqual(["root-only"]);

    expect(Object.keys(vaultAfterAdd.repos[docsRepoKey].skills)).toEqual(["doc-guide"]);

    const inspected = await sb.runCli(["inspect", subpathUrl, "--json"]);

    expect(inspected.exitCode).toBe(0);

    expect(JSON.parse(inspected.stdout)).toMatchObject({
      id: `${subpathRepoKey}#swiftui-pro`,
      source: subpathUrl,
    });

    const proj = await sb.makeProject("subpath-proj", { git: true });

    expect((await sb.runCli(["use", subpathUrl], { cwd: proj })).exitCode).toBe(0);

    expect(
      await readFile(join(proj, ".agents/skills/swiftui-pro/references/views.md"), "utf8"),
    ).toBe("Views v1");

    const doctorRes = await sb.runCli(["doctor", "--json"], { cwd: proj });

    expect(doctorRes.exitCode).toBe(0);

    expect(JSON.parse(doctorRes.stdout)).toMatchObject({
      ok: true,
      summary: { errors: 0, warnings: 0 },
    });

    const lockV1 = await readFile(join(proj, ".agents/skills-lock.json"), "utf8");

    expect(JSON.parse(lockV1).entries[0]).toMatchObject({
      id: `${subpathRepoKey}#swiftui-pro`,
      source: {
        type: "well-known",
        locator: subpathUrl,
        host,
        owner: "skills/swiftui-pro/.well-known",
        repo: "agent-skills",
        ref: "0.2.0",
        commitSha: sha256(zipV1),
        sourcePath: `${origin}/api/download?v=1`,
      },
    });

    state.currentArchivePath = "/api/download?v=2";

    state.currentArchiveDigest = sha256(zipV2);

    const outdated = await sb.runCli(["outdated", subpathUrl, "--json"]);

    expect(outdated.exitCode).toBe(0);

    expect(JSON.parse(outdated.stdout)).toMatchObject({
      repos: [{ repoKey: subpathRepoKey, status: "update-available" }],
    });

    expect((await sb.runCli(["update", subpathUrl])).exitCode).toBe(0);

    const vaultAfterUpdate = JSON.parse(
      await readFile(join(sb.kaskHome, "vault-lock.json"), "utf8"),
    );

    expect(vaultAfterUpdate.repos[subpathRepoKey].skills["swiftui-pro"].commitSha).toBe(
      sha256(zipV2),
    );

    const upToDate = await sb.runCli(["outdated", subpathUrl, "--json"]);

    expect(JSON.parse(upToDate.stdout)).toMatchObject({
      repos: [{ repoKey: subpathRepoKey, status: "up-to-date" }],
    });

    expect((await sb.runCli(["upgrade", "--yes"], { cwd: proj })).exitCode).toBe(0);

    expect(
      await readFile(join(proj, ".agents/skills/swiftui-pro/references/views.md"), "utf8"),
    ).toBe("Views v2");

    const clean = await sb.makeProject("subpath-clean", { git: true });

    await mkdir(join(clean, ".agents"), { recursive: true });

    await writeFile(join(clean, ".agents/skills-lock.json"), lockV1);

    const frozen = await sb.runCli(["install", "--frozen"], {
      cwd: clean,
      env: { KASK_HOME: join(sb.root, "subpath-empty-home") },
    });

    expect(frozen.exitCode).toBe(0);

    expect(
      await readFile(join(clean, ".agents/skills/swiftui-pro/references/views.md"), "utf8"),
    ).toBe("Views v1");

    await rm(join(sb.kaskHome, "store/trees"), { recursive: true, force: true });

    expect((await sb.runCli(["vault", "restore"])).exitCode).toBe(0);

    expect((await sb.runCli(["doctor"], { cwd: proj })).exitCode).toBe(0);

    state.subpathStatus = 500;

    state.requests.length = 0;

    const readd500 = await sb.runCli(["add", subpathUrl]);

    expect(readd500.exitCode).not.toBe(0);

    expect(readd500.stderr).toContain("HTTP 500");

    expect(state.requests.some((p) => p.includes(".git"))).toBe(false);

    state.subpathStatus = 200;

    expect((await sb.runCli(["unuse", subpathUrl], { cwd: proj })).exitCode).toBe(0);

    expect((await sb.runCli(["remove", subpathUrl, "--yes"])).exitCode).toBe(0);

    const vaultAfterRemove = JSON.parse(
      await readFile(join(sb.kaskHome, "vault-lock.json"), "utf8"),
    );

    expect(vaultAfterRemove.repos[subpathRepoKey]).toBeUndefined();
  });

  test("activates multi-skill subpath well-known sources as router packs and reproduces frozen installs", async () => {
    const sb = await createTestSandbox();

    sandboxes.push(sb);

    const { origin, host } = await startSubpathPublisher();

    const suiteUrl = `${origin}/suites/ios`;
    const suiteRepoKey = `${host}/suites/ios/.well-known/agent-skills`;

    expect((await sb.runCli(["add", suiteUrl])).exitCode).toBe(0);

    const proj = await sb.makeProject("subpath-pack-proj", { git: true });

    expect((await sb.runCli(["use", suiteUrl, "--pack"], { cwd: proj })).exitCode).toBe(0);

    const lock = JSON.parse(await readFile(join(proj, ".agents/skills-lock.json"), "utf8"));

    expect(lock.entries[0]).toMatchObject({
      id: suiteRepoKey,
      publicName: "127-0-0-suites-ios",
      kind: "pack",
      source: {
        type: "well-known",
        locator: suiteUrl,
        owner: "suites/ios/.well-known",
      },
    });

    expect(
      await readFile(
        join(proj, ".agents/skills/127-0-0-suites-ios/kask-skills/pack-one/SKILL.md"),
        "utf8",
      ),
    ).toContain("Pack One");

    const clean = await sb.makeProject("subpath-pack-clean", { git: true });

    await mkdir(join(clean, ".agents"), { recursive: true });

    await writeFile(join(clean, ".agents/skills-lock.json"), JSON.stringify(lock));

    const frozen = await sb.runCli(["install", "--frozen"], {
      cwd: clean,
      env: { KASK_HOME: join(sb.root, "subpath-pack-empty-home") },
    });

    expect(frozen.exitCode).toBe(0);

    expect(
      await readFile(
        join(clean, ".agents/skills/127-0-0-suites-ios/kask-skills/pack-two/SKILL.md"),
        "utf8",
      ),
    ).toContain("Pack Two");

    expect((await sb.runCli(["unuse", suiteUrl], { cwd: proj })).exitCode).toBe(0);
  });

  test("supports legacy v0.1.0 subpath indexes including JSON 200 error fallback", async () => {
    const sb = await createTestSandbox();

    sandboxes.push(sb);

    const { origin } = await startSubpathPublisher();

    const legacyUrl = `${origin}/legacy-sub/team`;

    expect((await sb.runCli(["add", legacyUrl])).exitCode).toBe(0);

    const legacyProj = await sb.makeProject("subpath-legacy-proj", { git: true });

    expect((await sb.runCli(["use", legacyUrl], { cwd: legacyProj })).exitCode).toBe(0);

    const legacyClean = await sb.makeProject("subpath-legacy-clean", { git: true });

    await mkdir(join(legacyClean, ".agents"), { recursive: true });

    await writeFile(
      join(legacyClean, ".agents/skills-lock.json"),
      await readFile(join(legacyProj, ".agents/skills-lock.json"), "utf8"),
    );

    const legacyFrozen = await sb.runCli(["install", "--frozen"], {
      cwd: legacyClean,
      env: { KASK_HOME: join(sb.root, "subpath-legacy-empty-home") },
    });

    expect(legacyFrozen.exitCode).toBe(0);

    expect(
      await readFile(join(legacyClean, ".agents/skills/legacy-sub/references/info.md"), "utf8"),
    ).toBe("Legacy info");
  });

  test("enforces strict trust boundaries for subpath well-known sources and ambiguous probes", async () => {
    const sb = await createTestSandbox();

    sandboxes.push(sb);

    const { origin, host, state } = await startSubpathPublisher();

    const subpathUrl = `${origin}/skills/swiftui-pro`;
    const subpathRepoKey = `${host}/skills/swiftui-pro/.well-known/agent-skills`;
    const docsRepoKey = `${host}/docs/.well-known/agent-skills`;
    const strictHome = join(sb.root, "subpath-strict-home");

    await mkdir(strictHome, { recursive: true });

    await writeFile(
      join(strictHome, "config.json"),
      JSON.stringify({ version: 1, trust: { mode: "strict", hosts: [], orgs: [], repos: [] } }),
    );

    state.requests.length = 0;

    const denied = await sb.runCli(["add", subpathUrl], { env: { KASK_HOME: strictHome } });

    expect(denied.exitCode).not.toBe(0);

    expect(denied.stderr).toContain("not in trust allowlist (mode: strict)");

    expect(denied.stderr).toContain(subpathRepoKey);

    expect(state.requests).toEqual([]);

    await writeFile(
      join(strictHome, "config.json"),
      JSON.stringify({
        version: 1,
        trust: { mode: "strict", hosts: [], orgs: [], repos: [docsRepoKey] },
      }),
    );

    expect(
      (await sb.runCli(["add", `${origin}/docs`], { env: { KASK_HOME: strictHome } })).exitCode,
    ).toBe(0);

    const deniedUnlisted = await sb.runCli(["add", subpathUrl], {
      env: { KASK_HOME: strictHome },
    });

    expect(deniedUnlisted.exitCode).not.toBe(0);

    expect(deniedUnlisted.stderr).toContain("not in trust allowlist (mode: strict)");

    const docsProj = await sb.makeProject("strict-docs-proj", { git: true });

    expect(
      (
        await sb.runCli(["use", `${origin}/docs`], {
          cwd: docsProj,
          env: { KASK_HOME: strictHome },
        })
      ).exitCode,
    ).toBe(0);

    const docsLock = JSON.parse(await readFile(join(docsProj, ".agents/skills-lock.json"), "utf8"));

    docsLock.entries[0].source.sourcePath = `${origin}/root/SKILL.md`;

    const crossPathClean = await sb.makeProject("strict-cross-path", { git: true });

    await mkdir(join(crossPathClean, ".agents"), { recursive: true });

    await writeFile(join(crossPathClean, ".agents/skills-lock.json"), JSON.stringify(docsLock));

    const crossPathHome = join(sb.root, "strict-cross-path-home");

    await mkdir(crossPathHome, { recursive: true });

    await writeFile(
      join(crossPathHome, "config.json"),
      JSON.stringify({
        version: 1,
        trust: { mode: "strict", hosts: [], orgs: [], repos: [docsRepoKey] },
      }),
    );

    const crossPathDenied = await sb.runCli(["install", "--frozen"], {
      cwd: crossPathClean,
      env: { KASK_HOME: crossPathHome },
    });

    expect(crossPathDenied.exitCode).not.toBe(0);

    expect(crossPathDenied.stderr).toContain("not in trust allowlist (mode: strict)");

    const missingSubpathKey = `${host}/missing/site/.well-known/agent-skills`;

    await writeFile(
      join(strictHome, "config.json"),
      JSON.stringify({
        version: 1,
        trust: { mode: "strict", hosts: [], orgs: [], repos: [missingSubpathKey] },
      }),
    );

    state.requests.length = 0;

    const wkOnlyMissing = await sb.runCli(["add", `${origin}/missing/site`], {
      env: { KASK_HOME: strictHome },
    });

    expect(wkOnlyMissing.exitCode).not.toBe(0);

    expect(wkOnlyMissing.stderr).toContain("No Agent Skills discovery index found");

    expect(state.requests.some((p) => p.includes(".git"))).toBe(false);

    await writeFile(
      join(strictHome, "config.json"),
      JSON.stringify({
        version: 1,
        trust: { mode: "strict", hosts: [], orgs: [], repos: ["127.0.0.1/missing/gitrepo"] },
      }),
    );

    state.requests.length = 0;

    const gitOnlyFailed = await sb.runCli(["add", `${origin}/missing/gitrepo`], {
      env: { KASK_HOME: strictHome },
    });

    expect(gitOnlyFailed.exitCode).not.toBe(0);

    expect(state.requests.some((p) => p.includes(".well-known"))).toBe(false);

    expect(gitOnlyFailed.stderr).not.toContain("well-known check failed");

    const untrusted = await startPublisher();

    await writeFile(
      join(strictHome, "config.json"),
      JSON.stringify({
        version: 1,
        trust: { mode: "strict", hosts: [host], orgs: [], repos: [] },
      }),
    );

    state.redirectIndexTo = `${untrusted.origin}/.well-known/agent-skills/index.json`;

    state.requests.length = 0;

    untrusted.state.requests.length = 0;

    const redirectedIndex = await sb.runCli(["add", subpathUrl], {
      env: { KASK_HOME: strictHome },
    });

    expect(redirectedIndex.exitCode).not.toBe(0);

    expect(redirectedIndex.stderr).toContain("not in trust allowlist (mode: strict)");

    expect(state.requests.some((p) => p.includes(".git"))).toBe(false);

    expect(untrusted.state.requests).toEqual([]);

    const strictVault = JSON.parse(await readFile(join(strictHome, "vault-lock.json"), "utf8"));

    expect(strictVault.repos[subpathRepoKey]).toBeUndefined();

    state.redirectIndexTo = "";

    state.subpathSchema = "https://schemas.agentskills.io/discovery/9.0.0/schema.json";

    state.requests.length = 0;

    const unknownSchema = await sb.runCli(["add", subpathUrl], {
      env: { KASK_HOME: strictHome },
    });

    expect(unknownSchema.exitCode).not.toBe(0);

    expect(unknownSchema.stderr).toContain("unrecognized discovery $schema");

    expect(state.requests.some((p) => p.includes(".git"))).toBe(false);

    const brokenBoth = await sb.runCli(["add", `${origin}/broken/site`]);

    expect(brokenBoth.exitCode).not.toBe(0);

    expect(brokenBoth.stderr).toContain("well-known check failed");

    expect(brokenBoth.stderr).toContain("HTTP 500");
  });

  test("falls back to git clone for non-git-host HTTP URLs without a well-known index", async () => {
    const sb = await createTestSandbox();

    sandboxes.push(sb);

    const repo = await createBareGitSkillRepo(sb.root, "http-git-repo", [
      {
        path: "skills/demo/SKILL.md",
        content: makeSkillMd("demo", "HTTP git demo skill", "# Demo\n"),
      },
    ]);

    const requested: string[] = [];

    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const { pathname } = new URL(req.url);

        requested.push(pathname);

        const prefix = "/team/skills.git/";

        if (pathname.startsWith(prefix)) {
          const rel = pathname.slice(prefix.length);

          try {
            const bytes = await readFile(join(repo.bareDir, rel));

            return new Response(bytes);
          } catch {
            return new Response("not found", { status: 404 });
          }
        }

        return new Response("not found", { status: 404 });
      },
    });

    servers.push(server);

    const origin = `http://127.0.0.1:${server.port}`;

    const addGit = await sb.runCli(["add", `${origin}/team/skills`]);

    expect(addGit.exitCode).toBe(0);

    expect(requested).toContain("/team/skills/.well-known/agent-skills/index.json");

    expect(requested).toContain("/team/skills.git/info/refs");

    const vault = JSON.parse(await readFile(join(sb.kaskHome, "vault-lock.json"), "utf8"));

    expect(vault.repos["127.0.0.1/team/skills"]).toMatchObject({
      source: `${origin}/team/skills.git`,
      sourceType: "git",
      owner: "team",
      repo: "skills",
    });

    expect(Object.keys(vault.repos["127.0.0.1/team/skills"].skills)).toEqual(["demo"]);

    const dualSkill = new TextEncoder().encode(
      makeSkillMd("dual-wk", "Well-known skill alongside git", "# Dual\n"),
    );

    const dualServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const { pathname } = new URL(req.url);

        if (pathname === "/team/skills/.well-known/agent-skills/index.json") {
          return Response.json({
            $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
            skills: [
              {
                name: "dual-wk",
                type: "skill-md",
                description: "Well-known skill alongside git",
                url: "dual-wk/SKILL.md",
                digest: sha256(dualSkill),
              },
            ],
          });
        }

        if (pathname === "/team/skills/.well-known/agent-skills/dual-wk/SKILL.md") {
          return new Response(dualSkill);
        }

        const prefix = "/team/skills.git/";

        if (pathname.startsWith(prefix)) {
          try {
            return new Response(await readFile(join(repo.bareDir, pathname.slice(prefix.length))));
          } catch {
            return new Response("not found", { status: 404 });
          }
        }

        return new Response("not found", { status: 404 });
      },
    });

    servers.push(dualServer);

    const dualOrigin = `http://127.0.0.1:${dualServer.port}`;

    const dualSb = await createTestSandbox();

    sandboxes.push(dualSb);

    expect((await dualSb.runCli(["add", `${dualOrigin}/team/skills.git`])).exitCode).toBe(0);

    expect((await dualSb.runCli(["add", `${dualOrigin}/team/skills`])).exitCode).toBe(0);

    const ambiguousRemove = await dualSb.runCli(["remove", `${dualOrigin}/team/skills`, "--yes"]);

    expect(ambiguousRemove.exitCode).not.toBe(0);

    expect(ambiguousRemove.stderr).toContain("Ambiguous reference");

    const dualVault = JSON.parse(await readFile(join(dualSb.kaskHome, "vault-lock.json"), "utf8"));

    expect(dualVault.repos["127.0.0.1/team/skills"]).toBeDefined();

    expect(
      dualVault.repos[`127.0.0.1:${dualServer.port}/team/skills/.well-known/agent-skills`],
    ).toBeDefined();
  });

  test("retries with identity on digest mismatch, probes v0.2/v0.1 in parallel, aborts stalled v0.1, and blocks untrusted redirects", async () => {
    const sb = await createTestSandbox();

    sandboxes.push(sb);

    const enc = (n: string, b: string) => new TextEncoder().encode(makeSkillMd(n, n, b));

    const [okBytes, recBytes, badBytes, wrong] = [
      enc("clean", "# C\n"),
      enc("rec", "# R\n"),
      enc("bad", "# B\n"),
      enc("rec", "# M\n"),
    ];

    const calls = new Map<string, Array<string | null>>();
    const untrustedHits: string[] = [];

    const untrustedSrv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req) {
        untrustedHits.push(new URL(req.url).pathname);

        return new Response("evil");
      },
    });

    const sk = (name: string, bytes: Uint8Array) => ({
      name,
      type: "skill-md",
      description: name,
      url: `${name}/SKILL.md`,
      digest: sha256(bytes),
    });

    let v2Mode: "ok" | "404" | "500" = "ok";
    let v1Mode: "hang" | "ok" | "redirect" = "hang";
    let legacyAborted = false;
    const legacyArrived = Promise.withResolvers<void>();
    const legacyAbortedGate = Promise.withResolvers<void>();
    const hangGate = Promise.withResolvers<void>();

    const srv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        const { pathname } = new URL(req.url);
        const ae = req.headers.get("accept-encoding");

        if (pathname === "/.well-known/agent-skills/index.json") {
          if (v2Mode !== "ok") return new Response("err", { status: v2Mode === "404" ? 404 : 500 });

          if (v1Mode === "hang") await legacyArrived.promise;

          return Response.json({
            $schema: "https://schemas.agentskills.io/discovery/0.2.0/schema.json",
            skills: [sk("clean", okBytes), sk("rec", recBytes), sk("bad", badBytes)],
          });
        }

        if (pathname === "/.well-known/skills/index.json") {
          if (v1Mode === "hang") {
            req.signal.addEventListener("abort", () => {
              legacyAborted = true;

              legacyAbortedGate.resolve();
            });

            legacyArrived.resolve();

            await hangGate.promise;
          }

          if (v1Mode === "redirect") {
            const target = `http://127.0.0.1:${untrustedSrv.port}/.well-known/skills/index.json`;

            return Response.redirect(target, 302);
          }

          return Response.json({ skills: [{ name: "l", description: "L", files: ["SKILL.md"] }] });
        }

        calls.set(pathname, [...(calls.get(pathname) ?? []), ae]);

        const body = pathname.endsWith("/clean/SKILL.md")
          ? okBytes
          : pathname.endsWith("/rec/SKILL.md")
            ? ae === "identity"
              ? recBytes
              : wrong
            : pathname.endsWith("/bad/SKILL.md")
              ? wrong
              : null;

        return body ? new Response(body) : new Response("nf", { status: 404 });
      },
    });

    servers.push(untrustedSrv, srv);

    const origin = `http://127.0.0.1:${srv.port}`;
    const host = new URL(origin).host;
    const repoKey = `${host}/.well-known/agent-skills`;

    const run = (argv: string[], env?: Record<string, string>) =>
      sb.runCli(argv, env ? { env } : {});

    try {
      expect((await run(["add", `${origin}#clean`])).exitCode).toBe(0);

      await legacyAbortedGate.promise;

      expect(legacyAborted).toBe(true);
    } finally {
      hangGate.resolve();
    }

    v1Mode = "ok";

    expect((await run(["add", origin, "--all", "--exclude", "bad,rec"])).exitCode).toBe(0);

    expect(calls.get("/.well-known/agent-skills/bad/SKILL.md")).toBeUndefined();

    expect((await run(["add", `${origin}#rec`])).exitCode).toBe(0);

    expect(calls.get("/.well-known/agent-skills/rec/SKILL.md")?.[1]).toBe("identity");

    const badRes = await run(["add", `${origin}#bad`]);

    expect(badRes.exitCode).not.toBe(0);
    expect(badRes.stderr).toContain(`but the index publishes ${sha256(badBytes)}`);
    expect(calls.get("/.well-known/agent-skills/bad/SKILL.md")).toHaveLength(2);

    v2Mode = "500";

    expect((await run(["add", origin], { KASK_HOME: join(sb.root, "h500") })).stderr).toContain(
      "HTTP 500",
    );

    const setStrict = (hosts: string[]) =>
      writeFile(
        join(sb.kaskHome, "config.json"),
        JSON.stringify({ version: 1, trust: { mode: "strict", hosts, orgs: [], repos: [] } }),
      );

    v2Mode = "ok";

    await setStrict([]);

    expect(
      JSON.parse((await run(["vault", "auto", "--apply", "--json"])).stdout).errors,
    ).toHaveLength(1);

    const allowed = await run(["vault", "auto", "--apply", "--allow-untrusted", "--json"]);

    expect(JSON.parse(allowed.stdout).errors).toEqual([]);

    await setStrict([host]);

    v2Mode = "404";

    v1Mode = "redirect";

    expect(JSON.parse((await run(["outdated", "--json"])).stdout)).toMatchObject({
      repos: [
        { repoKey, status: "error", error: expect.stringContaining("not in trust allowlist") },
      ],
    });

    expect(untrustedHits).toEqual([]);
  });
});
