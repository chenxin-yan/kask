import { lstat, readdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { KaskError } from "../core/errors";
import { createDirSymlink } from "../core/fs";

export const normalizeEntryKey = (name: string) => name.normalize("NFC").toLowerCase();

export async function readTreeSkillMd(treeDir: string, topEntries?: ReadonlyArray<string>) {
  const entries = topEntries ?? (await readdir(treeDir)).sort();

  const entry =
    entries.find((e) => e === "SKILL.md") ??
    entries.find((e) => normalizeEntryKey(e) === "skill.md") ??
    "SKILL.md";

  return { topEntries: entries, raw: await readFile(join(treeDir, entry), "utf8") };
}

export const writeExclusiveFile = (path: string, content: string) =>
  writeFile(path, content, { encoding: "utf8", flag: "wx" });

export async function linkTreeEntry(srcAbs: string, relTarget: string, destAbs: string) {
  if ((await lstat(srcAbs)).isDirectory()) await createDirSymlink(relTarget, destAbs);
  else await symlink(relTarget, destAbs);
}

export async function linkSiblingEntries(
  treeDir: string,
  treeDirName: string,
  stageDir: string,
  topEntries: ReadonlyArray<string>,
  skip: ReadonlySet<string>,
  treesPrefix = "../../trees",
) {
  const skipKeys = new Set([...skip].map(normalizeEntryKey));

  for (const e of topEntries) {
    if (!skipKeys.has(normalizeEntryKey(e))) {
      await linkTreeEntry(
        join(treeDir, e),
        `${treesPrefix}/${treeDirName}/${e}`,
        join(stageDir, e),
      );
    }
  }
}

function collision(entry: string, kind = "") {
  return new KaskError(
    "COLLISION",
    `Skill contains ${kind}"${entry}", which conflicts with "--manual" projection.`,
    { details: { entry } },
  );
}

function hasExactOrThrow(entries: ReadonlyArray<string>, canonical: string, prefix = "") {
  const matches = entries.filter((e) => normalizeEntryKey(e) === normalizeEntryKey(canonical));
  const bad = matches.find((e) => e !== canonical);

  if (bad) throw collision(`${prefix}${bad}`);

  return matches.includes(canonical);
}

export async function inspectManualAgentsDir(treeDir: string, topEntries: ReadonlyArray<string>) {
  if (!hasExactOrThrow(topEntries, "agents")) {
    return { existingOpenAiYaml: undefined as string | undefined, agentsSiblings: [] as string[] };
  }

  const agentsPath = join(treeDir, "agents");

  if (!(await lstat(agentsPath)).isDirectory()) throw collision("agents", "non-directory ");

  const entries = (await readdir(agentsPath)).sort();

  const hasOpenAi = hasExactOrThrow(entries, "openai.yaml", "agents/");
  const agentsSiblings = entries.filter((e) => normalizeEntryKey(e) !== "openai.yaml");

  if (!hasOpenAi) return { existingOpenAiYaml: undefined as string | undefined, agentsSiblings };

  const openAiPath = join(agentsPath, "openai.yaml");

  if (!(await lstat(openAiPath)).isFile()) throw collision("agents/openai.yaml", "non-file ");

  return { existingOpenAiYaml: await readFile(openAiPath, "utf8"), agentsSiblings };
}
