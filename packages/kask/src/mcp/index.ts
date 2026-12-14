import { Crust } from "crustjs";
import { mcp, serveStdio } from "@crustjs/mcp";
import { resolveAllowedRoots } from "./boundary";
import { createProjectMcpTools } from "./project-tools";
import { createVaultMcpTools } from "./vault-tools";
import type { RuntimeEnv } from "../types";

interface CreateMcpAppOptions {
  version: string;
  allowedRoots: ReadonlyArray<string>;
  env?: RuntimeEnv | undefined;
}

function createMcpApp(options: CreateMcpAppOptions) {
  const env = options.env ?? process.env;
  const allowedRoots = [...options.allowedRoots];
  const vaultTools = createVaultMcpTools(allowedRoots, env);
  const projectTools = createProjectMcpTools(allowedRoots, env);

  return new Crust("kask", {
    version: options.version,
    description: "Local-first skill package manager MCP server",
  })
    .extend(mcp({ discovery: "direct" }))
    .add(...vaultTools, ...projectTools);
}

export async function serveKaskMcpStdio(options: {
  version: string;
  allowRoots?: ReadonlyArray<string> | undefined;
  cwd?: string | undefined;
  env?: RuntimeEnv | undefined;
}) {
  const allowedRoots = await resolveAllowedRoots({
    cliRoots: options.allowRoots,
    cwd: options.cwd,
    env: options.env,
  });

  const mcpApp = createMcpApp({
    version: options.version,
    allowedRoots,
    env: options.env,
  });

  await serveStdio(mcpApp, { discovery: "direct" });
}
