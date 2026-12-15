import { declareOutput, defineCommand } from "@crustjs/core";
import { confirmation, nextSteps } from "@crustjs/extensions";
import { MCP_CLIENTS, renderClaudeAddCommand, renderClientConfig } from "@crustjs/mcp";
import { multiselect } from "@crustjs/prompts";
import { bold, dim, green, table, yellow } from "@crustjs/style";
import { formatTerminalValue, sanitizeTerminalLine } from "../core/text";
import { serveKaskMcpStdio } from "../mcp/index";
import { runMigrate, type MigrateReport } from "../migrate/index";
import { resolveMcpLaunch } from "../setup/mcp";
import { canGuide, isTerminalSafeArg } from "./interactive";

type MigrateChoice = "apply" | "clean-links";

function printMigrateReport(report: MigrateReport, writeLine: (line: string) => void) {
  writeLine(
    `${bold("Migration mode:")} ${report.mode}${report.cleanLinks ? " + clean-links" : ""}`,
  );

  if (report.discoveredLockfiles.length > 0) {
    writeLine("");

    writeLine(bold("Discovered legacy lockfiles:"));

    for (const lf of report.discoveredLockfiles) {
      writeLine(
        `  - [${sanitizeTerminalLine(lf.format)}] ${formatTerminalValue(lf.path)} (${lf.entries.length} entry/entries)`,
      );
    }
  }

  if (report.items.length === 0) {
    writeLine(dim("No unmanaged skill directories found to migrate."));
  } else {
    writeLine("");

    const rows = report.items.map((item) => {
      const cleanReason = formatTerminalValue(item.reason);

      return [
        formatTerminalValue(item.name),
        item.scope,
        item.action,
        sanitizeTerminalLine(item.destinationRepoKey ?? "-"),
        cleanReason.length > 64 ? `${cleanReason.slice(0, 61)}...` : cleanReason,
      ];
    });

    writeLine(table(["Skill", "Scope", "Action", "Destination", "Notes"], rows, { border: false }));
  }

  if (report.legacyLinks.length > 0) {
    writeLine("");

    writeLine(bold(`Legacy/dangling agent symlinks (${report.legacyLinks.length}):`));

    const byAgent = new Map<string, { dangling: number; live: number }>();

    for (const link of report.legacyLinks) {
      const counts = byAgent.get(link.agent) ?? { dangling: 0, live: 0 };

      if (link.dangling) {
        counts.dangling++;
      } else {
        counts.live++;
      }

      byAgent.set(link.agent, counts);
    }

    if (report.legacyLinks.length > 20) {
      for (const [agent, counts] of [...byAgent.entries()].sort((a, b) =>
        a[0].localeCompare(b[0]),
      )) {
        const parts: string[] = [];

        if (counts.dangling > 0) parts.push(`${counts.dangling} dangling`);

        if (counts.live > 0) parts.push(`${counts.live} global-link`);

        writeLine(`  - [${agent}] ${parts.join(", ")}`);
      }

      writeLine(
        dim(
          "  Run `kask migrate --dry-run --json` for the full list, or `kask migrate --clean-links` to remove dangling links.",
        ),
      );
    } else {
      for (const link of report.legacyLinks) {
        const tag = link.dangling ? yellow("dangling") : dim("global-link");

        writeLine(
          `  - [${sanitizeTerminalLine(link.agent)}] ${formatTerminalValue(link.linkPath)} -> ${formatTerminalValue(link.target)} (${tag})`,
        );
      }
    }
  }

  if (report.mode === "dry-run" && report.items.some((i) => i.action === "import-local")) {
    writeLine("");

    writeLine(
      dim(
        "Dry-run complete (no files changed). Re-run with `kask migrate --apply` to import into vault.",
      ),
    );
  } else if (report.mode === "apply") {
    writeLine("");

    writeLine(
      `${green("Applied migration:")} ${report.applied.imported.length} imported, ${report.applied.alreadyPresent.length} already in vault, ${report.applied.skipped.length} skipped.`,
    );
  }

  if (report.cleanLinks) {
    writeLine(
      `${green("Cleaned links:")} removed ${report.applied.cleanedLinks.length} dangling symlink(s).`,
    );
  }
}

export const migrateCommand = defineCommand(
  "migrate",
  {
    description:
      "Inventory-first migration from Vercel .skill-lock.json, Sentry agents.toml, and unmanaged skills (guided in a terminal)",
    examples: [
      "kask migrate",
      "kask migrate --dry-run",
      "kask migrate --apply",
      "kask migrate --clean-links",
    ],
  },
  (cmd) =>
    cmd
      .use(confirmation, nextSteps)
      .flags({
        "dry-run": {
          type: "boolean",
          description:
            "Preview migration inventory and plan without modifying disk (default when --apply is omitted)",
        },
        apply: {
          type: "boolean",
          description:
            "Import observed unmanaged skills into the immutable vault store (preserves originals)",
        },
        "clean-links": {
          type: "boolean",
          description:
            "Remove dangling legacy agent symlinks across ~/.claude/skills, ~/.cursor/skills, etc.",
        },
        "include-external": {
          type: "boolean",
          description:
            "Also snapshot externally managed symlinks (pointing outside ~/.agents and ~/.kask) into the vault",
        },
        project: {
          type: "path",
          description: "Optional project directory to include in migration scan",
        },
      })
      .output(declareOutput<Record<string, unknown>>())
      .action(async ({ flags, ctx, stdout, stderr }) => {
        const hasExplicitMode = Boolean(flags["dry-run"] || flags.apply || flags["clean-links"]);

        if (!hasExplicitMode && canGuide(flags)) {
          const preview = await runMigrate({
            projectDir: flags.project,
            dryRun: true,
            includeExternal: flags["include-external"],
          });

          const importableCount = preview.items.filter((i) => i.action === "import-local").length;
          const danglingCount = preview.legacyLinks.filter((l) => l.dangling).length;

          if (importableCount === 0 && danglingCount === 0) {
            printMigrateReport(preview, stdout);

            return preview;
          }

          printMigrateReport(preview, stderr);

          const choices: Array<{ label: string; value: MigrateChoice; hint: string }> = [];
          const defaults: MigrateChoice[] = [];

          if (importableCount > 0) {
            choices.push({
              label: `Import ${importableCount} unmanaged skill${importableCount === 1 ? "" : "s"} into ~/.kask/ vault`,
              value: "apply",
              hint: "preserves originals on disk; stores immutable snapshots under _local/",
            });

            defaults.push("apply");
          }

          if (danglingCount > 0) {
            choices.push({
              label: `Remove ${danglingCount} dangling legacy agent symlink${danglingCount === 1 ? "" : "s"}`,
              value: "clean-links",
              hint: "removes broken symlinks only",
            });

            if (importableCount === 0) {
              defaults.push("clean-links");
            }
          }

          const selected = await multiselect<MigrateChoice>({
            message: "Select migration actions to apply (or submit empty to keep dry-run only)",
            choices,
            default: defaults,
          });

          if (selected.length === 0) {
            printMigrateReport(preview, stdout);

            return preview;
          }

          const doApply = selected.includes("apply");
          const doCleanLinks = selected.includes("clean-links");

          const actionSummary = [
            doApply ? `import ${importableCount} skill(s)` : null,
            doCleanLinks ? `clean ${danglingCount} dangling symlink(s)` : null,
          ]
            .filter(Boolean)
            .join(" and ");

          const ask = await ctx.confirm;

          await ask(`Proceed to ${actionSummary}?`);

          const report = await runMigrate({
            projectDir: flags.project,
            apply: doApply,
            cleanLinks: doCleanLinks,
            includeExternal: flags["include-external"],
          });

          printMigrateReport(report, stdout);

          return report;
        }

        const report = await runMigrate({
          projectDir: flags.project,
          apply: flags.apply,
          dryRun: flags["dry-run"],
          cleanLinks: flags["clean-links"],
          includeExternal: flags["include-external"],
        });

        printMigrateReport(report, stdout);

        if (canGuide(flags) && (flags.project === undefined || isTerminalSafeArg(flags.project))) {
          const steps = await ctx.nextSteps;

          const baseFlags = {
            ...(flags.project ? { project: flags.project } : {}),
            ...(flags["include-external"] ? { "include-external": true } : {}),
          };

          if (report.mode === "dry-run" && report.items.some((i) => i.action === "import-local")) {
            steps.add(
              migrateCommand,
              { flags: { ...baseFlags, apply: true } },
              "Import unmanaged skills into the immutable vault",
            );
          }

          if (!report.cleanLinks && report.legacyLinks.some((l) => l.dangling)) {
            steps.add(
              migrateCommand,
              { flags: { ...baseFlags, "clean-links": true } },
              "Remove dangling legacy agent symlinks",
            );
          }
        }

        return report;
      }),
);

export function createMcpCommand(version: string) {
  return defineCommand(
    "mcp",
    {
      description: "Serve kask's 6 direct MCP tools over stdio",
      examples: ["kask mcp", "kask mcp --allow-root ~/workspace", "kask mcp config --agent claude"],
    },
    (cmd) =>
      cmd
        .flags({
          "allow-root": {
            type: "path",
            multiple: true,
            description:
              "Allowed root directory for project operations (repeatable; defaults to launch cwd)",
          },
        })
        .command(
          "config",
          {
            description: "Print MCP agent configuration JSON for Claude, Cursor, or VS Code",
          },
          (sub) =>
            sub
              .flags({
                agent: {
                  type: "string",
                  choices: MCP_CLIENTS,
                  default: "claude",
                  description: "Agent whose MCP configuration format to print",
                },
                "allow-root": {
                  type: "path",
                  multiple: true,
                  description: "Include --allow-root flag(s) in generated MCP launch args",
                },
              })
              .output(declareOutput<Record<string, unknown>>())
              .action(async ({ flags, stdout, stderr }) => {
                const baseLaunch = await resolveMcpLaunch(process.env);

                const extraArgs: string[] = [];

                for (const root of flags["allow-root"] ?? []) {
                  extraArgs.push("--allow-root", root);
                }

                const launch = {
                  command: baseLaunch.command,
                  args: [...baseLaunch.args, ...extraArgs],
                };

                const rendered = renderClientConfig(flags.agent, "kask", launch);

                stdout(rendered);

                if (flags.agent === "claude") {
                  stderr(`Or run: ${renderClaudeAddCommand("kask", launch)}`);
                }

                try {
                  return JSON.parse(rendered) as Record<string, unknown>;
                } catch {
                  return { agent: flags.agent, config: rendered, launch };
                }
              }),
        )
        .action(async ({ flags }) => {
          await serveKaskMcpStdio({
            version,
            allowRoots: flags["allow-root"],
            cwd: process.cwd(),
            env: process.env,
          });
        }),
  );
}
