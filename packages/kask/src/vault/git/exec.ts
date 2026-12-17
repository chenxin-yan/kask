import { spawn } from "node:child_process";
import { x } from "tinyexec";
import { KaskError, throwIfAborted } from "../../core/errors";
import type { RuntimeEnv } from "../../types";

const MAX_LS_TREE_BYTES = 32 * 1024 * 1024;

const STRIPPED_GIT_ENV_VARS = [
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
  "GIT_CONFIG",
  "GIT_DIR",
  "GIT_GRAFT_FILE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_NAMESPACE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_PREFIX",
  "GIT_REPLACE_REF_BASE",
  "GIT_SHALLOW_FILE",
  "GIT_SUPER_PREFIX",
  "GIT_WORK_TREE",
  "GIT_GLOB_PATHSPECS",
  "GIT_NOGLOB_PATHSPECS",
  "GIT_ICASE_PATHSPECS",
  "GIT_LITERAL_PATHSPECS",
];

const HARDENED_GIT_FLAGS = [
  "protocol.ext.allow=never",
  "gc.auto=0",
  "maintenance.auto=false",
  "core.fsmonitor=false",
].flatMap((entry) => ["-c", entry]);

const GH_TOKEN_CACHE_TTL_MS = 30_000;
const GH_TOKEN_CACHE_MAX_ENTRIES = 64;

const ghTokenCache = new Map<string, { token: string | null; expiresAt: number }>();
const ghTokenInFlight = new Map<string, Promise<string | null>>();

const FORBIDDEN_REF_CHARS_RE = /[:^~*?[\]\\\s]/;

export async function execQuiet(
  cmd: string[],
  options?: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    timeoutMs?: number;
    signal?: AbortSignal | undefined;
  },
) {
  const [file, ...args] = cmd;

  if (!file) {
    throw new Error("Command array must not be empty.");
  }

  throwIfAborted(options?.signal);

  const result = await x(file, args, {
    timeout: options?.timeoutMs ?? 60_000,
    ...(options?.signal ? { signal: options.signal } : {}),
    throwOnError: false,
    nodePath: false,
    inheritEnv: options?.env === undefined,
    nodeOptions: {
      cwd: options?.cwd,
      env: options?.env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  });

  throwIfAborted(options?.signal);

  return {
    exitCode: result.exitCode ?? 1,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

export async function execGitLsTree(
  args: ReadonlyArray<string>,
  env: Record<string, string | undefined>,
  options?: { timeoutMs?: number; signal?: AbortSignal },
) {
  throwIfAborted(options?.signal);

  return new Promise<{ exitCode: number; stdout: Buffer; stderr: string }>((resolveOk, reject) => {
    const child = spawn("git", [...args], { env, stdio: ["ignore", "pipe", "pipe"] });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    const timeoutMs = options?.timeoutMs ?? 60_000;
    let stdoutBytes = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);

      options?.signal?.removeEventListener("abort", onAbort);
    };

    const fail = (err: unknown) => {
      if (settled) return;

      settled = true;

      cleanup();

      child.kill("SIGKILL");

      reject(err);
    };

    const onAbort = () => fail(options?.signal?.reason ?? new Error("Operation aborted."));

    const timer = setTimeout(
      () => fail(new KaskError("FETCH_FAILED", `git ls-tree timed out after ${timeoutMs}ms.`)),
      timeoutMs,
    );

    options?.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;

      if (stdoutBytes > MAX_LS_TREE_BYTES) {
        fail(
          new KaskError(
            "SECURITY_VIOLATION",
            `Git tree listing exceeds maximum metadata size (${MAX_LS_TREE_BYTES} bytes).`,
            { details: { stdoutBytes, maxBytes: MAX_LS_TREE_BYTES } },
          ),
        );

        return;
      }

      stdoutChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    child.on("error", fail);

    child.on("close", (code) => {
      if (settled) return;

      settled = true;

      cleanup();

      resolveOk({
        exitCode: code ?? 1,
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks).toString("utf8"),
      });
    });
  });
}

const GH_AUTH_ENV_KEYS = [
  "PATH",
  "HOME",
  "USERPROFILE",
  "APPDATA",
  "XDG_CONFIG_HOME",
  "GH_CONFIG_DIR",
  "GH_HOST",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
] as const;

function getGithubAuthCacheKey(env: RuntimeEnv) {
  return GH_AUTH_ENV_KEYS.map((k) => env[k] ?? "").join("\0");
}

function setCachedGithubToken(key: string, token: string | null) {
  ghTokenCache.delete(key);

  if (ghTokenCache.size >= GH_TOKEN_CACHE_MAX_ENTRIES) {
    const oldest = ghTokenCache.keys().next().value;

    if (oldest !== undefined) ghTokenCache.delete(oldest);
  }

  ghTokenCache.set(key, { token, expiresAt: Date.now() + GH_TOKEN_CACHE_TTL_MS });
}

async function awaitWithSignal<T>(promise: Promise<T>, signal?: AbortSignal) {
  if (!signal) return promise;

  throwIfAborted(signal);

  let onAbort: (() => void) | undefined;

  const aborted = new Promise<never>((_r, reject) => {
    onAbort = () => reject(signal.reason ?? new Error("Operation aborted."));

    signal.addEventListener("abort", onAbort, { once: true });
  });

  try {
    return await Promise.race([promise, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

async function resolveGithubAuthToken(env: RuntimeEnv = process.env, signal?: AbortSignal) {
  throwIfAborted(signal);

  const fromEnv = env.GITHUB_TOKEN?.trim() || env.GH_TOKEN?.trim();

  if (fromEnv) return fromEnv;

  const key = getGithubAuthCacheKey(env);
  const cached = ghTokenCache.get(key);

  if (cached && cached.expiresAt > Date.now()) return cached.token;

  if (cached) ghTokenCache.delete(key);

  let pending = ghTokenInFlight.get(key);

  if (!pending) {
    const created = execQuiet(["gh", "auth", "token", "--hostname", "github.com"], {
      env,
      timeoutMs: 5_000,
    })
      .then((res) => (res.exitCode === 0 && res.stdout.trim() ? res.stdout.trim() : null))
      .catch(() => null)
      .then((token) => {
        setCachedGithubToken(key, token);

        return token;
      })
      .finally(() => {
        if (ghTokenInFlight.get(key) === created) ghTokenInFlight.delete(key);
      });

    pending = created;

    ghTokenInFlight.set(key, pending);
  }

  return awaitWithSignal(pending, signal);
}

export function buildSanitizedGitEnv(env: RuntimeEnv) {
  const gitEnv: Record<string, string | undefined> = {
    ...env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_REPLACE_OBJECTS: "1",
  };

  for (const key of STRIPPED_GIT_ENV_VARS) {
    delete gitEnv[key];
  }

  return gitEnv;
}

export async function buildGitArgsWithAuth(
  locator: string,
  env: RuntimeEnv,
  hooksDir?: string,
  signal?: AbortSignal,
) {
  const gitEnv = buildSanitizedGitEnv(env);

  const prefixArgs = [
    ...(hooksDir ? ["-c", `core.hooksPath=${hooksDir}`] : []),
    ...HARDENED_GIT_FLAGS,
  ];

  if (locator.startsWith("https://github.com/")) {
    const token = await resolveGithubAuthToken(env, signal);

    if (token) {
      const basic = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");

      prefixArgs.push("-c", `http.https://github.com/.extraheader=Authorization: Basic ${basic}`);
    }
  }

  return { prefixArgs, gitEnv };
}

export function looksLikeCommitSha(ref: string) {
  return /^[0-9a-f]{7,40}$/i.test(ref);
}

function hasControlChar(value: string) {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);

    if (code <= 0x1f || code === 0x7f) return true;
  }

  return false;
}

export function assertSafeGitRef(ref: string) {
  if (
    !ref ||
    ref === "@" ||
    ref.startsWith("-") ||
    ref.startsWith("+") ||
    ref.startsWith("/") ||
    ref.endsWith("/") ||
    ref.endsWith(".") ||
    ref.includes("..") ||
    ref.includes("//") ||
    ref.includes("@{") ||
    hasControlChar(ref) ||
    FORBIDDEN_REF_CHARS_RE.test(ref) ||
    ref.split("/").some((part) => part.startsWith(".") || part.endsWith(".lock"))
  ) {
    throw new KaskError("INVALID_REF", `Invalid git ref "${ref}".`, { details: { ref } });
  }
}
