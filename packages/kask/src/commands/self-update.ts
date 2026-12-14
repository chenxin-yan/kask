import { declareOutput, defineCommand } from "crustjs";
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
        .output(declareOutput<Record<string, unknown>>())
        .action(async ({ flags, stdout, stderr }) => {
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

          if (latestVersion && isUpToDate(currentVersion, latestVersion)) {
            stdout(green(`kask ${currentVersion} is already up to date.`));

            return result;
          }

          const target = latestVersion ? `${currentVersion} -> ${latestVersion}` : currentVersion;
          const commandLine = install.command.join(" ");

          if (result.dryRun) {
            stdout(
              `[dry-run] Would update kask ${target} via ${install.method}: ${bold(commandLine)}`,
            );

            return result;
          }

          stderr(dim(`Updating kask ${target} via ${install.method}: ${commandLine}`));

          await runUpdateCommand(install.command, process.env);

          stdout(green(`Updated kask${latestVersion ? ` to ${latestVersion}` : ""}.`));

          return { ...result, updated: true };
        }),
  );
}
