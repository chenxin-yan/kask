export type AgentId =
  | "codex"
  | "opencode"
  | "gemini-cli"
  | "cursor"
  | "github-copilot"
  | "antigravity"
  | "amp"
  | "windsurf"
  | "kiro-cli"
  | "zed"
  | "goose"
  | "openhands"
  | "qwen-code"
  | "junie"
  | "augment"
  | "pi"
  | "oh-my-pi"
  | "factory-droid"
  | "devin"
  | "grok-build"
  | "kimi"
  | "kilo"
  | "hermes"
  | "claude-code"
  | "cline"
  | "trae"
  | "continue";

export interface AgentMeta {
  id: AgentId;
  name: string;
  shortName?: string;
  kind: "universal" | "adapter";
  projectDir?: string;
  monochrome: boolean;
}

export const SUPPORTED_AGENTS: readonly AgentMeta[] = [
  { id: "codex", name: "Codex", kind: "universal", monochrome: false },
  { id: "opencode", name: "OpenCode", kind: "universal", monochrome: true },
  { id: "gemini-cli", name: "Gemini CLI", kind: "universal", monochrome: false },
  { id: "cursor", name: "Cursor", kind: "universal", monochrome: true },
  { id: "github-copilot", name: "GitHub Copilot", kind: "universal", monochrome: true },
  { id: "antigravity", name: "Antigravity", kind: "universal", monochrome: false },
  { id: "amp", name: "Amp", kind: "universal", monochrome: false },
  {
    id: "windsurf",
    name: "Windsurf (Devin Desktop)",
    shortName: "Windsurf",
    kind: "universal",
    monochrome: true,
  },
  { id: "kiro-cli", name: "Kiro CLI", kind: "universal", monochrome: false },
  { id: "zed", name: "Zed", kind: "universal", monochrome: true },
  { id: "goose", name: "Goose", kind: "universal", monochrome: true },
  { id: "openhands", name: "OpenHands", kind: "universal", monochrome: false },
  { id: "qwen-code", name: "Qwen Code", kind: "universal", monochrome: false },
  { id: "junie", name: "Junie", kind: "universal", monochrome: false },
  { id: "augment", name: "Augment", kind: "universal", monochrome: true },
  { id: "pi", name: "Pi Coding Agent", shortName: "Pi", kind: "universal", monochrome: true },
  { id: "oh-my-pi", name: "Oh My Pi", kind: "universal", monochrome: true },
  {
    id: "factory-droid",
    name: "Factory Droid CLI",
    shortName: "Droid",
    kind: "universal",
    monochrome: true,
  },
  { id: "devin", name: "Devin CLI", shortName: "Devin", kind: "universal", monochrome: true },
  {
    id: "grok-build",
    name: "Grok Build CLI",
    shortName: "Grok",
    kind: "universal",
    monochrome: true,
  },
  { id: "kimi", name: "Kimi Code CLI", shortName: "Kimi", kind: "universal", monochrome: true },
  { id: "kilo", name: "Kilo Code CLI", shortName: "Kilo", kind: "universal", monochrome: true },
  { id: "hermes", name: "Hermes Agent", shortName: "Hermes", kind: "universal", monochrome: true },
  {
    id: "claude-code",
    name: "Claude Code",
    kind: "adapter",
    projectDir: ".claude/skills",
    monochrome: false,
  },
  {
    id: "cline",
    name: "Cline",
    kind: "adapter",
    projectDir: ".cline/skills",
    monochrome: true,
  },
  {
    id: "trae",
    name: "Trae",
    kind: "adapter",
    projectDir: ".trae/skills",
    monochrome: false,
  },
  {
    id: "continue",
    name: "Continue",
    kind: "adapter",
    projectDir: ".continue/skills",
    monochrome: true,
  },
] as const;

export const AGENT_MAP: Record<AgentId, AgentMeta> = Object.fromEntries(
  SUPPORTED_AGENTS.map((agent) => [agent.id, agent]),
) as Record<AgentId, AgentMeta>;

interface AgentIconProps {
  id: AgentId;
  size?: number;
  className?: string;
}

export function AgentIcon({ id, size = 18, className = "" }: AgentIconProps) {
  const agent = AGENT_MAP[id];

  return (
    <img
      src={`/agents/${id}.svg`}
      alt=""
      aria-hidden="true"
      width={size}
      height={size}
      loading="lazy"
      decoding="async"
      className={`inline-block shrink-0 object-contain not-prose my-0! ${agent.monochrome ? "dark:invert" : ""} ${className}`.trim()}
      style={{ width: size, height: size }}
    />
  );
}

interface AgentLabelProps {
  id: AgentId;
  label?: string;
  size?: number;
  showId?: boolean;
}

export function AgentLabel({ id, label, size = 16, showId = false }: AgentLabelProps) {
  const name = label ?? AGENT_MAP[id].name;

  if (showId) {
    return (
      <span className="inline-grid grid-cols-[auto_auto] items-baseline gap-x-2.5 whitespace-nowrap">
        <AgentIcon id={id} size={size} className="row-span-2 mt-[0.2em] self-start" />
        <span className="font-medium text-fd-foreground">{name}</span>
        <code className="not-prose col-start-2 font-mono text-xs leading-5 text-fd-muted-foreground">
          {id}
        </code>
      </span>
    );
  }

  return (
    <span className="whitespace-nowrap font-medium text-fd-foreground">
      <AgentIcon id={id} size={size} className="me-1.5 align-[-0.2em]" />
      {name}
    </span>
  );
}
