import { lstat, readdir, readFile, readlink, realpath } from "node:fs/promises";
import { basename, join, relative } from "node:path";
import YAML from "yaml";
import { trimChar, trimEndChar } from "./text";
import type { ParsedSkill, SkillFrontmatter, SpecValidationResult } from "../types";

const SKILL_NAME_REGEX = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_SKILL_NAME_LENGTH = 64;
const MAX_SKILL_DESCRIPTION_LENGTH = 1024;

export function isValidSpecSkillName(name: string) {
  return (
    typeof name === "string" &&
    name.length >= 1 &&
    name.length <= MAX_SKILL_NAME_LENGTH &&
    SKILL_NAME_REGEX.test(name)
  );
}

export function sanitizeSkillName(raw: string) {
  const collapsed = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/-{2,}/g, "-");

  const lowered = trimEndChar(trimChar(collapsed, "-").slice(0, MAX_SKILL_NAME_LENGTH), "-");

  return lowered || "skill";
}

function scanLeadingPrefix(text: string) {
  let pos = 0;
  const comments: string[] = [];

  while (pos < text.length) {
    const ch = text[pos];

    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      pos += 1;

      continue;
    }

    if (text.startsWith("<!--", pos)) {
      const closeIdx = text.indexOf("-->", pos + 4);

      if (closeIdx === -1) return { end: 0, comments: [] as string[] };

      comments.push(text.slice(pos, closeIdx + 3));

      pos = closeIdx + 3;

      continue;
    }

    break;
  }

  return { end: pos, comments };
}

export function prependLeadingCommentsToBody(body: string, leadingPrefix: string) {
  const { comments } = scanLeadingPrefix(leadingPrefix);

  if (comments.length === 0) return body;

  let bodyStart = 0;

  while (bodyStart < body.length && (body[bodyStart] === "\n" || body[bodyStart] === "\r")) {
    bodyStart += 1;
  }

  const block = comments.join("\n");
  const rest = bodyStart > 0 ? body.slice(bodyStart) : body;

  return rest ? `\n${block}\n\n${rest}` : `\n${block}\n`;
}

export function extractFrontmatterParts(raw: string) {
  const normalized = raw.startsWith("\uFEFF") ? raw.slice(1) : raw;
  const { end } = scanLeadingPrefix(normalized);
  const candidate = end > 0 ? normalized.slice(end) : normalized;
  const leadingPrefix = end > 0 ? normalized.slice(0, end) : "";

  const match =
    /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(candidate) ??
    /^---\r?\n()---(?:\r?\n|$)([\s\S]*)$/.exec(candidate);

  return match
    ? {
        hasFrontmatter: true,
        rawFrontmatter: match[1] ?? "",
        body: match[2] ?? "",
        skippedLeadingPrefix: end > 0,
        leadingPrefix,
      }
    : {
        hasFrontmatter: false,
        rawFrontmatter: "",
        body: normalized,
        skippedLeadingPrefix: false,
        leadingPrefix: "",
      };
}

function detectNativeInvocationFeatures(frontmatter: Record<string, unknown>, body: string) {
  const reasons: string[] = [];

  if (frontmatter.context === "fork") {
    reasons.push("frontmatter sets `context: fork`");
  }

  if (/\$ARGUMENTS\b|\$1\b|\$2\b/.test(body)) {
    reasons.push("body references `$ARGUMENTS` or positional prompt variables");
  }

  if (/!`[^`\n]+`/.test(body)) {
    reasons.push("body uses dynamic shell command injection (!`...`)");
  }

  return { hasNative: reasons.length > 0, reasons };
}

export function recoverUnquotedColonScalars(rawFrontmatter: string) {
  const repaired: string[] = [];
  const fixedKeys: string[] = [];

  for (const line of rawFrontmatter.split("\n")) {
    const match = /^([a-zA-Z0-9_-]+):\s+(.+)$/.exec(line);

    if (match) {
      const [, key, rawValue] = match;

      if (key && rawValue) {
        const trimmed = rawValue.trim();

        const isSimpleScalar =
          !trimmed.startsWith('"') &&
          !trimmed.startsWith("'") &&
          !trimmed.startsWith("[") &&
          !trimmed.startsWith("{") &&
          !trimmed.startsWith("|") &&
          !trimmed.startsWith(">");

        if (isSimpleScalar && trimmed.includes(": ")) {
          repaired.push(`${key}: ${JSON.stringify(trimmed)}`);

          fixedKeys.push(key);

          continue;
        }
      }
    }

    repaired.push(line);
  }

  return { text: repaired.join("\n"), fixedKeys };
}

export function parseSkillMarkdown(raw: string) {
  const errors: string[] = [];
  const warnings: string[] = [];

  const parts = extractFrontmatterParts(raw);

  if (!parts.hasFrontmatter) {
    errors.push("SKILL.md is missing leading YAML frontmatter delimited by `---`.");

    return { errors, warnings };
  }

  if (parts.skippedLeadingPrefix) {
    warnings.push(
      "SKILL.md has leading blank lines or HTML comments before YAML frontmatter; place --- on the first line for strict Agent Skills compliance.",
    );
  }

  let data: unknown;

  try {
    data = YAML.parse(parts.rawFrontmatter);
  } catch (err) {
    const recovered = recoverUnquotedColonScalars(parts.rawFrontmatter);

    if (recovered.fixedKeys.length > 0) {
      try {
        data = YAML.parse(recovered.text);

        warnings.push(
          `SKILL.md frontmatter field(s) (${recovered.fixedKeys.join(", ")}) contain unquoted ": "; quote the value for strict YAML compliance.`,
        );
      } catch {
        errors.push(
          `SKILL.md YAML frontmatter failed to parse: ${err instanceof Error ? err.message : String(err)}`,
        );

        return { errors, warnings };
      }
    } else {
      errors.push(
        `SKILL.md YAML frontmatter failed to parse: ${err instanceof Error ? err.message : String(err)}`,
      );

      return { errors, warnings };
    }
  }

  if (!data || typeof data !== "object" || Array.isArray(data)) {
    errors.push("SKILL.md YAML frontmatter must be a mapping/object.");

    return { errors, warnings };
  }

  const record = data as Record<string, unknown>;
  const name = record.name;
  const description = record.description;

  if (typeof name !== "string" || name.trim() === "") {
    errors.push("SKILL.md frontmatter requires a non-empty string `name` field.");
  } else if (!isValidSpecSkillName(name)) {
    errors.push(
      `SKILL.md frontmatter \`name\` ("${name}") must be 1-${MAX_SKILL_NAME_LENGTH} lowercase [a-z0-9-] characters with no leading, trailing, or consecutive hyphens.`,
    );
  }

  if (typeof description !== "string" || description.trim() === "") {
    errors.push("SKILL.md frontmatter requires a non-empty string `description` field.");
  } else if (description.length > MAX_SKILL_DESCRIPTION_LENGTH) {
    errors.push(
      `SKILL.md frontmatter \`description\` exceeds ${MAX_SKILL_DESCRIPTION_LENGTH} characters (${description.length}).`,
    );
  }

  const native = detectNativeInvocationFeatures(record, parts.body);

  const frontmatter: SkillFrontmatter = {
    ...record,
    name: typeof name === "string" ? name : "",
    description: typeof description === "string" ? description.trim() : "",
  };

  const parsed: ParsedSkill = {
    frontmatter,
    rawFrontmatter: parts.rawFrontmatter,
    body: parts.body,
    raw,
    hasNativeInvocationFeatures: native.hasNative,
    nativeInvocationReasons: native.reasons,
  };

  return { parsed, errors, warnings };
}

async function directoryHasScripts(skillDir: string) {
  const scriptsDir = join(skillDir, "scripts");

  try {
    const st = await lstat(scriptsDir);

    if (st.isDirectory()) {
      const entries = await readdir(scriptsDir);

      return entries.some((entry) => entry !== ".DS_Store");
    }

    if (st.isSymbolicLink()) {
      return true;
    }
  } catch {
    return false;
  }

  return false;
}

async function findUnresolvedSymlinks(skillDir: string, dir = skillDir): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });

  const problems = await Promise.all(
    entries.map(async (entry) => {
      const entryPath = join(dir, entry.name);

      if (entry.isDirectory()) {
        return entry.name === ".git" ? [] : findUnresolvedSymlinks(skillDir, entryPath);
      }

      if (!entry.isSymbolicLink()) return [];

      return realpath(entryPath).then(
        () => [],
        async (err: unknown) => [
          `Symlink "${relative(skillDir, entryPath)}" targets "${await readlink(entryPath)}", which does not resolve (${(err as NodeJS.ErrnoException).code ?? String(err)}).`,
        ],
      );
    }),
  );

  return problems.flat();
}

export async function validateSkillDirectory(
  skillDir: string,
  options?: { expectedName?: string; checkDirNameMatch?: boolean },
) {
  const errors: string[] = [];
  const warnings: string[] = [];
  const skillMdPath = join(skillDir, "SKILL.md");

  let raw: string;

  try {
    raw = await readFile(skillMdPath, "utf8");
  } catch {
    return {
      valid: false,
      errors: [`Missing SKILL.md in "${skillDir}".`],
      warnings: [],
      frontmatterWarnings: [],
      hasScripts: false,
    } satisfies SpecValidationResult;
  }

  const { parsed, errors: parseErrors, warnings: parseWarnings } = parseSkillMarkdown(raw);

  errors.push(...parseErrors);

  warnings.push(...parseWarnings);

  const checkDirNameMatch = options?.checkDirNameMatch ?? true;

  if (parsed && parsed.frontmatter.name) {
    const dirName = options?.expectedName ?? basename(skillDir);

    if (checkDirNameMatch && parsed.frontmatter.name !== dirName) {
      errors.push(
        `SKILL.md \`name\` ("${parsed.frontmatter.name}") must match directory name ("${dirName}").`,
      );
    }
  }

  errors.push(...(await findUnresolvedSymlinks(skillDir)));

  const hasScripts = await directoryHasScripts(skillDir);

  if (hasScripts) {
    warnings.push("Skill contains a scripts/ directory; review scripts before running.");
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
    frontmatterWarnings: parseWarnings,
    ...(parsed !== undefined ? { parsed } : {}),
    hasScripts,
  } satisfies SpecValidationResult;
}

export function extractSkillTags(frontmatter: SkillFrontmatter) {
  const tags = new Set<string>();
  const meta = frontmatter.metadata;

  if (meta && typeof meta === "object") {
    const rawTags = meta.tags;

    if (Array.isArray(rawTags)) {
      for (const t of rawTags) {
        if (typeof t === "string" && t.trim()) tags.add(t.trim().toLowerCase());
      }
    } else if (typeof rawTags === "string") {
      for (const t of rawTags.split(/[\s,]+/)) {
        if (t.trim()) tags.add(t.trim().toLowerCase());
      }
    }
  }

  const topTags = frontmatter.tags;

  if (Array.isArray(topTags)) {
    for (const t of topTags) {
      if (typeof t === "string" && t.trim()) tags.add(t.trim().toLowerCase());
    }
  }

  return [...tags].sort();
}
