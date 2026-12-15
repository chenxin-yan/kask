import { declareOutput, defineCommand, defineContext, defineExtension } from "@crustjs/core";
import { bold, dim, green, red, yellow } from "@crustjs/style";
import { KaskError } from "../core/errors";
import { formatTerminalValue } from "../core/text";
import {
  parseIntervalSeconds,
  runVaultAutoLoop,
  runVaultAutoPass,
  type VaultAutoPassResult,
  type VaultAutoSummary,
} from "../vault/auto";
import { isJsonOutput } from "./interactive";
import { displayRepo, printVaultUpdateDiff, shortCommit } from "./output";

const rawOutputContext = defineContext("rawOutput").setup(() => ({
  writeStdoutLine: (_line: string) => {},
}));

export const rawOutput = defineExtension("kask:raw-output").factory((extension) =>
  extension
    .use(rawOutputContext)
    .provide(rawOutputContext())
    .setup(async (context) => {
      const target = await context.ctx.rawOutput;

      target.writeStdoutLine = (line: string) => {
        context.stdout(line);
      };
    }),
);

function printAutoPass(
  pass: VaultAutoPassResult,
  writeOut: (line: string) => void,
  writeErr: (line: string) => void,
) {
  const stamp = dim(`[pass ${pass.pass} · ${pass.checkedAt}]`);

  for (const warning of pass.warnings) {
    writeErr(yellow(`warning: ${formatTerminalValue(warning)}`));
  }

  for (const err of pass.errors) {
    writeErr(
      `${stamp} ${red("error")} ${bold(formatTerminalValue(displayRepo(err.repoKey)))}: ${formatTerminalValue(err.error)}`,
    );
  }

  if (pass.repos.length === 0) {
    if (pass.errors.length === 0) {
      writeOut(`${stamp} ${dim("No repositories in vault.")}`);
    }

    return;
  }

  const available = pass.repos.filter((r) => r.status === "update-available");

  if (!pass.applied) {
    if (available.length === 0 && pass.errors.length === 0) {
      writeOut(`${stamp} ${green("Vault is up to date")} (${pass.repos.length} repo(s) checked).`);

      return;
    }

    for (const repo of available) {
      const target = repo.latestSha ? ` -> ${shortCommit(repo.latestSha)}` : "";

      writeOut(
        `${stamp} ${yellow("update available")} ${bold(formatTerminalValue(displayRepo(repo.repoKey)))} ${dim(`${repo.currentShas.map(shortCommit).join(", ")}${target}`)}`,
      );
    }

    return;
  }

  if (pass.updates.length === 0 && pass.errors.length === 0 && !pass.interrupted) {
    writeOut(`${stamp} ${green("Vault is up to date")} (${pass.repos.length} repo(s) checked).`);

    return;
  }

  for (const u of pass.updates) {
    printVaultUpdateDiff(u, writeOut, { prefix: `${stamp} ` });
  }

  if (pass.interrupted) {
    writeErr(`${stamp} ${dim("Interrupted before completing all repository updates.")}`);
  }
}

export const vaultAutoCommand = defineCommand(
  "auto",
  {
    description:
      "Check or update remote vault snapshots once or on a periodic --interval without mutating pinned projects (plain local folders are skipped)",
    examples: [
      "kask vault auto",
      "kask vault auto --apply",
      "kask vault auto --interval 6h",
      "kask vault auto --apply --interval 24h",
    ],
  },
  (cmd) =>
    cmd
      .use(rawOutput)
      .args({
        name: "repo",
        type: "string",
        description: "Optional repository to check or update (defaults to all vault repos)",
      })
      .flags({
        apply: {
          type: "boolean",
          description:
            "Apply detected updates to ~/.kask/ (vault-only; pinned projects are never modified)",
        },
        interval: {
          type: "string",
          description:
            "Run continuously on this cadence (e.g. 60s, 30m, 6h, 24h, or seconds; omit to run one pass)",
        },
        diff: {
          type: "boolean",
          description: "Show file-level changes when --apply updates skills",
        },
        "allow-untrusted": {
          type: "boolean",
          description: "Bypass strict trust policy when --apply updates skills",
        },
      })
      .output(declareOutput<VaultAutoPassResult | undefined>())
      .action(async ({ args, flags, ctx, stdout, stderr, signal, exitCode }) => {
        const apply = flags.apply === true;
        const jsonMode = isJsonOutput(flags);

        if (flags.diff && !apply) {
          throw new KaskError("INVALID_ARGS", "`--diff` requires `--apply`.");
        }

        if (flags["allow-untrusted"] && !apply) {
          throw new KaskError("INVALID_ARGS", "`--allow-untrusted` requires `--apply`.");
        }

        if (flags.interval === undefined) {
          const pass = await runVaultAutoPass({
            pass: 1,
            repoFilter: args.repo,
            apply,
            diff: flags.diff,
            allowUntrusted: flags["allow-untrusted"],
            signal,
          });

          if (!jsonMode) {
            printAutoPass(pass, stdout, stderr);

            if (
              !apply &&
              pass.repos.some((r) => r.status === "update-available") &&
              pass.errors.length === 0
            ) {
              stdout(
                dim(
                  "Preview pass complete. Pass --apply to update ~/.kask/, or --interval 6h to run periodically.",
                ),
              );
            } else if (apply && pass.updates.length > 0) {
              stdout(
                dim(
                  "Pinned projects were not modified. Run `kask upgrade` inside a project to advance its pins.",
                ),
              );
            }
          }

          if (pass.errors.length > 0) {
            exitCode(1);
          }

          return pass;
        }

        const intervalSeconds = parseIntervalSeconds(flags.interval);

        const rawOut = await ctx.rawOutput;

        const loop = runVaultAutoLoop({
          repoFilter: args.repo,
          apply,
          intervalSeconds,
          diff: flags.diff,
          allowUntrusted: flags["allow-untrusted"],
          signal,
        });

        let summary: VaultAutoSummary;

        while (true) {
          const step = await loop.next();

          if (step.done) {
            summary = step.value;

            break;
          }

          if (jsonMode) {
            rawOut.writeStdoutLine(JSON.stringify({ type: "event", data: step.value }));
          } else {
            printAutoPass(step.value, stdout, stderr);
          }
        }

        if (jsonMode) {
          rawOut.writeStdoutLine(JSON.stringify({ type: "result", data: summary }));
        } else if (apply && summary.totalUpdated > 0) {
          stdout(
            dim(
              "Pinned projects were not modified. Run `kask upgrade` inside a project to advance its pins.",
            ),
          );
        }

        return undefined;
      }),
);
