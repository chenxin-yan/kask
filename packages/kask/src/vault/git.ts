import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { x } from "tinyexec";
import { KaskError } from "../core/errors";
import { putTree } from "../core/store";
import {
  assertSafeSourcePath,
  assertValidPinnedLocator,
  assertWellKnownArtifactTrusted,
  isGitRepositoryPath,
  resolveContainedSkillDir,
} from "./pinned";
import {
  checkWellKnownUpstream,
  fetchPinnedWellKnownTree,
  parseWellKnownLocator,
} from "./site-pins";
import type { KaskConfig, RuntimeEnv, VaultRepoRecord } from "../types";

async function execQuiet(
  cmd: string[],
  options?: { cwd?: string; env?: Record<string, string | undefined>; timeoutMs?: number },
) {
  const [file, ...args] = cmd;

  if (!file) {
    throw new Error("Command array must not be empty.");
  }

  const result = await x(file, args, {
    timeout: options?.timeoutMs ?? 60_000,
    throwOnError: false,
    nodePath: false,
    inheritEnv: options?.env === undefined,
    nodeOptions: {
      cwd: options?.cwd,
      env: options?.env,
      stdio: ["ignore", "pipe", "pipe"],
    },
  });

  return {
    exitCode: result.exitCode ?? 1,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

async function resolveGithubAuthToken(env: RuntimeEnv = process.env) {
  const fromEnv = env.GITHUB_TOKEN || env.GH_TOKEN;

  if (fromEnv && fromEnv.trim() !== "") {
    return fromEnv.trim();
  }

  try {
    const res = await execQuiet(["gh", "auth", "token"], { env, timeoutMs: 5_000 });

    if (res.exitCode === 0 && res.stdout.trim() !== "") {
      return res.stdout.trim();
    }
  } catch {
    return null;
  }

  return null;
}

async function buildGitArgsWithAuth(locator: string, env: RuntimeEnv) {
  const gitEnv: Record<string, string | undefined> = {
    ...env,
    GIT_TERMINAL_PROMPT: "0",
  };

  const prefixArgs: string[] = [];

  if (locator.startsWith("https://github.com/")) {
    const token = await resolveGithubAuthToken(env);

    if (token) {
      const basic = Buffer.from(`x-access-token:${token}`, "utf8").toString("base64");

      prefixArgs.push("-c", `http.https://github.com/.extraheader=Authorization: Basic ${basic}`);
    }
  }

  return { prefixArgs, gitEnv };
}

function looksLikeCommitSha(ref: string) {
  return /^[0-9a-f]{7,40}$/i.test(ref);
}

export async function cloneGitRepoToTemp(
  locator: string,
  ref: string | undefined,
  sparsePaths: string[] | undefined,
  env: RuntimeEnv,
) {
  const workDir = await mkdtemp(join(tmpdir(), "kask-fetch-"));

  const repoDir = join(workDir, "repo");

  const cleanup = async () => {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  };

  const { prefixArgs, gitEnv } = await buildGitArgsWithAuth(locator, env);

  try {
    const useSparse = Boolean(sparsePaths && sparsePaths.length > 0 && !sparsePaths.includes("."));
    const isShaRef = Boolean(ref && looksLikeCommitSha(ref));

    let cloned = false;

    if (useSparse && !isShaRef) {
      const args = [
        "git",
        ...prefixArgs,
        "clone",
        "--filter=blob:none",
        "--no-checkout",
        "--depth",
        "1",
        ...(ref ? ["--branch", ref] : []),
        "--",
        locator,
        repoDir,
      ];

      const res = await execQuiet(args, { env: gitEnv });

      if (res.exitCode === 0) {
        await execQuiet(["git", "sparse-checkout", "init", "--cone"], {
          cwd: repoDir,
          env: gitEnv,
        });

        await execQuiet(["git", "sparse-checkout", "set", ...(sparsePaths ?? [])], {
          cwd: repoDir,
          env: gitEnv,
        });

        const checkoutRes = await execQuiet(["git", "checkout"], { cwd: repoDir, env: gitEnv });

        if (checkoutRes.exitCode === 0) {
          cloned = true;
        }
      }

      if (!cloned) {
        await rm(repoDir, { recursive: true, force: true }).catch(() => {});
      }
    }

    if (!cloned && !isShaRef) {
      const attempts: string[][] = [
        [
          "git",
          ...prefixArgs,
          "clone",
          "--depth",
          "1",
          ...(ref ? ["--branch", ref] : []),
          "--",
          locator,
          repoDir,
        ],
        ["git", ...prefixArgs, "clone", ...(ref ? ["--branch", ref] : []), "--", locator, repoDir],
      ];

      let lastErr = "";

      for (const args of attempts) {
        await rm(repoDir, { recursive: true, force: true }).catch(() => {});

        const res = await execQuiet(args, { env: gitEnv });

        if (res.exitCode === 0) {
          cloned = true;

          break;
        }

        lastErr = res.stderr.trim() || res.stdout.trim();
      }

      if (!cloned) {
        throw new KaskError(
          "FETCH_FAILED",
          `Failed to clone "${locator}"${ref ? ` at ref "${ref}"` : ""}: ${lastErr}`,
          { details: { locator, ref } },
        );
      }
    }

    if (!cloned && isShaRef && ref) {
      const initRes = await execQuiet(["git", "init", repoDir], { env: gitEnv });

      if (initRes.exitCode !== 0) {
        throw new KaskError("FETCH_FAILED", `git init failed: ${initRes.stderr}`);
      }

      await execQuiet(["git", "remote", "add", "--", "origin", locator], {
        cwd: repoDir,
        env: gitEnv,
      });

      if (useSparse) {
        await execQuiet(["git", "sparse-checkout", "init", "--cone"], {
          cwd: repoDir,
          env: gitEnv,
        });

        await execQuiet(["git", "sparse-checkout", "set", ...(sparsePaths ?? [])], {
          cwd: repoDir,
          env: gitEnv,
        });
      }

      let fetchRes = await execQuiet(
        ["git", ...prefixArgs, "fetch", "--depth", "1", "origin", ref],
        { cwd: repoDir, env: gitEnv },
      );

      if (fetchRes.exitCode !== 0) {
        fetchRes = await execQuiet(["git", ...prefixArgs, "fetch", "origin"], {
          cwd: repoDir,
          env: gitEnv,
        });
      }

      if (fetchRes.exitCode !== 0) {
        throw new KaskError(
          "FETCH_FAILED",
          `Failed to fetch commit "${ref}" from "${locator}": ${fetchRes.stderr.trim()}`,
          { details: { locator, ref } },
        );
      }

      const coRes = await execQuiet(["git", "checkout", "--detach", ref], {
        cwd: repoDir,
        env: gitEnv,
      });

      if (coRes.exitCode !== 0) {
        throw new KaskError(
          "FETCH_FAILED",
          `Failed to checkout commit "${ref}" in "${locator}": ${coRes.stderr.trim()}`,
          { details: { locator, ref } },
        );
      }
    }

    const revRes = await execQuiet(["git", "rev-parse", "HEAD"], { cwd: repoDir, env: gitEnv });

    const commitSha = revRes.stdout.trim();

    if (!commitSha) {
      throw new KaskError("FETCH_FAILED", `Could not resolve HEAD commit SHA for "${locator}".`);
    }

    let resolvedRef = ref;

    if (!resolvedRef) {
      const symRes = await execQuiet(["git", "symbolic-ref", "--short", "HEAD"], {
        cwd: repoDir,
        env: gitEnv,
      });

      resolvedRef = symRes.exitCode === 0 && symRes.stdout.trim() ? symRes.stdout.trim() : "main";
    }

    return { dir: repoDir, commitSha, resolvedRef, cleanup };
  } catch (err) {
    await cleanup();

    throw err;
  }
}

export async function fetchPinnedSkillToStore(
  source: {
    type: "git" | "local" | "well-known";
    locator: string;
    host?: string;
    owner?: string;
    repo?: string;
    ref: string;
    commitSha: string;
    sourcePath: string;
  },
  expectedDigest?: string,
  env: RuntimeEnv = process.env,
  options?: { config?: KaskConfig; repair?: boolean },
) {
  await assertValidPinnedLocator(source, options?.config);

  if (source.type === "well-known") {
    const siteLocator = parseWellKnownLocator(source.locator).locator;

    return fetchPinnedWellKnownTree(source, expectedDigest, env, {
      ...(options?.repair ? { repair: true } : {}),
      assertUrl: (url) => assertWellKnownArtifactTrusted(options?.config, siteLocator, url),
    });
  }

  assertSafeSourcePath(source.sourcePath);

  if (source.type === "local" && !(await isGitRepositoryPath(source.locator))) {
    const skillDir = await resolveContainedSkillDir(source.locator, source.sourcePath);

    return putTree(skillDir, env, {
      ...(expectedDigest ? { expectedDigest } : {}),
      ...(options?.repair ? { repair: true } : {}),
    });
  }

  const targetRef =
    source.commitSha && source.commitSha !== "local" ? source.commitSha : source.ref;

  const sparsePaths =
    source.sourcePath && source.sourcePath !== "." ? [source.sourcePath] : undefined;

  const cloned = await cloneGitRepoToTemp(source.locator, targetRef, sparsePaths, env);

  try {
    const skillDir = await resolveContainedSkillDir(cloned.dir, source.sourcePath);

    return await putTree(skillDir, env, {
      ...(expectedDigest ? { expectedDigest } : {}),
      ...(options?.repair ? { repair: true } : {}),
    });
  } finally {
    await cloned.cleanup();
  }
}

export async function checkUpstreamHead(repoRec: VaultRepoRecord, env: RuntimeEnv = process.env) {
  if (repoRec.sourceType === "well-known") {
    return checkWellKnownUpstream(repoRec);
  }

  if (
    repoRec.sourceType === "local" ||
    (repoRec.host === "local" && !(await isGitRepositoryPath(repoRec.source)))
  ) {
    return { latestSha: null as string | null, status: "local" as const };
  }

  const currentShas = new Set(Object.values(repoRec.skills).map((s) => s.commitSha));

  if (repoRec.ref && looksLikeCommitSha(repoRec.ref)) {
    const pinnedLower = repoRec.ref.toLowerCase();

    const matchesPin =
      currentShas.size > 0 &&
      [...currentShas].every((sha) => sha.toLowerCase().startsWith(pinnedLower));

    return {
      latestSha: repoRec.ref,
      status: matchesPin ? ("up-to-date" as const) : ("update-available" as const),
    };
  }

  const { prefixArgs, gitEnv } = await buildGitArgsWithAuth(repoRec.source, env);

  const queries = repoRec.ref
    ? [`refs/heads/${repoRec.ref}`, `refs/tags/${repoRec.ref}^{}`, `refs/tags/${repoRec.ref}`]
    : ["HEAD"];

  let res = { exitCode: 1, stdout: "", stderr: "" };

  for (const query of queries) {
    res = await execQuiet(["git", ...prefixArgs, "ls-remote", "--", repoRec.source, query], {
      env: gitEnv,
      timeoutMs: 15_000,
    });

    if (res.exitCode === 0 && res.stdout.trim()) {
      break;
    }
  }

  if (res.exitCode !== 0) {
    return {
      latestSha: null as string | null,
      status: "error" as const,
      error: res.stderr.trim() || `git ls-remote failed with code ${res.exitCode}`,
    };
  }

  const lines = res.stdout.trim().split(/\r?\n/).filter(Boolean);
  const peeledLine = lines.find((line) => line.endsWith("^{}"));
  const chosenLine = peeledLine ?? lines[0];
  const latestSha = chosenLine ? (chosenLine.split(/\s+/)[0] ?? null) : null;

  if (!latestSha) {
    return {
      latestSha: null as string | null,
      status: "error" as const,
      error: `Ref "${repoRec.ref}" not found on remote.`,
    };
  }

  const upToDate = currentShas.size > 0 && currentShas.size === 1 && currentShas.has(latestSha);

  return {
    latestSha,
    status: upToDate ? ("up-to-date" as const) : ("update-available" as const),
  };
}
