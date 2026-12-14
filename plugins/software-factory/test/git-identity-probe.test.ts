import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { git } from "../src/core/git/exec.js";
import { installGitCounter } from "./helpers/git-counter.js";
import { createTmpRepo, type TmpRepo } from "./helpers/tmp-repo.js";

const CALLER_IDENTITY: Record<string, string> = {
  GIT_AUTHOR_NAME: "Caller Author",
  GIT_AUTHOR_EMAIL: "author@caller.test",
  GIT_COMMITTER_NAME: "Caller Committer",
  GIT_COMMITTER_EMAIL: "committer@caller.test",
};

const FALLBACK_IDENTITY = "Software Factory <factory@local>";

let counter: ReturnType<typeof installGitCounter>;

describe("repo identity probe", () => {
  beforeAll(() => {
    counter = installGitCounter();
  }, 120_000);

  afterAll(() => {
    counter.restore();
  });

  it("falls back when a key is missing", async () => {
    const repo = createTmpRepo();
    repo.git(["config", "--local", "--unset", "user.email"]);

    await commitThroughEngine(repo, "missing email");

    expect(await lastAuthor(repo), "fallback").toBe(FALLBACK_IDENTITY);
  }, 120_000);

  it("falls back when a key is empty", async () => {
    const repo = createTmpRepo();
    repo.git(["config", "--local", "user.name", ""]);

    await commitThroughEngine(repo, "empty name");

    expect(await lastAuthor(repo), "fallback").toBe(FALLBACK_IDENTITY);
  }, 120_000);

  it("reads the last value per key", async () => {
    const repo = createTmpRepo();
    repo.git(["config", "--local", "user.name", ""]);
    repo.git(["config", "--local", "--add", "user.name", "Final Name"]);
    repo.git(["config", "--local", "user.email", ""]);
    repo.git([
      "config",
      "--local",
      "--add",
      "user.email",
      "final@example.test",
    ]);

    await commitThroughEngine(repo, "last value wins");

    expect(await lastAuthor(repo), "last values").toBe(
      "Final Name <final@example.test>",
    );
  }, 120_000);

  it("falls back when the last value per key is empty", async () => {
    const repo = createTmpRepo();
    repo.git(["config", "--local", "--add", "user.name", ""]);
    repo.git(["config", "--local", "--add", "user.email", ""]);

    await commitThroughEngine(repo, "last value empty");

    expect(await lastAuthor(repo), "fallback").toBe(FALLBACK_IDENTITY);
  }, 120_000);

  it("skips the probe when the caller supplies full identity env", async () => {
    const repo = createTmpRepo();
    repo.git(["config", "--local", "--unset", "user.name"]);
    repo.git(["config", "--local", "--unset", "user.email"]);
    repo.writeFile("caller-identity.txt", "content\n");
    repo.git(["add", "caller-identity.txt"]);

    counter.reset();
    await git(repo.dir, ["commit", "-m", "caller identity"], {
      env: CALLER_IDENTITY,
    });
    const spawns = counter.read();

    expect(
      spawns.some((args) => args.includes(" commit -m caller identity")),
      "engine commit spawned",
    ).toBe(true);
    expect(probeSpawns(spawns), "probe spawns").toHaveLength(0);
    expect(await lastAuthor(repo), "caller author").toBe(
      "Caller Author <author@caller.test>",
    );
    expect(
      (await git(repo.dir, ["log", "-1", "--format=%cn <%ce>"])).stdout,
      "caller committer",
    ).toBe("Caller Committer <committer@caller.test>");
  }, 120_000);

  it("probes once per fresh cwd and reuses the cache", async () => {
    const first = createTmpRepo();
    const second = createTmpRepo();

    for (const dir of [first.dir, second.dir]) {
      counter.reset();
      await git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
      expect(probeSpawns(counter.read()), "fresh cwd").toHaveLength(1);

      await git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
      expect(probeSpawns(counter.read()), "cached cwd").toHaveLength(1);
    }
  }, 120_000);
});

async function commitThroughEngine(
  repo: TmpRepo,
  message: string,
): Promise<void> {
  repo.writeFile("identity-probe.txt", `${message}\n`);
  await git(repo.dir, ["add", "identity-probe.txt"]);
  await git(repo.dir, ["commit", "-m", message]);
}

async function lastAuthor(
  repo: TmpRepo,
  env?: Record<string, string>,
): Promise<string> {
  const res = await git(repo.dir, ["log", "-1", "--format=%an <%ae>"], { env });
  return res.stdout;
}

/** Args of the batch identity probe spawns in the shim's log. */
function probeSpawns(spawns: string[]): string[] {
  return spawns.filter((args) => args.startsWith("config --local"));
}
