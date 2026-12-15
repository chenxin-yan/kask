import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import YAML from "yaml";
import { KaskError } from "../core/errors";
import { createDirSymlink } from "../core/fs";
import { digestToDirName } from "../core/paths";
import {
  extractFrontmatterParts,
  isValidSpecSkillName,
  parseSkillMarkdown,
  prependLeadingCommentsToBody,
  recoverUnquotedColonScalars,
  sanitizeSkillName,
} from "../core/spec";
import { assertTreePresent, putProjection } from "../core/store";
import {
  inspectManualAgentsDir,
  linkSiblingEntries,
  linkTreeEntry,
  normalizeEntryKey,
  readTreeSkillMd,
  writeExclusiveFile,
} from "./projection-fs";
import type { PackMemberRecord, RouterStrategy, RuntimeEnv } from "../types";

interface RouterProjectionResult {
  digest: string;
  dir: string;
  existed: boolean;
  publicName: string;
  warnings: string[];
}

export interface RouterMemberInput {
  name: string;
  treeDigest: string;
  description?: string;
}

function escapeSingleLineYaml(value: string) {
  return JSON.stringify(value.replace(/\s+/g, " ").trim());
}

function formatYamlStringScalar(value: string) {
  try {
    if (YAML.parse(value) === value) return value;
  } catch {
    return JSON.stringify(value);
  }

  return JSON.stringify(value);
}

function updateSkillFrontmatter(rawSkillMd: string, updates: Record<string, unknown>) {
  const hasBom = rawSkillMd.startsWith("\uFEFF");
  const prefix = hasBom ? "\uFEFF" : "";
  const normalized = hasBom ? rawSkillMd.slice(1) : rawSkillMd;
  const parts = extractFrontmatterParts(normalized);

  if (!parts.hasFrontmatter) {
    const fm = new YAML.Document(updates).toString().trimEnd();

    return `${prefix}---\n${fm}\n---\n${normalized}`;
  }

  const nextBody = parts.skippedLeadingPrefix
    ? prependLeadingCommentsToBody(parts.body, parts.leadingPrefix)
    : parts.body;

  let doc = YAML.parseDocument(parts.rawFrontmatter);

  if (doc.errors.length > 0) {
    const recovered = recoverUnquotedColonScalars(parts.rawFrontmatter);

    if (recovered.fixedKeys.length > 0) doc = YAML.parseDocument(recovered.text);
  }

  if (doc.errors.length > 0 || !doc.contents || !YAML.isMap(doc.contents)) {
    const parsed = parseSkillMarkdown(normalized).parsed;
    const fallback = new YAML.Document(parsed ? { ...parsed.frontmatter, ...updates } : updates);

    return `${prefix}---\n${fallback.toString().trimEnd()}\n---\n${nextBody}`;
  }

  for (const [key, value] of Object.entries(updates)) doc.set(key, value);

  return `${prefix}---\n${doc.toString().trimEnd()}\n---\n${nextBody}`;
}

function mergeOpenAiYamlDisableImplicit(existingYaml?: string) {
  if (!existingYaml || existingYaml.trim() === "") {
    return "policy:\n  allow_implicit_invocation: false\n";
  }

  const doc = YAML.parseDocument(existingYaml);

  if (doc.errors.length > 0 || !doc.contents || !YAML.isMap(doc.contents)) {
    return new YAML.Document({ policy: { allow_implicit_invocation: false } }).toString();
  }

  const existingPolicyNode = doc.get("policy", true);

  if (YAML.isMap(existingPolicyNode)) {
    existingPolicyNode.set("allow_implicit_invocation", false);
  } else if (YAML.isAlias(existingPolicyNode)) {
    const resolved = existingPolicyNode.resolve(doc);

    const resolvedJs =
      resolved && YAML.isMap(resolved) ? (resolved.toJSON() as Record<string, unknown>) : {};

    doc.set("policy", { ...resolvedJs, allow_implicit_invocation: false });
  } else {
    doc.set("policy", { allow_implicit_invocation: false });
  }

  const out = doc.toString();

  return out.endsWith("\n") ? out : `${out}\n`;
}

async function readMemberSummary(member: RouterMemberInput, env: RuntimeEnv) {
  const treeDir = await assertTreePresent(member.treeDigest, env);

  const { raw } = await readTreeSkillMd(treeDir);

  const { parsed } = parseSkillMarkdown(raw);

  return {
    description: member.description || parsed?.frontmatter.description || `Skill ${member.name}`,
    hasNativeInvocationFeatures: parsed?.hasNativeInvocationFeatures ?? false,
    nativeInvocationReasons: parsed?.nativeInvocationReasons ?? [],
  };
}

async function collectMemberSummaries(
  members: ReadonlyArray<RouterMemberInput>,
  repoLabel: string,
  env: RuntimeEnv,
) {
  const sorted = [...members].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const warnings: string[] = [];
  const memberSummaries: Array<{ name: string; treeDigest: string; description: string }> = [];

  for (const member of sorted) {
    const info = await readMemberSummary(member, env);

    memberSummaries.push({
      name: member.name,
      treeDigest: member.treeDigest,
      description: info.description,
    });

    if (info.hasNativeInvocationFeatures) {
      warnings.push(
        `Member "${member.name}" uses native invocation-only features (${info.nativeInvocationReasons.join("; ")}) that direct file reading does not trigger. Consider activating it flat or promoting it (\`kask use ${repoLabel}#${member.name}\`).`,
      );
    }
  }

  return { memberSummaries, warnings };
}

async function linkRouterMembers(
  stageDir: string,
  memberSummaries: ReadonlyArray<{ name: string; treeDigest: string }>,
) {
  const subDir = join(stageDir, "kask-skills");

  await mkdir(subDir);

  for (const m of memberSummaries) {
    const dirName = digestToDirName(m.treeDigest);

    await createDirSymlink(`../../../trees/${dirName}`, join(subDir, m.name));
  }
}

async function buildGeneratedRouterProjection(options: {
  publicName: string;
  repoLabel: string;
  members: ReadonlyArray<RouterMemberInput>;
  env?: RuntimeEnv | undefined;
}) {
  const env = options.env ?? process.env;

  const publicName = isValidSpecSkillName(options.publicName)
    ? options.publicName
    : sanitizeSkillName(options.publicName);

  const { memberSummaries, warnings } = await collectMemberSummaries(
    options.members,
    options.repoLabel,
    env,
  );

  const namesList = memberSummaries.map((m) => m.name).join(", ");
  let description = `Router pack for ${options.repoLabel} skills (${namesList}). Read this navigator to locate and load the relevant sub-skill from ./kask-skills/<name>/SKILL.md.`;

  if (description.length > 1024) {
    description = `Router pack for ${options.repoLabel} (${memberSummaries.length} skills). Read this navigator to locate and load the relevant sub-skill from ./kask-skills/<name>/SKILL.md.`;
  }

  const lines: string[] = [
    "---",
    `name: ${formatYamlStringScalar(publicName)}`,
    `description: ${escapeSingleLineYaml(description)}`,
    "metadata:",
    "  kask-projection: router",
    "  kask-projection-strategy: generate",
    '  kask-projection-version: "1"',
    `  kask-source: ${escapeSingleLineYaml(options.repoLabel)}`,
    "---",
    "",
    `# ${publicName} Skill Router`,
    "",
    `This pack routes requests across ${memberSummaries.length} skills from \`${options.repoLabel}\`.`,
    "Select the matching skill below and read its full instructions at the listed relative path before executing the task.",
    "",
    "## Available Skills",
    "",
    "| Skill | Description | Path |",
    "| --- | --- | --- |",
  ];

  for (const m of memberSummaries) {
    const oneLineDesc = m.description.replace(/\s+/g, " ").replaceAll("|", "\\|").trim();

    lines.push(`| \`${m.name}\` | ${oneLineDesc} | \`./kask-skills/${m.name}/SKILL.md\` |`);
  }

  lines.push("");

  const skillMdContent = lines.join("\n");

  const stored = await putProjection(async (stageDir) => {
    await writeExclusiveFile(join(stageDir, "SKILL.md"), skillMdContent);

    await linkRouterMembers(stageDir, memberSummaries);
  }, env);

  return { ...stored, publicName, warnings } satisfies RouterProjectionResult;
}

async function buildUpstreamRouterProjection(options: {
  publicName: string;
  repoLabel: string;
  upstreamRouterMember: RouterMemberInput;
  members: ReadonlyArray<RouterMemberInput>;
  env?: RuntimeEnv | undefined;
}) {
  const env = options.env ?? process.env;

  const routerTreeDir = await assertTreePresent(options.upstreamRouterMember.treeDigest, env);

  const routerDirName = digestToDirName(options.upstreamRouterMember.treeDigest);

  const topEntries = (await readdir(routerTreeDir)).sort();

  const collidingEntry = topEntries.find((entry) => normalizeEntryKey(entry) === "kask-skills");

  if (collidingEntry) {
    throw new KaskError(
      "COLLISION",
      `Upstream router skill "${options.upstreamRouterMember.name}" already contains a "${collidingEntry}" entry; cannot safely project with --pack=upstream.`,
      { details: { upstreamRouter: options.upstreamRouterMember.name, entry: collidingEntry } },
    );
  }

  const publicName = isValidSpecSkillName(options.publicName)
    ? options.publicName
    : sanitizeSkillName(options.publicName);

  const otherMembers = options.members.filter((m) => m.name !== options.upstreamRouterMember.name);

  const { memberSummaries, warnings } = await collectMemberSummaries(
    otherMembers,
    options.repoLabel,
    env,
  );

  const { raw: originalSkillMd } = await readTreeSkillMd(routerTreeDir, topEntries);

  const parsedOriginal = parseSkillMarkdown(originalSkillMd).parsed;
  const renameNeeded = Boolean(parsedOriginal && parsedOriginal.frontmatter.name !== publicName);

  const baseSkillMd = renameNeeded
    ? updateSkillFrontmatter(originalSkillMd, { name: publicName })
    : originalSkillMd;

  const indexLines = [
    "<!-- kask:router-index -->",
    "## Local Skill Paths (kask)",
    "",
    ...memberSummaries.map(
      (m) =>
        `- \`${m.name}\`: ${m.description.replace(/\s+/g, " ").trim()} — \`./kask-skills/${m.name}/SKILL.md\``,
    ),
    "<!-- /kask:router-index -->",
    "",
  ];

  const combinedSkillMd = `${baseSkillMd.trimEnd()}\n\n${indexLines.join("\n")}`;

  const stored = await putProjection(async (stageDir) => {
    await writeExclusiveFile(join(stageDir, "SKILL.md"), combinedSkillMd);

    await linkRouterMembers(stageDir, memberSummaries);

    await linkSiblingEntries(
      routerTreeDir,
      routerDirName,
      stageDir,
      topEntries,
      new Set(["SKILL.md"]),
    );
  }, env);

  return { ...stored, publicName, warnings } satisfies RouterProjectionResult;
}

export async function buildRouterProjection(options: {
  strategy: RouterStrategy;
  publicName: string;
  repoLabel: string;
  members: ReadonlyArray<PackMemberRecord>;
  upstreamRouterSkill?: string | null;
  env?: RuntimeEnv;
}) {
  if (options.strategy === "upstream") {
    const routerName = options.upstreamRouterSkill;

    const routerMember = routerName
      ? options.members.find((m) => m.name === routerName)
      : undefined;

    if (!routerMember) {
      throw new KaskError(
        "NOT_FOUND",
        `Cannot build --pack=upstream projection for "${options.repoLabel}": no upstream router skill was detected or specified.`,
      );
    }

    return buildUpstreamRouterProjection({
      publicName: options.publicName,
      repoLabel: options.repoLabel,
      upstreamRouterMember: routerMember,
      members: options.members,
      env: options.env,
    });
  }

  return buildGeneratedRouterProjection({
    publicName: options.publicName,
    repoLabel: options.repoLabel,
    members: options.members,
    env: options.env,
  });
}

export async function buildAliasProjection(options: {
  treeDigest: string;
  publicName: string;
  env?: RuntimeEnv;
}) {
  const env = options.env ?? process.env;

  const treeDir = await assertTreePresent(options.treeDigest, env);

  const treeDirName = digestToDirName(options.treeDigest);

  const { topEntries, raw: rawSkillMd } = await readTreeSkillMd(treeDir);

  const patchedSkillMd = updateSkillFrontmatter(rawSkillMd, { name: options.publicName });

  return putProjection(async (stageDir) => {
    await writeExclusiveFile(join(stageDir, "SKILL.md"), patchedSkillMd);

    await linkSiblingEntries(treeDir, treeDirName, stageDir, topEntries, new Set(["SKILL.md"]));
  }, env);
}

export async function buildManualProjection(options: {
  treeDigest: string;
  publicName?: string;
  env?: RuntimeEnv;
}) {
  const env = options.env ?? process.env;

  const treeDir = await assertTreePresent(options.treeDigest, env);

  const treeDirName = digestToDirName(options.treeDigest);

  const { topEntries, raw: rawSkillMd } = await readTreeSkillMd(treeDir);

  const updates: Record<string, unknown> = { "disable-model-invocation": true };

  if (options.publicName) {
    const parsed = parseSkillMarkdown(rawSkillMd).parsed;

    if (parsed && parsed.frontmatter.name !== options.publicName) {
      updates.name = options.publicName;
    }
  }

  const patchedSkillMd = updateSkillFrontmatter(rawSkillMd, updates);

  const { existingOpenAiYaml, agentsSiblings } = await inspectManualAgentsDir(treeDir, topEntries);

  const mergedOpenAiYaml = mergeOpenAiYamlDisableImplicit(existingOpenAiYaml);

  return putProjection(async (stageDir) => {
    await writeExclusiveFile(join(stageDir, "SKILL.md"), patchedSkillMd);

    const stageAgentsDir = join(stageDir, "agents");

    await mkdir(stageAgentsDir);

    await writeExclusiveFile(join(stageAgentsDir, "openai.yaml"), mergedOpenAiYaml);

    await linkSiblingEntries(
      treeDir,
      treeDirName,
      stageDir,
      topEntries,
      new Set(["SKILL.md", "agents"]),
    );

    for (const sibling of agentsSiblings) {
      await linkTreeEntry(
        join(treeDir, "agents", sibling),
        `../../../trees/${treeDirName}/agents/${sibling}`,
        join(stageAgentsDir, sibling),
      );
    }
  }, env);
}
