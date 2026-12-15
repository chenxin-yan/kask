import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { captureExecute } from "@crustjs/testing";
import { createApp } from "../app";
import { isTerminalSafeArg, truncateHint } from "./interactive";
import { formatRows, printFileDiff, printVaultUpdateDiff } from "./output";

const tempDirs: string[] = [];

afterEach(async () => {
  while (tempDirs.length > 0) await rm(tempDirs.pop()!, { recursive: true, force: true });
});

const CSI = "\x1b[31m";
const OSC = "\x1b]8;;https://evil.example\x07click\x1b]8;;\x07";

const runRaw = (argv: string[], env: Record<string, string | undefined> = process.env) =>
  captureExecute(createApp(), argv, { raw: true, env: { ...env, NO_COLOR: "1" } });

describe("terminal escape sanitization", () => {
  test("sanitizes formatters, errors, status, doctor, and presets while keeping --json raw", async () => {
    const lines: string[] = [formatRows([["a", `hi ${CSI}x\x1b[0m ${OSC} s\rf`]])];
    const push = (l: string) => lines.push(l);

    const diff = {
      added: [`scripts/${CSI}a.sh`, "refs/two  spaces.md"],
      modified: [],
      removed: ["a\rb"],
    };

    const upd = {
      repoKey: `github.com/org/${CSI}repo`,
      skillName: `${OSC}\rs`,
      change: "added" as const,
      toDigest: `sha256:${"1".repeat(64)}`,
    };

    printFileDiff(diff, push);

    printVaultUpdateDiff(upd, push);

    const joined = lines.join("\n");
    const plain = stripVTControlCharacters(joined);

    expect(joined).not.toContain(CSI);
    expect(joined).not.toContain("\x1b]8;;");
    expect(plain).toContain("+ scripts/\\x1b[31ma.sh");
    expect(plain).toContain("+ refs/two  spaces.md");
    expect(truncateHint(`${CSI}Pre ${OSC}\r\n  suf`, 72)).toBe("Pre click suf");
    expect(isTerminalSafeArg("/tmp/two  spaces")).toBe(true);
    expect(isTerminalSafeArg(`/tmp/${CSI}x`)).toBe(false);

    const payload = `${CSI}evil\x1b[0m-${OSC}`;

    expect((await runRaw(["config", "get", payload])).stderr).not.toContain("\x1b");

    const errJ = await runRaw(["config", "get", payload, "--json"]);

    expect(JSON.parse(errJ.stderr).message).toContain(payload);

    expect((await runRaw(["lst"])).stderr).toContain('Did you mean "list"?');

    expect((await runRaw(["vault", `${CSI}boom\x1b[0m`])).stderr).not.toContain("\x1b");

    const root = await mkdtemp(join(tmpdir(), "kask-out-"));

    tempDirs.push(root);

    const env = { ...process.env, HOME: join(root, "h"), KASK_HOME: join(root, "k") };
    const proj = join(root, `proj-${CSI}bad\x1b[0m`);
    const skills = join(proj, ".agents", "skills");
    const rawTarget = `/missing/${CSI}pwn\x1b[0m`;

    await Promise.all([
      mkdir(skills, { recursive: true }),
      mkdir(env.KASK_HOME, { recursive: true }),
    ]);

    await Promise.all([
      symlink(rawTarget, join(skills, "dangling")),
      symlink("/missing/x\n[error:store] forged", join(skills, "nl")),
      symlink("/missing/two\tspaces", join(skills, "tab")),
    ]);

    const st = await runRaw(["status", "--project", proj], env);

    const stJ = await runRaw(["status", "--project", proj, "--json"], env);

    const doc = await runRaw(["doctor", "--project", proj], env);

    expect(st.stdout).not.toContain("\x1b");
    expect(st.stdout).toContain("/missing/\\x1b[31mpwn\\x1b[0m");

    expect(JSON.parse(stJ.stdout).external).toContainEqual(
      expect.objectContaining({ target: rawTarget }),
    );

    expect(doc.stdout).toContain('"/missing/two\\tspaces"');
    expect(doc.stdout.split("\n").some((l) => l.startsWith("[error:store]"))).toBe(false);

    const presets = { "c\tn": ["o/r"], "c\\tn": ["o/r"], [`${CSI}b\x1b[0m`]: ["o/r"] };

    await writeFile(join(env.KASK_HOME, "config.json"), JSON.stringify({ version: 1, presets }));

    expect((await runRaw(["preset", "list"], env)).stdout).not.toContain("\x1b");

    expect((await runRaw(["preset", "remove", "c\\tn"], env)).stdout).toContain("@c\\\\tn.");

    expect((await runRaw(["preset", "remove", "c\tn"], env)).stdout).toContain("@c\\tn.");
  });
});
