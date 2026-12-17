import { table } from "@crustjs/format";
import { defineCommand } from "crustjs";
import { nextSteps } from "crustjs/extensions";
import { bold, cyan, dim, green, red, yellow } from "@crustjs/style";
import { formatTerminalValue, sanitizeTerminalLine } from "../core/text";
import { runDoctor } from "../project/doctor";
import { getProjectStatus } from "../project/status";
import { installFromLockfile } from "../project/sync";
import { upgradeCommand, useCommand } from "./activate";
import { searchCommand } from "./browse";
import { canGuide, isTerminalSafeArg } from "./interactive";
import { agentName, displayRepo, homePath, plural, withSpinner } from "./output";

export const installCommand = defineCommand(
  "install",
  {
    aliases: ["i"],
    description:
      "Restore project skills cleanly from .agents/skills-lock.json (even with an empty vault)",
  },
  (cmd) =>
    cmd
      .flags({
        frozen: {
          type: "boolean",
          description:
            "Fail if lockfile is missing or tree digests mismatch; never rewrite lockfile",
        },
        global: {
          type: "boolean",
          short: "g",
          description: "Restore global ~/.agents/skills-lock.json",
        },
        project: {
          type: "path",
          description: "Target project directory",
        },
        force: {
          type: "boolean",
          description: "Overwrite unowned or modified destination paths",
        },
      })
      .action(async ({ flags, stderr, signal }) => {
        const result = await withSpinner(
          flags,
          { running: "Restoring skills from lockfile", done: "Restored skills from lockfile" },
          () =>
            installFromLockfile({
              projectDir: flags.project,
              global: flags.global,
              frozen: flags.frozen,
              force: flags.force,
              signal,
            }),
        );

        for (const warning of result.warnings) {
          stderr(yellow(`warning: ${formatTerminalValue(warning)}`));
        }

        return result;
      })
      .print((result, { stdout }) => {
        stdout(
          `${green("Installed")} ${result.restored.length} entr${result.restored.length === 1 ? "y" : "ies"} (${result.fetchedTrees.length} fetched into store).`,
        );

        if (result.adapters.length > 0) {
          stdout(dim(`Also linked for ${result.adapters.map(agentName).join(", ")}`));
        }
      }),
);

export const statusCommand = defineCommand(
  "status",
  {
    description:
      "Show active project skills, activation modes, linked adapters, and drift vs vault",
  },
  (cmd) =>
    cmd
      .use(nextSteps)
      .flags({
        global: {
          type: "boolean",
          short: "g",
          description: "Show global ~/.agents/skills status",
        },
        project: {
          type: "path",
          description: "Target project directory",
        },
      })
      .action(async ({ flags, ctx }) => {
        const report = await getProjectStatus({
          projectDir: flags.project,
          global: flags.global,
        });

        if (canGuide(flags)) {
          const steps = await ctx.nextSteps;

          const projectSafe = flags.project === undefined || isTerminalSafeArg(flags.project);

          const hasBehind = report.entries.some((e) => e.drift === "behind-vault");

          if (hasBehind && projectSafe) {
            steps.add(
              upgradeCommand,
              {
                flags: {
                  diff: true,
                  ...(flags.global ? { global: true } : {}),
                  ...(flags.project ? { project: flags.project } : {}),
                },
              },
              "Review and upgrade skills that are behind the vault",
            );
          } else if (report.entries.length === 0 && !flags.global) {
            steps.add(searchCommand, undefined, "Search the local vault for relevant skills");

            if (projectSafe) {
              steps.add(
                useCommand,
                flags.project ? { flags: { project: flags.project } } : undefined,
                "Pick vault skills interactively",
              );
            }
          }
        }

        return report;
      })
      .print((report, { stdout }) => {
        stdout(
          report.global
            ? `${bold("Global")} ${dim("~/.agents/skills")}`
            : `${bold("Project")} ${dim(formatTerminalValue(homePath(report.scopeRoot)))}`,
        );

        if (report.adapters.length > 0) {
          stdout(dim(`Also linked for ${report.adapters.map(agentName).join(", ")}`));
        }

        if (report.entries.length === 0) {
          stdout(dim("No kask-managed skills yet."));
        } else {
          const rows = report.entries.map((e) => ({
            Name: cyan(sanitizeTerminalLine(e.publicName)),
            Type: [
              e.kind === "pack" ? "router pack" : e.kind,
              e.mode === "manual" ? "manual only" : "",
              e.delivery === "copy" ? "copied" : "",
            ]
              .filter(Boolean)
              .join(" · "),
            Status:
              e.drift === "in-sync"
                ? green("in sync")
                : e.drift === "behind-vault"
                  ? yellow("behind vault")
                  : dim("not in vault"),
            Source: e.members
              ? dim(
                  `${plural(e.members.length, "skill")}, ${e.members.filter((m) => m.promoted).length} promoted`,
                )
              : dim(sanitizeTerminalLine(displayRepo(e.id))),
          }));

          stdout("");

          stdout(table(rows, { columns: ["Name", "Type", "Status", "Source"] }));
        }

        if (report.external.length > 0) {
          stdout("");

          stdout(bold("External (unmanaged):"));

          for (const ext of report.external) {
            const detail =
              ext.kind === "symlink"
                ? `symlink -> ${formatTerminalValue(ext.target ?? "")}${ext.dangling ? " (dangling)" : ""}`
                : "directory";

            stdout(`  - ${formatTerminalValue(ext.name)} (${dim(detail)})`);
          }
        }
      }),
);

export const doctorCommand = defineCommand(
  "doctor",
  {
    description:
      "Read-only diagnostic checking spec compliance, dangling links, ownership conflicts, and drift",
  },
  (cmd) =>
    cmd
      .use(nextSteps)
      .flags({
        global: {
          type: "boolean",
          short: "g",
          description: "Diagnose global ~/.agents/skills scope",
        },
        project: {
          type: "path",
          description: "Target project directory",
        },
      })
      .action(async ({ flags, ctx, exitCode }) => {
        const report = await runDoctor({
          projectDir: flags.project,
          global: flags.global,
        });

        if (!report.ok) {
          if (
            canGuide(flags) &&
            (flags.project === undefined || isTerminalSafeArg(flags.project))
          ) {
            const steps = await ctx.nextSteps;

            const scopeFlags = {
              ...(flags.global ? { global: true } : {}),
              ...(flags.project ? { project: flags.project } : {}),
            };

            steps.add(statusCommand, { flags: scopeFlags }, "Inspect active project skill status");

            steps.add(
              installCommand,
              { flags: scopeFlags },
              "Reconcile links from .agents/skills-lock.json",
            );
          }

          exitCode(1);
        }

        return report;
      })
      .print((report, { stdout }) => {
        if (report.issues.length === 0) {
          stdout(
            `${green("Doctor passed")}: checked ${report.summary.checkedSkills} vault skill(s) and ${report.summary.checkedLinks} managed path(s) with no issues.`,
          );
        } else {
          for (const issue of report.issues) {
            const tag =
              issue.severity === "error"
                ? red(`[error:${issue.category}]`)
                : yellow(`[warn:${issue.category}]`);

            stdout(`${tag} ${formatTerminalValue(issue.message)}`);
          }

          stdout(
            dim(
              `Summary: ${report.summary.errors} error(s), ${report.summary.warnings} warning(s).`,
            ),
          );
        }
      }),
);
