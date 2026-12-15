import { z } from "zod";
import { KaskError } from "./core/errors";

const AgentModeSchema = z.enum(["auto", "pinned"]);

const TrustModeSchema = z.enum(["open", "warn", "strict"]);

const WholeRepoModeSchema = z.enum(["router", "flat"]);

const RouterStrategySchema = z.enum(["generate", "upstream"]);

const DeliveryModeSchema = z.enum(["symlink", "copy"]);

const SPEC_SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SHA256_DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

const SpecSkillNameSchema = z
  .string()
  .min(1)
  .max(64)
  .regex(SPEC_SKILL_NAME_RE, "must be a valid Agent Skills name (lowercase [a-z0-9-])");

const Sha256DigestSchema = z
  .string()
  .regex(SHA256_DIGEST_RE, "must be a canonical sha256:<64-hex> digest");

function isSafeStateKey(key: string) {
  if (!key || key.includes("\0") || key.endsWith("/")) {
    return false;
  }

  const segments = key.split("/");

  return !segments.some((segment) => segment === "..");
}

function isSafeSingleSegment(segment: string) {
  return (
    segment.length > 0 &&
    segment !== "." &&
    segment !== ".." &&
    !segment.includes("/") &&
    !segment.includes("\\") &&
    !segment.includes("\0")
  );
}

function isSafePathSegments(value: string) {
  if (!value || value.startsWith("/") || value.endsWith("/") || value.includes("\\")) {
    return false;
  }

  return value.split("/").every(isSafeSingleSegment);
}

const SafeSingleSegmentSchema = z
  .string()
  .min(1)
  .refine(
    isSafeSingleSegment,
    "must be a safe single path segment without separators or traversal",
  );

const SafeOwnerPathSchema = z
  .string()
  .min(1)
  .refine(isSafePathSegments, "must be a safe relative owner path without traversal segments");

const ManagedStateKeySchema = z
  .string()
  .min(1)
  .refine(isSafeStateKey, "must be a valid managed path key without traversal segments");

const KaskAgentsConfigSchema = z.object({
  mode: AgentModeSchema,
  pinned: z.array(z.string()),
  disabled: z.array(z.string()),
});

const KaskTrustConfigSchema = z.object({
  mode: TrustModeSchema,
  hosts: z.array(z.string()),
  orgs: z.array(z.string()),
  repos: z.array(z.string()),
});

const KaskDefaultsConfigSchema = z.object({
  wholeRepoMode: WholeRepoModeSchema,
  routerStrategy: RouterStrategySchema,
  copy: z.boolean(),
  gitExclude: z.boolean(),
});

export const KaskConfigSchema = z.object({
  version: z.literal(1),
  vaultDir: z.string().min(1),
  agents: KaskAgentsConfigSchema,
  trust: KaskTrustConfigSchema,
  presets: z.record(z.string(), z.array(z.string())),
  defaults: KaskDefaultsConfigSchema,
});

export const PartialKaskConfigSchema = z.object({
  version: z.literal(1).optional(),
  vaultDir: z.string().optional(),
  agents: KaskAgentsConfigSchema.partial().optional(),
  trust: KaskTrustConfigSchema.partial().optional(),
  presets: z.record(z.string(), z.array(z.string())).optional(),
  defaults: KaskDefaultsConfigSchema.partial().optional(),
});

const VaultSkillRecordSchema = z.object({
  name: SpecSkillNameSchema,
  sourcePath: z.string(),
  commitSha: z.string(),
  treeDigest: Sha256DigestSchema,
  description: z.string(),
  hasScripts: z.boolean(),
  hasNativeInvocationFeatures: z.boolean(),
  installedAt: z.string(),
  updatedAt: z.string(),
  tags: z.array(z.string()).exactOptional(),
});

const VaultRepoRecordSchema = z.object({
  source: z.string(),
  sourceType: z.enum(["git", "local", "well-known"]).exactOptional(),
  host: SafeSingleSegmentSchema,
  owner: SafeOwnerPathSchema,
  repo: SafeSingleSegmentSchema,
  ref: z.string(),
  commitSha: z.string().exactOptional(),
  selection: z.union([z.literal("all"), z.array(z.string())]),
  excludedSkills: z.array(SpecSkillNameSchema).exactOptional(),
  discoveryVersion: z.number().int().positive().exactOptional(),
  detectedRouter: z.string().nullable().exactOptional(),
  availableSkills: z.array(z.string()),
  skills: z.record(SpecSkillNameSchema, VaultSkillRecordSchema),
});

export const VaultLockSchema = z.object({
  version: z.literal(1),
  repos: z.record(z.string(), VaultRepoRecordSchema),
});

const SkillSourceMetaSchema = z.object({
  type: z.enum(["git", "local", "well-known"]),
  locator: z.string(),
  host: z.string(),
  owner: z.string(),
  repo: z.string(),
  ref: z.string(),
  commitSha: z.string().exactOptional(),
  sourcePath: z.string().exactOptional(),
});

const ProjectSkillEntrySchema = z.object({
  id: z.string().min(1),
  publicName: SpecSkillNameSchema,
  kind: z.literal("skill"),
  mode: z.enum(["flat", "manual"]),
  delivery: DeliveryModeSchema,
  source: SkillSourceMetaSchema.extend({
    commitSha: z.string(),
    sourcePath: z.string(),
  }),
  treeDigest: Sha256DigestSchema,
});

const PackMemberRecordSchema = z.object({
  name: SpecSkillNameSchema,
  sourcePath: z.string(),
  commitSha: z.string(),
  treeDigest: Sha256DigestSchema,
  promoted: z.boolean(),
  description: z.string().exactOptional(),
});

const ProjectPackEntrySchema = z.object({
  id: z.string().min(1),
  publicName: SpecSkillNameSchema,
  kind: z.literal("pack"),
  mode: z.literal("router"),
  routerStrategy: RouterStrategySchema,
  upstreamRouterSkill: SpecSkillNameSchema.nullable(),
  delivery: DeliveryModeSchema,
  members: z.array(PackMemberRecordSchema),
  source: SkillSourceMetaSchema,
  projectionDigest: Sha256DigestSchema.exactOptional(),
});

const ProjectLockEntrySchema = z.discriminatedUnion("kind", [
  ProjectSkillEntrySchema,
  ProjectPackEntrySchema,
]);

export const ProjectLockSchema = z.object({
  version: z.literal(1),
  projectionVersion: z.literal(1),
  entries: z.array(ProjectLockEntrySchema),
});

const ManagedSymlinkRecordSchema = z.object({
  entryId: z.string().min(1),
  kind: z.literal("symlink"),
  target: z.string().min(1),
  treeDigest: Sha256DigestSchema.exactOptional(),
  adapter: z.string().exactOptional(),
  createdDirs: z.array(ManagedStateKeySchema).exactOptional(),
});

const ManagedProjectionRecordSchema = z.object({
  entryId: z.string().min(1),
  kind: z.literal("projection"),
  target: z.string().min(1),
  treeDigest: Sha256DigestSchema,
  adapter: z.string().exactOptional(),
  createdDirs: z.array(ManagedStateKeySchema).exactOptional(),
});

const ManagedCopyRecordSchema = z.object({
  entryId: z.string().min(1),
  kind: z.literal("copy"),
  treeDigest: Sha256DigestSchema,
  adapter: z.string().exactOptional(),
  createdDirs: z.array(ManagedStateKeySchema).exactOptional(),
});

const ManagedPathRecordSchema = z.discriminatedUnion("kind", [
  ManagedSymlinkRecordSchema,
  ManagedProjectionRecordSchema,
  ManagedCopyRecordSchema,
]);

export const ProjectStateSchema = z.object({
  version: z.literal(1),
  managed: z.record(ManagedStateKeySchema, ManagedPathRecordSchema),
});

export const KnownProjectsRegistrySchema = z.object({
  version: z.literal(1),
  projects: z.array(z.string()),
});

export type RouterStrategy = z.infer<typeof RouterStrategySchema>;

export type DeliveryMode = z.infer<typeof DeliveryModeSchema>;

export type KaskConfig = z.infer<typeof KaskConfigSchema>;

export type VaultSkillRecord = z.infer<typeof VaultSkillRecordSchema>;

export type VaultRepoRecord = z.infer<typeof VaultRepoRecordSchema>;

export type VaultLock = z.infer<typeof VaultLockSchema>;

export type ProjectSkillEntry = z.infer<typeof ProjectSkillEntrySchema>;

export type PackMemberRecord = z.infer<typeof PackMemberRecordSchema>;

export type ProjectPackEntry = z.infer<typeof ProjectPackEntrySchema>;

export type ProjectLock = z.infer<typeof ProjectLockSchema>;

export type ManagedPathRecord = z.infer<typeof ManagedPathRecordSchema>;

export type ProjectState = z.infer<typeof ProjectStateSchema>;

export type KnownProjectsRegistry = z.infer<typeof KnownProjectsRegistrySchema>;

function formatZodIssues(issues: ReadonlyArray<z.core.$ZodIssue>) {
  return issues
    .slice(0, 5)
    .map((issue) => {
      const path = issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";

      return `${path}${issue.message}`;
    })
    .join("; ");
}

export function validateWithSchema<T>(
  schema: z.ZodType<T>,
  value: unknown,
  label: string,
  filePath: string,
) {
  const result = schema.safeParse(value);

  if (!result.success) {
    throw new KaskError(
      "INVALID_SCHEMA",
      `Invalid ${label} at "${filePath}": ${formatZodIssues(result.error.issues)}`,
      {
        details: {
          path: filePath,
          issues: result.error.issues.map((i) => ({
            path: i.path.join("."),
            message: i.message,
          })),
        },
      },
    );
  }

  return result.data;
}

export function getOwn<T>(record: Record<string, T> | undefined, key: string) {
  return record && Object.hasOwn(record, key) ? record[key] : undefined;
}

export function parsePersistedJson<T>(
  schema: z.ZodType<T>,
  raw: string,
  label: string,
  filePath: string,
) {
  let parsed: unknown;

  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);

    throw new KaskError(
      "INVALID_SCHEMA",
      `Malformed JSON in ${label} at "${filePath}": ${detail}`,
      {
        details: { path: filePath },
        cause: err,
      },
    );
  }

  return validateWithSchema(schema, parsed, label, filePath);
}
