import { defineCommand } from "crustjs";
import { bold, dim, green, yellow } from "@crustjs/style";
import {
  detectInstall,
  fetchLatestVersion,
  isUpToDate,
  runUpdateCommand,
  unsupportedInstallError,
} from "../setup/self-update";

export function createSelfUpdateCommand(currentVersion: string) {
  return defineCommand(
    "self-update",
    {
      description: "Update kask itself using the package manager it was installed with",
      examples: ["kask self-update", "kask self-update --dry-run"],
    },
    (cmd) =>
      cmd
        .flags({
          "dry-run": {
            type: "boolean",
            description: "Show the detected install method and update command without running it",
          },
        })
        .action(async ({ flags, stderr }) => {
          const install = await detectInstall();

          if (!install.command) throw unsupportedInstallError(install.method, install.entryPath);

          const latestVersion = await fetchLatestVersion().catch((error: unknown) => {
            stderr(
              yellow(
                `warning: could not check the latest version (${error instanceof Error ? error.message : String(error)}); updating anyway.`,
              ),
            );

            return null;
          });

          const result = {
            method: install.method,
            entryPath: install.entryPath,
            command: install.command,
            currentVersion,
            latestVersion,
            dryRun: flags["dry-run"] === true,
            updated: false,
          };

          if (result.dryRun || (latestVersion && isUpToDate(currentVersion, latestVersion)))
            return result;

          const target = latestVersion ? `${currentVersion} -> ${latestVersion}` : currentVersion;

          stderr(
            dim(`Updating kask ${target} via ${install.method}: ${install.command.join(" ")}`),
          );

          await runUpdateCommand(install.command, process.env);

          return { ...result, updated: true };
        })
        .print(({ latestVersion, method, command, updated }) => {
          if (updated) return green(`Updated kask${latestVersion ? ` to ${latestVersion}` : ""}.`);

          if (latestVersion && isUpToDate(currentVersion, latestVersion))
            return green(`kask ${currentVersion} is already up to date.`);

          const target = latestVersion ? `${currentVersion} -> ${latestVersion}` : currentVersion;

          return `[dry-run] Would update kask ${target} via ${method}: ${bold(command.join(" "))}`;
        }),
  );
}
