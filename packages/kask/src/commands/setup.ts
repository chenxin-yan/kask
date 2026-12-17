import { declareResult, defineCommand } from "crustjs";
import { confirmation, nextSteps } from "crustjs/extensions";
import { confirm, input, multiselect, select } from "@crustjs/prompts";
import { bold, cyan, dim, green } from "@crustjs/style";
import { inspectAgents } from "../agents/detect";
import { readConfig } from "../core/config";
import { KaskError } from "../core/errors";
import { evaluateHookPayload } from "../hooks";
import { runSetup, type SetupReport } from "../setup/index";
import { detectUserShell, getShellRcPath, type ShellKind } from "../setup/shell";
import { canGuide } from "./interactive";

const HOOK_AGENTS = ["claude-code", "cursor", "codex", "gemini-cli", "opencode"] as const;
const SHELL_CHOICES = ["auto", "zsh", "bash", "fish"] as const;
const INTERACTIVE_SHELL_CHOICES = ["zsh", "bash", "fish"] as const;

type SetupTarget = "skills" | "mcp" | "hooks" | "shell";

function printSetupActions(report: SetupReport, writeLine: (line: string) => void) {
  for (const act of report.actions) {
    const statusColor =
      act.status === "installed" || act.status === "updated"
        ? green(act.status)
        : act.status === "up-to-date"
          ? dim(act.status)
          : cyan(act.status);

    writeLine(`  [${act.component}] ${act.target} (${statusColor}) -> ${dim(act.path)}`);

    if (act.note) writeLine(`      ${dim(act.note)}`);
  }
}

function printSetupReport(
  report: SetupReport,
  writeShell: boolean,
  writeLine: (line: string) => void,
) {
  writeLine(
    `${bold("Detected agents:")} ${report.detectedAgents.length > 0 ? report.detectedAgents.join(", ") : dim("(none)")}`,
  );

  printSetupActions(report, writeLine);

  if (report.shellSnippet && !writeShell) {
    writeLine("");

    writeLine(report.shellSnippet.trimEnd());
  }
}

function parseRootList(raw: string) {
  return raw
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
}

async function promptSetupPlan(options: {
  existingAllowRoots?: ReadonlyArray<string> | undefined;
  writeFlag?: boolean | undefined;
  stderr: (line: string) => void;
}) {
  const config = await readConfig();

  const detected = await inspectAgents(config);

  const detectedIds = detected.filter((a) => a.detected || a.active).map((a) => a.capability.id);

  options.stderr(
    `${bold("Detected agents:")} ${detectedIds.length > 0 ? detectedIds.join(", ") : dim("(none)")}`,
  );

  const defaultTargets: SetupTarget[] =
    detectedIds.length > 0 ? ["skills", "mcp", "hooks"] : ["skills"];

  const selected = await multiselect<SetupTarget>({
    message: "Select kask integrations to configure",
    choices: [
      {
        label: "Bundled kask skills",
        value: "skills",
        hint: "installs globally into ~/.agents/skills/ and detected global adapters",
      },
      {
        label: "MCP server",
        value: "mcp",
        hint:
          detectedIds.length > 0
            ? "registers kask MCP in detected coding agents"
            : "no supported coding agents detected",
      },
      {
        label: "Legacy CLI reroute hooks",
        value: "hooks",
        hint: "intercepts npx/pnpx/bunx skills in detected agents",
      },
      {
        label: "Shell shim",
        value: "shell",
        hint: "intercepts npx/pnpx/bunx skills in zsh, bash, or fish",
      },
    ],
    default: defaultTargets,
    required: true,
  });

  const skills = selected.includes("skills");
  const mcp = selected.includes("mcp");
  const hooks = selected.includes("hooks");
  const wantShell = selected.includes("shell");

  let allowRoots = options.existingAllowRoots ? [...options.existingAllowRoots] : undefined;

  if (mcp && !allowRoots?.length) {
    const restrictRoots = await confirm({
      message: "Restrict MCP project tools to specific workspace root(s) (--allow-root)?",
      default: false,
    });

    if (restrictRoots) {
      const rawRoots = await input({
        message: "Allowed workspace root(s) (comma-separated)",
        default: process.cwd(),
        validate(value) {
          if (parseRootList(value).length === 0) {
            throw new Error("Enter at least one directory path.");
          }
        },
      });

      allowRoots = parseRootList(rawRoots);
    }
  }

  let shell: ShellKind | undefined;
  let writeShell = Boolean(options.writeFlag);

  if (wantShell) {
    shell = await select({
      message: "Target shell for shim",
      choices: INTERACTIVE_SHELL_CHOICES,
      default: detectUserShell(),
    });

    if (!writeShell) {
      const rcPath = getShellRcPath(shell);

      writeShell = await confirm({
        message: `Write fenced shim block to ${rcPath}? (No prints snippet to stdout)`,
        default: false,
      });
    }
  }

  return { skills, mcp, hooks, shell, writeShell, allowRoots };
}

export const setupCommand = defineCommand(
  "setup",
  {
    description:
      "Install kask's bundled skills, MCP server config, agent hooks, or shell shim (guided in a terminal)",
    examples: [
      "kask setup",
      "kask setup --skills",
      "kask setup --mcp --hooks",
      "kask setup --shell",
      "kask setup --shell fish --write",
    ],
  },
  (cmd) =>
    cmd
      .use(confirmation, nextSteps)
      .flags({
        skills: {
          type: "boolean",
          description:
            "Install bundled kask skills globally into ~/.agents/skills and detected agents",
        },
        mcp: {
          type: "boolean",
          description: "Register kask MCP server in detected coding agents",
        },
        hooks: {
          type: "boolean",
          description:
            "Install kask hook-reroute in detected agents (Claude Code, Cursor, Codex, Gemini CLI, OpenCode)",
        },
        shell: {
          type: "string",
          choices: SHELL_CHOICES,
          description:
            "Generate shell shim for zsh, bash, or fish (intercepts npx|pnpx|bunx skills)",
        },
        write: {
          type: "boolean",
          description:
            "Write the --shell shim block into your shell rc file (~/.zshrc, ~/.bashrc, or fish conf.d)",
        },
        all: {
          type: "boolean",
          description: "Run --skills, --mcp, and --hooks together for detected agents",
        },
        "allow-root": {
          type: "path",
          multiple: true,
          description: "Allowed root directory(ies) to embed in registered --mcp configs",
        },
        "dry-run": {
          type: "boolean",
          description: "Preview setup changes without modifying files",
        },
        force: {
          type: "boolean",
          description: "Replace conflicting skill symlinks during --skills",
        },
      })
      .result(declareResult<SetupReport>())
      .action(async ({ flags, ctx, stdout, stderr }) => {
        const hasTargets = Boolean(
          flags.skills || flags.mcp || flags.hooks || flags.shell || flags.all,
        );

        if (!hasTargets) {
          if (!canGuide(flags)) {
            throw new KaskError(
              "INVALID_ARGS",
              "Select at least one setup target: --skills, --mcp, --hooks, --shell [zsh|bash|fish], or --all.",
            );
          }

          const plan = await promptSetupPlan({
            existingAllowRoots: flags["allow-root"],
            writeFlag: flags.write,
            stderr,
          });

          const preview = await runSetup({
            skills: plan.skills,
            mcp: plan.mcp,
            hooks: plan.hooks,
            shell: plan.shell,
            writeShell: plan.writeShell,
            dryRun: true,
            force: flags.force,
            allowRoots: plan.allowRoots,
          });

          const hasPlannedWrites = preview.actions.some(
            (a) => a.status === "planned" && (a.component !== "shell" || plan.writeShell),
          );

          if (flags["dry-run"] || !hasPlannedWrites) {
            printSetupReport(preview, plan.writeShell, stdout);

            if (plan.shell && !plan.writeShell) {
              const steps = await ctx.nextSteps;

              steps.add(
                setupCommand,
                { flags: { shell: plan.shell, write: true } },
                "Write the shell shim block to your shell rc file",
              );
            }

            return preview;
          }

          stderr("");

          stderr(bold("Planned setup changes:"));

          printSetupActions(preview, stderr);

          const ask = await ctx.confirm;

          await ask("Apply these setup changes?");

          const report = await runSetup({
            skills: plan.skills,
            mcp: plan.mcp,
            hooks: plan.hooks,
            shell: plan.shell,
            writeShell: plan.writeShell,
            dryRun: false,
            force: flags.force,
            allowRoots: plan.allowRoots,
          });

          printSetupReport(report, plan.writeShell, stdout);

          if (plan.shell && !plan.writeShell) {
            const steps = await ctx.nextSteps;

            steps.add(
              setupCommand,
              { flags: { shell: plan.shell, write: true } },
              "Write the shell shim block to your shell rc file",
            );
          }

          return report;
        }

        const report = await runSetup({
          skills: flags.skills,
          mcp: flags.mcp,
          hooks: flags.hooks,
          shell: flags.shell,
          writeShell: flags.write,
          all: flags.all,
          dryRun: flags["dry-run"],
          force: flags.force,
          allowRoots: flags["allow-root"],
        });

        if (
          canGuide(flags) &&
          report.shellSnippet &&
          !flags.write &&
          flags.shell &&
          (flags.skills || flags.mcp || flags.hooks || flags.all)
        ) {
          const resolvedShell = flags.shell === "auto" ? detectUserShell() : flags.shell;

          const steps = await ctx.nextSteps;

          steps.add(
            setupCommand,
            { flags: { shell: resolvedShell, write: true } },
            "Write the shell shim block to your shell rc file",
          );
        }

        return report;
      })
      .print((report, { flags, stdout }) => {
        const components = flags.skills || flags.mcp || flags.hooks || flags.all;

        if (flags.shell && !components && !flags.write && report.shellSnippet) {
          stdout(report.shellSnippet.trimEnd());
        } else if (components || flags.shell) {
          printSetupReport(report, Boolean(flags.write), stdout);
        }
      }),
);

export const hookRerouteCommand = defineCommand(
  "hook-reroute",
  {
    hidden: true,
    description: "Internal hook handler that reroutes legacy skills CLI invocations to kask",
  },
  (cmd) =>
    cmd
      .flags({
        agent: {
          type: "string",
          choices: HOOK_AGENTS,
          description: "Target agent hook payload/response format",
        },
        command: {
          type: "string",
          description: "Optional command string (defaults to reading JSON hook payload from stdin)",
        },
      })
      .action(async ({ flags, stdin }) => {
        const rawInput =
          flags.command !== undefined
            ? JSON.stringify({ command: flags.command })
            : await stdin.text();

        const evaluated = evaluateHookPayload(rawInput, {
          agent: flags.agent,
        });

        return evaluated.response;
      })
      .print((response) => JSON.stringify(response)),
);
