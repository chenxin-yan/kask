import { declareOutput, defineCommand } from "@crustjs/core";
import { confirmation, nextSteps } from "@crustjs/extensions";
import { multifilter } from "@crustjs/prompts";
import { bold, cyan, dim, green, yellow } from "@crustjs/style";
import { readConfig } from "../core/config";
import { KaskError } from "../core/errors";
import { formatTerminalValue, sanitizeTerminalLine } from "../core/text";
import { getProjectStatus } from "../project/status";
import { syncProject, type SyncChange } from "../project/sync";
import { unuseTargets } from "../project/unuse";
import { useTargets } from "../project/use";
import { readVaultLock } from "../vault/catalog";
import {
  buildVaultTargetChoices,
  canGuide,
  isTerminalSafeArg,
  promptVaultTargetPick,
  promptWholeRepoActivationMode,
} from "./interactive";
import { displayPath, displayRepo, printActivation, printFileDiff } from "./output";
import type { RouterStrategy } from "../types";

function shortDigest(digest: string) {
  return digest.startsWith("sha256:") ? digest.slice(0, 19) : digest.slice(0, 12);
}

function printSyncChanges(
  changes: ReadonlyArray<SyncChange>,
  dryRun: boolean,
  writeLine: (line: string) => void,
) {
  const prefix = dryRun ? "[dry-run] " : "";

  for (const ch of changes) {
    writeLine(
      `${prefix}${cyan("~")} ${bold(sanitizeTerminalLine(ch.publicName))} ${dim(shortDigest(ch.fromDigest))} -> ${dim(shortDigest(ch.toDigest))}`,
    );

    if (ch.fileDiff) {
      printFileDiff(ch.fileDiff, writeLine);
    }
  }
}

export const useCommand = defineCommand(
  "use",
  {
    description:
      "Activate vault skills, repositories, or @presets in the current project (or globally with -g)",
    examples: [
      "kask use",
      "kask use vercel-labs/agent-skills#web-design-guidelines",
      "kask use anthropics/skills --pack",
      "kask use @frontend",
    ],
  },
  (cmd) =>
    cmd
      .use(nextSteps)
      .args({
        name: "targets",
        type: "string",
        variadic: true,
        description:
          "Skill refs, repo refs, or @preset names to activate (opens interactive picker if omitted in a terminal)",
      })
      .flags({
        pack: {
          type: "boolean",
          description: "Activate repo as a router pack (--pack=generate or --pack=upstream)",
        },
        "pack-strategy": {
          type: "string",
          choices: ["generate", "upstream"] as const,
          description: "Router pack strategy (generate or upstream)",
        },
        flat: {
          type: "boolean",
          description: "Activate whole repo as individual flat skills",
        },
        manual: {
          type: "boolean",
          description:
            "Wrap skill to disable model auto-invocation (disable-model-invocation & agents/openai.yaml)",
        },
        copy: {
          type: "boolean",
          description: "Materialize self-contained copied directories instead of symlinks",
        },
        promote: {
          type: "boolean",
          default: true,
          description:
            "Keep previously active flat skills promoted top-level (pass --no-promote to fold them into the pack)",
        },
        "into-pack": {
          type: "boolean",
          description: "Add skill inside a router pack without promoting it top-level",
        },
        name: {
          type: "string",
          description: "Override the public skill or router pack directory name",
        },
        global: {
          type: "boolean",
          short: "g",
          description: "Activate in global ~/.agents/skills/ instead of the current project",
        },
        project: {
          type: "path",
          description: "Target project directory (defaults to current working directory)",
        },
        force: {
          type: "boolean",
          description: "Overwrite unowned or modified destination paths",
        },
      })
      .output(declareOutput<Record<string, unknown>>())
      .action(async ({ args, flags, ctx, stdout, stderr }) => {
        let targets = args.targets;

        let packOpt: boolean | RouterStrategy | undefined = flags["pack-strategy"]
          ? flags["pack-strategy"]
          : flags.pack
            ? true
            : undefined;

        let flatOpt = flags.flat;

        if (targets.length === 0) {
          if (!canGuide(flags)) {
            throw new KaskError(
              "INVALID_ARGS",
              "Specify at least one skill, repo, or @preset to activate.",
            );
          }

          const [config, vault, status] = await Promise.all([
            readConfig(),
            readVaultLock(),
            getProjectStatus({ projectDir: flags.project, global: flags.global }),
          ]);

          const activeIds = new Set<string>();

          for (const entry of status.entries) {
            activeIds.add(entry.id);

            if (entry.members) {
              for (const member of entry.members) {
                activeIds.add(`${entry.id}#${member.name}`);
              }
            }
          }

          const choices = buildVaultTargetChoices(vault, {
            activeIds,
            presets: config.presets,
          });

          if (choices.length === 0) {
            stdout(dim("Vault is empty. Add skills with `kask add <owner>/<repo>`."));

            const steps = await ctx.nextSteps;

            steps.add("kask add <owner>/<repo>", "Fetch a skill repository into the local vault");

            return {
              scopeRoot: status.scopeRoot,
              global: status.global,
              activated: [],
              adapters: status.adapters,
              warnings: [],
              agentNotes: [],
            };
          }

          targets = await promptVaultTargetPick({
            message: "Select skills, repositories, or @presets to activate",
            placeholder: "Type to filter vault skills...",
            choices,
          });

          if (packOpt === undefined && !flatOpt && !flags.manual) {
            const repoActivation = await promptWholeRepoActivationMode(targets, vault, config);

            if (repoActivation.pack !== undefined) packOpt = repoActivation.pack;

            if (repoActivation.flat) flatOpt = true;
          }
        }

        const result = await useTargets(targets, {
          projectDir: flags.project,
          global: flags.global,
          pack: packOpt,
          flat: flatOpt,
          manual: flags.manual,
          copy: flags.copy,
          noPromote: !flags.promote,
          intoPack: flags["into-pack"],
          name: flags.name,
          force: flags.force,
        });

        for (const warning of result.warnings) {
          stderr(yellow(`warning: ${formatTerminalValue(warning)}`));
        }

        printActivation(result, stdout);

        return result;
      }),
);

export const unuseCommand = defineCommand(
  "unuse",
  {
    description: "Deactivate skills or router packs from the current project (or globally with -g)",
    examples: ["kask unuse", "kask unuse web-design-guidelines", "kask unuse anthropics/skills"],
  },
  (cmd) =>
    cmd
      .args({
        name: "targets",
        type: "string",
        variadic: true,
        description:
          "Skill names, canonical IDs, or repo refs to deactivate (opens interactive picker if omitted in a terminal)",
      })
      .flags({
        unpromote: {
          type: "boolean",
          description: "Remove top-level promotion while keeping the skill inside its router pack",
        },
        "from-pack": {
          type: "boolean",
          description: "Remove the member skill from its router pack",
        },
        global: {
          type: "boolean",
          short: "g",
          description: "Deactivate from global ~/.agents/skills/",
        },
        project: {
          type: "path",
          description: "Target project directory",
        },
        force: {
          type: "boolean",
          description: "Remove even if destination was modified on disk",
        },
      })
      .output(declareOutput<Record<string, unknown>>())
      .action(async ({ args, flags, stdout }) => {
        let targets = args.targets;

        if (targets.length === 0) {
          if (!canGuide(flags)) {
            throw new KaskError(
              "INVALID_ARGS",
              "Specify at least one skill or repo to deactivate.",
            );
          }

          const status = await getProjectStatus({
            projectDir: flags.project,
            global: flags.global,
          });

          const choices: Array<{ label: string; value: string; hint: string }> = [];

          for (const entry of status.entries) {
            if (entry.kind === "pack") {
              if (flags.unpromote) {
                for (const member of entry.members ?? []) {
                  if (!member.promoted) continue;

                  choices.push({
                    label: sanitizeTerminalLine(`${entry.id}#${member.name}`),
                    value: `${entry.id}#${member.name}`,
                    hint: `promoted member of ${sanitizeTerminalLine(entry.publicName)}`,
                  });
                }
              } else if (flags["from-pack"]) {
                for (const member of entry.members ?? []) {
                  choices.push({
                    label: sanitizeTerminalLine(`${entry.id}#${member.name}`),
                    value: `${entry.id}#${member.name}`,
                    hint: `member of ${sanitizeTerminalLine(entry.publicName)}`,
                  });
                }
              } else {
                choices.push({
                  label: sanitizeTerminalLine(entry.publicName),
                  value: entry.id,
                  hint: `pack (${entry.members?.length ?? 0} members) [${entry.delivery}]`,
                });
              }
            } else if (!flags.unpromote && !flags["from-pack"]) {
              choices.push({
                label: sanitizeTerminalLine(entry.publicName),
                value: entry.publicName,
                hint: `${sanitizeTerminalLine(entry.id)} [${entry.mode}/${entry.delivery}]`,
              });
            }
          }

          if (choices.length === 0) {
            stdout(
              dim(
                `No matching kask-managed skills active in ${status.global ? "~/.agents/skills" : formatTerminalValue(displayPath(status.scopeRoot))}.`,
              ),
            );

            return {
              scopeRoot: status.scopeRoot,
              global: status.global,
              deactivated: [],
              removedPaths: [],
            };
          }

          targets = await multifilter({
            message: "Select skills or packs to deactivate",
            placeholder: "Type to filter active skills...",
            choices,
            required: true,
          });
        }

        const result = await unuseTargets(targets, {
          projectDir: flags.project,
          global: flags.global,
          unpromote: flags.unpromote,
          fromPack: flags["from-pack"],
          force: flags.force,
        });

        stdout(
          `${green("Deactivated")} ${result.deactivated.map((item) => sanitizeTerminalLine(displayRepo(item))).join(", ")}`,
        );

        if (result.removedPaths.length > 0) {
          stdout(
            dim(
              `  Removed ${result.removedPaths.map((p) => formatTerminalValue(displayPath(p))).join(", ")}`,
            ),
          );
        }

        return result;
      }),
);

export const upgradeCommand = defineCommand(
  "upgrade",
  {
    description:
      "Advance project pinned digests to match the latest vault catalog and rebuild packs",
  },
  (cmd) =>
    cmd
      .use(confirmation, nextSteps)
      .flags({
        diff: {
          type: "boolean",
          description: "Show file-level changes for updated skills",
        },
        "dry-run": {
          type: "boolean",
          description: "Preview pin upgrades without modifying the project",
        },
        global: {
          type: "boolean",
          short: "g",
          description: "Upgrade global ~/.agents/skills-lock.json",
        },
        project: {
          type: "path",
          description: "Target project directory",
        },
        force: {
          type: "boolean",
          description: "Overwrite locally modified destinations",
        },
      })
      .output(declareOutput<Record<string, unknown>>())
      .action(async ({ flags, ctx, stdout, stderr }) => {
        if (!flags["dry-run"] && canGuide(flags)) {
          const preview = await syncProject({
            projectDir: flags.project,
            global: flags.global,
            diff: flags.diff,
            dryRun: true,
            force: flags.force,
          });

          if (preview.changes.length === 0) {
            stdout(green("Project skills are already up to date with the vault."));

            return preview;
          }

          stderr(bold("Pending pin upgrades:"));

          printSyncChanges(preview.changes, true, stderr);

          const ask = await ctx.confirm;

          await ask(
            `Upgrade ${preview.changes.length} pinned skill${preview.changes.length === 1 ? "" : "s"} in ${flags.global ? "~/.agents/skills" : formatTerminalValue(displayPath(preview.scopeRoot))}?`,
          );
        }

        const result = await syncProject({
          projectDir: flags.project,
          global: flags.global,
          diff: flags.diff,
          dryRun: flags["dry-run"],
          force: flags.force,
        });

        for (const warning of result.warnings) {
          stderr(yellow(`warning: ${formatTerminalValue(warning)}`));
        }

        if (result.changes.length === 0) {
          stdout(green("Project skills are already up to date with the vault."));

          return result;
        }

        printSyncChanges(result.changes, Boolean(flags["dry-run"]), stdout);

        if (
          canGuide(flags) &&
          flags["dry-run"] &&
          (flags.project === undefined || isTerminalSafeArg(flags.project))
        ) {
          const steps = await ctx.nextSteps;

          steps.add(
            upgradeCommand,
            {
              flags: {
                ...(flags.diff ? { diff: true } : {}),
                ...(flags.global ? { global: true } : {}),
                ...(flags.project ? { project: flags.project } : {}),
              },
            },
            "Apply these pin upgrades",
          );
        }

        return result;
      }),
);
