import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
  createBareGitSkillRepo,
  createTestSandbox,
  makeSkillMd,
  type TestSandbox,
} from "./sandbox.test-utils";
import { StdioJsonRpcClient } from "./stdio-rpc.test-utils";

describe("Phase 2: Live stdio MCP server", () => {
  let sb: TestSandbox;
  let client: StdioJsonRpcClient;
  let allowedProj: string;
  let outsideProj: string;
  let escapeSymlink: string;

  beforeAll(async () => {
    sb = await createTestSandbox();

    const fixture = await createBareGitSkillRepo(sb.root, "mcp-skills", [
      {
        path: "skills/react-motion/SKILL.md",
        content: makeSkillMd(
          "react-motion",
          "React spring animation patterns with framer-motion",
          "# React Motion\n\nUse springs for interactive transitions.\n",
        ),
      },
      {
        path: "skills/rust-async/SKILL.md",
        content: makeSkillMd(
          "rust-async",
          "Tokio async Rust service best practices",
          "# Rust Async\n\nAvoid blocking the Tokio executor.\n",
        ),
      },
    ]);

    const addRes = await sb.runCli(["add", fixture.bareDir]);

    if (addRes.exitCode !== 0) {
      throw new Error(`Failed to seed MCP test vault: ${addRes.stderr}`);
    }

    const allowedWorkspace = join(sb.root, "allowed-workspace");

    allowedProj = join(allowedWorkspace, "web-app");

    outsideProj = join(sb.root, "outside-secret-proj");

    await mkdir(allowedProj, { recursive: true });

    await mkdir(outsideProj, { recursive: true });

    await writeFile(
      join(allowedProj, "package.json"),
      JSON.stringify({
        name: "web-app",
        dependencies: { react: "^19.0.0", "framer-motion": "^12.0.0" },
      }),
    );

    escapeSymlink = join(allowedWorkspace, "sneaky-link");

    await symlink(outsideProj, escapeSymlink);

    const cliEntry = resolve(import.meta.dir, "../src/cli.ts");

    client = new StdioJsonRpcClient(
      [process.execPath, "run", cliEntry, "mcp", "--allow-root", allowedWorkspace],
      { cwd: allowedWorkspace, env: sb.env },
    );
  });

  afterAll(async () => {
    if (client) {
      await client.close();
    }

    if (sb) {
      await sb.cleanup();
    }
  });

  test("exposes 6 direct tools, enforces --allow-root realpath boundary, and emits zero stdout pollution", async () => {
    const initRes = await client.request("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "kask-test-client", version: "1.0.0" },
    });

    expect(initRes.error).toBeUndefined();

    const initResult = initRes.result as {
      serverInfo: { name: string };
      capabilities: { tools?: unknown };
    };

    expect(initResult.serverInfo.name).toBe("kask");
    expect(initResult.capabilities.tools).toBeDefined();

    await client.notify("notifications/initialized");

    const listRes = await client.request("tools/list");

    expect(listRes.error).toBeUndefined();

    const tools = (listRes.result as { tools: Array<Record<string, unknown>> }).tools;
    const names = tools.map((t) => String(t.name)).sort();

    expect(names).toEqual([
      "project_status",
      "project_unuse",
      "project_use",
      "vault_inspect",
      "vault_list",
      "vault_search",
    ]);

    const byName = new Map(tools.map((t) => [String(t.name), t]));

    for (const ro of ["vault_list", "vault_search", "vault_inspect", "project_status"]) {
      const ann = byName.get(ro)?.annotations as Record<string, unknown> | undefined;

      expect(ann).toMatchObject({ readOnlyHint: true, openWorldHint: false });
    }

    for (const idem of ["project_use", "project_unuse"]) {
      const ann = byName.get(idem)?.annotations as Record<string, unknown> | undefined;

      expect(ann).toMatchObject({
        readOnlyHint: false,
        openWorldHint: false,
        idempotentHint: true,
        destructiveHint: idem === "project_unuse",
      });
    }

    const vList = await client.request("tools/call", { name: "vault_list", arguments: {} });

    const vListRes = vList.result as {
      isError?: boolean;
      structuredContent: { count: number };
    };

    expect(vListRes.isError).toBeUndefined();
    expect(vListRes.structuredContent.count).toBe(2);

    const vSearch = await client.request("tools/call", {
      name: "vault_search",
      arguments: { query: "tokio" },
    });

    const vSearchRes = vSearch.result as {
      structuredContent: { matches: Array<{ name: string }> };
    };

    expect(vSearchRes.structuredContent.matches[0]?.name).toBe("rust-async");

    const vInspect = await client.request("tools/call", {
      name: "vault_inspect",
      arguments: { ref: "react-motion", includeBody: true },
    });

    const vInspectRes = vInspect.result as {
      structuredContent: { body: string; name: string };
    };

    expect(vInspectRes.structuredContent.name).toBe("react-motion");
    expect(vInspectRes.structuredContent.body).toContain("Use springs");

    const useCall = await client.request("tools/call", {
      name: "project_use",
      arguments: {
        projectDir: allowedProj,
        targets: ["react-motion"],
        includeContent: true,
      },
    });

    const useRes = useCall.result as {
      isError?: boolean;
      structuredContent: {
        filesystem: { installed: Array<{ publicName: string }> };
        contents: Record<string, string>;
      };
    };

    expect(useRes.isError).toBeUndefined();
    expect(useRes.structuredContent.filesystem.installed[0]?.publicName).toBe("react-motion");
    expect(useRes.structuredContent.contents["react-motion"]).toContain("Use springs");

    const bodySearch = await client.request("tools/call", {
      name: "vault_search",
      arguments: { query: "interactive", projectDir: allowedProj },
    });

    const bodySearchRes = bodySearch.result as {
      isError?: boolean;
      structuredContent: {
        matches: Array<{ name: string; active: boolean; matchedFields: string[]; snippet: string }>;
      };
    };

    expect(bodySearchRes.isError).toBeUndefined();

    expect(bodySearchRes.structuredContent.matches).toEqual([
      expect.objectContaining({
        name: "react-motion",
        active: true,
        matchedFields: ["body"],
        snippet: "Use springs for interactive transitions.",
      }),
    ]);

    const pList = await client.request("tools/call", {
      name: "project_status",
      arguments: { projectDir: allowedProj },
    });

    const pListRes = pList.result as {
      structuredContent: { filesystem: { entries: Array<{ publicName: string }> } };
    };

    expect(pListRes.structuredContent.filesystem.entries[0]?.publicName).toBe("react-motion");

    const pRemove = await client.request("tools/call", {
      name: "project_unuse",
      arguments: { projectDir: allowedProj, targets: ["react-motion"] },
    });

    expect((pRemove.result as { isError?: boolean }).isError).toBeUndefined();

    for (const [name, args] of [
      ["project_status", { projectDir: outsideProj }],
      ["project_status", { projectDir: escapeSymlink }],
      ["project_status", { projectDir: join(escapeSymlink, "new-sub-proj") }],
      ["vault_search", { query: "tokio", projectDir: outsideProj }],
      ["project_use", { projectDir: outsideProj, targets: ["react-motion"] }],
      ["project_use", { projectDir: escapeSymlink, targets: ["react-motion"] }],
      ["project_unuse", { projectDir: outsideProj, targets: ["react-motion"] }],
      ["project_unuse", { projectDir: escapeSymlink, targets: ["react-motion"] }],
    ] as const) {
      const denied = await client.request("tools/call", { name, arguments: args });

      const deniedRes = denied.result as {
        isError?: boolean;
        content: Array<{ text: string }>;
      };

      expect(deniedRes.isError).toBe(true);
      expect(deniedRes.content[0]?.text).toContain("BOUNDARY_VIOLATION");
    }

    expect(client.rawStdoutLines.length).toBeGreaterThanOrEqual(8);

    for (const line of client.rawStdoutLines) {
      const parsed = JSON.parse(line) as { jsonrpc?: string };

      expect(parsed.jsonrpc).toBe("2.0");
    }
  });
});
