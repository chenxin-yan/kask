import { lstat, readdir, readlink, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  buildAgentNotes,
  filterActiveAdapters,
  inspectAgents,
  isAgentEffectiveInScope,
} from "../agents/detect";
import { readConfig } from "../core/config";
import { getProjectSkillsDir, getScopeRoot } from "../core/paths";
import { getOwn } from "../schemas";
import { readVaultLock } from "../vault/catalog";
import { makeStateKey, readProjectLock, readProjectState } from "./io";
import type { DeliveryMode, RuntimeEnv } from "../types";

interface ExternalSkillEntry {
  name: string;
  path: string;
  kind: "symlink" | "directory";
  target?: string;
  dangling?: boolean;
}

interface ProjectStatusEntry {
  id: string;
  publicName: string;
  kind: "skill" | "pack";
  mode: "flat" | "manual" | "router";
  delivery: DeliveryMode;
  path: string;
  treeDigest?: string;
  projectionDigest?: string;
  drift: "in-sync" | "behind-vault" | "not-in-vault";
  vaultDigest?: string;
  members?: Array<{
    name: string;
    promoted: boolean;
    treeDigest: string;
    drift: "in-sync" | "behind-vault" | "not-in-vault";
  }>;
  triggers: Array<{ agent: string; trigger: string; picker: string }>;
}

export async function getProjectStatus(options?: {
  projectDir?: string | undefined;
  global?: boolean | undefined;
  env?: RuntimeEnv | undefined;
}) {
  const env = options?.env ?? process.env;
  const globalScope = options?.global ?? false;
  const scopeRoot = getScopeRoot(options?.projectDir, globalScope, env);

  const config = await readConfig(env);

  const vault = await readVaultLock(env);

  const lock = await readProjectLock(scopeRoot);

  const state = await readProjectState(scopeRoot);

  const detectedAgents = await inspectAgents(config, env);

  const adapters = filterActiveAdapters(detectedAgents, config, globalScope).map((cap) => cap.id);

  const entries: ProjectStatusEntry[] = [];

  if (lock) {
    for (const entry of lock.entries) {
      const notes = buildAgentNotes(entry.publicName, entry.mode, detectedAgents, {
        config,
        globalScope,
      });

      if (entry.kind === "skill") {
        const [repoKey, skillName] = entry.id.split("#");

        const vaultSkill =
          repoKey && skillName
            ? getOwn(getOwn(vault.repos, repoKey)?.skills, skillName)
            : undefined;

        const drift = !vaultSkill
          ? "not-in-vault"
          : vaultSkill.treeDigest === entry.treeDigest
            ? "in-sync"
            : "behind-vault";

        entries.push({
          id: entry.id,
          publicName: entry.publicName,
          kind: "skill",
          mode: entry.mode,
          delivery: entry.delivery,
          path: join(getProjectSkillsDir(scopeRoot), entry.publicName),
          treeDigest: entry.treeDigest,
          drift,
          ...(vaultSkill !== undefined ? { vaultDigest: vaultSkill.treeDigest } : {}),
          triggers: notes.triggers,
        });
      } else {
        const repoRec = getOwn(vault.repos, entry.id);
        let anyBehind = false;
        let allMissing = true;

        const members = entry.members.map((m) => {
          const vs = getOwn(repoRec?.skills, m.name);

          if (vs) allMissing = false;

          const mDrift: "in-sync" | "behind-vault" | "not-in-vault" = !vs
            ? "not-in-vault"
            : vs.treeDigest === m.treeDigest
              ? "in-sync"
              : "behind-vault";

          if (mDrift === "behind-vault") anyBehind = true;

          return {
            name: m.name,
            promoted: m.promoted,
            treeDigest: m.treeDigest,
            drift: mDrift,
          };
        });

        entries.push({
          id: entry.id,
          publicName: entry.publicName,
          kind: "pack",
          mode: "router",
          delivery: entry.delivery,
          path: join(getProjectSkillsDir(scopeRoot), entry.publicName),
          ...(entry.projectionDigest !== undefined
            ? { projectionDigest: entry.projectionDigest }
            : {}),
          drift: allMissing ? "not-in-vault" : anyBehind ? "behind-vault" : "in-sync",
          members,
          triggers: notes.triggers,
        });
      }
    }
  }

  const external: ExternalSkillEntry[] = [];
  const skillsDir = getProjectSkillsDir(scopeRoot);

  const diskEntries = (await readdir(skillsDir).catch(() => [] as string[])).sort();

  for (const name of diskEntries) {
    if (name.startsWith(".")) continue;

    const absPath = join(skillsDir, name);
    const stateKey = makeStateKey(scopeRoot, absPath);

    if (state.managed[stateKey]) continue;

    const st = await lstat(absPath).catch(() => null);

    if (!st) continue;

    if (st.isSymbolicLink()) {
      const target = await readlink(absPath);

      const exists = await stat(absPath)
        .then(() => true)
        .catch(() => false);

      external.push({
        name,
        path: absPath,
        kind: "symlink",
        target,
        dangling: !exists,
      });
    } else if (st.isDirectory()) {
      external.push({
        name,
        path: absPath,
        kind: "directory",
      });
    }
  }

  return {
    scopeRoot,
    global: globalScope,
    hasLockfile: lock !== null,
    entries,
    external,
    adapters,
    detectedAgents: detectedAgents
      .map((a) => ({ entry: a, active: isAgentEffectiveInScope(a, config, globalScope) }))
      .filter(({ entry, active }) => entry.detected || active)
      .map(({ entry, active }) => ({
        id: entry.capability.id,
        name: entry.capability.name,
        universal: entry.capability.universal,
        active,
        promptPicker: entry.capability.promptPicker,
        discoveryBehavior: entry.capability.discoveryBehavior,
      })),
  };
}
