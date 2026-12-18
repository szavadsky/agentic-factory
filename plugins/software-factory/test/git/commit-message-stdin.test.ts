import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  setDefaultTimeout,
} from "bun:test";
import fs from "node:fs";
import { commitAll } from "../../src/core/git/commit.js";
import { git } from "../../src/core/git/exec.js";
import { Repo } from "../../src/core/git/repo.js";
import { installGitCounter } from "../helpers/git-counter.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";

if (process.platform === "win32") setDefaultTimeout(180_000);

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
    tmpRepo?.cleanup();
  });

  it("lands a message over 40 KB byte-identical, off argv", async () => {
    const line = `change summary ${SENTINEL} with enough text to repeat\n`;
    const message = `factory: large message\n\n${line.repeat(Math.ceil((41 * 1024) / line.length))}`;
    expect(Buffer.byteLength(message, "utf8")).toBeGreaterThan(40 * 1024);

    tmpRepo.writeFile("work.txt", "work\n");
    const counter = installGitCounter();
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
  }, 300_000);
});
