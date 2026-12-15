import { isDotGitSegment } from "../../core/digest";
import { KaskError } from "../../core/errors";
import { trimEndChar } from "../../core/text";

export const MAX_DISCOVERY_DEPTH = 5;
export const DISCOVERY_VERSION = 2;

const ALWAYS_SKIP_DIRS = new Set([".git", "node_modules", ".crust", "__pycache__"]);
const ROOT_BUILD_SKIP_DIRS = new Set(["dist", "target"]);
const SKILL_INTERNAL_SUBDIRS = new Set(["references", "scripts", "assets"]);

const MAX_LS_TREE_ENTRIES = 500_000;
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const WINDOWS_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const WINDOWS_FORBIDDEN_CHAR_RE = /[<>:"|?*]/;

export interface RawGitTreeEntry {
  mode: "100644" | "100755" | "120000";
  kind: "file" | "symlink";
  executable: boolean;
  oid: string;
  rawPath: Buffer;
}

export interface GitTreeEntry {
  mode: "100644" | "100755" | "120000";
  kind: "file" | "symlink";
  executable: boolean;
  oid: string;
  path: string;
}

function isAlwaysSkippedSegment(segment: string) {
  return ALWAYS_SKIP_DIRS.has(segment) || segment.startsWith(".kask");
}

export function isRootSkillsContainer(rootName: string | undefined, hasNestedSkillsDir: boolean) {
  return Boolean(rootName && rootName.toLowerCase() === "skills" && !hasNestedSkillsDir);
}

export function shouldSkipDiscoveryChild(
  segment: string,
  context: { insideSkillsContainer: boolean; parentHasSkillMd: boolean },
) {
  if (isAlwaysSkippedSegment(segment)) return true;

  if (context.parentHasSkillMd && SKILL_INTERNAL_SUBDIRS.has(segment)) return true;

  if (!context.insideSkillsContainer && ROOT_BUILD_SKIP_DIRS.has(segment)) return true;

  return false;
}

function isDiscoverableSkillDir(
  dirSegments: ReadonlyArray<string>,
  rootIsSkillsContainer: boolean,
) {
  if (dirSegments.length > MAX_DISCOVERY_DEPTH) return false;

  let insideSkillsContainer = rootIsSkillsContainer;

  for (const segment of dirSegments) {
    if (shouldSkipDiscoveryChild(segment, { insideSkillsContainer, parentHasSkillMd: false })) {
      return false;
    }

    if (segment.toLowerCase() === "skills") {
      insideSkillsContainer = true;
    }
  }

  return true;
}

function hasTopLevelSkillsDir(entries: ReadonlyArray<RawGitTreeEntry>) {
  for (const entry of entries) {
    const decoded = decodeUtf8OrNull(entry.rawPath);

    if (decoded === null) continue;

    const slashIndex = decoded.indexOf("/");

    if (slashIndex > 0 && decoded.slice(0, slashIndex).toLowerCase() === "skills") {
      return true;
    }
  }

  return false;
}

export function decodeUtf8Strict(bytes: Uint8Array, label: string) {
  try {
    return UTF8_FATAL.decode(bytes);
  } catch {
    throw new KaskError("SECURITY_VIOLATION", `Invalid UTF-8 bytes in git ${label}.`, {
      details: { label },
    });
  }
}

function decodeUtf8OrNull(bytes: Uint8Array) {
  try {
    return UTF8_FATAL.decode(bytes);
  } catch {
    return null;
  }
}

function hasWindowsControlChar(segment: string) {
  for (let i = 0; i < segment.length; i++) {
    if (segment.charCodeAt(i) <= 0x1f) return true;
  }

  return false;
}

function assertSafeGitEntryPath(rawPath: string) {
  if (
    !rawPath ||
    rawPath.startsWith("/") ||
    rawPath.includes("\\") ||
    rawPath.includes("\0") ||
    /^[a-zA-Z]:/.test(rawPath)
  ) {
    throw new KaskError(
      "SECURITY_VIOLATION",
      `Unsafe git tree entry path "${rawPath}" is not allowed.`,
      { details: { path: rawPath } },
    );
  }

  const segments = rawPath.split("/");

  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === ".." || isDotGitSegment(segment)) {
      throw new KaskError(
        "SECURITY_VIOLATION",
        `Unsafe git tree entry path "${rawPath}" contains forbidden path segments.`,
        { details: { path: rawPath } },
      );
    }

    if (
      process.platform === "win32" &&
      (WINDOWS_RESERVED_NAME_RE.test(segment) ||
        WINDOWS_FORBIDDEN_CHAR_RE.test(segment) ||
        hasWindowsControlChar(segment) ||
        /[. ]$/.test(segment))
    ) {
      throw new KaskError(
        "SECURITY_VIOLATION",
        `Unsafe git tree entry path "${rawPath}" contains a Windows-reserved filename.`,
        { details: { path: rawPath } },
      );
    }
  }

  return segments;
}

export function parseLsTreeOutput(raw: Buffer) {
  const entries: RawGitTreeEntry[] = [];
  let offset = 0;

  while (offset < raw.length) {
    const end = raw.indexOf(0x00, offset);
    const sliceEnd = end === -1 ? raw.length : end;

    if (sliceEnd > offset) {
      if (entries.length >= MAX_LS_TREE_ENTRIES) {
        throw new KaskError(
          "SECURITY_VIOLATION",
          `Git tree listing exceeds maximum entry limit (${MAX_LS_TREE_ENTRIES}).`,
          { details: { max: MAX_LS_TREE_ENTRIES } },
        );
      }

      const record = raw.subarray(offset, sliceEnd);
      const tabIndex = record.indexOf(0x09);

      if (tabIndex === -1) {
        throw new KaskError("FETCH_FAILED", "Malformed git ls-tree output: missing tab separator.");
      }

      const [mode, type, oid] = record.subarray(0, tabIndex).toString("utf8").split(" ");
      const rawPath = record.subarray(tabIndex + 1);

      if (type === "blob" && oid && (mode === "100644" || mode === "100755" || mode === "120000")) {
        entries.push({
          mode,
          kind: mode === "120000" ? "symlink" : "file",
          executable: mode === "100755",
          oid,
          rawPath,
        });
      }
    }

    if (end === -1) break;

    offset = end + 1;
  }

  return entries;
}

function finalizeEntry(entry: RawGitTreeEntry) {
  const path = decodeUtf8Strict(entry.rawPath, "tree entry path");
  const segments = assertSafeGitEntryPath(path);

  if (segments[segments.length - 1]?.toLowerCase() === ".ds_store") return null;

  return {
    mode: entry.mode,
    kind: entry.kind,
    executable: entry.executable,
    oid: entry.oid,
    path,
  } satisfies GitTreeEntry;
}

function hasSkillDirAncestor(path: string, skillDirs: ReadonlySet<string>) {
  let slashIndex = path.indexOf("/");
  let depth = 0;

  while (slashIndex !== -1 && depth < MAX_DISCOVERY_DEPTH) {
    if (skillDirs.has(path.slice(0, slashIndex))) return true;

    depth += 1;

    slashIndex = path.indexOf("/", slashIndex + 1);
  }

  return false;
}

export function selectRelevantTreeEntries(
  entries: ReadonlyArray<RawGitTreeEntry>,
  hasExplicitPaths: boolean,
  rootName?: string,
) {
  const finalizeAll = (list: ReadonlyArray<RawGitTreeEntry>) => {
    const out: GitTreeEntry[] = [];

    for (const item of list) {
      const finalized = finalizeEntry(item);

      if (finalized) out.push(finalized);
    }

    return out;
  };

  if (hasExplicitPaths) return finalizeAll(entries);

  const hasNestedSkillsDir =
    rootName?.toLowerCase() === "skills" ? hasTopLevelSkillsDir(entries) : false;

  const rootIsSkillsContainer = isRootSkillsContainer(rootName, hasNestedSkillsDir);

  let hasRootSkill = false;
  const skillDirs = new Set<string>();

  for (const entry of entries) {
    if (entry.kind !== "file") continue;

    const decoded = decodeUtf8OrNull(entry.rawPath);

    if (decoded === null) continue;

    if (decoded === "SKILL.md") {
      hasRootSkill = true;

      break;
    }

    if (!decoded.endsWith("/SKILL.md")) continue;

    const dirPath = decoded.slice(0, -"/SKILL.md".length);
    const dirSegments = dirPath.split("/");

    if (dirSegments.length > 0 && isDiscoverableSkillDir(dirSegments, rootIsSkillsContainer)) {
      skillDirs.add(dirPath);
    }
  }

  if (hasRootSkill) return finalizeAll(entries);

  if (skillDirs.size === 0) return [];

  const skillDirRawKeys = new Set(
    [...skillDirs].map((dir) => Buffer.from(dir, "utf8").toString("latin1")),
  );

  const matched: GitTreeEntry[] = [];

  for (const entry of entries) {
    const decoded = decodeUtf8OrNull(entry.rawPath);

    if (decoded === null) {
      if (hasSkillDirAncestor(entry.rawPath.toString("latin1"), skillDirRawKeys)) {
        decodeUtf8Strict(entry.rawPath, "tree entry path");
      }

      continue;
    }

    if (!hasSkillDirAncestor(decoded, skillDirs)) continue;

    const finalized = finalizeEntry(entry);

    if (finalized) matched.push(finalized);
  }

  return matched;
}

export function assertNoPathCollisions(entries: ReadonlyArray<GitTreeEntry>) {
  const seenFolded = new Map<string, string>();
  const dirFolded = new Map<string, string>();

  for (const entry of entries) {
    const folded = entry.path.normalize("NFC").toLowerCase();
    const existing = seenFolded.get(folded);

    if (existing !== undefined) {
      throw new KaskError(
        "SECURITY_VIOLATION",
        `Git tree contains colliding paths "${entry.path}" and "${existing}".`,
        { details: { path: entry.path, existing } },
      );
    }

    seenFolded.set(folded, entry.path);

    const segments = entry.path.split("/");

    for (let i = 1; i < segments.length; i++) {
      const dirPath = segments.slice(0, i).join("/");
      const foldedDir = dirPath.normalize("NFC").toLowerCase();
      const existingDir = dirFolded.get(foldedDir);

      if (existingDir !== undefined && existingDir !== dirPath) {
        throw new KaskError(
          "SECURITY_VIOLATION",
          `Git tree contains case-colliding directories "${dirPath}" and "${existingDir}".`,
          { details: { path: dirPath, existing: existingDir } },
        );
      }

      dirFolded.set(foldedDir, dirPath);
    }
  }

  for (const entry of entries) {
    const folded = entry.path.normalize("NFC").toLowerCase();
    const collidingDir = dirFolded.get(folded);

    if (collidingDir !== undefined) {
      throw new KaskError(
        "SECURITY_VIOLATION",
        `Git tree entry "${entry.path}" collides with directory "${collidingDir}".`,
        { details: { path: entry.path, directory: collidingDir } },
      );
    }
  }
}

export function filterEntriesByExplicitPaths(
  entries: ReadonlyArray<RawGitTreeEntry>,
  explicitPaths: ReadonlyArray<string>,
) {
  const wanted = new Set(
    explicitPaths
      .map((p) => trimEndChar(p, "/"))
      .filter(Boolean)
      .map((p) => Buffer.from(p, "utf8").toString("latin1")),
  );

  return entries.filter((entry) => {
    const rawKey = entry.rawPath.toString("latin1");

    if (wanted.has(rawKey)) return true;

    for (let slash = rawKey.indexOf("/"); slash !== -1; slash = rawKey.indexOf("/", slash + 1)) {
      if (wanted.has(rawKey.slice(0, slash))) return true;
    }

    return false;
  });
}
