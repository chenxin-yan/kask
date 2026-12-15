import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { ExecuteOptions } from "@crustjs/core";
import { captureExecute } from "@crustjs/testing";
import { runInteractive, type InteractiveRun } from "@crustjs/testing/interactive";
import { createApp } from "../src/app";

const CLI_SOURCE_ENTRY = fileURLToPath(new URL("../src/cli.ts", import.meta.url));

export interface TestSandbox {
  root: string;
  home: string;
  kaskHome: string;
  env: Record<string, string>;
  makeProject: (name: string, options?: { git?: boolean }) => Promise<string>;
  runCli: (
    argv: string[],
    options?: {
      cwd?: string;
      env?: Record<string, string | undefined>;
      stdin?: string;
      signal?: AbortSignal;
      onStdoutChunk?: (chunk: string) => void;
    },
  ) => Promise<Awaited<ReturnType<typeof captureExecute>>>;
  runInteractiveCli: (
    argv: string[],
    options?: { cwd?: string; env?: Record<string, string | undefined> },
  ) => InteractiveRun;
  runSubprocessCliWithSignal: (
    argv: string[],
    options: {
      signalName: "SIGINT" | "SIGTERM";
      triggerOnStdout: string;
      cwd?: string;
      env?: Record<string, string | undefined>;
    },
  ) => Promise<{
    stdout: string;
    stderr: string;
    exitCode: number | null;
    signalCode: NodeJS.Signals | null;
  }>;
  cleanup: () => Promise<void>;
}

async function execGit(args: string[], cwd: string) {
  const proc = Bun.spawn(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "kask-test",
      GIT_AUTHOR_EMAIL: "test@kask.local",
      GIT_COMMITTER_NAME: "kask-test",
      GIT_COMMITTER_EMAIL: "test@kask.local",
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  if (code !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${code}): ${stderr || stdout}`);
  }

  return stdout.trim();
}

export async function createTestSandbox() {
  const root = await mkdtemp(join(tmpdir(), "kask-test-"));

  const home = join(root, "home");
  const kaskHome = join(root, "kask-home");
  const binDir = join(root, "empty-bin");

  await mkdir(home, { recursive: true });

  await mkdir(kaskHome, { recursive: true });

  await mkdir(binDir, { recursive: true });

  const env: Record<string, string> = {
    HOME: home,
    KASK_HOME: kaskHome,
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    NO_COLOR: "1",
    XDG_CONFIG_HOME: join(home, ".config"),
  };

  async function makeProject(name: string, options?: { git?: boolean }) {
    const dir = join(root, "projects", name);

    await mkdir(dir, { recursive: true });

    if (options?.git) {
      await execGit(["init", "-b", "main"], dir);
    }

    return dir;
  }

  async function runCli(
    argv: string[],
    options?: {
      cwd?: string;
      env?: Record<string, string | undefined>;
      stdin?: string;
      signal?: AbortSignal;
      onStdoutChunk?: (chunk: string) => void;
    },
  ) {
    const app = createApp();

    const mergedEnv: Record<string, string | undefined> = {
      ...env,
      ...options?.env,
    };

    const targetApp =
      options?.signal || options?.onStdoutChunk
        ? {
            execute: (execOpts?: ExecuteOptions) => {
              const origStdout = execOpts?.io?.stdout;

              const hookedStdout =
                origStdout && options.onStdoutChunk
                  ? {
                      ...origStdout,
                      write: (chunk: string | Uint8Array) => {
                        const text =
                          typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");

                        origStdout.write(chunk);

                        options.onStdoutChunk?.(text);
                      },
                    }
                  : origStdout;

              return app.execute({
                ...execOpts,
                ...(execOpts?.io
                  ? { io: { ...execOpts.io, ...(hookedStdout ? { stdout: hookedStdout } : {}) } }
                  : {}),
                ...(options.signal ? { signal: options.signal } : {}),
              });
            },
          }
        : app;

    return captureExecute(targetApp, argv, {
      cwd: options?.cwd ?? root,
      env: mergedEnv,
      stdin: options?.stdin,
    });
  }

  function runInteractiveCli(
    argv: string[],
    options?: { cwd?: string; env?: Record<string, string | undefined> },
  ) {
    const app = createApp();

    const mergedEnv: Record<string, string | undefined> = {
      ...env,
      ...options?.env,
    };

    return runInteractive(app, argv, {
      cwd: options?.cwd ?? root,
      env: mergedEnv,
    });
  }

  function runSubprocessCliWithSignal(
    argv: string[],
    options: {
      signalName: "SIGINT" | "SIGTERM";
      triggerOnStdout: string;
      cwd?: string;
      env?: Record<string, string | undefined>;
    },
  ) {
    const mergedEnv: Record<string, string | undefined> = {
      ...process.env,
      ...env,
      ...options.env,
    };

    return new Promise<{
      stdout: string;
      stderr: string;
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
    }>((resolveRun, rejectRun) => {
      const child = spawn(process.execPath, [CLI_SOURCE_ENTRY, ...argv], {
        cwd: options.cwd ?? root,
        env: mergedEnv,
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      let signaled = false;

      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");

        if (!signaled && stdout.includes(options.triggerOnStdout)) {
          signaled = true;

          child.kill(options.signalName);
        }
      });

      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });

      child.on("error", rejectRun);

      child.on("close", (exitCode, signalCode) => {
        resolveRun({ stdout, stderr, exitCode, signalCode });
      });
    });
  }

  async function cleanup() {
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }

  const sandbox: TestSandbox = {
    root,
    home,
    kaskHome,
    env,
    makeProject,
    runCli,
    runInteractiveCli,
    runSubprocessCliWithSignal,
    cleanup,
  };

  return sandbox;
}

export interface FixtureFile {
  path: string;
  content: string | Uint8Array;
  executable?: boolean;
}

interface GitSkillRepoFixture {
  bareDir: string;
  workDir: string;
  defaultBranch: string;
  headSha: () => Promise<string>;
  commitFiles: (files: FixtureFile[], message: string) => Promise<string>;
  commitSymlink: (relPath: string, target: string, message: string) => Promise<string>;
  createAnnotatedTag: (tagName: string, message: string) => Promise<void>;
  createBranch: (branchName: string, startPoint?: string) => Promise<void>;
  removeFile: (relPath: string, message: string) => Promise<string>;
}

export async function createBareGitSkillRepo(
  sandboxRoot: string,
  name: string,
  initialFiles: FixtureFile[],
  options?: { defaultBranch?: string },
) {
  const defaultBranch = options?.defaultBranch ?? "main";
  const bareDir = join(sandboxRoot, "remotes", `${name}.git`);
  const workDir = join(sandboxRoot, "remotes", `${name}-work`);

  await mkdir(bareDir, { recursive: true });

  await mkdir(workDir, { recursive: true });

  await execGit(["init", "--bare", "-b", defaultBranch], bareDir);

  await execGit(["init", "-b", defaultBranch], workDir);

  await execGit(["remote", "add", "origin", bareDir], workDir);

  async function headSha() {
    return execGit(["rev-parse", "HEAD"], workDir);
  }

  async function commitFiles(files: FixtureFile[], message: string) {
    for (const f of files) {
      const full = join(workDir, f.path);

      await mkdir(dirname(full), { recursive: true });

      await writeFile(full, f.content);

      if (f.executable) {
        await chmod(full, 0o755);
      }
    }

    await execGit(["add", "-A"], workDir);

    await execGit(["commit", "-m", message], workDir);

    await execGit(["push", "-u", "origin", defaultBranch], workDir);

    await execGit(["update-server-info"], bareDir);

    return headSha();
  }

  async function commitSymlink(relPath: string, target: string, message: string) {
    const full = join(workDir, relPath);

    await mkdir(dirname(full), { recursive: true });

    await symlink(target, full);

    await execGit(["add", "-A"], workDir);

    await execGit(["commit", "-m", message], workDir);

    await execGit(["push", "origin", defaultBranch], workDir);

    await execGit(["update-server-info"], bareDir);

    return headSha();
  }

  async function createAnnotatedTag(tagName: string, message: string) {
    await execGit(["tag", "-a", tagName, "-m", message], workDir);

    await execGit(["push", "origin", tagName], workDir);

    await execGit(["update-server-info"], bareDir);
  }

  async function createBranch(branchName: string, startPoint?: string) {
    const args = startPoint
      ? ["branch", "-f", branchName, startPoint]
      : ["branch", "-f", branchName];

    await execGit(args, workDir);

    await execGit(["push", "origin", `refs/heads/${branchName}:refs/heads/${branchName}`], workDir);

    await execGit(["update-server-info"], bareDir);
  }

  async function removeFile(relPath: string, message: string) {
    await rm(join(workDir, relPath), { recursive: true, force: true });

    await execGit(["add", "-A"], workDir);

    await execGit(["commit", "-m", message], workDir);

    await execGit(["push", "origin", defaultBranch], workDir);

    await execGit(["update-server-info"], bareDir);

    return headSha();
  }

  await commitFiles(initialFiles, "initial commit");

  const fixture: GitSkillRepoFixture = {
    bareDir,
    workDir,
    defaultBranch,
    headSha,
    commitFiles,
    commitSymlink,
    createAnnotatedTag,
    createBranch,
    removeFile,
  };

  return fixture;
}

export async function createSyntheticLargeBareRepo(
  sandboxRoot: string,
  name: string,
  entryCount: number,
  blobBytes: number,
  options?: { dropFirstBlob?: boolean },
) {
  const bareDir = join(sandboxRoot, "remotes", `${name}.git`);

  await mkdir(bareDir, { recursive: true });

  await execGit(["init", "--bare", "-b", "main"], bareDir);

  const hashStdin = async (args: string[], input: string | Uint8Array) => {
    const proc = Bun.spawn(["git", ...args], {
      cwd: bareDir,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "kask-test",
        GIT_AUTHOR_EMAIL: "test@kask.local",
        GIT_COMMITTER_NAME: "kask-test",
        GIT_COMMITTER_EMAIL: "test@kask.local",
      },
      stdin: new Blob([input]),
      stdout: "pipe",
      stderr: "pipe",
    });

    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    if (code !== 0) {
      throw new Error(`git ${args.join(" ")} failed (${code}): ${stderr || stdout}`);
    }

    return stdout.trim();
  };

  const skillOid = await hashStdin(
    ["hash-object", "-w", "--stdin"],
    makeSkillMd("big", "Large synthetic skill"),
  );

  const blobOid = await hashStdin(["hash-object", "-w", "--stdin"], new Uint8Array(blobBytes));

  const lines = [`100644 blob ${skillOid}\tSKILL.md`];

  for (let i = 0; i < entryCount; i++) {
    lines.push(`100644 blob ${blobOid}\tf-${String(i).padStart(5, "0")}.bin`);
  }

  const skillTreeOid = await hashStdin(["mktree"], `${lines.join("\n")}\n`);

  const skillsTreeOid = await hashStdin(["mktree"], `040000 tree ${skillTreeOid}\tbig\n`);

  const rootTreeOid = await hashStdin(["mktree"], `040000 tree ${skillsTreeOid}\tskills\n`);

  const commitSha = await hashStdin(["commit-tree", rootTreeOid, "-m", "synthetic"], "");

  await execGit(["update-ref", "refs/heads/main", commitSha], bareDir);

  if (options?.dropFirstBlob) {
    await rm(join(bareDir, "objects", skillOid.slice(0, 2), skillOid.slice(2)), { force: true });
  }

  return { bareDir, commitSha };
}

export function makeSkillMd(
  name: string,
  description: string,
  body = `# ${name}\n\nFollow these guidelines.\n`,
  extraFrontmatter = "",
) {
  const extra = extraFrontmatter ? `\n${extraFrontmatter.trim()}` : "";

  return `---\nname: ${name}\ndescription: ${JSON.stringify(description)}${extra}\n---\n\n${body}`;
}
