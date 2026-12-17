import { canPrompt, multifilter, select } from "@crustjs/prompts";
import { formatTerminalIdentifier, formatTerminalValue, sanitizeTerminalLine } from "../core/text";
import { getOwn } from "../schemas";
import type { KaskConfig, RouterStrategy, VaultLock } from "../types";

export function isJsonOutput(flags: object) {
  return "json" in flags && flags.json === true;
}

export function canGuide(flags: object) {
  return !isJsonOutput(flags) && canPrompt();
}

export function isTerminalSafeArg(value: string) {
  return formatTerminalValue(value) === value;
}

export function truncateHint(text: string, maxLength = 72) {
  const singleLine = sanitizeTerminalLine(text);

  if (singleLine.length <= maxLength) return singleLine;

  return `${singleLine.slice(0, maxLength - 3)}...`;
}

export function buildVaultTargetChoices(
  vault: VaultLock,
  options?: {
    activeIds?: ReadonlySet<string> | undefined;
    presets?: Record<string, string[]> | undefined;
    repoPrefix?: string | undefined;
    repoHintSuffix?: string | undefined;
  },
) {
  const choices: Array<{ label: string; value: string; hint: string }> = [];

  if (options?.presets) {
    for (const [presetName, refs] of Object.entries(options.presets).sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      choices.push({
        label: `@${formatTerminalIdentifier(presetName)}`,
        value: `@${presetName}`,
        hint: `preset (${refs.length} target${refs.length === 1 ? "" : "s"})`,
      });
    }
  }

  for (const [repoKey, repoRec] of Object.entries(vault.repos).sort(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const skillNames = Object.keys(repoRec.skills).sort();

    if (skillNames.length > 1) {
      const activeTag = options?.activeIds?.has(repoKey) ? "active · " : "";
      const prefix = options?.repoPrefix ?? "";

      const repoHint = options?.repoHintSuffix
        ? `${skillNames.length} skills ${options.repoHintSuffix}`
        : `repo (${skillNames.length} skills)`;

      choices.push({
        label: `${prefix}${formatTerminalIdentifier(repoKey)}`,
        value: repoKey,
        hint: `${activeTag}${repoHint}`,
      });
    }

    for (const skillName of skillNames) {
      const skill = getOwn(repoRec.skills, skillName);

      if (!skill) continue;

      const id = `${repoKey}#${skillName}`;
      const activeTag = options?.activeIds?.has(id) ? "active · " : "";

      choices.push({
        label: formatTerminalIdentifier(id),
        value: id,
        hint: `${activeTag}${truncateHint(skill.description, 60)}`,
      });
    }
  }

  return choices;
}

export async function promptWholeRepoActivationMode(
  selectedTargets: ReadonlyArray<string>,
  vault: VaultLock,
  config: KaskConfig,
) {
  const selectedMultiSkillRepos = selectedTargets.filter((target) => {
    if (target.startsWith("@") || target.includes("#")) return false;

    const repoRec = getOwn(vault.repos, target);

    return repoRec !== undefined && Object.keys(repoRec.skills).length > 1;
  });

  if (selectedMultiSkillRepos.length === 0) {
    return { pack: undefined as boolean | RouterStrategy | undefined, flat: undefined };
  }

  const repoMode = await select({
    message: "How should multi-skill repositories be activated?",
    choices: [
      {
        label: "Router pack (recommended)",
        value: "pack" as const,
        hint: "single navigator SKILL.md with members under kask-skills/",
      },
      {
        label: "Flat skills",
        value: "flat" as const,
        hint: "link each skill directly into .agents/skills/",
      },
    ],
    default: config.defaults.wholeRepoMode === "flat" ? "flat" : "pack",
  });

  if (repoMode === "flat") {
    return { pack: undefined as boolean | RouterStrategy | undefined, flat: true };
  }

  const allHaveUpstreamRouter = selectedMultiSkillRepos.every((repoKey) =>
    Boolean(getOwn(vault.repos, repoKey)?.detectedRouter),
  );

  if (!allHaveUpstreamRouter) {
    return { pack: true as boolean | RouterStrategy, flat: undefined };
  }

  const strategy = await select({
    message: "Router pack strategy",
    choices: [
      {
        label: "generate",
        value: "generate" as const,
        hint: "generate a compact kask navigator SKILL.md",
      },
      {
        label: "upstream",
        value: "upstream" as const,
        hint: "preserve the repository's detected router skill verbatim",
      },
    ],
    default: config.defaults.routerStrategy,
  });

  return { pack: strategy as boolean | RouterStrategy, flat: undefined };
}

export async function promptVaultTargetPick(options: {
  message: string;
  placeholder: string;
  choices: ReadonlyArray<{ label: string; value: string; hint: string }>;
  defaultValues?: ReadonlyArray<string> | undefined;
}) {
  return multifilter({
    message: options.message,
    placeholder: options.placeholder,
    choices: options.choices,
    default: options.defaultValues,
    required: true,
  });
}
