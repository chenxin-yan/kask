import { readFile } from "node:fs/promises";
import { inspectAgents } from "../agents/detect";
import { readConfig } from "../core/config";
import { writeTextFileAtomic } from "../core/fs";
import { upsertFencedBlock, type SetupActionRecord } from "./fs";
import { setupHooks } from "./hooks";
import { setupMcpConfigs } from "./mcp";
import {
  SHELL_MARKER_END,
  SHELL_MARKER_START,
  detectUserShell,
  generateShellShim,
  getShellRcPath,
  type ShellKind,
} from "./shell";
import { setupBundledSkills } from "./skills";
import type { RuntimeEnv } from "../types";

export interface SetupReport {
  dryRun: boolean;
  detectedAgents: string[];
  actions: SetupActionRecord[];
  shellSnippet?: string;
}

export interface RunSetupOptions {
  skills?: boolean | undefined;
  mcp?: boolean | undefined;
  hooks?: boolean | undefined;
  shell?: ShellKind | "auto" | undefined;
  writeShell?: boolean | undefined;
  all?: boolean | undefined;
  dryRun?: boolean | undefined;
  force?: boolean | undefined;
  allowRoots?: ReadonlyArray<string> | undefined;
  env?: RuntimeEnv | undefined;
}

export async function runSetup(options: RunSetupOptions) {
  const env = options.env ?? process.env;
  const dryRun = Boolean(options.dryRun);
  const force = Boolean(options.force);

  const config = await readConfig(env);

  const detected = await inspectAgents(config, env);

  const detectedAgents = detected
    .filter((a) => (a.detected || a.active) && !a.disabled)
    .map((a) => a.capability.id);

  const actions: SetupActionRecord[] = [];
  let shellSnippet: string | undefined;

  const doSkills = Boolean(options.skills || options.all);
  const doMcp = Boolean(options.mcp || options.all);
  const doHooks = Boolean(options.hooks || options.all);

  if (doSkills) {
    actions.push(...(await setupBundledSkills(detected, { config, dryRun, force, env })));
  }

  if (doMcp) {
    actions.push(
      ...(await setupMcpConfigs(detected, {
        dryRun,
        allowRoots: options.allowRoots,
        env,
      })),
    );
  }

  if (doHooks) {
    actions.push(...(await setupHooks(detected, { dryRun, env })));
  }

  if (options.shell) {
    const resolvedShell: ShellKind =
      options.shell === "auto" ? detectUserShell(env) : options.shell;

    shellSnippet = generateShellShim(resolvedShell);

    const rcPath = getShellRcPath(resolvedShell, env);

    if (options.writeShell) {
      const existing = await readFile(rcPath, "utf8").catch(() => "");

      const merged = upsertFencedBlock(
        existing,
        SHELL_MARKER_START,
        SHELL_MARKER_END,
        shellSnippet,
      );

      if (!merged.changed) {
        actions.push({
          component: "shell",
          target: resolvedShell,
          path: rcPath,
          status: "up-to-date",
        });
      } else if (dryRun) {
        actions.push({
          component: "shell",
          target: resolvedShell,
          path: rcPath,
          status: "planned",
        });
      } else {
        await writeTextFileAtomic(rcPath, merged.content);

        actions.push({
          component: "shell",
          target: resolvedShell,
          path: rcPath,
          status: "installed",
        });
      }
    } else {
      actions.push({
        component: "shell",
        target: resolvedShell,
        path: rcPath,
        status: "planned",
        note: "Printed shim snippet to stdout (pass --write to append fenced block to shell rc).",
      });
    }
  }

  return {
    dryRun,
    detectedAgents,
    actions,
    ...(shellSnippet ? { shellSnippet } : {}),
  } satisfies SetupReport;
}
