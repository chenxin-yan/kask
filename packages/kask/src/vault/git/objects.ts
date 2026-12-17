import { spawn } from "node:child_process";
import { chmod, mkdir, open, symlink, writeFile, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import { KaskError, throwIfAborted } from "../../core/errors";
import { execGitLsTree } from "./exec";
import {
  assertNoPathCollisions,
  decodeUtf8Strict,
  filterEntriesByExplicitPaths,
  parseLsTreeOutput,
  selectRelevantTreeEntries,
  type GitTreeEntry,
} from "./tree";

const MAX_TREE_FILES = 20_000;
const MAX_TREE_BYTES = 256 * 1024 * 1024;
const MAX_SYMLINK_BYTES = 4_096;
const MAX_HEADER_BYTES = 4_096;
const CAT_FILE_TIMEOUT_MS = 120_000;
const MAX_LS_TREE_PATHSPEC_COUNT = 128;
const MAX_LS_TREE_PATHSPEC_BYTES = 16_384;

interface PendingObjectWrite {
  entry: GitTreeEntry;
  target: string;
  remaining: number;
  fileHandle: FileHandle | null;
  symlinkChunks: Buffer[];
}

function parseBatchHeader(headerLine: string, entry: GitTreeEntry) {
  const parts = headerLine.split(" ");
  const size = Number(parts[2]);

  if (parts.length !== 3 || parts[1] !== "blob" || !Number.isSafeInteger(size) || size < 0)
    throw new KaskError(
      "FETCH_FAILED",
      `Failed to read git object for "${entry.path}": ${headerLine}`,
      { details: { path: entry.path, oid: entry.oid } },
    );

  return size;
}

async function writeAll(handle: FileHandle, data: Buffer) {
  let offset = 0;

  while (offset < data.length) {
    const { bytesWritten } = await handle.write(data, offset, data.length - offset);

    if (bytesWritten <= 0)
      throw new KaskError("FETCH_FAILED", "Short write while extracting git tree object.");

    offset += bytesWritten;
  }
}

async function openObjectWriter(destDir: string, entry: GitTreeEntry, size: number) {
  const target = join(destDir, ...entry.path.split("/"));

  await mkdir(dirname(target), { recursive: true });

  if (entry.kind === "symlink" && size > MAX_SYMLINK_BYTES)
    throw new KaskError(
      "SECURITY_VIOLATION",
      `Git tree symlink "${entry.path}" exceeds maximum target length (${MAX_SYMLINK_BYTES} bytes).`,
      { details: { path: entry.path, size } },
    );

  return {
    entry,
    target,
    remaining: size,
    fileHandle: entry.kind === "symlink" ? null : await open(target, "wx"),
    symlinkChunks: [],
  } satisfies PendingObjectWrite;
}

async function finishObjectWriter(pending: PendingObjectWrite) {
  if (pending.fileHandle) {
    const handle = pending.fileHandle;

    pending.fileHandle = null;

    await handle.close();

    if (pending.entry.executable) await chmod(pending.target, 0o755);

    return;
  }

  const linkTarget = decodeUtf8Strict(
    Buffer.concat(pending.symlinkChunks),
    `symlink target "${pending.entry.path}"`,
  );

  if (!linkTarget || linkTarget.includes("\0"))
    throw new KaskError(
      "SECURITY_VIOLATION",
      `Git tree symlink "${pending.entry.path}" has an invalid target.`,
      { details: { path: pending.entry.path } },
    );

  try {
    await symlink(linkTarget, pending.target);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;

    if (process.platform === "win32" && (code === "EPERM" || code === "EACCES")) {
      await writeFile(pending.target, linkTarget, { encoding: "utf8", flag: "wx" });

      return;
    }

    throw err;
  }
}

const STDIN_TERM_EVENTS = ["close", "error"] as const;

function waitForStdinSettle(
  child: ReturnType<typeof spawn>,
  stdin: NonNullable<ReturnType<typeof spawn>["stdin"]>,
  signal: AbortSignal | undefined,
  isStopped: () => boolean,
  onAttach: (done: () => void) => unknown,
) {
  return new Promise<void>((resolveWait) => {
    let settled = false;

    const done = () => {
      if (settled) return;

      settled = true;

      for (const ev of ["drain", ...STDIN_TERM_EVENTS] as const) stdin.off(ev, done);

      child.off("close", done);

      signal?.removeEventListener("abort", done);

      resolveWait();
    };

    for (const ev of STDIN_TERM_EVENTS) stdin.once(ev, done);

    child.once("close", done);

    signal?.addEventListener("abort", done, { once: true });

    onAttach(done);

    if (isStopped()) done();
  });
}

async function writeLinesToStdin(
  child: ReturnType<typeof spawn>,
  entries: ReadonlyArray<GitTreeEntry>,
  signal: AbortSignal | undefined,
  hasStopped: () => boolean,
) {
  const stdin = child.stdin;

  if (!stdin) return;

  let closed = false;

  const markClosed = () => {
    closed = true;
  };

  for (const ev of STDIN_TERM_EVENTS) stdin.on(ev, markClosed);

  child.on("close", markClosed);

  const isStopped = () =>
    closed || hasStopped() || Boolean(signal?.aborted) || stdin.destroyed || stdin.writableEnded;

  try {
    for (const entry of entries) {
      if (isStopped()) return;

      if (!stdin.write(`${entry.oid}\n`))
        await waitForStdinSettle(child, stdin, signal, isStopped, (done) =>
          stdin.once("drain", done),
        );
    }

    if (!isStopped())
      await waitForStdinSettle(child, stdin, signal, isStopped, (done) => stdin.end(done));
  } finally {
    for (const ev of STDIN_TERM_EVENTS) stdin.off(ev, markClosed);

    child.off("close", markClosed);
  }
}

async function materializeGitEntries(
  bareRepoDir: string,
  entries: ReadonlyArray<GitTreeEntry>,
  destDir: string,
  prefixArgs: ReadonlyArray<string>,
  gitEnv: Record<string, string | undefined>,
  signal?: AbortSignal,
) {
  await mkdir(destDir, { recursive: true });

  if (entries.length === 0) return;

  if (entries.length > MAX_TREE_FILES)
    throw new KaskError(
      "SECURITY_VIOLATION",
      `Git tree exceeds maximum file count (${MAX_TREE_FILES}).`,
      { details: { count: entries.length, max: MAX_TREE_FILES } },
    );

  assertNoPathCollisions(entries);

  throwIfAborted(signal);

  const ordered = [...entries].sort(
    (a, b) =>
      (a.kind === "symlink" ? 1 : 0) - (b.kind === "symlink" ? 1 : 0) ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  );

  const child = spawn("git", [...prefixArgs, "--git-dir", bareRepoDir, "cat-file", "--batch"], {
    env: gitEnv,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const stderrChunks: Buffer[] = [];

  child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

  let timedOut = false;
  let stopping = false;
  let stdinError: Error | null = null;

  const stopChild = () => {
    stopping = true;

    child.kill("SIGKILL");
  };

  child.stdin.on("error", (err: Error) => {
    const code = (err as NodeJS.ErrnoException).code;

    if (stopping || code === "EPIPE" || code === "ERR_STREAM_DESTROYED") return;

    stdinError = err;

    stopChild();
  });

  const timer = setTimeout(() => {
    timedOut = true;

    stopChild();
  }, CAT_FILE_TIMEOUT_MS);

  signal?.addEventListener("abort", stopChild, { once: true });

  const exitPromise = new Promise<{ code: number; err: Error | null }>((resolveExit) => {
    child.on("error", (err) => resolveExit({ code: 1, err }));

    child.on("close", (code) => resolveExit({ code: code ?? 1, err: null }));
  });

  const feedPromise = writeLinesToStdin(child, ordered, signal, () => stopping).then(
    () => null as Error | null,
    (err: unknown) => (err instanceof Error ? err : new Error(String(err))),
  );

  let headerChunks: Buffer[] = [];
  let headerBytes = 0;
  let entryIndex = 0;
  let totalBytes = 0;
  let pending: PendingObjectWrite | null = null;

  try {
    for await (const rawChunk of child.stdout) {
      throwIfAborted(signal);

      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk as Uint8Array);
      let pos = 0;

      while (pos < chunk.length) {
        if (pending === null) {
          const nl = chunk.indexOf(0x0a, pos);

          if (nl === -1) {
            const slice = chunk.subarray(pos);

            headerBytes += slice.length;

            if (headerBytes > MAX_HEADER_BYTES)
              throw new KaskError("FETCH_FAILED", "Malformed git cat-file header line.");

            headerChunks.push(slice);

            break;
          }

          headerChunks.push(chunk.subarray(pos, nl));

          pos = nl + 1;

          const headerLine = Buffer.concat(headerChunks).toString("utf8");

          headerChunks = [];

          headerBytes = 0;

          const entry = ordered[entryIndex++];

          if (!entry)
            throw new KaskError("FETCH_FAILED", "Unexpected extra output from git cat-file.");

          const size = parseBatchHeader(headerLine, entry);

          totalBytes += size;

          if (totalBytes > MAX_TREE_BYTES)
            throw new KaskError(
              "SECURITY_VIOLATION",
              `Git tree exceeds maximum extracted size (${MAX_TREE_BYTES} bytes).`,
              { details: { totalBytes, maxBytes: MAX_TREE_BYTES } },
            );

          pending = await openObjectWriter(destDir, entry, size);

          continue;
        }

        if (pending.remaining > 0) {
          const take = Math.min(pending.remaining, chunk.length - pos);
          const slice = chunk.subarray(pos, pos + take);

          pos += take;

          pending.remaining -= take;

          if (pending.fileHandle) await writeAll(pending.fileHandle, slice);
          else pending.symlinkChunks.push(Buffer.from(slice));

          continue;
        }

        if (chunk[pos] !== 0x0a)
          throw new KaskError(
            "FETCH_FAILED",
            `Malformed git cat-file stream terminator for "${pending.entry.path}".`,
          );

        pos += 1;

        const current = pending;

        pending = null;

        await finishObjectWriter(current);
      }
    }

    throwIfAborted(signal);

    if (timedOut)
      throw new KaskError("FETCH_FAILED", `git cat-file timed out after ${CAT_FILE_TIMEOUT_MS}ms.`);

    if (stdinError) throw stdinError;

    const feedErr = await feedPromise;

    if (feedErr) throw feedErr;

    const exit = await exitPromise;

    if (exit.err) throw exit.err;

    if (exit.code !== 0 || pending !== null || entryIndex !== ordered.length) {
      const stderrText = Buffer.concat(stderrChunks).toString("utf8").trim();

      throw new KaskError(
        "FETCH_FAILED",
        `git cat-file failed while reading tree objects: ${stderrText || `exit code ${exit.code}`}`,
      );
    }
  } catch (err) {
    if (pending?.fileHandle) await pending.fileHandle.close().catch(() => {});

    child.stdin.destroy();

    stopChild();

    await Promise.all([exitPromise, feedPromise]);

    throw err;
  } finally {
    clearTimeout(timer);

    signal?.removeEventListener("abort", stopChild);
  }
}

export async function extractGitTreeFromBareRepo(
  bareRepoDir: string,
  commitSha: string,
  destDir: string,
  options: {
    sparsePaths?: ReadonlyArray<string> | undefined;
    rootName?: string | undefined;
    prefixArgs: ReadonlyArray<string>;
    gitEnv: Record<string, string | undefined>;
    signal?: AbortSignal | undefined;
  },
) {
  const explicitPaths =
    options.sparsePaths && options.sparsePaths.length > 0 && !options.sparsePaths.includes(".")
      ? options.sparsePaths
      : undefined;

  const baseArgs = [
    ...options.prefixArgs,
    "--literal-pathspecs",
    "--git-dir",
    bareRepoDir,
    "ls-tree",
    "-r",
    "-z",
    commitSha,
  ];

  const baseBytes = baseArgs.reduce((sum, arg) => sum + Buffer.byteLength(arg, "utf8") + 1, 32);

  const filterInProcess = Boolean(
    explicitPaths &&
    (explicitPaths.length > MAX_LS_TREE_PATHSPEC_COUNT ||
      explicitPaths.reduce((sum, p) => sum + Buffer.byteLength(p, "utf8") + 1, baseBytes) >
        MAX_LS_TREE_PATHSPEC_BYTES),
  );

  const lsRes = await execGitLsTree(
    [...baseArgs, ...(explicitPaths && !filterInProcess ? ["--", ...explicitPaths] : [])],
    options.gitEnv,
    options.signal ? { signal: options.signal } : undefined,
  );

  if (lsRes.exitCode !== 0)
    throw new KaskError(
      "FETCH_FAILED",
      `Failed to read git tree at "${commitSha}": ${lsRes.stderr.trim()}`,
      { details: { commitSha } },
    );

  const rawEntries = parseLsTreeOutput(lsRes.stdout);

  const selected = selectRelevantTreeEntries(
    explicitPaths && filterInProcess
      ? filterEntriesByExplicitPaths(rawEntries, explicitPaths)
      : rawEntries,
    Boolean(explicitPaths),
    options.rootName,
  );

  await materializeGitEntries(
    bareRepoDir,
    selected,
    destDir,
    options.prefixArgs,
    options.gitEnv,
    options.signal,
  );

  return selected.length;
}
