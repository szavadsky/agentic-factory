import { afterEach, describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { deflateSync } from "node:zlib";
import { makeTmp, removeTree } from "../helpers/tmp.js";
import { AsyncMutex } from "../../src/core/mutex.js";
import { integrationSurfaceChanges } from "../../src/kernel/worktree/containment-repos.js";
import { worktreeState } from "../../src/kernel/worktree/containment-state.js";
import type { RepoCheckoutState } from "../../src/kernel/worktree/types.js";

let sharedDir: string | undefined;
let sharedStart: RepoCheckoutState | undefined;

afterEach(() => {
  if (!sharedDir) {
    return;
  }
  for (const entry of fs.readdirSync(sharedDir)) {
    if (entry !== ".git") {
      removeTree(path.join(sharedDir, entry));
    }
  }
});

function gitObject(
  type: string,
  content: Buffer,
): { sha: string; bytes: Buffer } {
  const store = Buffer.concat([
    Buffer.from(`${type} ${content.length}\0`),
    content,
  ]);
  return {
    sha: createHash("sha1").update(store).digest("hex"),
    bytes: deflateSync(store),
  };
}

function writeGitObject(
  gitDir: string,
  object: { sha: string; bytes: Buffer },
): void {
  const dir = path.join(gitDir, "objects", object.sha.slice(0, 2));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, object.sha.slice(2)), object.bytes);
}

// A clean checkout on main with one empty initial commit. Writing the loose
// objects, ref and config directly avoids paying Windows process latency for
// git init/config/commit before the product's own status reads even start.
function buildCheckout(): string {
  const dir = makeTmp("settle-");
  const gitDir = path.join(dir, ".git");
  const tree = gitObject("tree", Buffer.alloc(0));
  const commit = gitObject(
    "commit",
    Buffer.from(
      `tree ${tree.sha}\n` +
        "author t <t@example.com> 1700000000 +0000\n" +
        "committer t <t@example.com> 1700000000 +0000\n\ninit\n",
    ),
  );
  writeGitObject(gitDir, tree);
  writeGitObject(gitDir, commit);
  fs.mkdirSync(path.join(gitDir, "refs", "heads"), { recursive: true });
  fs.writeFileSync(path.join(gitDir, "HEAD"), "ref: refs/heads/main\n");
  fs.writeFileSync(
    path.join(gitDir, "refs", "heads", "main"),
    `${commit.sha}\n`,
  );
  fs.writeFileSync(
    path.join(gitDir, "config"),
    [
      "[core]",
      "\trepositoryformatversion = 0",
      "\tfilemode = false",
      "\tbare = false",
      "\tlogallrefupdates = true",
      "\tsymlinks = false",
      "[user]",
      "\tname = t",
      "\temail = t@example.com",
      "[maintenance]",
      "\tauto = false",
      "[gc]",
      "\tauto = 0",
      "",
    ].join("\n"),
  );
  return dir;
}

// Lazily build a single clean checkout and start snapshot and share them
// across tests in this file; afterEach removes only the files a test
// created, keeping `.git` intact.
function checkout(): string {
  sharedDir ??= buildCheckout();
  return sharedDir;
}

async function checkoutState(dir: string): Promise<RepoCheckoutState> {
  const state = await worktreeState(dir);
  return { repoRoot: dir, path: dir, state, integration: state.head };
}

async function startState(repoDir: string): Promise<RepoCheckoutState> {
  sharedStart ??= await checkoutState(repoDir);
  return sharedStart;
}

const none = { before: new Set<string>(), now: new Set<string>() };

async function settle(start: RepoCheckoutState, now: RepoCheckoutState) {
  const result = await integrationSurfaceChanges(
    start,
    now,
    () => false,
    async () => false,
    none,
    new AsyncMutex(),
  );
  return result.signals;
}

describe("integration checkout settle read", () => {
  it("does not breach on drift that is gone at the re-read", async () => {
    const repoDir = checkout();
    const start = await startState(repoDir);
    fs.writeFileSync(path.join(repoDir, "transient.txt"), "x\n");
    const drifted = await checkoutState(repoDir);
    fs.rmSync(path.join(repoDir, "transient.txt"));

    expect(await settle(start, drifted)).toEqual([]);
  }, 30_000);

  it("still breaches a write that persists outside the worktree", async () => {
    const repoDir = checkout();
    const start = await startState(repoDir);
    fs.writeFileSync(path.join(repoDir, "rogue.txt"), "x\n");
    const now = await checkoutState(repoDir);

    const breaches = await settle(start, now);
    expect(breaches).toHaveLength(1);
    expect(breaches[0]).toContain(
      `files changed outside the worktree in ${repoDir}`,
    );
    expect(breaches[0]).toContain("rogue.txt");
  }, 30_000);
});
