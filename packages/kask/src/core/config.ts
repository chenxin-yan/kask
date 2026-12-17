import { createStore, fileLock } from "@crustjs/store";
import { KaskConfigSchema, PartialKaskConfigSchema, validateWithSchema } from "../schemas";
import { getConfigPath, getKaskHome } from "./paths";
import type { KaskConfig, RuntimeEnv } from "../types";

export function defaultConfig(env: RuntimeEnv = process.env) {
  const config: KaskConfig = {
    version: 1,
    vaultDir: env.KASK_HOME ? getKaskHome(env) : "~/.kask",
    agents: {
      mode: "auto",
      pinned: [],
      disabled: [],
    },
    trust: {
      mode: "warn",
      hosts: ["github.com"],
      orgs: [],
      repos: [],
    },
    presets: {},
    defaults: {
      wholeRepoMode: "router",
      routerStrategy: "generate",
      copy: false,
      gitExclude: true,
    },
  };

  return config;
}

function mergeConfigWithDefaults(raw: unknown, env: RuntimeEnv) {
  const configPath = getConfigPath(env);
  const parsed = validateWithSchema(PartialKaskConfigSchema, raw, "config.json", configPath);
  const def = defaultConfig(env);

  const vaultDir =
    parsed.vaultDir && parsed.vaultDir.trim() !== "" ? parsed.vaultDir : def.vaultDir;

  const merged: KaskConfig = {
    version: 1,
    vaultDir,
    agents: {
      mode: parsed.agents?.mode ?? def.agents.mode,
      pinned: parsed.agents?.pinned ?? def.agents.pinned,
      disabled: parsed.agents?.disabled ?? def.agents.disabled,
    },
    trust: {
      mode: parsed.trust?.mode ?? def.trust.mode,
      hosts: parsed.trust?.hosts ?? def.trust.hosts,
      orgs: parsed.trust?.orgs ?? def.trust.orgs,
      repos: parsed.trust?.repos ?? def.trust.repos,
    },
    presets: parsed.presets ?? def.presets,
    defaults: {
      wholeRepoMode: parsed.defaults?.wholeRepoMode ?? def.defaults.wholeRepoMode,
      routerStrategy: parsed.defaults?.routerStrategy ?? def.defaults.routerStrategy,
      copy: parsed.defaults?.copy ?? def.defaults.copy,
      gitExclude: parsed.defaults?.gitExclude ?? def.defaults.gitExclude,
    },
  };

  return validateWithSchema(KaskConfigSchema, merged, "config.json", configPath);
}

function getConfigStore(env: RuntimeEnv = process.env) {
  const def = defaultConfig(env);

  return createStore({
    dirPath: getKaskHome(env),
    name: "config",
    lock: fileLock(),
    fields: {
      version: { type: "number", default: 1 },
      vaultDir: { type: "string", default: def.vaultDir },
      agents: { raw: true },
      trust: { raw: true },
      presets: { raw: true },
      defaults: { raw: true },
    },
  });
}

export async function readConfig(env: RuntimeEnv = process.env) {
  const store = getConfigStore(env);

  const raw = await store.read();

  return mergeConfigWithDefaults(raw, env);
}

export async function updateConfig(
  updater: (current: KaskConfig) => KaskConfig,
  env: RuntimeEnv = process.env,
) {
  const store = getConfigStore(env);
  const configPath = getConfigPath(env);
  let result!: KaskConfig;

  await store.update((raw) => {
    const current = mergeConfigWithDefaults(raw, env);

    result = validateWithSchema(KaskConfigSchema, updater(current), "config.json", configPath);

    return {
      version: result.version,
      vaultDir: result.vaultDir,
      agents: result.agents,
      trust: result.trust,
      presets: result.presets,
      defaults: result.defaults,
    };
  });

  return result;
}
