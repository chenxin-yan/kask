import { join } from "node:path";
import { buildAgentNotes, inspectAgents } from "../agents/detect";
import { formatCanonicalSkillId, resolveVaultRef } from "../core/addressing";
import { readConfig } from "../core/config";
import { KaskError } from "../core/errors";
import { getProjectSkillsDir, getScopeRoot } from "../core/paths";
import { isValidSpecSkillName, sanitizeSkillName } from "../core/spec";
import { getOwn } from "../schemas";
import { readVaultLock } from "../vault/catalog";
import { emptyProjectLock, readProjectLock, withProjectLock } from "./io";
import { defaultPackPublicName } from "./pack-name";
import { reconcileProject } from "./reconcile";
import type {
  DeliveryMode,
  KaskConfig,
  PackMemberRecord,
  ProjectPackEntry,
  ProjectSkillEntry,
  RouterStrategy,
  RuntimeEnv,
} from "../types";

export interface UseTargetsOptions {
  projectDir?: string | undefined;
  global?: boolean | undefined;
  pack?: boolean | RouterStrategy | undefined;
  flat?: boolean | undefined;
  manual?: boolean | undefined;
  copy?: boolean | undefined;
  noPromote?: boolean | undefined;
  intoPack?: boolean | undefined;
  name?: string | undefined;
  force?: boolean | undefined;
  env?: RuntimeEnv | undefined;
}

interface UseTargetsResult {
  scopeRoot: string;
  global: boolean;
  activated: Array<{
    id: string;
    publicName: string;
    kind: "skill" | "pack";
    mode: "flat" | "manual" | "router";
    delivery: DeliveryMode;
    path: string;
    promotedMembers?: string[];
    members?: string[];
  }>;
  adapters: string[];
  warnings: string[];
  agentNotes: ReturnType<typeof buildAgentNotes>[];
}

function expandTargetRefs(rawTargets: ReadonlyArray<string>, config: KaskConfig) {
  const expanded: string[] = [];

  for (const target of rawTargets) {
    if (target.startsWith("@")) {
      const presetName = target.slice(1).trim();
      const presetRefs = config.presets[presetName];

      if (!presetRefs || presetRefs.length === 0) {
        throw new KaskError("NOT_FOUND", `Preset "@${presetName}" is not defined in config.json.`, {
          details: { preset: presetName },
        });
      }

      expanded.push(...presetRefs);
    } else {
      expanded.push(target);
    }
  }

  return expanded;
}

export async function useTargets(
  rawTargets: ReadonlyArray<string>,
  options: UseTargetsOptions = {},
) {
  const env = options.env ?? process.env;
  const globalScope = options.global ?? false;
  const scopeRoot = getScopeRoot(options.projectDir, globalScope, env);

  if (rawTargets.length === 0) {
    throw new KaskError(
      "INVALID_ARGS",
      "Specify at least one skill, repo, or @preset to activate.",
    );
  }

  if (options.pack && options.flat) {
    throw new KaskError("INVALID_ARGS", "Cannot combine --pack and --flat in the same command.");
  }

  if (options.manual && options.pack) {
    throw new KaskError("INVALID_ARGS", "Cannot combine --manual and --pack.");
  }

  const config = await readConfig(env);

  const expandedRefs = expandTargetRefs(rawTargets, config);

  return withProjectLock(scopeRoot, async () => {
    const vault = await readVaultLock(env);

    const lock = (await readProjectLock(scopeRoot)) ?? emptyProjectLock();

    const delivery: DeliveryMode = (options.copy ?? config.defaults.copy) ? "copy" : "symlink";
    const activated: UseTargetsResult["activated"] = [];

    for (const ref of expandedRefs) {
      const resolved = resolveVaultRef(ref, vault, { cwd: scopeRoot, env });
      const repoRec = getOwn(vault.repos, resolved.repoKey);

      if (!repoRec) {
        throw new KaskError(
          "NOT_FOUND",
          `Repository "${resolved.repoKey}" was not found in the local vault.`,
        );
      }

      if (resolved.kind === "skill" && resolved.skillName) {
        const skill = getOwn(repoRec.skills, resolved.skillName);

        if (!skill) {
          throw new KaskError(
            "NOT_FOUND",
            `Skill "${resolved.repoKey}#${resolved.skillName}" was not found in the local vault.`,
          );
        }

        const skillId = formatCanonicalSkillId(resolved.repoKey, skill.name);

        const existingPack = lock.entries.find(
          (e): e is ProjectPackEntry => e.kind === "pack" && e.id === resolved.repoKey,
        );

        if (existingPack && !options.manual) {
          let member = existingPack.members.find((m) => m.name === skill.name);

          if (!member) {
            member = {
              name: skill.name,
              sourcePath: skill.sourcePath,
              commitSha: skill.commitSha,
              treeDigest: skill.treeDigest,
              promoted: !options.intoPack,
              description: skill.description,
            };

            existingPack.members.push(member);

            existingPack.members.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
          } else {
            member.sourcePath = skill.sourcePath;
            member.commitSha = skill.commitSha;
            member.treeDigest = skill.treeDigest;
            member.description = skill.description;

            if (!options.intoPack) {
              member.promoted = true;
            }
          }

          if (options.copy !== undefined) {
            existingPack.delivery = delivery;
          }

          activated.push({
            id: skillId,
            publicName: member.promoted ? skill.name : existingPack.publicName,
            kind: member.promoted ? "skill" : "pack",
            mode: member.promoted ? "flat" : "router",
            delivery: existingPack.delivery,
            path: member.promoted
              ? join(getProjectSkillsDir(scopeRoot), skill.name)
              : join(
                  getProjectSkillsDir(scopeRoot),
                  existingPack.publicName,
                  "kask-skills",
                  skill.name,
                ),
          });

          continue;
        }

        if (options.intoPack) {
          const existingNames = new Set(lock.entries.map((e) => e.publicName));

          const packPublicName = options.name
            ? sanitizeSkillName(options.name)
            : defaultPackPublicName(repoRec, existingNames);

          const packEntry: ProjectPackEntry = {
            id: resolved.repoKey,
            publicName: packPublicName,
            kind: "pack",
            mode: "router",
            routerStrategy: "generate",
            upstreamRouterSkill: null,
            delivery,
            members: [
              {
                name: skill.name,
                sourcePath: skill.sourcePath,
                commitSha: skill.commitSha,
                treeDigest: skill.treeDigest,
                promoted: false,
                description: skill.description,
              },
            ],
            source: {
              type: repoRec.sourceType ?? (repoRec.host === "local" ? "local" : "git"),
              locator: repoRec.source,
              host: repoRec.host,
              owner: repoRec.owner,
              repo: repoRec.repo,
              ref: repoRec.ref,
            },
          };

          lock.entries.push(packEntry);

          activated.push({
            id: packEntry.id,
            publicName: packEntry.publicName,
            kind: "pack",
            mode: "router",
            delivery,
            path: join(getProjectSkillsDir(scopeRoot), packEntry.publicName),
            members: [skill.name],
          });

          continue;
        }

        const publicName = options.name ? sanitizeSkillName(options.name) : skill.name;

        if (!isValidSpecSkillName(publicName)) {
          throw new KaskError("SPEC_INVALID", `Invalid skill public name "${publicName}".`);
        }

        const mode = options.manual ? "manual" : "flat";

        const newEntry: ProjectSkillEntry = {
          id: skillId,
          publicName,
          kind: "skill",
          mode,
          delivery,
          source: {
            type: repoRec.sourceType ?? (repoRec.host === "local" ? "local" : "git"),
            locator: repoRec.source,
            host: repoRec.host,
            owner: repoRec.owner,
            repo: repoRec.repo,
            ref: repoRec.ref,
            commitSha: skill.commitSha,
            sourcePath: skill.sourcePath,
          },
          treeDigest: skill.treeDigest,
        };

        const idx = lock.entries.findIndex((e) => e.kind === "skill" && e.id === skillId);

        if (idx !== -1) {
          lock.entries[idx] = newEntry;
        } else {
          lock.entries.push(newEntry);
        }

        activated.push({
          id: skillId,
          publicName,
          kind: "skill",
          mode,
          delivery,
          path: join(getProjectSkillsDir(scopeRoot), publicName),
        });
      } else {
        const repoSkills = Object.values(repoRec.skills).sort((a, b) =>
          a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
        );

        if (repoSkills.length === 0) {
          throw new KaskError(
            "NOT_FOUND",
            `Vault repo "${resolved.repoKey}" has no installed skills.`,
          );
        }

        const usePack = options.manual
          ? false
          : options.pack !== undefined
            ? Boolean(options.pack)
            : options.flat
              ? false
              : repoSkills.length > 1 && config.defaults.wholeRepoMode === "router";

        if (!usePack) {
          const mode = options.manual ? "manual" : "flat";

          lock.entries = lock.entries.filter(
            (e) => !(e.kind === "pack" && e.id === resolved.repoKey),
          );

          for (const skill of repoSkills) {
            const skillId = formatCanonicalSkillId(resolved.repoKey, skill.name);

            const entry: ProjectSkillEntry = {
              id: skillId,
              publicName: skill.name,
              kind: "skill",
              mode,
              delivery,
              source: {
                type: repoRec.sourceType ?? (repoRec.host === "local" ? "local" : "git"),
                locator: repoRec.source,
                host: repoRec.host,
                owner: repoRec.owner,
                repo: repoRec.repo,
                ref: repoRec.ref,
                commitSha: skill.commitSha,
                sourcePath: skill.sourcePath,
              },
              treeDigest: skill.treeDigest,
            };

            const idx = lock.entries.findIndex((e) => e.kind === "skill" && e.id === skillId);

            if (idx !== -1) lock.entries[idx] = entry;
            else lock.entries.push(entry);

            activated.push({
              id: skillId,
              publicName: skill.name,
              kind: "skill",
              mode,
              delivery,
              path: join(getProjectSkillsDir(scopeRoot), skill.name),
            });
          }

          continue;
        }

        const strategy: RouterStrategy =
          options.pack === "upstream" || options.pack === "generate"
            ? options.pack
            : config.defaults.routerStrategy;

        const upstreamRouterSkill =
          strategy === "upstream" &&
          repoRec.detectedRouter &&
          Object.hasOwn(repoRec.skills, repoRec.detectedRouter)
            ? repoRec.detectedRouter
            : null;

        if (strategy === "upstream" && !upstreamRouterSkill) {
          throw new KaskError(
            "NOT_FOUND",
            `No upstream router skill was detected in "${resolved.repoKey}". Use --pack=generate instead.`,
          );
        }

        const existingFlatFromRepo = lock.entries.filter(
          (e): e is ProjectSkillEntry =>
            e.kind === "skill" && e.id.startsWith(`${resolved.repoKey}#`),
        );

        const previouslyPromotedNames = new Set<string>();

        if (!options.noPromote) {
          for (const flatEntry of existingFlatFromRepo) {
            const skillName = flatEntry.id.slice(resolved.repoKey.length + 1);

            previouslyPromotedNames.add(skillName);
          }
        }

        const existingPack = lock.entries.find(
          (e): e is ProjectPackEntry => e.kind === "pack" && e.id === resolved.repoKey,
        );

        if (existingPack && !options.noPromote) {
          for (const m of existingPack.members) {
            if (m.promoted) previouslyPromotedNames.add(m.name);
          }
        }

        lock.entries = lock.entries.filter(
          (e) =>
            !(e.kind === "skill" && e.id.startsWith(`${resolved.repoKey}#`)) &&
            !(e.kind === "pack" && e.id === resolved.repoKey),
        );

        const existingNames = new Set([
          ...lock.entries.map((e) => e.publicName),
          ...previouslyPromotedNames,
        ]);

        let publicName: string;

        if (options.name) {
          publicName = sanitizeSkillName(options.name);
        } else if (strategy === "upstream" && upstreamRouterSkill) {
          publicName = upstreamRouterSkill;
        } else if (existingPack) {
          publicName = existingPack.publicName;
        } else {
          publicName = defaultPackPublicName(repoRec, existingNames);
        }

        const members: PackMemberRecord[] = repoSkills.map((skill) => ({
          name: skill.name,
          sourcePath: skill.sourcePath,
          commitSha: skill.commitSha,
          treeDigest: skill.treeDigest,
          promoted:
            !options.noPromote &&
            previouslyPromotedNames.has(skill.name) &&
            !(strategy === "upstream" && skill.name === upstreamRouterSkill),
          description: skill.description,
        }));

        const packEntry: ProjectPackEntry = {
          id: resolved.repoKey,
          publicName,
          kind: "pack",
          mode: "router",
          routerStrategy: strategy,
          upstreamRouterSkill,
          delivery,
          members,
          source: {
            type: repoRec.sourceType ?? (repoRec.host === "local" ? "local" : "git"),
            locator: repoRec.source,
            host: repoRec.host,
            owner: repoRec.owner,
            repo: repoRec.repo,
            ref: repoRec.ref,
          },
        };

        lock.entries.push(packEntry);

        activated.push({
          id: packEntry.id,
          publicName: packEntry.publicName,
          kind: "pack",
          mode: "router",
          delivery,
          path: join(getProjectSkillsDir(scopeRoot), packEntry.publicName),
          promotedMembers: members.filter((m) => m.promoted).map((m) => m.name),
          members: members.map((m) => m.name),
        });
      }
    }

    lock.entries.sort((a, b) =>
      a.publicName < b.publicName ? -1 : a.publicName > b.publicName ? 1 : 0,
    );

    const rec = await reconcileProject({
      scopeRoot,
      globalScope,
      nextLock: lock,
      config,
      force: options.force,
      env,
    });

    const detectedAgents = await inspectAgents(config, env);

    const agentNotes = activated.map((a) =>
      buildAgentNotes(a.publicName, a.mode, detectedAgents, { config, globalScope }),
    );

    return {
      scopeRoot,
      global: globalScope,
      activated,
      adapters: rec.adapters,
      warnings: rec.warnings,
      agentNotes,
    } satisfies UseTargetsResult;
  });
}
