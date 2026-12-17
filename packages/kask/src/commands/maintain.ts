import { table } from "@crustjs/format";
import { defineCommand } from "crustjs";
import { confirmation, nextSteps } from "crustjs/extensions";
import { multifilter } from "@crustjs/prompts";
import { dim, green, yellow } from "@crustjs/style";
import { resolveVaultRef } from "../core/addressing";
import { KaskError } from "../core/errors";
import { formatTerminalValue } from "../core/text";
import { runGarbageCollect } from "../project/gc";
import { getOwn } from "../schemas";
import { restoreVault } from "../vault/batch-fetch";
import { readVaultLock } from "../vault/catalog";
import { checkVaultUpdates, removeFromVault, updateVault } from "../vault/maintain";
import { upgradeCommand } from "./activate";
import { buildVaultTargetChoices, canGuide, isTerminalSafeArg } from "./interactive";
import { displayRepo, printVaultUpdateDiff, shortCommit, withSpinner } from "./output";
import { vaultAutoCommand } from "./vault-auto";

export const outdatedCommand = defineCommand(
  "outdated",
  {
    description: "Check vault repositories for newer upstream commits without downloading trees",
  },
  (cmd) =>
    cmd
      .use(nextSteps)
      .args({
        name: "repo",
        type: "string",
        description: "Optional repository to check (defaults to all vault repos)",
      })
      .action(async ({ args, flags, ctx, signal }) => {
        const results = await withSpinner(
          flags,
          { running: "Checking upstream for updates", done: "Checked upstream for updates" },
          () => checkVaultUpdates(args.repo, process.env, { signal }),
        );

        if (
          canGuide(flags) &&
          results.some((r) => r.status === "update-available") &&
          (args.repo === undefined || isTerminalSafeArg(args.repo))
        ) {
          const steps = await ctx.nextSteps;

          steps.add(
            updateCommand,
            {
              ...(args.repo ? { args: { repo: args.repo } } : {}),
              flags: { diff: true },
            },
            "Update vault snapshots and inspect file diffs",
          );
        }

        return { repos: results };
      })
      .print(({ repos: results }) => {
        if (results.length === 0) return dim("No repositories in vault.");

        const rows = results.map((r) => ({
          Repository: formatTerminalValue(displayRepo(r.repoKey)),
          Ref: formatTerminalValue(r.ref),
          Status:
            r.status === "update-available"
              ? yellow("update available")
              : r.status === "up-to-date"
                ? green("up to date")
                : dim(formatTerminalValue(r.status)),
          Commit: dim(
            r.status === "update-available" && r.latestSha
              ? `${r.currentShas.map(shortCommit).join(", ")} → ${shortCommit(r.latestSha)}`
              : r.currentShas.map(shortCommit).join(", "),
          ),
        }));

        return table(rows, { columns: ["Repository", "Ref", "Status", "Commit"] });
      }),
);

export const updateCommand = defineCommand(
  "update",
  {
    description: "Update vault catalog snapshots from upstream without mutating pinned projects",
  },
  (cmd) =>
    cmd
      .use(nextSteps)
      .args({
        name: "repo",
        type: "string",
        description: "Optional repository to update (defaults to all vault repos)",
      })
      .flags({
        diff: {
          type: "boolean",
          description: "Show file-level changes for updated skills",
        },
        "dry-run": {
          type: "boolean",
          description: "Preview updates without modifying vault-lock.json or store",
        },
        "allow-untrusted": {
          type: "boolean",
          description: "Bypass strict trust policy for this update",
        },
      })
      .action(async ({ args, flags, ctx, stderr, signal }) => {
        const result = await withSpinner(
          flags,
          { running: "Updating vault from upstream", done: "Fetched upstream changes" },
          () =>
            updateVault(args.repo, {
              diff: flags.diff,
              dryRun: flags["dry-run"],
              allowUntrusted: flags["allow-untrusted"],
              signal,
            }),
        );

        for (const warning of result.warnings) {
          stderr(yellow(`warning: ${formatTerminalValue(warning)}`));
        }

        if (result.updates.length > 0 && canGuide(flags)) {
          const steps = await ctx.nextSteps;

          if (result.dryRun) {
            if (args.repo === undefined || isTerminalSafeArg(args.repo)) {
              steps.add(
                updateCommand,
                {
                  ...(args.repo ? { args: { repo: args.repo } } : {}),
                  flags: { diff: true },
                },
                "Apply these vault updates",
              );
            }
          } else {
            steps.add(
              upgradeCommand,
              { flags: { diff: true } },
              "Advance pins inside a project to the latest vault snapshots",
            );
          }
        }

        return result;
      })
      .print((result, { stdout }) => {
        if (result.updates.length === 0) {
          return stdout(green("Vault is already up to date."));
        }

        const prefix = result.dryRun ? "[dry-run] " : "";

        for (const u of result.updates) {
          printVaultUpdateDiff(u, stdout, { prefix, fullRepoKey: true });
        }

        stdout(
          dim(
            "Pinned projects were not modified. Run `kask upgrade` inside a project to advance its pins.",
          ),
        );
      }),
);

export const removeCommand = defineCommand(
  "remove",
  {
    aliases: ["rm"],
    description: "Remove a repository or skill from the local vault catalog",
    examples: ["kask remove", "kask remove vercel-labs/agent-skills#web-design-guidelines"],
  },
  (cmd) =>
    cmd
      .use(confirmation, nextSteps)
      .args({
        name: "ref",
        type: "string",
        description:
          "Repository or skill reference to remove from vault (opens interactive picker if omitted in a terminal)",
      })
      .action(async ({ args, flags, ctx }) => {
        let refsToRemove: string[];

        if (args.ref) {
          if (canGuide(flags)) {
            const vault = await readVaultLock();

            const resolved = resolveVaultRef(args.ref, vault);
            const repoRec = getOwn(vault.repos, resolved.repoKey);

            if (!repoRec) {
              throw new KaskError(
                "NOT_FOUND",
                `Repository "${resolved.repoKey}" was not found in the local vault.`,
              );
            }

            const label =
              resolved.kind === "repo"
                ? `${resolved.repoKey} (${Object.keys(repoRec.skills).length} skill(s))`
                : `${resolved.repoKey}#${resolved.skillName}`;

            const ask = await ctx.confirm;

            await ask(`Remove ${formatTerminalValue(label)} from the vault catalog?`);
          }

          refsToRemove = [args.ref];
        } else {
          if (!canGuide(flags)) {
            throw new KaskError(
              "INVALID_ARGS",
              "Specify a repository or skill reference to remove (e.g. `kask remove owner/repo#skill`).",
            );
          }

          const vault = await readVaultLock();

          const choices = buildVaultTargetChoices(vault, {
            repoPrefix: "[repo] ",
            repoHintSuffix: "— remove entire repo from vault catalog",
          });

          if (choices.length === 0) {
            return { removed: [], repoRemoved: false };
          }

          const picked = await multifilter({
            message: "Select repositories or skills to remove from the vault catalog",
            placeholder: "Type to filter vault...",
            choices,
            required: true,
          });

          const wholeRepos = new Set(picked.filter((item) => !item.includes("#")));

          refsToRemove = picked.filter((item) => {
            if (!item.includes("#")) return true;

            const repoKey = item.slice(0, item.indexOf("#"));

            return !wholeRepos.has(repoKey);
          });

          const ask = await ctx.confirm;

          await ask(
            `Remove ${refsToRemove.length} entr${refsToRemove.length === 1 ? "y" : "ies"} from the vault catalog?`,
          );
        }

        const removed: string[] = [];
        let repoRemoved = false;

        for (const ref of refsToRemove) {
          const result = await removeFromVault(ref);

          removed.push(...result.removed);

          if (result.repoRemoved) repoRemoved = true;
        }

        if (canGuide(flags) && removed.length > 0) {
          const steps = await ctx.nextSteps;

          steps.add(
            gcCommand,
            { flags: { "dry-run": true } },
            "Preview unreferenced store trees ready to prune",
          );
        }

        return { removed, repoRemoved };
      })
      .print(({ removed }, { stdout }) => {
        if (!removed.length) return stdout(dim("Vault is empty."));

        stdout(
          `${green("Removed")} ${removed.length} skill${removed.length === 1 ? "" : "s"} from vault catalog: ${removed.map(formatTerminalValue).join(", ")}`,
        );

        stdout(dim("Immutable store trees remain until `kask gc` so pinned projects stay intact."));
      }),
);

export const vaultCommand = defineCommand(
  "vault",
  {
    description: "Manage the local kask vault",
  },
  (cmd) =>
    cmd
      .command(
        "restore",
        {
          description: "Re-hydrate vault store trees and symlinks from vault-lock.json",
        },
        (sub) =>
          sub
            .action(({ flags, signal }) =>
              withSpinner(
                flags,
                { running: "Restoring vault store", done: "Restored vault store" },
                () => restoreVault(process.env, { signal }),
              ),
            )
            .print(
              (result) =>
                `${green("Vault restored")}: ${result.restored.length} fetched, ${result.alreadyPresent.length} already present.`,
            ),
      )
      .add(vaultAutoCommand),
);

export const gcCommand = defineCommand(
  "gc",
  {
    description: "Prune unreferenced immutable trees and projections from ~/.kask/store/",
  },
  (cmd) =>
    cmd
      .use(confirmation, nextSteps)
      .flags({
        "dry-run": {
          type: "boolean",
          description: "Show what would be pruned without deleting store entries",
        },
        project: {
          type: "path",
          multiple: true,
          description: "Additional project directory(ies) whose pins should be preserved",
        },
      })
      .action(async ({ flags, ctx, stderr }) => {
        const extraProjectDirs = [process.cwd(), ...(flags.project ?? [])];

        if (!flags["dry-run"] && canGuide(flags)) {
          const preview = await runGarbageCollect({
            dryRun: true,
            extraProjectDirs,
          });

          if (preview.prunedTrees.length === 0 && preview.prunedProjections.length === 0) {
            return { ...preview, dryRun: false };
          }

          stderr(
            `Would prune ${preview.prunedTrees.length} tree(s) and ${preview.prunedProjections.length} projection(s) (keeping ${preview.keptTrees} tree(s), ${preview.keptProjections} projection(s)).`,
          );

          const ask = await ctx.confirm;

          await ask(
            `Delete ${preview.prunedTrees.length} unreferenced tree(s) and ${preview.prunedProjections.length} projection(s) from ~/.kask/store/?`,
          );
        }

        const result = await runGarbageCollect({
          dryRun: flags["dry-run"],
          extraProjectDirs,
        });

        if (
          canGuide(flags) &&
          result.dryRun &&
          (result.prunedTrees.length > 0 || result.prunedProjections.length > 0) &&
          (flags.project === undefined || flags.project.every(isTerminalSafeArg))
        ) {
          const steps = await ctx.nextSteps;

          steps.add(
            gcCommand,
            flags.project?.length ? { flags: { project: flags.project } } : undefined,
            "Delete the unreferenced store entries",
          );
        }

        return result;
      })
      .print((result, { stdout }) => {
        const verb = result.dryRun ? "Would prune" : "Pruned";

        stdout(
          `${green(verb)} ${result.prunedTrees.length} tree(s) and ${result.prunedProjections.length} projection(s) (kept ${result.keptTrees} tree(s), ${result.keptProjections} projection(s)).`,
        );
      }),
);
