import { createHash } from "node:crypto";
import { lstat, readFile, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { x } from "tinyexec";
import { writeTextFileAtomic } from "./fs";
import { withFileLock } from "./lock";
import { toPosixPath } from "./paths";
import { trimChar, trimEndChar, trimStartChar } from "./text";

const MARKER_START = "# >>> kask managed";
const MARKER_END = "# <<< kask managed";

async function resolveGitDir(projectDir: string) {
  const dotGit = join(projectDir, ".git");

  try {
    const st = await lstat(dotGit);

    if (st.isDirectory()) {
      return dotGit;
    }

    if (st.isFile()) {
      const content = await readFile(dotGit, "utf8");

      const match = /^gitdir:\s*(.+)$/m.exec(content);

      if (match && match[1]) {
        const raw = match[1].trim();

        return isAbsolute(raw) ? raw : resolve(projectDir, raw);
      }
    }
  } catch {
    return null;
  }

  return null;
}

async function canonicalizeExcludePath(excludePath: string) {
  const canonicalParent = await realpath(dirname(excludePath)).catch(() => dirname(excludePath));

  return join(canonicalParent, basename(excludePath));
}

async function resolveGitExcludeInfo(projectDir: string) {
  try {
    const res = await x(
      "git",
      ["rev-parse", "--git-path", "info/exclude", "--git-dir", "--git-common-dir", "--show-prefix"],
      {
        throwOnError: false,
        nodePath: false,
        timeout: 5_000,
        nodeOptions: {
          cwd: projectDir,
          stdio: ["ignore", "pipe", "pipe"],
        },
      },
    );

    if (res.exitCode === 0) {
      const lines = res.stdout.split(/\r?\n/);
      const rawExclude = lines[0]?.trim();
      const rawGitDir = lines[1]?.trim();
      const rawCommonDir = lines[2]?.trim();
      const rawPrefix = lines[3]?.trim() ?? "";

      if (rawExclude) {
        const excludePath = await canonicalizeExcludePath(
          isAbsolute(rawExclude) ? rawExclude : resolve(projectDir, rawExclude),
        );

        const absGitDir = rawGitDir
          ? await realpath(
              isAbsolute(rawGitDir) ? rawGitDir : resolve(projectDir, rawGitDir),
            ).catch(() => (isAbsolute(rawGitDir) ? rawGitDir : resolve(projectDir, rawGitDir)))
          : "";

        const absCommonDir = rawCommonDir
          ? await realpath(
              isAbsolute(rawCommonDir) ? rawCommonDir : resolve(projectDir, rawCommonDir),
            ).catch(() =>
              isAbsolute(rawCommonDir) ? rawCommonDir : resolve(projectDir, rawCommonDir),
            )
          : "";

        const isLinkedWorktree = Boolean(absGitDir && absCommonDir && absGitDir !== absCommonDir);
        const showPrefix = rawPrefix ? trimChar(toPosixPath(rawPrefix), "/") : "";

        const canonicalProject = await realpath(projectDir).catch(() => resolve(projectDir));

        return {
          excludePath,
          needsScopedMarker: isLinkedWorktree || showPrefix !== "",
          scopeKey: showPrefix ? `${absGitDir}:${showPrefix}` : absGitDir || canonicalProject,
          showPrefix,
        };
      }
    }
  } catch {
    // WARNING: git binary unavailable, fall back to .git directory inspection
  }

  const gitDir = await resolveGitDir(projectDir);

  if (!gitDir) {
    return null;
  }

  const commondirFile = join(gitDir, "commondir");

  const rawCommon = await readFile(commondirFile, "utf8").catch(() => null);

  if (rawCommon && rawCommon.trim()) {
    const commonDir = resolve(gitDir, rawCommon.trim());

    const excludePath = await canonicalizeExcludePath(join(commonDir, "info", "exclude"));

    return {
      excludePath,
      needsScopedMarker: resolve(commonDir) !== resolve(gitDir),
      scopeKey: resolve(gitDir),
      showPrefix: "",
    };
  }

  const excludePath = await canonicalizeExcludePath(join(gitDir, "info", "exclude"));

  return {
    excludePath,
    needsScopedMarker: false,
    scopeKey: resolve(gitDir),
    showPrefix: "",
  };
}

function getBlockMarkers(needsScopedMarker: boolean, scopeKey: string) {
  if (!needsScopedMarker) {
    return { start: MARKER_START, end: MARKER_END };
  }

  const tag = createHash("sha256").update(scopeKey).digest("hex").slice(0, 12);

  return {
    start: `${MARKER_START} (${tag})`,
    end: `${MARKER_END} (${tag})`,
  };
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function findExactMarkerSpan(content: string, startMarker: string, endMarker: string) {
  const startRe = new RegExp(`^${escapeRegExp(startMarker)}$`, "m");
  const startMatch = startRe.exec(content);

  if (!startMatch) return null;

  const startIdx = startMatch.index;
  const searchAfter = startIdx + startMatch[0].length;
  const endRe = new RegExp(`^${escapeRegExp(endMarker)}$`, "m");
  const endMatch = endRe.exec(content.slice(searchAfter));

  if (!endMatch) return null;

  return {
    startIdx,
    endIdx: searchAfter + endMatch.index + endMatch[0].length,
  };
}

export async function syncGitInfoExclude(
  projectDir: string,
  exactRelativePaths: ReadonlyArray<string>,
) {
  const info = await resolveGitExcludeInfo(projectDir);

  if (!info) {
    return { updated: false };
  }

  const { excludePath, needsScopedMarker, scopeKey, showPrefix } = info;
  const markers = getBlockMarkers(needsScopedMarker, scopeKey);

  return withFileLock(`${excludePath}.kask.lock`, async () => {
    let existing = "";

    try {
      existing = await readFile(excludePath, "utf8");
    } catch {
      existing = "";
    }

    const normalizedPaths = [
      ...new Set(
        exactRelativePaths.map((p) => {
          const clean = trimStartChar(toPosixPath(p), "/");

          return showPrefix ? `${showPrefix}/${clean}` : clean;
        }),
      ),
    ].sort();

    const block =
      normalizedPaths.length > 0 ? [markers.start, ...normalizedPaths, markers.end].join("\n") : "";

    const span = findExactMarkerSpan(existing, markers.start, markers.end);

    let next: string;

    if (span) {
      const before = trimEndChar(existing.slice(0, span.startIdx), "\n");
      const after = trimStartChar(existing.slice(span.endIdx), "\n");
      const parts = [before, block, after].filter((p) => p.length > 0);

      next = parts.length > 0 ? `${parts.join("\n\n")}\n` : "";
    } else if (block) {
      const trimmed = trimEndChar(existing, "\n");

      next = trimmed.length > 0 ? `${trimmed}\n\n${block}\n` : `${block}\n`;
    } else {
      next = existing;
    }

    if (next === existing) {
      return { updated: false, excludePath };
    }

    await writeTextFileAtomic(excludePath, next);

    return { updated: true, excludePath };
  });
}
