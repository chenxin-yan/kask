import { defineCommand } from "crustjs";
import { nextSteps } from "crustjs/extensions";
import { canPrompt, multifilter, select } from "@crustjs/prompts";
import { bold, cyan, green, yellow } from "@crustjs/style";
import { KaskError, throwIfAborted } from "../core/errors";
import { formatTerminalIdentifier, formatTerminalValue } from "../core/text";
import { useTargets } from "../project/use";
import { addToVault } from "../vault/add";
import { useCommand } from "./activate";
import { inspectCommand } from "./browse";
import { canGuide, isJsonOutput, isTerminalSafeArg, truncateHint } from "./interactive";
import { displayRepo, formatRows, plural, printActivation, startSpinner } from "./output";
import type { RouterStrategy } from "../types";

export const addCommand = defineCommand(
  "add",
  {
    description: "Fetch a skill repository or local skill directory into the passive vault",
    examples: [
      "kask add vercel-labs/agent-skills",
      "kask add anthropics/skills -s frontend-design --use",
      "kask add anthropics/skills --pick",
      "kask add ./local-skill --use",
    ],
  },
  (cmd) =>
    cmd
      .use(nextSteps)
      .args({
        name: "source",
        type: "string",
        required: true,
        question:
          "Skill repository (owner/repo, git URL), local path, or well-known skills site URL",
        description:
          "Repository (owner/repo, host/owner/repo, git URL), local path, or site/subpath URL publishing /.well-known/agent-skills/, optionally @ref and #skill",
      })
      .flags({
        skill: {
          type: "string",
          short: "s",
          multiple: true,
          description: "Specific skill name(s) or glob pattern(s) to fetch from the repository",
        },
        exclude: {
          type: "string",
          multiple: true,
          description:
            "Skill name(s) or glob pattern(s) to exclude (takes precedence over --skill and --all)",
        },
        all: {
          type: "boolean",
          description: "Fetch all skills in the repository and follow new skills on update",
        },
        pick: {
          type: "boolean",
          description: "Interactively pick which skills to fetch from a multi-skill repository",
        },
        use: {
          type: "boolean",
          short: "u",
          description:
            "Also activate the added skill(s) in the current project (or globally with -g)",
        },
        global: {
          type: "boolean",
          short: "g",
          description: "Also activate globally in ~/.agents/skills/ (implies --use)",
        },
        copy: {
          type: "boolean",
          description: "Materialize copied skill directories when activating with --use",
        },
        flat: {
          type: "boolean",
          description: "Activate whole repo as individual flat skills when combined with --use",
        },
        pack: {
          type: "boolean",
          description:
            "Activate whole repo as a router pack (--pack=generate or --pack=upstream) when combined with --use",
        },
        "pack-strategy": {
          type: "string",
          choices: ["generate", "upstream"] as const,
          description: "Router pack strategy (generate or upstream)",
        },
        manual: {
          type: "boolean",
          description:
            "Wrap skill to disable model auto-invocation (explicit user invocation only) when combined with --use",
        },
        name: {
          type: "string",
          description: "Override public skill or router pack name when activating with --use",
        },
        project: {
          type: "path",
          description: "Target project directory when activating with --use",
        },
        "allow-untrusted": {
          type: "boolean",
          description: "Bypass strict trust policy for this source",
        },
        force: {
          type: "boolean",
          description: "Overwrite unowned or modified files if activating with --use",
        },
      })
      .action(async ({ args, flags, ctx, stdout, stderr, signal }) => {
        if (!flags.use && !flags.global) {
          const activationOnlyFlags = [
            flags.copy ? "--copy" : null,
            flags.flat ? "--flat" : null,
            flags.pack ? "--pack" : null,
            flags["pack-strategy"] ? "--pack-strategy" : null,
            flags.manual ? "--manual" : null,
            flags.name ? "--name" : null,
            flags.project ? "--project" : null,
            flags.force ? "--force" : null,
          ].filter((f): f is string => f !== null);

          if (activationOnlyFlags.length > 0) {
            throw new KaskError(
              "INVALID_ARGS",
              `Flag(s) ${activationOnlyFlags.join(", ")} only apply when activating skills. Combine them with --use (or -g).`,
            );
          }
        }

        if (flags.pick) {
          if (isJsonOutput(flags)) {
            throw new KaskError(
              "INVALID_ARGS",
              "`--pick` is interactive and cannot be combined with `--json`. Pass `-s <skill>` or `--all` instead.",
            );
          }

          if (!canPrompt()) {
            throw new KaskError(
              "INVALID_ARGS",
              "`--pick` requires an interactive terminal (TTY). Pass `-s <skill>` or `--all` instead.",
            );
          }
        }

        const fetching = startSpinner(flags, `Fetching ${args.source}`);
        const fetched = `Fetched ${args.source}`;

        let result: Awaited<ReturnType<typeof addToVault>>;

        try {
          result = await addToVault(args.source, {
            skills: flags.skill,
            exclude: flags.exclude,
            all: flags.all,
            allowUntrusted: flags["allow-untrusted"],
            signal,
            pickSkills:
              flags.pick || (canGuide(flags) && !flags.all)
                ? async (available) => {
                    fetching?.stop("success", fetched);

                    const mode = flags.pick
                      ? "choose"
                      : await select({
                          message: `${formatTerminalValue(displayRepo(args.source))} has ${available.length} skills`,
                          choices: [
                            {
                              label: `Add all ${available.length} skills`,
                              value: "all" as const,
                              hint: "also picks up new skills on `kask update`",
                            },
                            { label: "Choose skills…", value: "choose" as const },
                          ],
                        });

                    if (mode === "all") return "all";

                    return multifilter({
                      message: `Select skills to add from ${formatTerminalValue(args.source)}`,
                      placeholder: "Type to filter, space to select, enter to confirm",
                      choices: available.map((s) => ({
                        label: formatTerminalIdentifier(s.name),
                        value: s.name,
                        hint: truncateHint(s.description),
                      })),
                      required: true,
                    });
                  }
                : undefined,
          });
        } catch (error) {
          fetching?.stop("error");

          throw error;
        }

        fetching?.stop("success", fetched);

        throwIfAborted(signal);

        for (const warning of result.warnings) {
          stderr(yellow(`warning: ${formatTerminalValue(warning)}`));
        }

        if (!isJsonOutput(flags)) {
          stdout(
            `${green("Added")} ${plural(result.addedSkills.length, "skill")} from ${bold(formatTerminalValue(displayRepo(result.repoKey)))}`,
          );

          stdout(
            formatRows(
              result.addedSkills.map((s) => [
                s.hasScripts
                  ? `${cyan(formatTerminalIdentifier(s.name))} ${yellow("scripts")}`
                  : cyan(formatTerminalIdentifier(s.name)),
                s.description,
              ]),
            ),
          );
        }

        let activation: Awaited<ReturnType<typeof useTargets>> | undefined;

        if (flags.use || flags.global) {
          throwIfAborted(signal);

          const targets = result.wholeRepoSelected
            ? [result.repoKey]
            : result.addedSkills.map((s) => `${result.repoKey}#${s.name}`);

          const packOpt: boolean | RouterStrategy | undefined = flags["pack-strategy"]
            ? flags["pack-strategy"]
            : flags.pack
              ? true
              : undefined;

          activation = await useTargets(targets, {
            projectDir: flags.project,
            global: flags.global,
            copy: flags.copy,
            flat: flags.flat,
            pack: packOpt,
            manual: flags.manual,
            name: flags.name,
            force: flags.force,
          });

          for (const warning of activation.warnings) {
            stderr(yellow(`warning: ${formatTerminalValue(warning)}`));
          }
        } else if (canGuide(flags) && isTerminalSafeArg(result.repoKey)) {
          const steps = await ctx.nextSteps;

          const scriptedSkill = result.addedSkills.find((s) => s.hasScripts);

          if (scriptedSkill && isTerminalSafeArg(scriptedSkill.name)) {
            steps.add(
              inspectCommand,
              { args: { ref: `${result.repoKey}#${scriptedSkill.name}` } },
              "Review bundled scripts before activating",
            );
          }

          if (result.addedSkills.length > 1 && result.wholeRepoSelected) {
            steps.add(
              useCommand,
              { args: { targets: [result.repoKey] }, flags: { pack: true } },
              "Activate this repository in a project as a router pack",
            );
          } else if (result.addedSkills[0] && isTerminalSafeArg(result.addedSkills[0].name)) {
            steps.add(
              useCommand,
              { args: { targets: [`${result.repoKey}#${result.addedSkills[0].name}`] } },
              "Activate in the current project",
            );
          }
        }

        return {
          ...result,
          ...(activation ? { activation } : {}),
        };
      })
      .print((result, { stdout }) => {
        if (result.activation) printActivation(result.activation, stdout);
      }),
);
