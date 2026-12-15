import { afterEach, describe, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readConfig } from "../core/config";
import { getAgentCapability, needsAdapterLink, resolveAgentGlobalSkillsDir } from "./capabilities";
import { buildAgentNotes, inspectAgents, resolveActiveAdapters } from "./detect";

const tempRoots: string[] = [];

afterEach(async () => {
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop();

    if (dir) await rm(dir, { recursive: true, force: true });
  }
});

describe("expanded harness catalog detection and adapters", () => {
  test("detects newly supported universal harnesses via config dirs and env overrides without false cross-detection", async () => {
    const root = await mkdtemp(join(tmpdir(), "kask-agents-test-"));

    tempRoots.push(root);

    const home = join(root, "home");
    const customPiDir = join(root, "custom-pi");
    const customGrokDir = join(root, "custom-grok");
    const customKimiDir = join(root, "custom-kimi");
    const customKiloDir = join(root, "custom-kilo");
    const customHermesDir = join(root, "custom-hermes");
    const xdgConfig = join(home, ".config");

    for (const dir of [
      customPiDir,
      customGrokDir,
      customKimiDir,
      customKiloDir,
      customHermesDir,
      join(home, ".factory"),
      join(xdgConfig, "devin"),
    ]) {
      await mkdir(dir, { recursive: true });
    }

    await writeFile(join(customPiDir, "settings.json"), "{}\n");

    await writeFile(join(customPiDir, "mcp.json"), "{}\n");

    await writeFile(join(home, ".factory", "settings.json"), "{}\n");

    await writeFile(join(xdgConfig, "devin", "config.json"), "{}\n");

    await writeFile(join(customGrokDir, "config.toml"), "\n");

    await writeFile(join(customKimiDir, "config.toml"), "\n");

    await writeFile(join(customKiloDir, "kilo.jsonc"), "{}\n");

    await writeFile(join(customHermesDir, "config.yaml"), "{}\n");

    const env = {
      HOME: home,
      KASK_HOME: join(root, "kask-home"),
      PATH: "",
      XDG_CONFIG_HOME: xdgConfig,
      PI_CODING_AGENT_DIR: customPiDir,
      GROK_HOME: customGrokDir,
      KIMI_CODE_HOME: customKimiDir,
      KILO_CONFIG_DIR: customKiloDir,
      HERMES_HOME: customHermesDir,
    };

    const config = await readConfig(env);

    const inspected = await inspectAgents(config, env);

    const detectedIds = inspected.filter((item) => item.detected).map((item) => item.capability.id);

    expect(detectedIds).toEqual([
      "pi",
      "factory-droid",
      "devin",
      "grok-build",
      "kimi",
      "kilo",
      "hermes",
    ]);

    const projectAdapters = await resolveActiveAdapters(config, false, env);

    const globalAdapters = await resolveActiveAdapters(config, true, env);

    expect(projectAdapters.map((a) => a.id)).toEqual([]);
    expect(globalAdapters.map((a) => a.id)).toEqual(["hermes"]);

    const hermesCap = getAgentCapability("hermes")!;

    expect(needsAdapterLink(hermesCap, false)).toBe(false);
    expect(needsAdapterLink(hermesCap, true)).toBe(true);
    expect(resolveAgentGlobalSkillsDir(hermesCap, env)).toBe(join(customHermesDir, "skills"));

    const notes = buildAgentNotes("pdf", "manual", inspected, { config, globalScope: false });

    expect(notes.manualHonoredBy).toEqual(["pi", "factory-droid", "grok-build", "kimi"]);
    expect(notes.manualIgnoredBy).toEqual(["devin", "kilo", "hermes"]);

    const triggerByAgent = new Map(notes.triggers.map((t) => [t.agent, t.trigger]));

    expect(triggerByAgent.get("pi")).toBe("/skill:pdf");
    expect(triggerByAgent.get("kimi")).toBe("/skill:pdf");
    expect(triggerByAgent.get("factory-droid")).toBe("/pdf");
    expect(triggerByAgent.get("hermes")).toBe("/pdf");
  });

  test("detects oh-my-pi with /skill: trigger and manual support, plus PATH binary detection", async () => {
    const root = await mkdtemp(join(tmpdir(), "kask-omp-test-"));

    tempRoots.push(root);

    const home = join(root, "home");
    const binDir = join(root, "bin");

    await mkdir(join(home, ".omp", "agent"), { recursive: true });

    await mkdir(join(home, ".config", "devin"), { recursive: true });

    await mkdir(binDir, { recursive: true });

    for (const binName of ["omp", "devin"]) {
      const binPath = join(binDir, binName);

      await writeFile(binPath, "#!/bin/sh\nexit 0\n");

      await chmod(binPath, 0o755);
    }

    const env = { HOME: home, KASK_HOME: join(root, "kask-home"), PATH: binDir };

    const config = await readConfig(env);

    const inspected = await inspectAgents(config, env);

    const detectedIds = inspected.filter((item) => item.detected).map((item) => item.capability.id);

    expect(detectedIds).toEqual(["oh-my-pi", "devin"]);

    const notes = buildAgentNotes("pdf", "manual", inspected, { config, globalScope: false });

    expect(notes.manualHonoredBy).toEqual(["oh-my-pi"]);

    expect(notes.triggers).toContainEqual({
      agent: "oh-my-pi",
      trigger: "/skill:pdf",
      picker: "/skill:",
    });
  });

  test("respects agents.mode === pinned for global-only adapters like hermes and antigravity", async () => {
    const root = await mkdtemp(join(tmpdir(), "kask-pinned-global-"));

    tempRoots.push(root);

    const home = join(root, "home");

    await mkdir(join(home, ".hermes"), { recursive: true });

    await writeFile(join(home, ".hermes", "config.yaml"), "model: default\n");

    await mkdir(join(home, ".antigravity"), { recursive: true });

    const binDir = join(root, "bin");

    await mkdir(binDir, { recursive: true });

    await writeFile(join(binDir, "agy"), "#!/bin/sh\nexit 0\n");

    await chmod(join(binDir, "agy"), 0o755);

    const env = { HOME: home, KASK_HOME: join(root, "kask-home"), PATH: binDir };

    const baseConfig = await readConfig(env);

    const pinnedEmpty = {
      ...baseConfig,
      agents: { mode: "pinned" as const, pinned: [], disabled: [] },
    };

    expect((await resolveActiveAdapters(pinnedEmpty, true, env)).map((a) => a.id)).toEqual([]);

    const pinnedHermes = {
      ...baseConfig,
      agents: { mode: "pinned" as const, pinned: ["hermes"], disabled: [] },
    };

    expect((await resolveActiveAdapters(pinnedHermes, true, env)).map((a) => a.id)).toEqual([
      "hermes",
    ]);
  });

  test("detects antigravity and hermes across layouts, ignores empty/Gemini-only dirs, and links globally only", async () => {
    const mkEnv = async () => {
      const root = await mkdtemp(join(tmpdir(), "kask-ag-"));

      tempRoots.push(root);

      const home = join(root, "home");

      return { root, home, env: { HOME: home, KASK_HOME: join(root, "kask-home"), PATH: "" } };
    };

    const detected = async (env: Record<string, string>) => {
      const cfg = await readConfig(env);

      const list = await inspectAgents(cfg, env);

      return { cfg, ids: list.filter((i) => i.detected).map((i) => i.capability.id) };
    };

    const cases = [
      [".gemini/config/skills", true, "antigravity"],
      [".gemini/config/config.json", false, "antigravity"],
      [".gemini/antigravity-cli/settings.json", false, "antigravity"],
      [".gemini/antigravity/mcp_config.json", false, "antigravity"],
      [".hermes/skills", true, "hermes"],
    ] as const;

    for (const [rel, isDir, expected] of cases) {
      const { home, env } = await mkEnv();

      const target = join(home, rel);

      await mkdir(isDir ? target : join(target, ".."), { recursive: true });

      if (!isDir) await writeFile(target, "{}\n");

      const { cfg, ids } = await detected(env);

      const [projA, globA] = await Promise.all([
        resolveActiveAdapters(cfg, false, env),
        resolveActiveAdapters(cfg, true, env),
      ]);

      expect(ids).toEqual([expected]);
      expect(projA.map((a) => a.id)).toEqual([]);
      expect(globA.map((a) => a.id)).toEqual([expected]);
    }

    const [ide, gem] = await Promise.all([mkEnv(), mkEnv()]);

    const bin = join(ide.root, "bin");

    await Promise.all([
      mkdir(join(ide.home, ".gemini", "antigravity-ide"), { recursive: true }),
      mkdir(bin, { recursive: true }),
      mkdir(join(gem.home, ".gemini", "skills"), { recursive: true }),
    ]);

    await Promise.all([
      writeFile(join(bin, "antigravity"), "#!/bin/sh\nexit 0\n"),
      writeFile(join(gem.home, ".gemini", "settings.json"), "{}\n"),
    ]);

    await chmod(join(bin, "antigravity"), 0o755);

    expect((await detected(ide.env)).ids).toEqual([]);

    expect((await detected({ ...ide.env, PATH: bin })).ids).toEqual(["antigravity"]);

    expect((await detected(gem.env)).ids).toEqual(["gemini-cli"]);
  });
});
