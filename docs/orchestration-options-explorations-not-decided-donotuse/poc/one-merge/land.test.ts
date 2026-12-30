import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { bringUpToDate, land, type TaskRepo } from "./land.js";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

const git = async (cwd: string, ...args: string[]) => {
  const res =
    await Bun.$`git -c user.name=poc -c user.email=poc@example.com ${args}`
      .cwd(cwd)
      .nothrow()
      .quiet();
  return { ok: res.exitCode === 0, out: res.stdout.toString().trim() };
};
const out = async (cwd: string, ...args: string[]) =>
  (await git(cwd, ...args)).out;

const LINES = Array.from({ length: 12 }, (_, i) => `line ${i}`);
const FILES = ["a.txt", "b.txt", "c.txt"];

/** A repo with the goal branch checked out in `goal/` and the task branch in `task/`. */
async function newRepo(): Promise<TaskRepo & { goalTree: string }> {
  const base = mkdtempSync(path.join(tmpdir(), "one-merge-"));
  roots.push(base);
  const root = path.join(base, "goal");
  await Bun.$`git init -q -b goal ${root}`.quiet();
  await git(root, "config", "user.name", "poc");
  await git(root, "config", "user.email", "poc@example.com");
  for (const file of FILES)
    writeFileSync(path.join(root, file), `${LINES.join("\n")}\n`);
  await commit(root, "base");
  const worktree = path.join(base, "task");
  await git(root, "worktree", "add", "-q", "-b", "task", worktree);
  // The kernel's goal checkout follows the ref; here nothing may depend on it.
  await git(root, "checkout", "-q", "--detach");
  return { root, worktree, goal: "goal", goalTree: root };
}

const commit = async (cwd: string, message: string) => {
  await git(cwd, "add", "-A");
  await git(cwd, "commit", "-q", "--allow-empty", "-m", message);
};

const edit = (cwd: string, file: string, line: number, text: string) => {
  const full = path.join(cwd, file);
  const lines = readFileSync(full, "utf8").split("\n");
  lines[line] = text;
  writeFileSync(full, lines.join("\n"));
};

/** A commit another task landed on the goal branch meanwhile. */
async function onGoal(repo: TaskRepo, change: (cwd: string) => void) {
  await git(repo.root, "checkout", "-q", "goal");
  change(repo.root);
  await commit(repo.root, "other task");
  await git(repo.root, "checkout", "-q", "--detach");
}

/** Today's landing: a second merge, the task branch squashed onto the goal head. */
async function squash(repo: TaskRepo): Promise<string | "conflict"> {
  const scratch = `${repo.worktree}-scratch`;
  await git(repo.root, "worktree", "add", "-q", "--detach", scratch, "goal");
  const merged = await git(scratch, "merge", "--squash", "task");
  if (!merged.ok) return "conflict";
  return out(scratch, "write-tree");
}

const green = async () => true;

test("60 random histories: the same tree as today's squash merge, a conflict in the same cases", async () => {
  let state = 7;
  const random = (n: number) => {
    state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
    return Math.floor((state / 0x7fffffff) * n) % n;
  };
  const seen = { landed: 0, conflict: 0 };
  for (let run = 0; run < 60; run++) {
    const repo = await newRepo();
    const change = (who: string) => (cwd: string) => {
      const file = FILES[random(3)]!;
      const kind = random(10);
      if (kind === 0) rmSync(path.join(cwd, file), { force: true });
      else if (kind === 1)
        writeFileSync(path.join(cwd, `${who}-${random(3)}.txt`), `${who}\n`);
      else if (readable(cwd, file))
        edit(cwd, file, random(12), `${who} ${run} ${random(99)}`);
    };
    for (let step = 0; step < 4; step++) {
      if (random(2)) await onGoal(repo, change("goal"));
      change("task")(repo.worktree);
      await commit(repo.worktree, "task");
      // Now and then a turn syncs, as every turn does in the factory.
      if (random(3) === 0 && (await bringUpToDate([repo])).length > 0)
        await git(repo.worktree, "merge", "--abort");
    }
    const head = await out(repo.root, "rev-parse", "goal");
    const expected = await squash(repo);
    const landing = await land([repo], "task: one commit", green);
    if (expected === "conflict") {
      expect(landing.kind).toBe("conflict");
      expect(await out(repo.root, "rev-parse", "goal")).toBe(head);
      seen.conflict++;
      continue;
    }
    expect(landing.kind).toBe("landed");
    expect(await out(repo.root, "rev-parse", "goal^{tree}")).toBe(expected);
    if (landing.kind === "landed" && landing.commits.length > 0)
      expect(await out(repo.root, "rev-parse", "goal^")).toBe(head);
    seen.landed++;
  }
  console.log(seen);
  expect(Math.min(seen.landed, seen.conflict)).toBeGreaterThan(10);
}, 60_000);

const readable = (cwd: string, file: string) => {
  try {
    return readFileSync(path.join(cwd, file)).length > 0;
  } catch {
    return false;
  }
};

test("a goal branch that moves during the gates: merged and judged again, nothing lost", async () => {
  const repo = await newRepo();
  edit(repo.worktree, "a.txt", 1, "task");
  await commit(repo.worktree, "task");
  let judged = 0;
  const landing = await land([repo], "task", async () => {
    if (++judged === 1)
      await onGoal(repo, (cwd) => edit(cwd, "b.txt", 1, "other"));
    return true;
  });
  expect([landing.kind, judged]).toEqual(["landed", 2]);
  expect(await out(repo.root, "show", "goal:a.txt")).toContain("task");
  expect(await out(repo.root, "show", "goal:b.txt")).toContain("other");
  expect(await out(repo.root, "log", "--format=%s", "goal")).toBe(
    "task\nother task\nbase",
  );
});

test("several repos land together or not at all, and an unchanged one gets no commit", async () => {
  const [one, two, three] = [await newRepo(), await newRepo(), await newRepo()];
  for (const repo of [one, two]) {
    edit(repo.worktree, "a.txt", 1, "task");
    await commit(repo.worktree, "task");
  }
  await onGoal(two, (cwd) => edit(cwd, "a.txt", 1, "other"));
  const heads = () =>
    Promise.all(
      [one, two, three].map((repo) => out(repo.root, "rev-parse", "goal")),
    );
  const before = await heads();

  const stuck = await land([one, two, three], "task", green);
  expect(
    stuck.kind === "conflict" && stuck.conflicts.map(({ paths }) => paths),
  ).toEqual([["a.txt"]]);
  expect(await heads()).toEqual(before);

  // The resolving step edits the files; the turn's commit ends the merge.
  writeFileSync(
    path.join(two.worktree, "a.txt"),
    LINES.join("\n").replace("line 1\n", "both\n"),
  );
  await commit(two.worktree, "resolved");
  let moved = false;
  const landing = await land([one, two, three], "task", async () => {
    // The last repo moves while the gates run: the first one is rolled back and all are tried again.
    if (!moved) await onGoal(two, (cwd) => edit(cwd, "c.txt", 5, "late"));
    moved = true;
    return true;
  });
  expect(landing.kind === "landed" && landing.commits.length).toBe(2);
  expect((await heads())[2]).toBe(before[2]!);
  expect(await out(one.root, "log", "--format=%s", "goal")).toBe("task\nbase");
  expect(await out(two.root, "show", "goal:c.txt")).toContain("late");
});

test("red gates leave the goal branch alone", async () => {
  const repo = await newRepo();
  edit(repo.worktree, "a.txt", 1, "task");
  await commit(repo.worktree, "task");
  const head = await out(repo.root, "rev-parse", "goal");
  expect((await land([repo], "task", async () => false)).kind).toBe("red");
  expect(await out(repo.root, "rev-parse", "goal")).toBe(head);
});
