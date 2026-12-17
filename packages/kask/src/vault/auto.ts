import { KaskError, throwIfAborted } from "../core/errors";
import {
  checkVaultUpdates,
  updateVault,
  type CheckRepoResult,
  type VaultSkillUpdateDiff,
} from "./maintain";
import type { RuntimeEnv } from "../types";

export const MIN_AUTO_INTERVAL_SECONDS = 60;
export const MAX_AUTO_INTERVAL_SECONDS = 604_800;

const DURATION_UNITS: Record<string, number> = {
  s: 1,
  m: 60,
  h: 3_600,
  d: 86_400,
};

export function parseIntervalSeconds(raw: string) {
  const trimmed = raw.trim();
  const match = /^(\d+)([smhd])?$/i.exec(trimmed);

  if (!match?.[1]) {
    throw new KaskError(
      "INVALID_ARGS",
      `Invalid --interval "${raw}". Use whole seconds or a duration like 60s, 30m, 1h, or 24h (between ${MIN_AUTO_INTERVAL_SECONDS}s and 7d).`,
      { details: { interval: raw } },
    );
  }

  const amount = Number(match[1]);
  const unit = (match[2] ?? "s").toLowerCase();
  const multiplier = DURATION_UNITS[unit] ?? 1;
  const seconds = amount * multiplier;

  if (
    !Number.isSafeInteger(seconds) ||
    seconds < MIN_AUTO_INTERVAL_SECONDS ||
    seconds > MAX_AUTO_INTERVAL_SECONDS
  ) {
    throw new KaskError(
      "INVALID_ARGS",
      `--interval must be between ${MIN_AUTO_INTERVAL_SECONDS}s (1m) and ${MAX_AUTO_INTERVAL_SECONDS}s (7d); got "${raw}".`,
      { details: { interval: raw, seconds } },
    );
  }

  return seconds;
}

interface VaultAutoError {
  repoKey: string;
  error: string;
}

export interface VaultAutoPassResult {
  pass: number;
  checkedAt: string;
  applied: boolean;
  interrupted?: boolean;
  repos: CheckRepoResult[];
  updates: VaultSkillUpdateDiff[];
  warnings: string[];
  errors: VaultAutoError[];
}

export interface VaultAutoSummary {
  passes: number;
  applied: boolean;
  intervalSeconds: number;
  stoppedBySignal: boolean;
  lastAvailable: number;
  totalUpdated: number;
  totalErrors: number;
}

export interface VaultAutoOptions {
  repoFilter?: string | undefined;
  apply: boolean;
  intervalSeconds: number;
  diff?: boolean | undefined;
  allowUntrusted?: boolean | undefined;
  maxPasses?: number | undefined;
  signal?: AbortSignal | undefined;
  env?: RuntimeEnv | undefined;
  wait?: ((ms: number, signal?: AbortSignal) => Promise<boolean>) | undefined;
}

export function waitWithAbort(ms: number, signal?: AbortSignal) {
  if (signal?.aborted) return Promise.resolve(false);

  return new Promise<boolean>((resolveWait) => {
    const onAbort = () => {
      clearTimeout(timer);

      resolveWait(false);
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);

      resolveWait(true);
    }, ms);

    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export async function runVaultAutoPass(options: {
  pass: number;
  repoFilter?: string | undefined;
  apply: boolean;
  diff?: boolean | undefined;
  allowUntrusted?: boolean | undefined;
  signal?: AbortSignal | undefined;
  env?: RuntimeEnv | undefined;
}) {
  const env = options.env ?? process.env;
  const checkedAt = new Date().toISOString();

  const repos = await checkVaultUpdates(options.repoFilter, env, {
    signal: options.signal,
    ...(options.apply && options.allowUntrusted ? { allowUntrusted: true } : {}),
  });

  const updates: VaultSkillUpdateDiff[] = [];
  const warnings: string[] = [];
  const errors: VaultAutoError[] = [];

  for (const repo of repos) {
    if (repo.status === "error") {
      errors.push({ repoKey: repo.repoKey, error: repo.error ?? "Upstream check failed." });
    }
  }

  let interrupted = false;

  if (options.apply) {
    const toUpdate = repos.filter((repo) => repo.status === "update-available");

    for (const repo of toUpdate) {
      if (options.signal?.aborted) {
        if (updates.length === 0) throwIfAborted(options.signal);

        interrupted = true;

        break;
      }

      try {
        const result = await updateVault(repo.repoKey, {
          diff: options.diff,
          allowUntrusted: options.allowUntrusted,
          exactRepoKey: true,
          signal: options.signal,
          env,
        });

        updates.push(...result.updates);

        warnings.push(...result.warnings);
      } catch (err) {
        if (options.signal?.aborted) {
          if (updates.length === 0) throw err;

          interrupted = true;

          break;
        }

        errors.push({
          repoKey: repo.repoKey,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }

  return {
    pass: options.pass,
    checkedAt,
    applied: options.apply,
    ...(interrupted ? { interrupted: true } : {}),
    repos,
    updates,
    warnings,
    errors,
  } satisfies VaultAutoPassResult;
}

export async function* runVaultAutoLoop(options: VaultAutoOptions) {
  const wait = options.wait ?? waitWithAbort;
  let passes = 0;
  let lastAvailable = 0;
  let totalUpdated = 0;
  let totalErrors = 0;
  let stoppedBySignal = false;

  while (true) {
    if (options.signal?.aborted) {
      stoppedBySignal = true;

      break;
    }

    passes += 1;

    let passResult: VaultAutoPassResult;

    try {
      passResult = await runVaultAutoPass({
        pass: passes,
        repoFilter: options.repoFilter,
        apply: options.apply,
        diff: options.diff,
        allowUntrusted: options.allowUntrusted,
        signal: options.signal,
        env: options.env,
      });
    } catch (err) {
      if (options.signal?.aborted) {
        passes -= 1;

        stoppedBySignal = true;

        break;
      }

      passResult = {
        pass: passes,
        checkedAt: new Date().toISOString(),
        applied: options.apply,
        repos: [],
        updates: [],
        warnings: [],
        errors: [
          {
            repoKey: options.repoFilter ?? "*",
            error: err instanceof Error ? err.message : String(err),
          },
        ],
      };
    }

    lastAvailable = passResult.repos.filter((r) => r.status === "update-available").length;

    totalUpdated += passResult.updates.length;

    totalErrors += passResult.errors.length;

    yield passResult;

    if (options.maxPasses !== undefined && passes >= options.maxPasses) {
      break;
    }

    if (options.signal?.aborted) {
      stoppedBySignal = true;

      break;
    }

    const completedWait = await wait(options.intervalSeconds * 1_000, options.signal);

    if (!completedWait) {
      stoppedBySignal = true;

      break;
    }
  }

  return {
    passes,
    applied: options.apply,
    intervalSeconds: options.intervalSeconds,
    stoppedBySignal,
    lastAvailable,
    totalUpdated,
    totalErrors,
  } satisfies VaultAutoSummary;
}
