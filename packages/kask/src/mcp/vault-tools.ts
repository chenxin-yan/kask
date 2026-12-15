import { declareOutput, defineCommand } from "@crustjs/core";
import { resolveVaultRef } from "../core/addressing";
import { KaskError } from "../core/errors";
import { readProjectLock } from "../project/io";
import { getOwn } from "../schemas";
import { readVaultLock } from "../vault/catalog";
import {
  activeSkillIds,
  flattenVaultSkills,
  inspectVaultSkill,
  searchVaultSkills,
} from "../vault/query";
import { assertAllowedProjectDir } from "./boundary";
import type { RuntimeEnv } from "../types";

export function createVaultMcpTools(allowedRoots: ReadonlyArray<string>, env: RuntimeEnv) {
  const vaultListTool = defineCommand(
    "vault_list",
    {
      description: "List skills stored in the local kask vault (compact summaries)",
      mcp: {
        title: "List Vault Skills",
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    (cmd) =>
      cmd
        .flags({
          group: {
            type: "string",
            description: "Optional repository or owner filter (e.g. vercel-labs/agent-skills)",
          },
        })
        .output(declareOutput<Record<string, unknown>>())
        .action(async ({ flags }) => {
          const vault = await readVaultLock(env);

          const skills = flattenVaultSkills(vault, flags.group);

          return {
            count: skills.length,
            repos: [...new Set(skills.map((s) => s.repoKey))].sort(),
            skills: skills.map((s) => ({
              id: s.id,
              name: s.name,
              repoKey: s.repoKey,
              description: s.description,
              treeDigest: s.treeDigest,
              hasScripts: s.hasScripts,
              hasNativeInvocationFeatures: s.hasNativeInvocationFeatures,
            })),
          };
        }),
  );

  const vaultSearchTool = defineCommand(
    "vault_search",
    {
      description:
        "Search local kask vault skills by name, tags, description, repository, and SKILL.md body. Terms are OR-combined and ranked, so pass every synonym and technology you care about in one query (e.g. `react motion animation framer spring`). Results include matched terms and a body snippet; pass `projectDir` to flag skills already active in that project.",
      mcp: {
        title: "Search Vault Skills",
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    (cmd) =>
      cmd
        .flags({
          query: {
            type: "string",
            required: true,
            description: "Search terms (OR-combined; include synonyms and related technologies)",
          },
          projectDir: {
            type: "string",
            description:
              "Project directory (within --allow-root) whose active skills are flagged in results",
          },
          limit: {
            type: "integer",
            min: 1,
            max: 100,
            default: 20,
            description: "Maximum number of matches to return",
          },
        })
        .output(declareOutput<Record<string, unknown>>())
        .action(async ({ flags }) => {
          const activeIds = flags.projectDir
            ? activeSkillIds(
                await readProjectLock(
                  await assertAllowedProjectDir(flags.projectDir, allowedRoots, env),
                ),
              )
            : new Set<string>();

          const vault = await readVaultLock(env);

          const matches = await searchVaultSkills(vault, flags.query, {
            limit: flags.limit,
            env,
          });

          return {
            query: flags.query,
            count: matches.length,
            matches: matches.map((m) => ({
              id: m.id,
              name: m.name,
              repoKey: m.repoKey,
              description: m.description,
              score: m.score,
              matchedFields: m.matchedFields,
              matchedTerms: m.matchedTerms,
              ...(m.snippet ? { snippet: m.snippet } : {}),
              ...(flags.projectDir ? { active: activeIds.has(m.id) } : {}),
              hasScripts: m.hasScripts,
            })),
          };
        }),
  );

  const vaultInspectTool = defineCommand(
    "vault_inspect",
    {
      description:
        "Inspect a vault skill's metadata, files (scripts/references/assets), digest, and optional SKILL.md body",
      mcp: {
        title: "Inspect Vault Skill",
        readOnlyHint: true,
        openWorldHint: false,
      },
    },
    (cmd) =>
      cmd
        .flags({
          ref: {
            type: "string",
            required: true,
            description: "Skill reference (<owner>/<repo>#<skill> or unambiguous shorthand)",
          },
          includeBody: {
            type: "boolean",
            default: false,
            description: "Include full SKILL.md markdown body",
          },
        })
        .output(declareOutput<Record<string, unknown>>())
        .action(async ({ flags }) => {
          const vault = await readVaultLock(env);

          const resolved = resolveVaultRef(flags.ref, vault, {
            ...(allowedRoots[0] !== undefined ? { cwd: allowedRoots[0] } : {}),
            env,
          });

          const repoRec = getOwn(vault.repos, resolved.repoKey);

          if (!repoRec) {
            throw new KaskError(
              "NOT_FOUND",
              `Repository "${resolved.repoKey}" was not found in the local vault.`,
            );
          }

          let skillName = resolved.skillName;

          if (!skillName) {
            const names = Object.keys(repoRec.skills).sort();

            if (names.length === 1 && names[0] !== undefined) {
              skillName = names[0];
            } else {
              throw new KaskError(
                "AMBIGUOUS_REF",
                `"${flags.ref}" is a multi-skill repo (${names.join(", ")}). Pass "${resolved.repoKey}#<skill>".`,
              );
            }
          }

          const skill = getOwn(repoRec.skills, skillName);

          if (!skill) {
            throw new KaskError(
              "NOT_FOUND",
              `Skill "${resolved.repoKey}#${skillName}" was not found in the local vault.`,
            );
          }

          const inspected = await inspectVaultSkill(resolved.repoKey, repoRec, skill, {
            includeBody: flags.includeBody,
            env,
          });

          return inspected;
        }),
  );

  return [vaultListTool, vaultSearchTool, vaultInspectTool] as const;
}
