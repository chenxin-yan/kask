import { table } from "@crustjs/format";
import { declareOutput, defineCommand, rendersResult } from "crustjs";
import { confirmation, nextSteps } from "crustjs/extensions";
import { multifilter } from "@crustjs/prompts";
import { bold, cyan, dim, green, yellow } from "@crustjs/style";
import { resolveVaultRef } from "../core/addressing";
import { KaskError } from "../core/errors";
import { runGarbageCollect } from "../project/gc";
import { readVaultLock } from "../vault/catalog";
import { checkVaultUpdates, removeFromVault, restoreVault, updateVault } from "../vault/maintain";
import { upgradeCommand } from "./activate";
import { buildVaultTargetChoices, canGuide } from "./interactive";
import { displayRepo, withSpinner } from "./output";

function shortDigest(digest: string) {
  return digest.startsWith("sha256:") ? digest.slice(0, 19) : digest.slice(0, 12);
}

function shortCommit(commit: string) {
  return commit.replace(/^sha256:/, "").slice(0, 7);
}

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
      .output(declareOutput<Record<string, unknown>>())
      .action(async ({ args, ctx, stdout }) => {
        const results = await withSpinner(
          stdout,
          { running: "Checking upstream for updates", done: "Checked upstream for updates" },
          () => checkVaultUpdates(args.repo),
        );

        if (rendersResult(stdout)) return { repos: results };

        if (results.length === 0) {
          stdout(dim("No repositories in vault."));

          return { repos: [] };
        }

        const rows = results.map((r) => ({
          Repository: displayRepo(r.repoKey),
          Ref: r.ref,
          Status:
            r.status === "update-available"
              ? yellow("update available")
              : r.status === "up-to-date"
                ? green("up to date")
                : dim(r.status),
          Commit: dim(
            r.status === "update-available" && r.latestSha
              ? `${r.currentShas.map(shortCommit).join(", ")} → ${shortCommit(r.latestSha)}`
              : r.currentShas.map(shortCommit).join(", "),
          ),
        }));

        stdout(table(rows, { columns: ["Repository", "Ref", "Status", "Commit"] }));

        if (results.some((r) => r.status === "update-available")) {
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
      .output(declareOutput<Record<string, unknown>>())
      .action(async ({ args, flags, ctx, stdout, stderr }) => {
        const result = await withSpinner(
          stdout,
          { running: "Updating vault from upstream", done: "Fetched upstream changes" },
          () =>
            updateVault(args.repo, {
              diff: flags.diff,
              dryRun: flags["dry-run"],
              allowUntrusted: flags["allow-untrusted"],
            }),
        );

        for (const warning of result.warnings) {
          stderr(yellow(`warning: ${warning}`));
        }

        if (result.updates.length === 0) {
          stdout(green("Vault is already up to date."));

          return result;
        }

        const prefix = result.dryRun ? "[dry-run] " : "";

        for (const u of result.updates) {
          const label = `${u.repoKey}#${u.skillName}`;

          if (u.change === "added") {
            stdout(
              `${prefix}${green("+ added")} ${bold(label)} ${dim(shortDigest(u.toDigest ?? ""))}`,
            );
          } else if (u.change === "removed") {
            stdout(`${prefix}${yellow("- removed")} ${bold(label)}`);
          } else {
            stdout(
              `${prefix}${cyan("~ updated")} ${bold(label)} ${dim(shortDigest(u.fromDigest ?? ""))} -> ${dim(shortDigest(u.toDigest ?? ""))}`,
            );

            if (u.fileDiff) {
              for (const f of u.fileDiff.added) stdout(`    ${green("+")} ${f}`);

              for (const f of u.fileDiff.modified) stdout(`    ${cyan("~")} ${f}`);

              for (const f of u.fileDiff.removed) stdout(`    ${yellow("-")} ${f}`);
            }
          }
        }

        stdout(
          dim(
            "Pinned projects were not modified. Run `kask upgrade` inside a project to advance its pins.",
          ),
        );

        if (!rendersResult(stdout)) {
          const steps = await ctx.nextSteps;

          if (result.dryRun) {
            steps.add(
              updateCommand,
              {
                ...(args.repo ? { args: { repo: args.repo } } : {}),
                flags: { diff: true },
              },
              "Apply these vault updates",
            );
          } else {
            steps.add(
              upgradeCommand,
              { flags: { diff: true } },
              "Advance pins inside a project to the latest vault snapshots",
            );
          }
        }

        return result;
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
      .output(declareOutput<Record<string, unknown>>())
      .action(async ({ args, ctx, stdout }) => {
        let refsToRemove: string[];

        if (args.ref) {
          if (canGuide(stdout)) {
            const vault = await readVaultLock();

            const resolved = resolveVaultRef(args.ref, vault);
            const repoRec = vault.repos[resolved.repoKey];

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

            await ask(`Remove ${label} from the vault catalog?`);
          }

          refsToRemove = [args.ref];
        } else {
          if (!canGuide(stdout)) {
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
            stdout(dim("Vault is empty."));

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

        stdout(
          `${green("Removed")} ${removed.length} skill${removed.length === 1 ? "" : "s"} from vault catalog: ${removed.join(", ")}`,
        );

        stdout(dim("Immutable store trees remain until `kask gc` so pinned projects stay intact."));

        if (!rendersResult(stdout) && removed.length > 0) {
          const steps = await ctx.nextSteps;

          steps.add(
            gcCommand,
            { flags: { "dry-run": true } },
            "Preview unreferenced store trees ready to prune",
          );
        }

        return { removed, repoRemoved };
      }),
);

export const vaultCommand = defineCommand(
  "vault",
  {
    description: "Manage the local kask vault",
  },
  (cmd) =>
    cmd.command(
      "restore",
      {
        description: "Re-hydrate vault store trees and symlinks from vault-lock.json",
      },
      (sub) =>
        sub.output(declareOutput<Record<string, unknown>>()).action(async ({ stdout }) => {
          const result = await withSpinner(
            stdout,
            { running: "Restoring vault store", done: "Restored vault store" },
            () => restoreVault(),
          );

          stdout(
            `${green("Vault restored")}: ${result.restored.length} fetched, ${result.alreadyPresent.length} already present.`,
          );

          return result;
        }),
    ),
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
      .output(declareOutput<Record<string, unknown>>())
      .action(async ({ flags, ctx, stdout, stderr }) => {
        const extraProjectDirs = [process.cwd(), ...(flags.project ?? [])];

        if (!flags["dry-run"] && canGuide(stdout)) {
          const preview = await runGarbageCollect({
            dryRun: true,
            extraProjectDirs,
          });

          if (preview.prunedTrees.length === 0 && preview.prunedProjections.length === 0) {
            stdout(
              `${green("Pruned")} 0 tree(s) and 0 projection(s) (kept ${preview.keptTrees} tree(s), ${preview.keptProjections} projection(s)).`,
            );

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

        const verb = result.dryRun ? "Would prune" : "Pruned";

        stdout(
          `${green(verb)} ${result.prunedTrees.length} tree(s) and ${result.prunedProjections.length} projection(s) (kept ${result.keptTrees} tree(s), ${result.keptProjections} projection(s)).`,
        );

        if (
          !rendersResult(stdout) &&
          result.dryRun &&
          (result.prunedTrees.length > 0 || result.prunedProjections.length > 0)
        ) {
          const steps = await ctx.nextSteps;

          steps.add(
            gcCommand,
            flags.project?.length ? { flags: { project: flags.project } } : undefined,
            "Delete the unreferenced store entries",
          );
        }

        return result;
      }),
);
