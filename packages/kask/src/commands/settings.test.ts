import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Crust } from "crustjs";
import { json } from "crustjs/extensions";
import { captureExecute } from "crustjs/testing";
import { readConfig } from "../core/config";
import { PartialKaskConfigSchema } from "../schemas";
import { configCommand } from "./settings";

const tempDirs: string[] = [];

async function makeCfgEnv(name = "kask-home") {
  const root = await mkdtemp(join(tmpdir(), "kask-cfg-"));

  const env = {
    HOME: join(root, "h"),
    KASK_HOME: join(root, name),
    PATH: "/usr/bin",
    NO_COLOR: "1",
  };

  tempDirs.push(root);

  await mkdir(env.KASK_HOME, { recursive: true });

  const run = (argv: string[], raw = false) =>
    captureExecute(new Crust("kask").extend(json()).add(configCommand), ["config", ...argv], {
      cwd: root,
      env,
      raw,
    });

  return { kaskHome: env.KASK_HOME, env, run };
}

afterEach(async () => {
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

describe("kask config command", () => {
  test("lists, updates, resets, validates, and prints path/schema cleanly", async () => {
    const { kaskHome, env, run } = await makeCfgEnv();

    const bare = await run([]);

    expect(bare.exitCode).toBe(0);

    expect((await run(["ls"])).stdout).toBe(bare.stdout);

    const list = await run(["--json"]);

    expect(list.stderr).toBe("");
    expect(JSON.parse(list.stdout).entries).toHaveLength(12);

    const sets = [
      ["defaults.copy", "true"],
      ["trust.mode", "strict"],
      ["trust.hosts", "github.com,gitlab.com", "github.com"],
      ["trust.orgs", "github.com/vercel-labs"],
      ["agents.mode", "pinned"],
      ["agents.pinned", "cline,claude-code"],
      ["agents.disabled", "claude-code"],
    ];

    for (const args of sets) expect((await run(["set", ...args])).exitCode).toBe(0);

    expect(await readConfig(env)).toMatchObject({
      agents: { mode: "pinned", pinned: ["cline"], disabled: ["claude-code"] },
      defaults: { copy: true },
      trust: {
        mode: "strict",
        hosts: ["github.com", "gitlab.com"],
        orgs: ["github.com/vercel-labs"],
      },
    });

    const cleared = await run(["set", "trust.hosts", "--empty", "--json"]);

    expect(cleared.stdout).toContain("[]");

    expect((await run(["unset", "defaults.copy"])).exitCode).toBe(0);

    expect((await readConfig(env)).defaults.copy).toBe(false);

    expect((await run(["path"])).stdout.trim()).toBe(join(kaskHome, "config.json"));

    const schema = JSON.parse((await run(["schema"])).stdout);

    const schemaJson = await run(["schema", "--json"]);

    expect(schemaJson.exitCode).toBe(0);
    expect(schemaJson.stderr).toBe("");
    expect(JSON.parse(schemaJson.stdout)).toEqual(schema);
    expect(schema.required).toBeUndefined();
    expect(schema.properties.trust.properties.mode.enum).toEqual(["open", "warn", "strict"]);
    expect(PartialKaskConfigSchema.safeParse({ trust: { mode: "strict" } }).success).toBe(true);
    expect(PartialKaskConfigSchema.safeParse({ trust: { mode: "bogus" } }).success).toBe(false);

    const bad: Array<[string[], string]> = [
      [["get", "nope"], "Unknown config key"],
      [["set", "trust.mode", "yolo"], "open, warn, strict"],
      [["set", "defaults.copy", "yes"], '"true" or "false"'],
      [["set", "agents.pinned", "nonexistent"], "Unknown agent ID"],
      [["set", "defaults.copy", "--empty"], "list keys"],
      [["set", "trust.hosts", ""], "--empty"],
      [["set", "trust.orgs", "vercel-labs"], "github.com/vercel-labs"],
      [["set", "vaultDir", "/tmp/x"], "KASK_HOME"],
    ];

    for (const [argv, err] of bad) {
      const r = await run(argv);

      expect(r.exitCode).not.toBe(0);
      expect(r.stderr).toContain(err);
    }

    const stale = JSON.stringify({ version: 1, vaultDir: "/stale" });

    await writeFile(join(kaskHome, "config.json"), stale);

    expect(JSON.parse((await run(["list", "--json"])).stdout).config.vaultDir).toBe(kaskHome);

    const esc = await makeCfgEnv("bad\x1b[31mred\x1b[0m");

    expect((await esc.run(["path"], true)).stdout).toContain("\\x1b[31mred\\x1b[0m");

    const escJson = JSON.parse((await esc.run(["path", "--json"], true)).stdout);

    expect(escJson).toEqual({ path: join(esc.kaskHome, "config.json") });
  });
});
