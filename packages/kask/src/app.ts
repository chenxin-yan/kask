import { bindText, Crust, CrustError, defineExtension } from "crustjs";
import { completion } from "crustjs/completion";
import {
  confirmation,
  didYouMean,
  help,
  helpCommand,
  json,
  nextSteps,
  noColor,
  version,
} from "crustjs/extensions";
import { canPrompt, input } from "@crustjs/prompts";
import { getTerminalIO } from "@crustjs/utils/terminal";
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
import { configCommand } from "./commands/settings";
import { hookRerouteCommand, setupCommand } from "./commands/setup";
import { rawOutput } from "./commands/vault-auto";
import { sanitizeTerminalLine, sanitizeTerminalText } from "./core/text";
import pkg from "../package.json" with { type: "json" };

const KASK_VERSION = pkg.version;

type KeypressKey = { name?: string; ctrl?: boolean; meta?: boolean; shift?: boolean };

function normalizeCtrlNav(_ch: string | undefined, key?: KeypressKey) {
  if (!key || key.ctrl !== true || key.meta || key.shift) return;

  if (key.name === "p" || key.name === "n") {
    key.name = key.name === "p" ? "up" : "down";
    key.ctrl = false;
  }
}

declare module "crustjs" {
  interface ArgExtras {
    question?: string;
  }
}

const guidedInput = defineExtension("kask:guided-input")
  .owns({ args: { question: true } })
  .factory((ext) =>
    ext
      .setup(({ input, stdin, stderr, defer }) => {
        if (!stdin.isTTY || !stderr.isTTY || input.flags.json === true) return;

        const stream = getTerminalIO()?.input ?? process.stdin;

        stream.prependListener("keypress", normalizeCtrlNav);

        defer(() => {
          stream.removeListener("keypress", normalizeCtrlNav);
        });
      })
      .preRun((ctx) => async () => {
        if (!ctx.stderr.isTTY || !canPrompt()) return;

        for (const arg of ctx.command.args) {
          if (!arg.question || ctx.input.sources.args[arg.name] !== undefined) continue;

          const value = await input({
            message: arg.question,
            validate(answer) {
              if (!answer) throw new Error("A value is required");
            },
          });

          bindText(ctx, { args: { [arg.name]: value } });
        }
      }),
  );

const sanitizeUnknownCommand = defineExtension("kask:sanitize-unknown-command").factory((ext) =>
  ext.onError((error, ctx) => {
    if (!(error instanceof CrustError) || !error.is("COMMAND_NOT_FOUND")) return;

    const sanitized = sanitizeTerminalLine(error.details.input);

    if (sanitized === error.details.input) return;

    const avail = error.details.available;
    const suffix = avail.length > 0 ? `\n\nAvailable commands: ${avail.join(", ")}` : "";

    return () => ctx.stderr(`Unknown command "${sanitized}".${suffix}`);
  }),
);

const sanitizeErrors = defineExtension("kask:sanitize-errors").factory((ext) =>
  ext.onError((error, ctx) => {
    const msg = error instanceof Error && error.message ? error.message : String(error);

    return () => ctx.stderr(`Error: ${sanitizeTerminalText(msg)}`);
  }),
);

export function createApp() {
  return new Crust("kask", {
    version: KASK_VERSION,
    description: "Local-first skill package manager and MCP server for AI coding agents",
  })
    .extend(help({ command: helpCommand }))
    .extend(version())
    .extend(sanitizeUnknownCommand())
    .extend(didYouMean())
    .extend(json())
    .extend(sanitizeErrors())
    .extend(rawOutput())
    .extend(noColor())
    .extend(guidedInput())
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
      g.add(configCommand, agentsCommand, presetCommand, createSelfUpdateCommand(KASK_VERSION)),
    );
}
