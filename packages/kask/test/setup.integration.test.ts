import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { lstat, mkdir, readFile, readlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { parse as parseJsonc } from "jsonc-parser/lib/esm/main.js";
import { createTestSandbox, type TestSandbox } from "./sandbox.test-utils";

const sandboxes: TestSandbox[] = [];

async function makeSandbox() {
  const sb = await createTestSandbox();

  sandboxes.push(sb);

  return sb;
}

afterEach(async () => {
  while (sandboxes.length > 0) {
    const sb = sandboxes.pop()!;

    await sb.cleanup();
  }
});

describe("Phase 3: Bundled skill, hook-reroute, and setup", () => {
  test("hook-reroute intercepts legacy skills CLI across all 5 harnesses and respects KASK_BYPASS=1 & non-skills pass-through", async () => {
    const sb = await makeSandbox();

    const ccRes = await sb.runCli(["hook-reroute", "--agent", "claude-code"], {
      stdin: JSON.stringify({
        tool_name: "Bash",
        tool_input: { command: "npx skills add emilkowalski/skills --skill animate -y" },
      }),
    });

    expect(ccRes.exitCode).toBe(0);
    expect(ccRes.stderr).toBe("");

    const hookJson = await sb.runCli([
      "hook-reroute",
      "--agent",
      "claude-code",
      "--json",
      "--command",
      "npx skills add emilkowalski/skills --skill animate -y",
    ]);

    expect(hookJson.exitCode).toBe(0);
    expect(hookJson.stderr).toBe("");
    expect(JSON.parse(hookJson.stdout)).toEqual(JSON.parse(ccRes.stdout));

    const ccJson = JSON.parse(ccRes.stdout) as {
      hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
    };

    expect(ccJson.hookSpecificOutput.permissionDecision).toBe("deny");

    expect(ccJson.hookSpecificOutput.permissionDecisionReason).toContain(
      "kask add emilkowalski/skills -s animate",
    );

    const curRes = await sb.runCli(["hook-reroute", "--agent", "cursor"], {
      stdin: JSON.stringify({
        hook_event_name: "beforeShellExecution",
        command: "bunx skills add vercel-labs/agent-skills -g",
      }),
    });

    expect(curRes.exitCode).toBe(0);

    const curJson = JSON.parse(curRes.stdout) as {
      permission: string;
      agent_message: string;
    };

    expect(curJson.permission).toBe("deny");
    expect(curJson.agent_message).toContain("kask add vercel-labs/agent-skills --use -g");

    const curPassRes = await sb.runCli(["hook-reroute", "--agent", "cursor"], {
      stdin: JSON.stringify({ command: "KASK_BYPASS=1 npx skills add x" }),
    });

    expect(JSON.parse(curPassRes.stdout)).toEqual({ permission: "ask" });

    const codexRes = await sb.runCli(["hook-reroute", "--agent", "codex"], {
      stdin: JSON.stringify({ tool_input: { command: "pnpx skills find animation" } }),
    });

    expect(JSON.parse(codexRes.stdout).decision).toBe("block");
    expect(JSON.parse(codexRes.stdout).reason).toContain("kask search animation");

    const gemRes = await sb.runCli(["hook-reroute", "--agent", "gemini-cli"], {
      stdin: JSON.stringify({ tool_input: { command: "skills update" } }),
    });

    expect(JSON.parse(gemRes.stdout).decision).toBe("deny");
    expect(JSON.parse(gemRes.stdout).reason).toContain("kask update --diff");

    const checkRes = await sb.runCli(["hook-reroute", "--agent", "gemini-cli"], {
      stdin: JSON.stringify({ tool_input: { command: "npx skills check" } }),
    });

    expect(JSON.parse(checkRes.stdout).decision).toBe("deny");
    expect(JSON.parse(checkRes.stdout).reason).toContain("kask outdated");

    const passRes = await sb.runCli(["hook-reroute", "--agent", "claude-code"], {
      stdin: JSON.stringify({ tool_input: { command: "npx tsc --noEmit" } }),
    });

    expect(JSON.parse(passRes.stdout)).toEqual({});

    const bypassInline = await sb.runCli(["hook-reroute", "--agent", "claude-code"], {
      stdin: JSON.stringify({
        tool_input: { command: "KASK_BYPASS=1 npx skills add emilkowalski/skills" },
      }),
    });

    expect(JSON.parse(bypassInline.stdout)).toEqual({});

    const bypassEnv = await sb.runCli(["hook-reroute", "--agent", "claude-code"], {
      env: { KASK_BYPASS: "1" },
      stdin: JSON.stringify({
        tool_input: { command: "npx skills add emilkowalski/skills" },
      }),
    });

    expect(JSON.parse(bypassEnv.stdout)).toEqual({});

    const chainedRes = await sb.runCli(["hook-reroute", "--agent", "claude-code"], {
      stdin: JSON.stringify({
        tool_input: { command: "cd web && npx skills add emilkowalski/skills -s animate" },
      }),
    });

    const chainedJson = JSON.parse(chainedRes.stdout) as {
      hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
    };

    expect(chainedJson.hookSpecificOutput.permissionDecision).toBe("deny");

    expect(chainedJson.hookSpecificOutput.permissionDecisionReason).toContain(
      "kask add emilkowalski/skills -s animate",
    );

    const commentedRes = await sb.runCli(["hook-reroute", "--agent", "claude-code"], {
      stdin: JSON.stringify({
        tool_input: { command: 'echo "done" # npx skills add emilkowalski/skills' },
      }),
    });

    expect(JSON.parse(commentedRes.stdout)).toEqual({});

    const subshellRes = await sb.runCli(["hook-reroute", "--agent", "claude-code"], {
      stdin: JSON.stringify({
        tool_input: {
          command:
            'if true; then (bunx skills add emilkowalski/skills -s "spring animate" 2>/dev/null); fi',
        },
      }),
    });

    const subshellJson = JSON.parse(subshellRes.stdout) as {
      hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string };
    };

    expect(subshellJson.hookSpecificOutput.permissionDecision).toBe("deny");

    expect(subshellJson.hookSpecificOutput.permissionDecisionReason).toContain(
      "kask add emilkowalski/skills -s 'spring animate'",
    );
  });

  test.each([
    ["claude", "mcpServers"],
    ["cursor", "mcpServers"],
    ["vscode", "servers"],
  ])("mcp config --json returns a %s object with every allowed root", async (agent, key) => {
    const sb = await makeSandbox();

    const roots = ["--allow-root", sb.home, "--allow-root", sb.root];

    const res = await sb.runCli(["mcp", "config", "--agent", agent, ...roots, "--json"]);

    expect(res.exitCode).toBe(0);
    expect(res.stderr).toBe("");

    const config = JSON.parse(res.stdout);

    expect(Object.keys(config)).toEqual([key]);
    expect(config[key].kask.args.slice(-5)).toEqual(["mcp", ...roots]);
  });

  test("setup --skills --mcp --hooks touches ONLY detected harnesses, preserves existing configs, is idempotent, and writes shell shims", async () => {
    const sb = await makeSandbox();

    await mkdir(join(sb.home, ".claude"), { recursive: true });

    await writeFile(
      join(sb.home, ".claude", "settings.json"),
      JSON.stringify({ theme: "dark", existingKey: true }, null, 2),
    );

    await writeFile(
      join(sb.home, ".claude.json"),
      JSON.stringify({ mcpServers: { existingServer: { command: "echo" } } }, null, 2),
    );

    await mkdir(join(sb.home, ".config", "opencode"), { recursive: true });

    await writeFile(
      join(sb.home, ".config", "opencode", "opencode.jsonc"),
      '{\n  // keep user comment\n  "model": "default",\n  "mcp": { "kask": { "type": "local", "command": ["kask", "mcp"], "enabled": true } },\n}\n',
    );

    const setupRes = await sb.runCli(["setup", "--skills", "--mcp", "--hooks", "--json"]);

    expect(setupRes.exitCode).toBe(0);

    expect((await lstat(join(sb.home, ".agents", "skills", "kask"))).isSymbolicLink()).toBe(true);

    expect((await lstat(join(sb.home, ".claude", "skills", "kask"))).isSymbolicLink()).toBe(true);

    expect(
      (
        await lstat(join(sb.home, ".agents", "skills", "kask-migrate-and-reroute"))
      ).isSymbolicLink(),
    ).toBe(true);

    const bundledTarget = await readlink(
      join(sb.home, ".agents", "skills", "kask-migrate-and-reroute"),
    );

    expect(bundledTarget).toStartWith(
      join(sb.kaskHome, "bundled", "kask-migrate-and-reroute", "sha256-"),
    );

    expect(
      (
        await lstat(join(sb.home, ".claude", "skills", "kask-migrate-and-reroute"))
      ).isSymbolicLink(),
    ).toBe(true);

    expect(
      await lstat(join(sb.home, ".cursor"))
        .then(() => true)
        .catch(() => false),
    ).toBe(false);

    expect(
      await lstat(join(sb.home, ".codex"))
        .then(() => true)
        .catch(() => false),
    ).toBe(false);

    expect(
      await lstat(join(sb.home, ".gemini"))
        .then(() => true)
        .catch(() => false),
    ).toBe(false);

    const claudeSettings = JSON.parse(
      await readFile(join(sb.home, ".claude", "settings.json"), "utf8"),
    ) as { existingKey: boolean; hooks: { PreToolUse: unknown[] } };

    expect(claudeSettings.existingKey).toBe(true);
    expect(claudeSettings.hooks.PreToolUse.length).toBe(1);

    const claudeJson = JSON.parse(await readFile(join(sb.home, ".claude.json"), "utf8")) as {
      mcpServers: Record<string, unknown>;
    };

    expect(claudeJson.mcpServers.existingServer).toBeDefined();
    expect(claudeJson.mcpServers.kask).toBeDefined();

    const ocPlugin = await readFile(
      join(sb.home, ".config", "opencode", "plugins", "kask-reroute.ts"),
      "utf8",
    );

    expect(ocPlugin).toContain('ctx.tool.hook("execute.before"');

    const ocRaw = await readFile(join(sb.home, ".config", "opencode", "opencode.jsonc"), "utf8");

    expect(ocRaw).toContain("// keep user comment");

    const ocConfig = parseJsonc(ocRaw) as {
      model: string;
      mcp: { kask?: unknown; servers: Record<string, unknown> };
    };

    expect(ocConfig.model).toBe("default");
    expect(ocConfig.mcp.kask).toBeUndefined();
    expect(ocConfig.mcp.servers.kask).toMatchObject({ type: "local" });

    const repeatRes = await sb.runCli(["setup", "--skills", "--mcp", "--hooks", "--json"]);

    expect(repeatRes.exitCode).toBe(0);

    const claudeSettingsAfter = JSON.parse(
      await readFile(join(sb.home, ".claude", "settings.json"), "utf8"),
    ) as { hooks: { PreToolUse: unknown[] } };

    expect(claudeSettingsAfter.hooks.PreToolUse.length).toBe(1);

    const sb2 = await makeSandbox();

    await mkdir(join(sb2.home, ".cursor"), { recursive: true });

    await writeFile(join(sb2.home, ".cursor", "mcp.json"), "{}\n");

    await mkdir(join(sb2.home, ".codex"), { recursive: true });

    await writeFile(join(sb2.home, ".codex", "config.toml"), 'model = "gpt-5"\n');

    await mkdir(join(sb2.home, ".gemini"), { recursive: true });

    await writeFile(join(sb2.home, ".gemini", "settings.json"), "{}\n");

    expect((await sb2.runCli(["setup", "--mcp", "--hooks"])).exitCode).toBe(0);

    expect(
      JSON.parse(await readFile(join(sb2.home, ".cursor", "hooks.json"), "utf8")).hooks
        .beforeShellExecution.length,
    ).toBe(1);

    expect(
      JSON.parse(await readFile(join(sb2.home, ".codex", "hooks.json"), "utf8")).hooks.PreToolUse
        .length,
    ).toBe(1);

    expect(await readFile(join(sb2.home, ".codex", "config.toml"), "utf8")).toContain(
      "[mcp_servers.kask]",
    );

    expect(
      JSON.parse(await readFile(join(sb2.home, ".gemini", "settings.json"), "utf8")).hooks
        .BeforeTool.length,
    ).toBe(1);

    const bashShimRes = await sb.runCli(["setup", "--shell", "bash"]);

    expect(bashShimRes.exitCode).toBe(0);
    expect(bashShimRes.stderr).toBe("");
    expect(bashShimRes.stdout).not.toContain("Detected agents:");
    expect(bashShimRes.stdout).toContain("KASK_BYPASS");
    expect(bashShimRes.stdout).toContain("__kask_runner_shim");

    const fishShimRes = await sb.runCli(["setup", "--shell", "fish"]);

    expect(fishShimRes.exitCode).toBe(0);
    expect(fishShimRes.stdout).toContain("function __kask_runner_shim");

    expect((await sb.runCli(["setup", "--shell", "zsh", "--write"])).exitCode).toBe(0);

    expect(await readFile(join(sb.home, ".zshrc"), "utf8")).toContain("# >>> kask shell shim");
  });
});

describe("Phase 3: Live bash shell shim execution", () => {
  let sb: TestSandbox;
  let exitCode = -1;
  let lines: string[] = [];

  beforeAll(async () => {
    sb = await createTestSandbox();

    const bashShimRes = await sb.runCli(["setup", "--shell", "bash"]);

    const fakeBin = join(sb.root, "fake-bin");
    const fakeBinNoKask = join(sb.root, "fake-bin-no-kask");

    await mkdir(fakeBin, { recursive: true });

    await mkdir(fakeBinNoKask, { recursive: true });

    await writeFile(join(fakeBin, "kask"), '#!/bin/sh\necho "KASK_CALLED:$*"\n', { mode: 0o755 });

    await writeFile(join(fakeBin, "npx"), '#!/bin/sh\necho "NPX_CALLED:$*"\n', { mode: 0o755 });

    await writeFile(join(fakeBinNoKask, "npx"), '#!/bin/sh\necho "NPX_NO_KASK:$*"\n', {
      mode: 0o755,
    });

    const shimScript = `set -e
${bashShimRes.stdout}
a=keep
npx skills add vercel-labs/agent-skills --skill web-design-guidelines -y
npx other-tool --version
KASK_BYPASS=1 npx skills add vercel-labs/agent-skills
npx skills init my-skill
npx skills list >/dev/null
echo "VAR_A:$a"
PATH="${fakeBinNoKask}" npx skills add vercel-labs/agent-skills
`;

    const bashProc = Bun.spawn(["bash", "-c", shimScript], {
      env: { ...sb.env, PATH: `${fakeBin}:${sb.env.PATH}` },
      stdout: "pipe",
      stderr: "pipe",
    });

    const bashOut = await new Response(bashProc.stdout).text();

    exitCode = await bashProc.exited;

    lines = bashOut.trim().split("\n");
  });

  afterAll(async () => {
    if (sb) {
      await sb.cleanup();
    }
  });

  test("intercepts npx skills add, passes other tools, honors KASK_BYPASS=1, and falls back when kask is absent", () => {
    expect(exitCode).toBe(0);
    expect(lines[0]).toBe("KASK_CALLED:add vercel-labs/agent-skills -s web-design-guidelines");
    expect(lines[1]).toBe("NPX_CALLED:other-tool --version");
    expect(lines[2]).toBe("NPX_CALLED:skills add vercel-labs/agent-skills");
    expect(lines[3]).toBe("NPX_CALLED:skills init my-skill");
    expect(lines[4]).toBe("VAR_A:keep");
    expect(lines[5]).toBe("NPX_NO_KASK:skills add vercel-labs/agent-skills");
  });
});
