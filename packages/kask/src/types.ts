export type {
  DeliveryMode,
  KaskConfig,
  KnownProjectsRegistry,
  ManagedPathRecord,
  PackMemberRecord,
  ProjectLock,
  ProjectPackEntry,
  ProjectSkillEntry,
  ProjectState,
  RouterStrategy,
  VaultLock,
  VaultRepoRecord,
  VaultSkillRecord,
} from "./schemas";

export interface SkillFrontmatter {
  name: string;
  description: string;
  license?: string;
  compatibility?: string;
  metadata?: Record<string, unknown>;
  "allowed-tools"?: string;
  "disable-model-invocation"?: boolean;
  "user-invocable"?: boolean;
  context?: string;
  [key: string]: unknown;
}

export interface ParsedSkill {
  frontmatter: SkillFrontmatter;
  rawFrontmatter: string;
  body: string;
  raw: string;
  hasNativeInvocationFeatures: boolean;
  nativeInvocationReasons: string[];
}

export interface SpecValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
  frontmatterWarnings: string[];
  parsed?: ParsedSkill;
  hasScripts: boolean;
}

type PromptPickerType = "/" | "$" | "none";

export interface AgentCapability {
  id: string;
  name: string;
  universal: boolean;
  globalAdapter?: boolean;
  projectDir: string;
  globalDir: string | null;
  globalEnvVar?: string;
  globalEnvSubdir?: string;
  configDirEnvVar?: string;
  promptPicker: PromptPickerType;
  promptTriggerPrefix?: string;
  supportsDisableModelInvocation: boolean;
  supportsOpenAiYaml: boolean;
  supportsUserInvocable: boolean;
  discoveryBehavior: string;
  detectDirs: string[];
  detectBinaries?: string[];
  detectSettingsFiles?: string[];
  hooksSupported?: boolean;
  mcpSupported?: boolean;
}

export interface DetectedAgent {
  capability: AgentCapability;
  detected: boolean;
  reasons: string[];
  active: boolean;
  disabled: boolean;
  pinned: boolean;
}

export interface RuntimeEnv {
  HOME?: string;
  KASK_HOME?: string;
  PATH?: string;
  XDG_CONFIG_HOME?: string;
  CLAUDE_CONFIG_DIR?: string;
  PI_CODING_AGENT_DIR?: string;
  GROK_HOME?: string;
  KIMI_CODE_HOME?: string;
  KILO_CONFIG_DIR?: string;
  HERMES_HOME?: string;
  GITHUB_TOKEN?: string;
  GH_TOKEN?: string;
  KASK_BYPASS?: string;
  KASK_MCP_ALLOWED_ROOTS?: string;
  [key: string]: string | undefined;
}
