import { stat } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import which from "which";
import { resolveCanonicalPath } from "../core/fs";
import { getHomeDir, getProjectSkillsDir } from "../core/paths";
import { AGENT_CAPABILITIES, needsAdapterLink, resolveAgentGlobalSkillsDir } from "./capabilities";
import type { AgentCapability, DetectedAgent, KaskConfig, RuntimeEnv } from "../types";

async function isDirectory(p: string) {
  try {
    const st = await stat(p);

    return st.isDirectory();
  } catch {
    return false;
  }
}

async function isFile(p: string) {
  try {
    const st = await stat(p);

    return st.isFile();
  } catch {
    return false;
  }
}

async function findExecutableOnPath(binary: string, env: RuntimeEnv) {
  if (!env.PATH) return null;

  return which(binary, {
    path: env.PATH,
    pathExt: env.PATHEXT,
    nothrow: true,
  });
}

function readEnvDir(env: RuntimeEnv, name: string | undefined) {
  const value = name ? env[name]?.trim() : undefined;

  return value ? value : null;
}

function homeRelativeCandidates(rel: string, env: RuntimeEnv) {
  const xdg = readEnvDir(env, "XDG_CONFIG_HOME");
  const home = join(getHomeDir(env), rel);

  return xdg && rel.startsWith(".config/")
    ? [join(xdg, rel.slice(".config/".length)), home]
    : [home];
}

function detectionCandidates(cap: AgentCapability, env: RuntimeEnv) {
  const configDir = readEnvDir(env, cap.configDirEnvVar);

  const dirs = [
    ...(configDir ? [configDir] : []),
    ...cap.detectDirs.flatMap((rel) => homeRelativeCandidates(rel, env)),
  ];

  const settingsFiles = (cap.detectSettingsFiles ?? []).flatMap((rel) => [
    ...(configDir ? [join(configDir, basename(rel))] : []),
    ...homeRelativeCandidates(rel, env),
  ]);

  return { dirs: [...new Set(dirs)], settingsFiles: [...new Set(settingsFiles)] };
}

async function detectAgent(cap: AgentCapability, env: RuntimeEnv = process.env) {
  const reasons: string[] = [];
  const { dirs: candidateDirs, settingsFiles } = detectionCandidates(cap, env);

  let matchedDir: string | null = null;

  for (const dir of candidateDirs) {
    if (await isDirectory(dir)) {
      matchedDir = dir;

      reasons.push(`dir:${dir}`);

      break;
    }
  }

  if (!matchedDir) {
    return { detected: false, reasons: [] as string[] };
  }

  const requiresSecondaryProof =
    (cap.detectBinaries && cap.detectBinaries.length > 0) ||
    (cap.detectSettingsFiles && cap.detectSettingsFiles.length > 0);

  if (!requiresSecondaryProof) {
    return { detected: true, reasons };
  }

  let hasSecondary = false;

  for (const p of settingsFiles) {
    if (await isFile(p)) {
      hasSecondary = true;

      reasons.push(`settings:${p}`);
    }
  }

  const globalSkills = resolveAgentGlobalSkillsDir(cap, env);

  if (globalSkills && needsAdapterLink(cap, true) && (await isDirectory(globalSkills))) {
    hasSecondary = true;

    reasons.push(`skills-dir:${globalSkills}`);
  }

  if (cap.detectBinaries) {
    for (const bin of cap.detectBinaries) {
      const found = await findExecutableOnPath(bin, env);

      if (found) {
        hasSecondary = true;

        reasons.push(`bin:${found}`);

        break;
      }
    }
  }

  return { detected: hasSecondary, reasons: hasSecondary ? reasons : ([] as string[]) };
}

export async function inspectAgents(config: KaskConfig, env: RuntimeEnv = process.env) {
  const pinnedSet = new Set(config.agents.pinned);
  const disabledSet = new Set(config.agents.disabled);

  const results: DetectedAgent[] = [];

  for (const cap of AGENT_CAPABILITIES) {
    const { detected, reasons } = await detectAgent(cap, env);

    const disabled = disabledSet.has(cap.id);
    const pinned = pinnedSet.has(cap.id);

    let active = false;

    if (cap.universal) {
      active = !disabled && (detected || pinned);
    } else if (config.agents.mode === "pinned") {
      active = pinned && !disabled;
    } else {
      active = (detected || pinned) && !disabled;
    }

    results.push({
      capability: cap,
      detected,
      reasons,
      active,
      disabled,
      pinned,
    });
  }

  return results;
}

export function isAgentEffectiveInScope(
  entry: DetectedAgent,
  config: KaskConfig,
  globalScope: boolean,
) {
  if (entry.disabled) return false;

  if (needsAdapterLink(entry.capability, globalScope)) {
    return config.agents.mode === "pinned" ? entry.pinned : entry.detected || entry.pinned;
  }

  return entry.detected || entry.pinned;
}

export function filterActiveAdapters(
  inspected: ReadonlyArray<DetectedAgent>,
  config: KaskConfig,
  globalScope: boolean,
) {
  return inspected
    .filter(
      (entry) =>
        needsAdapterLink(entry.capability, globalScope) &&
        isAgentEffectiveInScope(entry, config, globalScope),
    )
    .map((entry) => entry.capability);
}

export async function resolveActiveAdapters(
  config: KaskConfig,
  globalScope: boolean,
  env: RuntimeEnv = process.env,
) {
  const all = await inspectAgents(config, env);

  return filterActiveAdapters(all, config, globalScope);
}

export function buildAgentNotes(
  publicName: string,
  mode: "flat" | "manual" | "router",
  detectedAgents: DetectedAgent[],
  options: { config: KaskConfig; globalScope: boolean },
) {
  const activeOrUniversal = detectedAgents.filter((a) =>
    isAgentEffectiveInScope(a, options.config, options.globalScope),
  );

  const triggers: Array<{ agent: string; trigger: string; picker: string }> = [];
  const manualHonoredBy: string[] = [];
  const manualIgnoredBy: string[] = [];
  const notes: string[] = [];

  for (const item of activeOrUniversal) {
    const cap = item.capability;

    const prefix = cap.promptTriggerPrefix ?? (cap.promptPicker !== "none" ? cap.promptPicker : "");

    if (prefix) {
      triggers.push({ agent: cap.id, trigger: `${prefix}${publicName}`, picker: prefix });
    }

    if (mode === "manual") {
      if (cap.supportsDisableModelInvocation || cap.supportsOpenAiYaml) {
        manualHonoredBy.push(cap.id);
      } else {
        manualIgnoredBy.push(cap.id);
      }
    }
  }

  if (mode === "manual") {
    const honoringNames = (key: "supportsDisableModelInvocation" | "supportsOpenAiYaml") =>
      AGENT_CAPABILITIES.filter((cap) => cap[key])
        .map((cap) => cap.name)
        .join(", ");

    notes.push(
      `Manual wrapper sets \`disable-model-invocation: true\` in SKILL.md (honored by ${honoringNames("supportsDisableModelInvocation")}) and \`policy.allow_implicit_invocation: false\` in agents/openai.yaml (honored by ${honoringNames("supportsOpenAiYaml")}).`,
    );

    if (manualIgnoredBy.length > 0) {
      notes.push(
        `Agents that may still index descriptions despite manual flags: ${manualIgnoredBy.join(", ")}.`,
      );
    }
  }

  return { triggers, manualHonoredBy, manualIgnoredBy, notes };
}

export function collectAllowedSkillRoots(
  scopeRoot: string,
  globalScope: boolean,
  env: RuntimeEnv = process.env,
) {
  const roots = new Set<string>([resolve(getProjectSkillsDir(scopeRoot))]);

  for (const cap of AGENT_CAPABILITIES) {
    if (!needsAdapterLink(cap, globalScope)) continue;

    const dir = globalScope
      ? resolveAgentGlobalSkillsDir(cap, env)
      : join(scopeRoot, cap.projectDir);

    if (dir) {
      roots.add(resolve(dir));
    }
  }

  return [...roots];
}

export async function resolveDistinctAdapterDirs(
  adapters: ReadonlyArray<AgentCapability>,
  scopeRoot: string,
  globalScope: boolean,
  env: RuntimeEnv = process.env,
) {
  const canonicalSkillsDir = await resolveCanonicalPath(getProjectSkillsDir(scopeRoot));

  const distinct: Array<{ id: string; baseDir: string }> = [];

  for (const adapter of adapters) {
    const baseDir = globalScope
      ? resolveAgentGlobalSkillsDir(adapter, env)
      : join(scopeRoot, adapter.projectDir);

    if (!baseDir || (await resolveCanonicalPath(baseDir)) === canonicalSkillsDir) continue;

    distinct.push({ id: adapter.id, baseDir });
  }

  return distinct;
}
