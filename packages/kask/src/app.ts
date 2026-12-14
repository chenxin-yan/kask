import { Crust } from "crustjs";
import { completion } from "crustjs/completion";
import {
  confirmation,
  didYouMean,
  help,
  json,
  nextSteps,
  noColor,
  version,
} from "crustjs/extensions";
import { prompts } from "crustjs/extensions/prompts";
import { skills } from "crustjs/skills";
import { unuseCommand, upgradeCommand, useCommand } from "./commands/activate";
import { addCommand } from "./commands/add";
import { inspectCommand, listCommand, searchCommand } from "./commands/browse";
import { agentsCommand, presetCommand } from "./commands/config";
import { doctorCommand, installCommand, statusCommand } from "./commands/inspect";
import { createMcpCommand, migrateCommand } from "./commands/integrations";
import {
  gcCommand,
  outdatedCommand,
  removeCommand,
  updateCommand,
  vaultCommand,
} from "./commands/maintain";
import { createSelfUpdateCommand } from "./commands/self-update";
import { hookRerouteCommand, setupCommand } from "./commands/setup";
import pkg from "../package.json" with { type: "json" };

const KASK_VERSION = pkg.version;

export function createApp() {
  return new Crust("kask", {
    version: KASK_VERSION,
    description: "Local-first skill package manager and MCP server for AI coding agents",
  })
    .extend(help({ command: true }))
    .extend(version())
    .extend(didYouMean())
    .extend(json())
    .extend(noColor())
    .extend(prompts())
    .extend(confirmation())
    .extend(nextSteps())
    .extend(completion())
    .extend(
      skills({
        extras: [
          new URL("../skills/kask", import.meta.url),
          new URL("../skills/kask-migrate-and-reroute", import.meta.url),
        ],
        generated: false,
        autoUpdate: false,
      }),
    )
    .group("Vault", (g) =>
      g.add(
        addCommand,
        listCommand,
        searchCommand,
        inspectCommand,
        outdatedCommand,
        updateCommand,
        removeCommand,
        vaultCommand,
        gcCommand,
      ),
    )
    .group("Project", (g) =>
      g.add(useCommand, unuseCommand, upgradeCommand, installCommand, statusCommand, doctorCommand),
    )
    .group("Integration & Migration", (g) =>
      g.add(migrateCommand, setupCommand, createMcpCommand(KASK_VERSION)),
    )
    .add(hookRerouteCommand)
    .group("Configuration", (g) =>
      g.add(agentsCommand, presetCommand, createSelfUpdateCommand(KASK_VERSION)),
    );
}
