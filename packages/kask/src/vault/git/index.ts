import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KaskError, throwIfAborted } from "../../core/errors";
import { assertSafeGitRef, buildGitArgsWithAuth, execQuiet, looksLikeCommitSha } from "./exec";
import { extractGitTreeFromBareRepo } from "./objects";
import { assertValidPinnedLocator, isGitRepositoryPath } from "../pinned";
import { checkWellKnownUpstream } from "../site-pins";
import { DISCOVERY_VERSION } from "./tree";
import type { KaskConfig, RuntimeEnv, VaultRepoRecord } from "../../types";

type BareGitRunner = (args: ReadonlyArray<string>) => ReturnType<typeof execQuiet>;

const GITHUB_REMOTE_RE =
  /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com(?:\/|:))/i;

const GITHUB_ACCESS_ERROR_RE =
  /repository not found|authentication failed|could not read username|terminal prompts disabled|permission denied \(publickey\)/i;

function formatFetchErrorSuffix(locator: string, lastErr: string) {
  if (!lastErr || !GITHUB_REMOTE_RE.test(locator) || !GITHUB_ACCESS_ERROR_RE.test(lastErr)) {
    return "";
  }

  const sep = /[.!?]$/.test(lastErr) ? " " : ". ";

  const auth = locator.toLowerCase().startsWith("https://")
    ? "authenticate with `gh auth login` or `GITHUB_TOKEN`"
    : "check your SSH key or retry with an HTTPS URL and `gh auth login` / `GITHUB_TOKEN`";

  return `${sep}The repository may be private, renamed, or deleted — check the URL or ${auth}.`;
}

async function buildGitArgs(
  locator: string,
  env: RuntimeEnv,
  options?: {
    hooksDir?: string;
    config?: KaskConfig | undefined;
    signal?: AbortSignal | undefined;
  },
) {
  const res = await buildGitArgsWithAuth(locator, env, options?.hooksDir, options?.signal);

  return options?.config?.trust.mode === "strict"
    ? { prefixArgs: ["-c", "http.followRedirects=false", ...res.prefixArgs], gitEnv: res.gitEnv }
    : res;
}

async function resolveCommit(bareGit: BareGitRunner, candidates: ReadonlyArray<string>) {
  for (const rev of candidates) {
    const res = await bareGit(["rev-parse", "--verify", `${rev}^{commit}`]);

    if (res.exitCode === 0 && res.stdout.trim()) return res.stdout.trim();
  }

  return null;
}

async function queryRemoteHeadSymref(
  locator: string,
  prefixArgs: ReadonlyArray<string>,
  gitEnv: Record<string, string | undefined>,
  signal?: AbortSignal,
) {
  const symRes = await execQuiet(
    ["git", ...prefixArgs, "ls-remote", "--symref", "--", locator, "HEAD"],
    { env: gitEnv, timeoutMs: 15_000, signal },
  );

  if (symRes.exitCode !== 0) return null;

  for (const line of symRes.stdout.split(/\r?\n/)) {
    const match = /^ref:\s+refs\/heads\/([^\t]+)\tHEAD$/.exec(line.trim());

    if (match?.[1]) return match[1];
  }

  return null;
}

async function fetchCommitIntoBareRepo(
  bareGit: BareGitRunner,
  locator: string,
  ref: string | undefined,
  remoteHeadBranch: string | null,
) {
  let lastErr = "";

  const tryFetch = async (fetchArgs: string[]) => {
    const res = await bareGit(["fetch", "--no-tags", ...fetchArgs]);

    if (res.exitCode !== 0) {
      lastErr = res.stderr.trim() || res.stdout.trim();

      return false;
    }

    return true;
  };

  if (ref && looksLikeCommitSha(ref)) {
    const wantedPrefix = ref.toLowerCase();

    if (await tryFetch(["--depth", "1", "origin", ref])) {
      const sha = await resolveCommit(bareGit, ["FETCH_HEAD", ref]);

      if (sha && sha.toLowerCase().startsWith(wantedPrefix))
        return { commitSha: sha, resolvedRef: ref };
    }

    if (
      (await tryFetch(["origin", "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*"])) ||
      (await tryFetch(["origin"]))
    ) {
      const sha = await resolveCommit(bareGit, [ref]);

      if (sha && sha.toLowerCase().startsWith(wantedPrefix))
        return { commitSha: sha, resolvedRef: ref };
    }

    throw new KaskError(
      "FETCH_FAILED",
      `Failed to fetch commit "${ref}" from "${locator}": ${lastErr || "commit not found"}${formatFetchErrorSuffix(locator, lastErr)}`,
      { details: { locator, ref } },
    );
  }

  if (ref) {
    const explicitSpecs = ref.startsWith("refs/")
      ? [ref]
      : ref === "HEAD"
        ? ["HEAD"]
        : [`refs/heads/${ref}`, `refs/tags/${ref}`];

    for (const spec of explicitSpecs) {
      if (
        (await tryFetch(["--depth", "1", "origin", spec])) ||
        (await tryFetch(["origin", spec]))
      ) {
        const sha = await resolveCommit(bareGit, ["FETCH_HEAD"]);

        if (sha) return { commitSha: sha, resolvedRef: ref };
      }
    }

    if (await tryFetch(["origin"])) {
      const candidates = ref.startsWith("refs/")
        ? [ref]
        : ref === "HEAD"
          ? ["refs/remotes/origin/HEAD"]
          : [`refs/remotes/origin/${ref}`, `refs/tags/${ref}`];

      const sha = await resolveCommit(bareGit, candidates);

      if (sha) return { commitSha: sha, resolvedRef: ref };
    }

    throw new KaskError(
      "FETCH_FAILED",
      `Failed to fetch "${locator}" at ref "${ref}": ${lastErr || "ref not found"}${formatFetchErrorSuffix(locator, lastErr)}`,
      { details: { locator, ref } },
    );
  }

  const headTarget = remoteHeadBranch ? `refs/heads/${remoteHeadBranch}` : "HEAD";

  if (
    (await tryFetch(["--depth", "1", "origin", headTarget])) ||
    (await tryFetch(["origin", headTarget]))
  ) {
    const sha = await resolveCommit(bareGit, ["FETCH_HEAD"]);

    if (sha) return { commitSha: sha, resolvedRef: remoteHeadBranch ?? "HEAD" };
  }

  if (await tryFetch(["origin"])) {
    await bareGit(["remote", "set-head", "origin", "-a"]);

    const headRes = await bareGit(["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);

    const originBranch =
      headRes.exitCode === 0 && headRes.stdout.trim()
        ? headRes.stdout.trim().replace(/^origin\//, "")
        : null;

    const sha = await resolveCommit(bareGit, [
      "refs/remotes/origin/HEAD",
      "FETCH_HEAD",
      "refs/remotes/origin/main",
      "refs/remotes/origin/master",
    ]);

    if (sha) return { commitSha: sha, resolvedRef: remoteHeadBranch ?? originBranch ?? "HEAD" };
  }

  throw new KaskError(
    "FETCH_FAILED",
    `Failed to fetch "${locator}": ${lastErr || "could not resolve HEAD commit"}${formatFetchErrorSuffix(locator, lastErr)}`,
    { details: { locator } },
  );
}

export async function fetchGitRepoToTemp(
  locator: string,
  ref: string | undefined,
  sparsePaths: string[] | undefined,
  env: RuntimeEnv,
  signal?: AbortSignal,
  options?: { rootName?: string | undefined; config?: KaskConfig | undefined },
) {
  if (ref !== undefined) {
    assertSafeGitRef(ref);
  }

  const workDir = await mkdtemp(join(tmpdir(), "kask-fetch-"));

  const emptyDir = join(workDir, "empty");
  const bareRepoDir = join(workDir, "repo.git");
  const extractDir = join(workDir, "tree");

  const cleanup = async () => {
    await rm(workDir, { recursive: true, force: true }).catch(() => {});
  };

  try {
    await mkdir(emptyDir, { recursive: true });

    const { prefixArgs, gitEnv } = await buildGitArgs(locator, env, {
      hooksDir: emptyDir,
      config: options?.config,
      signal,
    });

    const bareGit: BareGitRunner = (args) =>
      execQuiet(["git", ...prefixArgs, "--git-dir", bareRepoDir, ...args], { env: gitEnv, signal });

    const initRes = await execQuiet(
      ["git", ...prefixArgs, "init", "--bare", `--template=${emptyDir}`, bareRepoDir],
      { env: gitEnv, signal },
    );

    if (initRes.exitCode !== 0) {
      throw new KaskError("FETCH_FAILED", `git init --bare failed: ${initRes.stderr.trim()}`);
    }

    const remoteRes = await bareGit(["remote", "add", "--", "origin", locator]);

    if (remoteRes.exitCode !== 0) {
      throw new KaskError("FETCH_FAILED", `git remote add failed: ${remoteRes.stderr.trim()}`);
    }

    const remoteHeadBranch =
      ref === undefined ? await queryRemoteHeadSymref(locator, prefixArgs, gitEnv, signal) : null;

    const { commitSha, resolvedRef } = await fetchCommitIntoBareRepo(
      bareGit,
      locator,
      ref,
      remoteHeadBranch,
    );

    await extractGitTreeFromBareRepo(bareRepoDir, commitSha, extractDir, {
      sparsePaths,
      rootName: options?.rootName,
      prefixArgs,
      gitEnv,
      signal,
    });

    return { dir: extractDir, commitSha, resolvedRef, cleanup };
  } catch (err) {
    await cleanup();

    throw err;
  }
}

export function needsGitInventoryRefresh(repoRec: VaultRepoRecord) {
  if (repoRec.discoveryVersion !== DISCOVERY_VERSION) return true;

  if (repoRec.selection === "all") {
    const excluded = new Set(repoRec.excludedSkills ?? []);

    return repoRec.availableSkills.some(
      (name) => !excluded.has(name) && !Object.hasOwn(repoRec.skills, name),
    );
  }

  const available = new Set(repoRec.availableSkills);

  return repoRec.selection.some(
    (name) => available.has(name) && !Object.hasOwn(repoRec.skills, name),
  );
}

export async function checkUpstreamHead(
  repoRec: VaultRepoRecord,
  env: RuntimeEnv = process.env,
  options?: { config?: KaskConfig | undefined; signal?: AbortSignal | undefined },
) {
  throwIfAborted(options?.signal);

  if (repoRec.sourceType === "well-known") {
    return checkWellKnownUpstream(repoRec, { config: options?.config, signal: options?.signal });
  }

  if (
    repoRec.sourceType === "local" ||
    (repoRec.sourceType === undefined &&
      repoRec.host === "local" &&
      !(await isGitRepositoryPath(repoRec.source)))
  ) {
    return { latestSha: null as string | null, status: "local" as const };
  }

  try {
    await assertValidPinnedLocator(
      {
        type: "git",
        locator: repoRec.source,
        host: repoRec.host,
        owner: repoRec.owner,
        repo: repoRec.repo,
      },
      options?.config,
    );
  } catch (err) {
    return {
      latestSha: null as string | null,
      status: "error" as const,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const skillShas = Object.values(repoRec.skills).map((s) => s.commitSha);

  const currentShas = new Set(
    skillShas.length > 0 ? skillShas : repoRec.commitSha ? [repoRec.commitSha] : [],
  );

  const missingSelected = needsGitInventoryRefresh(repoRec);

  if (repoRec.ref && looksLikeCommitSha(repoRec.ref)) {
    const pinnedLower = repoRec.ref.toLowerCase();

    const matchesPin =
      !missingSelected &&
      currentShas.size > 0 &&
      [...currentShas].every((sha) => sha.toLowerCase().startsWith(pinnedLower));

    return {
      latestSha: repoRec.ref,
      status: matchesPin ? ("up-to-date" as const) : ("update-available" as const),
    };
  }

  const { prefixArgs, gitEnv } = await buildGitArgs(repoRec.source, env, options);

  const queries =
    repoRec.ref && repoRec.ref !== "HEAD"
      ? repoRec.ref.startsWith("refs/")
        ? [`${repoRec.ref}^{}`, repoRec.ref]
        : [`refs/heads/${repoRec.ref}`, `refs/tags/${repoRec.ref}^{}`, `refs/tags/${repoRec.ref}`]
      : ["HEAD"];

  let res = { exitCode: 1, stdout: "", stderr: "" };

  for (const query of queries) {
    res = await execQuiet(["git", ...prefixArgs, "ls-remote", "--", repoRec.source, query], {
      env: gitEnv,
      timeoutMs: 15_000,
      signal: options?.signal,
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

  const upToDate =
    !missingSelected &&
    currentShas.size > 0 &&
    currentShas.size === 1 &&
    currentShas.has(latestSha);

  return {
    latestSha,
    status: upToDate ? ("up-to-date" as const) : ("update-available" as const),
  };
}
