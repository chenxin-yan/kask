import { declareOutput, defineCommand } from "@crustjs/core";
import { confirmation, nextSteps } from "@crustjs/extensions";
import { multiselect, select } from "@crustjs/prompts";
import type {} from "@crustjs/prompts/extension";
import { bold, cyan, dim, green, table } from "@crustjs/style";
import { getAgentCapability, resolveAgentGlobalSkillsDir } from "../agents/capabilities";
import { inspectAgents } from "../agents/detect";
import { readConfig, updateConfig } from "../core/config";
import { KaskError } from "../core/errors";
import { formatTerminalIdentifier } from "../core/text";
import { getOwn } from "../schemas";
import { readVaultLock } from "../vault/catalog";
import { useCommand } from "./activate";
import {
  buildVaultTargetChoices,
  canGuide,
  isTerminalSafeArg,
  promptVaultTargetPick,
  truncateHint,
} from "./interactive";
import { homePath } from "./output";

export const agentsCommand = defineCommand(
  "agents",
  {
    description: "Inspect detected coding agents and pin or disable adapter links in config.json",
    examples: [
      "kask agents",
      "kask agents --all",
      "kask agents --configure",
      "kask agents --pin claude-code --mode pinned",
    ],
  },
  (cmd) =>
    cmd
      .flags({
        configure: {
          type: "boolean",
          description: "Interactively configure adapter mode, pinned agents, and disabled agents",
        },
        pin: {
          type: "string",
          multiple: true,
          description: "Pin project or global-only adapter ID(s) to always receive adapter links",
        },
        unpin: {
          type: "string",
          multiple: true,
          description: "Remove agent ID(s) from pinned list",
        },
        disable: {
          type: "string",
          multiple: true,
          description: "Disable detected agent ID(s)",
        },
        enable: {
          type: "string",
          multiple: true,
          description: "Re-enable previously disabled agent ID(s)",
        },
        mode: {
          type: "string",
          choices: ["auto", "pinned"] as const,
          description: "Set agent adapter mode (auto or pinned)",
        },
        all: {
          type: "boolean",
          description: "Show all supported agents, including undetected ones",
        },
      })
      .output(declareOutput<Record<string, unknown>>())
      .action(async ({ flags, stdout }) => {
        const hasMutation = Boolean(
          flags.pin?.length ||
          flags.unpin?.length ||
          flags.disable?.length ||
          flags.enable?.length ||
          flags.mode,
        );

        let config = await readConfig();

        if (flags.configure) {
          if (!canGuide(flags)) {
            throw new KaskError(
              "INVALID_ARGS",
              "`--configure` requires an interactive terminal (TTY) and cannot be combined with `--json`. Pass `--mode`, `--pin`, `--unpin`, `--disable`, or `--enable` instead.",
            );
          }

          const currentInspected = await inspectAgents(config);

          const adapters = [
            ...currentInspected.filter((a) => !a.capability.universal),
            ...currentInspected.filter(
              (a) => a.capability.universal && a.capability.globalAdapter === true,
            ),
          ];

          const adapterPathHint = (cap: (typeof adapters)[number]["capability"]) => {
            if (!cap.universal) return cap.projectDir;

            const resolvedGlobal = resolveAgentGlobalSkillsDir(cap);

            return `global: ${resolvedGlobal ? homePath(resolvedGlobal) : `~/${cap.globalDir}`}`;
          };

          const nextMode = await select({
            message: "Adapter linking mode",
            choices: [
              {
                label: "auto",
                value: "auto" as const,
                hint: "link detected project and global-only adapters automatically (recommended)",
              },
              {
                label: "pinned",
                value: "pinned" as const,
                hint: "link only explicitly pinned adapters",
              },
            ],
            default: config.agents.mode,
          });

          const nextPinned = await multiselect({
            message: "Pin adapters (project and global-only; always receive adapter links)",
            choices: adapters.map((a) => ({
              label: a.capability.id,
              value: a.capability.id,
              hint: `${a.capability.name} · ${adapterPathHint(a.capability)}${a.detected ? " (detected)" : ""}`,
            })),
            default: config.agents.pinned.filter((id) =>
              adapters.some((a) => a.capability.id === id),
            ),
          });

          const pinnedSet = new Set(nextPinned);
          const disableable = adapters.filter((a) => a.detected && !pinnedSet.has(a.capability.id));
          const disableableIds = new Set(disableable.map((a) => a.capability.id));

          let nextDisabled = config.agents.disabled.filter((id) => !pinnedSet.has(id));

          if (nextMode === "auto" && disableable.length > 0) {
            const pickedDisabled = await multiselect({
              message: "Disable detected adapters you want kask to ignore",
              choices: disableable.map((a) => ({
                label: a.capability.id,
                value: a.capability.id,
                hint: `${a.capability.name} · ${adapterPathHint(a.capability)}`,
              })),
              default: nextDisabled.filter((id) => disableableIds.has(id)),
            });

            nextDisabled = [
              ...nextDisabled.filter((id) => !disableableIds.has(id)),
              ...pickedDisabled,
            ];
          }

          config = await updateConfig((curr) => ({
            ...curr,
            agents: {
              mode: nextMode,
              pinned: [...nextPinned].sort(),
              disabled: [...nextDisabled].sort(),
            },
          }));
        }

        if (hasMutation) {
          for (const id of [
            ...(flags.pin ?? []),
            ...(flags.unpin ?? []),
            ...(flags.disable ?? []),
            ...(flags.enable ?? []),
          ]) {
            if (!getAgentCapability(id)) {
              throw new KaskError(
                "INVALID_ARGS",
                `Unknown agent ID "${id}". Run \`kask agents --all\` to list valid IDs.`,
              );
            }
          }

          config = await updateConfig((curr) => {
            const pinned = new Set(curr.agents.pinned);
            const disabled = new Set(curr.agents.disabled);

            for (const id of flags.pin ?? []) {
              pinned.add(id);

              disabled.delete(id);
            }

            for (const id of flags.unpin ?? []) {
              pinned.delete(id);
            }

            for (const id of flags.disable ?? []) {
              disabled.add(id);

              pinned.delete(id);
            }

            for (const id of flags.enable ?? []) {
              disabled.delete(id);
            }

            return {
              ...curr,
              agents: {
                mode: flags.mode ?? curr.agents.mode,
                pinned: [...pinned].sort(),
                disabled: [...disabled].sort(),
              },
            };
          });
        }

        const inspected = await inspectAgents(config);

        const visible = flags.all
          ? inspected
          : inspected.filter((a) => a.detected || a.pinned || a.disabled || a.active);

        stdout(`${bold("Adapter mode:")} ${config.agents.mode}`);

        if (visible.length === 0) {
          stdout(
            dim(
              "No coding agents detected on this machine. Run `kask agents --all` to list all supported agents.",
            ),
          );
        } else {
          const rows = visible.map((a) => [
            a.capability.id,
            a.capability.universal
              ? a.capability.globalAdapter
                ? "universal (global adapter)"
                : "universal"
              : "adapter",
            a.detected ? green("yes") : dim("no"),
            a.disabled
              ? "disabled"
              : a.pinned
                ? "pinned"
                : a.active
                  ? green("active")
                  : dim("inactive"),
            a.capability.projectDir,
            a.capability.promptTriggerPrefix ?? a.capability.promptPicker,
          ]);

          stdout(
            table(["Agent", "Class", "Detected", "Status", "Project Dir", "Picker"], rows, {
              border: false,
            }),
          );
        }

        return {
          mode: config.agents.mode,
          pinned: config.agents.pinned,
          disabled: config.agents.disabled,
          agents: visible.map((a) => ({
            id: a.capability.id,
            name: a.capability.name,
            universal: a.capability.universal,
            detected: a.detected,
            active: a.active,
            pinned: a.pinned,
            disabled: a.disabled,
            projectDir: a.capability.projectDir,
            globalDir: a.capability.globalDir,
            ...(a.capability.globalAdapter ? { globalAdapter: true } : {}),
            promptPicker: a.capability.promptPicker,
            ...(a.capability.promptTriggerPrefix
              ? { promptTriggerPrefix: a.capability.promptTriggerPrefix }
              : {}),
            supportsDisableModelInvocation: a.capability.supportsDisableModelInvocation,
            supportsOpenAiYaml: a.capability.supportsOpenAiYaml,
            discoveryBehavior: a.capability.discoveryBehavior,
          })),
        };
      }),
);

const presetListCommand = defineCommand(
  "list",
  {
    aliases: ["ls"],
    description: "List all configured presets",
  },
  (sub) =>
    sub.output(declareOutput<Record<string, unknown>>()).action(async ({ stdout }) => {
      const config = await readConfig();

      const entries = Object.entries(config.presets).sort(([a], [b]) => (a < b ? -1 : 1));

      if (entries.length === 0) {
        stdout(dim("No presets configured. Create one with `kask preset set <name> <skills...>`."));

        return { presets: {} };
      }

      const rows = entries.map(([name, refs]) => [
        `@${formatTerminalIdentifier(name)}`,
        refs.map(formatTerminalIdentifier).join(", "),
      ]);

      stdout(table(["Preset", "Targets"], rows, { border: false }));

      return { presets: config.presets };
    }),
);

const presetSetCommand = defineCommand(
  "set",
  {
    description: "Create or update a named preset",
    examples: ["kask preset set frontend", "kask preset set frontend vercel-labs/agent-skills"],
  },
  (sub) =>
    sub
      .use(nextSteps)
      .args(
        {
          name: "name",
          type: "string",
          required: true,
          prompt: "Preset name (without @)",
          description: "Preset name (without leading @)",
        },
        {
          name: "targets",
          type: "string",
          variadic: true,
          description:
            "Skill or repository references to include in the preset (opens interactive picker if omitted in a terminal)",
        },
      )
      .output(declareOutput<Record<string, unknown>>())
      .action(async ({ args, flags, ctx, stdout }) => {
        const name = args.name.replace(/^@/, "").trim();

        if (!name) {
          throw new KaskError("INVALID_ARGS", "Preset name cannot be empty.");
        }

        let rawTargets = args.targets;

        if (rawTargets.length === 0) {
          if (!canGuide(flags)) {
            throw new KaskError(
              "INVALID_ARGS",
              "Specify at least one skill or repository reference for the preset.",
            );
          }

          const [config, vault] = await Promise.all([readConfig(), readVaultLock()]);

          const choices = buildVaultTargetChoices(vault);

          if (choices.length === 0) {
            throw new KaskError(
              "NOT_FOUND",
              "Vault is empty. Add skills with `kask add <owner>/<repo>` before creating a preset.",
            );
          }

          const existingTargets = getOwn(config.presets, name) ?? [];
          const choiceValues = new Set(choices.map((c) => c.value));

          rawTargets = await promptVaultTargetPick({
            message: `Select vault skills or repositories for @${formatTerminalIdentifier(name)}`,
            placeholder: "Type to filter vault skills...",
            choices,
            defaultValues: existingTargets.filter((t) => choiceValues.has(t)),
          });
        }

        const targets = [...new Set(rawTargets)];

        await updateConfig((curr) => ({
          ...curr,
          presets: {
            ...curr.presets,
            [name]: targets,
          },
        }));

        const safeName = formatTerminalIdentifier(name);

        stdout(
          `${green("Saved")} preset ${cyan(`@${safeName}`)}: ${targets.map(formatTerminalIdentifier).join(", ")}`,
        );

        if (canGuide(flags) && isTerminalSafeArg(name)) {
          const steps = await ctx.nextSteps;

          steps.add(
            useCommand,
            { args: { targets: [`@${name}`] } },
            `Activate @${name} in a project`,
          );
        }

        return { name, targets };
      }),
);

const presetRemoveCommand = defineCommand(
  "remove",
  {
    aliases: ["rm"],
    description: "Remove a named preset",
    examples: ["kask preset remove", "kask preset remove frontend"],
  },
  (sub) =>
    sub
      .use(confirmation)
      .args({
        name: "name",
        type: "string",
        description:
          "Preset name (without leading @; opens interactive picker if omitted in a terminal)",
      })
      .output(declareOutput<Record<string, unknown>>())
      .action(async ({ args, flags, ctx, stdout }) => {
        const config = await readConfig();

        let name = args.name?.replace(/^@/, "").trim();

        if (!name) {
          if (!canGuide(flags)) {
            throw new KaskError(
              "INVALID_ARGS",
              "Specify a preset name to remove (e.g. `kask preset remove frontend`).",
            );
          }

          const entries = Object.entries(config.presets).sort(([a], [b]) => a.localeCompare(b));

          if (entries.length === 0) {
            stdout(dim("No presets configured."));

            return { removed: null };
          }

          name = await select({
            message: "Select a preset to remove",
            choices: entries.map(([presetName, refs]) => ({
              label: `@${formatTerminalIdentifier(presetName)}`,
              value: presetName,
              hint: truncateHint(refs.join(", ")),
            })),
          });
        }

        if (!getOwn(config.presets, name)) {
          throw new KaskError("NOT_FOUND", `Preset "@${name}" does not exist.`);
        }

        if (canGuide(flags)) {
          const ask = await ctx.confirm;

          await ask(`Remove preset @${formatTerminalIdentifier(name)}?`);
        }

        const removedName = name;

        await updateConfig((curr) => {
          const nextPresets = { ...curr.presets };

          delete nextPresets[removedName];

          return { ...curr, presets: nextPresets };
        });

        stdout(`${green("Removed")} preset ${cyan(`@${formatTerminalIdentifier(removedName)}`)}.`);

        return { removed: removedName };
      }),
);

export const presetCommand = defineCommand(
  "preset",
  {
    description: "Manage named @presets in config.json",
  },
  (cmd) => cmd.add(presetListCommand, presetSetCommand, presetRemoveCommand),
);
