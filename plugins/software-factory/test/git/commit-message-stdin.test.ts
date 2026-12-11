import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { commitAll } from "../../src/core/git/commit.js";
import { git } from "../../src/core/git/exec.js";
import { Repo } from "../../src/core/git/repo.js";
import { realGitPath } from "../helpers/real-git.js";
import { writeStubExecutable } from "../helpers/stub-exe.js";
import { makeTmp } from "../helpers/tmp.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";

const SENTINEL = "stdin-payload-sentinel-7f3a";

describe("commitAll message transport", () => {
  let tmpRepo: TmpRepo;
  let repo: Repo;

  beforeEach(() => {
    tmpRepo = createTmpRepo();
    repo = new Repo({
      mainRoot: tmpRepo.dir,
      worktreeRoot: tmpRepo.dir,
      identity: { name: "Commit Tester", email: "tester@factory.local" },
    });
  });

  afterEach(() => {
    tmpRepo.cleanup();
  });

  it("lands a message over 40 KB byte-identical, off argv", async () => {
    const line = `change summary ${SENTINEL} with enough text to repeat\n`;
    const message = `factory: large message\n\n${line.repeat(Math.ceil((41 * 1024) / line.length))}`;
    expect(Buffer.byteLength(message, "utf8")).toBeGreaterThan(40 * 1024);

    tmpRepo.writeFile("work.txt", "work\n");
    const counter = installGitArgvLog();
    try {
      const sha = await commitAll(repo, tmpRepo.dir, message);
      expect(sha).toBeString();
      const log = fs.readFileSync(counter.logPath, "utf8");
      expect(log, "commit reads its message from stdin").toContain(
        "commit -F -",
      );
      expect(log, "no -m message on argv").not.toContain("commit -m");
      expect(log, "no message text on argv").not.toContain(SENTINEL);
    } finally {
      counter.restore();
    }

    const raw = (
      await git(tmpRepo.dir, ["cat-file", "commit", "HEAD"], {
        stripNewline: false,
      })
    ).stdout;
    const stored = raw.slice(raw.indexOf("\n\n") + 2);
    expect(stored, "stored message is byte-identical").toBe(message);
  }, 120_000);
});

/**
 * Puts a recording `git` ahead of the real one so a test can inspect the
 * argv every spawn received; stdin is inherited, so a payload piped to the
 * shim reaches the real git. The shim is a real executable on every host:
 * a shebang script is unspawnable on Windows and a bare `git` there
 * resolves only to `git.exe` (the git-identity-probe pattern).
 */
function installGitArgvLog(): { logPath: string; restore: () => void } {
  const shimDir = makeTmp("factory-git-shim-");
  const logPath = path.join(shimDir, "argv.log");
  const gitPath = realGitPath();
  writeStubExecutable(
    shimDir,
    "git",
    [
      'import fs from "node:fs";',
      "const args = process.argv.slice(2);",
      `fs.appendFileSync(${JSON.stringify(logPath)}, args.join(" ") + "\\n");`,
      `const child = Bun.spawn([${JSON.stringify(gitPath)}, ...args], {`,
      '  stdin: "inherit",',
      '  stdout: "inherit",',
      '  stderr: "inherit",',
      "});",
      "process.exit(await child.exited);",
    ].join("\n"),
  );
  const originalPath = process.env.PATH ?? "";
  process.env.PATH = `${shimDir}${path.delimiter}${originalPath}`;
  return {
    logPath,
    restore: () => {
      process.env.PATH = originalPath;
      fs.rmSync(shimDir, { recursive: true, force: true });
    },
  };
}
