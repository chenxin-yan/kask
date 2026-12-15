import { Crust, CrustError, defineExtension, type ExecuteOptions } from "@crustjs/core";
import { completion } from "@crustjs/completion";
import {
  confirmation,
  didYouMean,
  help,
  json,
  nextSteps,
  noColor,
  version,
} from "@crustjs/extensions";
import { prompts } from "@crustjs/prompts/extension";
import { skills } from "@crustjs/skills";
import { normalizeCliArgv } from "./argv";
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

type KeyListener = (ch: string | undefined, key?: KeypressKey) => void;

type KeypressStream = {
  readonly isTTY: true;
  prependListener: (event: "keypress", fn: KeyListener) => unknown;
  removeListener: (event: "keypress", fn: KeyListener) => unknown;
};

function isKeypressTty(input: unknown): input is KeypressStream {
  const s = input as Partial<KeypressStream> | null;

  return Boolean(
    s &&
    typeof s === "object" &&
    s.isTTY === true &&
    typeof s.prependListener === "function" &&
    typeof s.removeListener === "function",
  );
}

function normalizeCtrlNav(_ch: string | undefined, key?: KeypressKey) {
  if (!key || key.ctrl !== true || key.meta || key.shift) return;

  if (key.name === "p" || key.name === "n") {
    key.name = key.name === "p" ? "up" : "down";
    key.ctrl = false;
  }
}

function isCancellationError(error: unknown) {
  let curr: unknown = error;

  for (let i = 0; i < 8 && curr !== null && typeof curr === "object"; i += 1) {
    if (curr instanceof Error && curr.name === "AbortError") return true;

    curr =
      "name" in curr && curr.name === "SuppressedError" && "suppressed" in curr
        ? curr.suppressed
        : null;
  }

  return false;
}

function hasTypedJsonFlag(argv: ReadonlyArray<string>) {
  const end = argv.indexOf("--");

  return (end === -1 ? argv : argv.slice(0, end)).includes("--json");
}

const isJsonErr = (ctx: { flags: object; argv: ReadonlyArray<string> }) =>
  "json" in ctx.flags ? ctx.flags.json === true : hasTypedJsonFlag(ctx.argv);

const sanitizeUnknownCommand = defineExtension("kask:sanitize-unknown-command").factory((ext) =>
  ext.onError((error, ctx) => {
    if (isJsonErr(ctx) || isCancellationError(error)) return;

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
    if (isJsonErr(ctx) || isCancellationError(error)) return;

    const msg = error instanceof Error && error.message ? error.message : String(error);

    return () => ctx.stderr(`Error: ${sanitizeTerminalText(msg)}`);
  }),
);

export function createApp() {
  const app = new Crust("kask", {
    version: KASK_VERSION,
    description: "Local-first skill package manager and MCP server for AI coding agents",
  })
    .extend(help({ command: true }))
    .extend(version())
    .extend(sanitizeUnknownCommand())
    .extend(didYouMean())
    .extend(json())
    .extend(sanitizeErrors())
    .extend(rawOutput())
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
      g.add(configCommand, agentsCommand, presetCommand, createSelfUpdateCommand(KASK_VERSION)),
    );

  const originalExecute = app.execute.bind(app);

  app.execute = async (options?: ExecuteOptions) => {
    const argv = normalizeCliArgv(options?.argv ?? process.argv.slice(2));
    const jsonRequested = hasTypedJsonFlag(argv);
    const input = options?.io?.stdin ?? process.stdin;
    const keypressTty = !jsonRequested && isKeypressTty(input) ? input : undefined;
    const baseStderr = options?.io?.stderr ?? process.stderr;

    const io = jsonRequested
      ? {
          ...options?.io,
          stderr: { write: (chunk: string | Uint8Array) => baseStderr.write(chunk), isTTY: false },
        }
      : options?.io;

    if (keypressTty) keypressTty.prependListener("keypress", normalizeCtrlNav);

    try {
      return await originalExecute({ ...options, ...(io ? { io } : {}), argv });
    } finally {
      if (keypressTty) keypressTty.removeListener("keypress", normalizeCtrlNav);
    }
  };

  return app;
}
