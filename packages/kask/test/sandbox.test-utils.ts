import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { captureExecute } from "crustjs/testing";
import { runInteractive, type InteractiveRun } from "crustjs/testing/interactive";
import { createApp } from "../src/app";
import { normalizeCliArgv } from "../src/argv";

export interface TestSandbox {
  root: string;
  home: string;
  kaskHome: string;
  env: Record<string, string>;
  makeProject: (name: string, options?: { git?: boolean }) => Promise<string>;
  runCli: (
    argv: string[],
    options?: { cwd?: string; env?: Record<string, string | undefined>; stdin?: string },
  ) => Promise<Awaited<ReturnType<typeof captureExecute>>>;
  runInteractiveCli: (
    argv: string[],
    options?: { cwd?: string; env?: Record<string, string | undefined> },
  ) => InteractiveRun;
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
    options?: { cwd?: string; env?: Record<string, string | undefined>; stdin?: string },
  ) {
    const app = createApp();

    const mergedEnv: Record<string, string | undefined> = {
      ...env,
      ...options?.env,
    };

    return captureExecute(app, normalizeCliArgv(argv), {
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

    return runInteractive(app, normalizeCliArgv(argv), {
      cwd: options?.cwd ?? root,
      env: mergedEnv,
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
  commitFiles: (files: FixtureFile[], message: string) => Promise<string>;
  removeFile: (relPath: string, message: string) => Promise<string>;
}

export async function createBareGitSkillRepo(
  sandboxRoot: string,
  name: string,
  initialFiles: FixtureFile[],
) {
  const bareDir = join(sandboxRoot, "remotes", `${name}.git`);
  const workDir = join(sandboxRoot, "remotes", `${name}-work`);

  await mkdir(bareDir, { recursive: true });

  await mkdir(workDir, { recursive: true });

  await execGit(["init", "--bare", "-b", "main"], bareDir);

  await execGit(["init", "-b", "main"], workDir);

  await execGit(["remote", "add", "origin", bareDir], workDir);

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

    await execGit(["push", "-u", "origin", "main"], workDir);

    await execGit(["update-server-info"], bareDir);

    return execGit(["rev-parse", "HEAD"], workDir);
  }

  async function removeFile(relPath: string, message: string) {
    await rm(join(workDir, relPath), { recursive: true, force: true });

    await execGit(["add", "-A"], workDir);

    await execGit(["commit", "-m", message], workDir);

    await execGit(["push", "origin", "main"], workDir);

    return execGit(["rev-parse", "HEAD"], workDir);
  }

  await commitFiles(initialFiles, "initial commit");

  const fixture: GitSkillRepoFixture = { bareDir, workDir, commitFiles, removeFile };

  return fixture;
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
