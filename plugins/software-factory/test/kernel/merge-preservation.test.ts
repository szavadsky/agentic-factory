import { afterEach, describe, expect, it } from "bun:test";
import path from "node:path";
import { removeFileSync } from "../../src/core/fs-retry.js";
import {
  droppedImplementDiff,
  failOnDroppedDiff,
} from "../../src/kernel/integrate/preservation.js";
import { createTmpRepo, type TmpRepo } from "../helpers/tmp-repo.js";

let repo: TmpRepo | undefined;

afterEach(() => {
  repo?.cleanup();
  repo = undefined;
});

/** Base, a goal head and an implement branch with one-sided and overlapping changes. */
function history(): { base: string; head: string; branch: string } {
  repo = createTmpRepo();
  repo.writeFile("ledger.test.ts", "base ledger\n");
  repo.writeFile("both.txt", "first\nmid\nbase tail\n");
  repo.writeFile("gone.txt", "base gone\n");
  const base = repo.commit("base");
  repo.git(["checkout", "-b", "goal"]);
  repo.writeFile("goal-only.txt", "goal\n");
  repo.writeFile("both.txt", "goal first\nmid\nbase tail\n");
  const head = repo.commit("goal");
  repo.git(["checkout", "-b", "implement", base]);
  repo.writeFile("ledger.test.ts", "implement ledger\n");
  repo.writeFile("both.txt", "first\nmid\nimplement tail\n");
  removeFileSync(path.join(repo.dir, "gone.txt"));
  const branch = repo.commit("implement");
  return { base, head, branch };
}

describe("droppedImplementDiff", () => {
  it("flags implement changes a base-side merge result discarded and flags nothing in a clean three-way merge result", async () => {
    const { head, branch } = history();
    // The 2a24b787 pattern: the merge result carries the goal head's tree, so
    // the implement rewrite of ledger.test.ts, its both.txt tail change and
    // its deletion of gone.txt never reach the result.
    expect(await droppedImplementDiff(repo!.dir, head, branch, head)).toEqual([
      "both.txt",
      "gone.txt",
      "ledger.test.ts",
    ]);
    repo!.git(["checkout", "goal"]);
    const merged = repo!.git(["merge", "--no-edit", branch]);
    expect(merged.code).toBe(0);
    const result = repo!.git(["rev-parse", "HEAD"]).stdout.trim();
    expect(await droppedImplementDiff(repo!.dir, head, branch, result)).toEqual(
      [],
    );
    expect(repo!.readFile("both.txt")).toBe(
      "goal first\nmid\nimplement tail\n",
    );
    expect(repo!.readFile("ledger.test.ts")).toBe("implement ledger\n");
  });
});

const KERNEL = "plugins/software-factory/test/kernel";
const SIBLINGS = `${KERNEL}/gate-identity-ledger-siblings.test.ts`;
const DIGEST = `${KERNEL}/digest.test.ts`;
const LEDGER = `${KERNEL}/gate-identity-ledger.test.ts`;
const DIGEST_FIXTURES = `${KERNEL}/digest-fixtures.ts`;
const LEDGER_TIMESTAMPS = `${KERNEL}/gate-identity-ledger-timestamps.test.ts`;

const PADDING = Array.from({ length: 8 }, (_, i) => `const pad${i} = ${i};`);

/**
 * The 2a24b787 vs 94010528 case: the goal head biome-formats the ledger
 * suites after the implement branch forked; the implement branch splits
 * digest.test.ts and gate-identity-ledger.test.ts and registers siblings
 * through registerSiblingsPart in gate-identity-ledger-siblings.test.ts.
 */
function namedHistory(): { base: string; head: string; branch: string } {
  repo = createTmpRepo();
  repo.writeFile(
    SIBLINGS,
    [
      'import { describe, expect, it } from "bun:test";',
      "",
      ...PADDING,
      "",
      'describe("siblings", () => {',
      '  it("registers the root part", () => {',
      "    expect(true).toBe(true);",
      "  });",
      "});",
      "",
    ].join("\n"),
  );
  repo.writeFile(
    DIGEST,
    [
      'import { describe, expect, it } from "bun:test";',
      "",
      'const fixtureRoot = "suite";',
      "",
      ...PADDING,
      "",
      'describe("digest", () => {',
      '  it("scopes by root", () => {',
      "    expect(fixtureRoot).toBe(fixtureRoot);",
      "  });",
      "});",
      "",
    ].join("\n"),
  );
  repo.writeFile(
    LEDGER,
    [
      'import { describe, expect, it } from "bun:test";',
      "",
      ...PADDING,
      "",
      'describe("ledger", () => {',
      '  it("stamps timestamps", () => {',
      "    expect(1).toBe(1);",
      "  });",
      "});",
      "",
    ].join("\n"),
  );
  const base = repo.commit("base");
  repo.git(["checkout", "-b", "goal"]);
  // Goal side: formatting passes over the tails of all three suites.
  repo.writeFile(
    SIBLINGS,
    repo
      .readFile(SIBLINGS)
      .replace("expect(true).toBe(true);", "expect(true).toBe(true); // fmt"),
  );
  repo.writeFile(
    DIGEST,
    repo
      .readFile(DIGEST)
      .replace(
        "expect(fixtureRoot).toBe(fixtureRoot);",
        "expect(fixtureRoot).toBe(fixtureRoot); // fmt",
      ),
  );
  repo.writeFile(
    LEDGER,
    repo
      .readFile(LEDGER)
      .replace("expect(1).toBe(1);", "expect(1).toBe(1); // fmt"),
  );
  const head = repo.commit("goal formatting");
  repo.git(["checkout", "-b", "implement", base]);
  // Implement side: registerSiblingsPart in siblings, fixture and timestamp
  // splits out of digest and ledger — the changes 94010528 landed.
  repo.writeFile(
    SIBLINGS,
    repo
      .readFile(SIBLINGS)
      .replace(
        'describe("siblings", () => {',
        [
          "function registerSiblingsPart(part: string) {",
          "  return part;",
          "}",
          "",
          'registerSiblingsPart("root");',
          "",
          'describe("siblings", () => {',
        ].join("\n"),
      ),
  );
  repo.writeFile(DIGEST_FIXTURES, 'export const fixtureRoot = "suite";\n');
  repo.writeFile(
    DIGEST,
    repo
      .readFile(DIGEST)
      .replace(
        'const fixtureRoot = "suite";',
        'import { fixtureRoot } from "./digest-fixtures.js";',
      ),
  );
  repo.writeFile(
    LEDGER_TIMESTAMPS,
    'import { describe, expect, it } from "bun:test";\n\ndescribe("timestamps", () => {\n  it("stamps", () => {\n    expect(1).toBe(1);\n  });\n});\n',
  );
  repo.writeFile(
    LEDGER,
    repo
      .readFile(LEDGER)
      .replace(
        'describe("ledger", () => {',
        'import "./gate-identity-ledger-timestamps.test.js";\n\ndescribe("ledger", () => {',
      ),
  );
  const branch = repo.commit("implement splits");
  return { base, head, branch };
}

describe("droppedImplementDiff on the named ledger suites", () => {
  it("flags every implement split a goal-tree result discarded, registerSiblingsPart included", async () => {
    const { head, branch } = namedHistory();
    expect(repo!.readFile(SIBLINGS)).toContain("registerSiblingsPart");
    expect(await droppedImplementDiff(repo!.dir, head, branch, head)).toEqual([
      DIGEST_FIXTURES,
      DIGEST,
      SIBLINGS,
      LEDGER_TIMESTAMPS,
      LEDGER,
    ]);
  });

  it("flags nothing when the goal and implement changes land in one clean merge", async () => {
    const { head, branch } = namedHistory();
    repo!.git(["checkout", "goal"]);
    const merged = repo!.git(["merge", "--no-edit", branch]);
    expect(merged.code).toBe(0);
    const result = repo!.git(["rev-parse", "HEAD"]).stdout.trim();
    expect(await droppedImplementDiff(repo!.dir, head, branch, result)).toEqual(
      [],
    );
    expect(repo!.readFile(SIBLINGS)).toContain("registerSiblingsPart");
    expect(repo!.readFile(SIBLINGS)).toContain("// fmt");
    expect(repo!.readFile(DIGEST)).toContain("digest-fixtures.js");
    expect(repo!.readFile(DIGEST)).toContain("// fmt");
    expect(repo!.readFile(DIGEST_FIXTURES)).toContain("fixtureRoot");
    expect(repo!.readFile(LEDGER)).toContain("gate-identity-ledger-timestamps");
    expect(repo!.readFile(LEDGER)).toContain("// fmt");
  });
});

/** Base, goal and implement histories over one renamable file. */
function renameHistory(args: {
  goalRenames: boolean;
  branchRenames: boolean;
}): { head: string; branch: string } {
  repo = createTmpRepo();
  const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
  repo.writeFile("old-name.txt", `${lines.join("\n")}\n`);
  const base = repo.commit("base");
  repo.git(["checkout", "-b", "goal"]);
  if (args.goalRenames) {
    repo.git(["mv", "old-name.txt", "goal-name.txt"]);
  } else {
    const goalLines = [...lines];
    goalLines[0] = "goal line 1";
    repo.writeFile("old-name.txt", `${goalLines.join("\n")}\n`);
  }
  const head = repo.commit("goal");
  repo.git(["checkout", "-b", "implement", base]);
  const branchLines = [...lines];
  branchLines[11] = "implement line 12";
  if (args.branchRenames) {
    repo.git(["mv", "old-name.txt", "branch-name.txt"]);
    repo.writeFile("branch-name.txt", `${branchLines.join("\n")}\n`);
  } else {
    repo.writeFile("old-name.txt", `${branchLines.join("\n")}\n`);
  }
  const branch = repo.commit("implement");
  return { head, branch };
}

describe("droppedImplementDiff across renames", () => {
  it("keeps an implement edit the goal head carried under a new name", async () => {
    const { head, branch } = renameHistory({
      goalRenames: true,
      branchRenames: false,
    });
    expect(await droppedImplementDiff(repo!.dir, head, branch, head)).toEqual([
      "old-name.txt",
    ]);
    repo!.git(["checkout", "goal"]);
    const merged = repo!.git(["merge", "--no-edit", branch]);
    expect(merged.code).toBe(0);
    const result = repo!.git(["rev-parse", "HEAD"]).stdout.trim();
    expect(await droppedImplementDiff(repo!.dir, head, branch, result)).toEqual(
      [],
    );
    expect(repo!.readFile("goal-name.txt")).toContain("implement line 12");
  });

  it("keeps an implement rename the goal head's edit blends into", async () => {
    const { head, branch } = renameHistory({
      goalRenames: false,
      branchRenames: true,
    });
    expect(await droppedImplementDiff(repo!.dir, head, branch, head)).toEqual([
      "branch-name.txt",
    ]);
    repo!.git(["checkout", "goal"]);
    const merged = repo!.git(["merge", "--no-edit", branch]);
    expect(merged.code).toBe(0);
    const result = repo!.git(["rev-parse", "HEAD"]).stdout.trim();
    expect(await droppedImplementDiff(repo!.dir, head, branch, result)).toEqual(
      [],
    );
    expect(repo!.readFile("branch-name.txt")).toContain("goal line 1");
    expect(repo!.readFile("branch-name.txt")).toContain("implement line 12");
  });
});

/** Base, a goal head that edits contents, and an implement branch that only renames. */
function pureRenameHistory(): { head: string; branch: string } {
  repo = createTmpRepo();
  const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
  repo.writeFile("old-name.txt", `${lines.join("\n")}\n`);
  const base = repo.commit("base");
  repo.git(["checkout", "-b", "goal"]);
  const goalLines = [...lines];
  goalLines[0] = "goal line 1";
  repo.writeFile("old-name.txt", `${goalLines.join("\n")}\n`);
  const head = repo.commit("goal");
  repo.git(["checkout", "-b", "implement", base]);
  repo.git(["mv", "old-name.txt", "branch-name.txt"]);
  const branch = repo.commit("implement");
  return { head, branch };
}

describe("droppedImplementDiff on a pure implement rename", () => {
  it("flags the new path when the result is the goal tree wholesale", async () => {
    const { head, branch } = pureRenameHistory();
    expect(await droppedImplementDiff(repo!.dir, head, branch, head)).toEqual([
      "branch-name.txt",
    ]);
  });

  it("flags nothing when the clean merge carries the goal edit at the new name", async () => {
    const { head, branch } = pureRenameHistory();
    repo!.git(["checkout", "goal"]);
    const merged = repo!.git(["merge", "--no-edit", branch]);
    expect(merged.code).toBe(0);
    const result = repo!.git(["rev-parse", "HEAD"]).stdout.trim();
    expect(await droppedImplementDiff(repo!.dir, head, branch, result)).toEqual(
      [],
    );
    expect(repo!.readFile("branch-name.txt")).toContain("goal line 1");
    expect(repo!.readFile("branch-name.txt")).toContain("line 12");
  });
});

/**
 * A fake runtime whose store captures every merge record
 * `failOnDroppedDiff` appends, so tests can assert on the recorded cause
 * and dropped-diff paths.
 */
function failRuntime(
  recorded: Array<{
    cause: { kind: string; detail: string };
    droppedDiff?: string[];
  }>,
): Parameters<typeof failOnDroppedDiff>[0] {
  return {
    paths: {
      repoRoot: repo!.dir,
      integrationBranch: "main",
      goalDir: path.join(repo!.dir, "goal"),
      goalCheckout: path.join(repo!.dir, "goal", "checkout"),
    },
    repo: {
      identityEnv: () => ({}),
      writeLock: {
        runExclusive: async (fn: () => Promise<unknown>) => fn(),
      },
    },
    store: {
      appendRecord: async (...args: unknown[]) => {
        const end = args[args.length - 1] as {
          cause: { kind: string; detail: string };
          droppedDiff?: string[];
        };
        recorded.push(end);
      },
    },
  } as unknown as Parameters<typeof failOnDroppedDiff>[0];
}

function failPaths(): Parameters<typeof failOnDroppedDiff>[4] {
  return {
    repoRoot: repo!.dir,
    integrationBranch: "main",
    goalDir: path.join(repo!.dir, "goal"),
    goalCheckout: path.join(repo!.dir, "goal", "checkout"),
  } as unknown as Parameters<typeof failOnDroppedDiff>[4];
}

describe("failOnDroppedDiff on incomplete evidence and bounded display", () => {
  it("passes with a note and records no merge failure when preservation evidence is incomplete", async () => {
    const { head, branch } = history();
    const paths = failPaths();
    const task = {} as unknown as Parameters<typeof failOnDroppedDiff>[1];
    const recorded: Array<{
      cause: { kind: string; detail: string };
      droppedDiff?: string[];
    }> = [];
    const runtime = failRuntime(recorded);
    const notes: string[] = [];
    const failed = await failOnDroppedDiff(
      runtime,
      task,
      1,
      1,
      paths,
      "bogus-head-rev",
      branch,
      { commit: head },
      notes,
    );
    expect(failed).toBe(false);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("preservation evidence incomplete");
    expect(recorded).toHaveLength(0);
  });

  it("includes an earlier incomplete-evidence note in a later dropped-diff failure", async () => {
    const { head, branch } = history();
    const paths = failPaths();
    const task = {} as unknown as Parameters<typeof failOnDroppedDiff>[1];
    const recorded: Array<{
      cause: { kind: string; detail: string };
      droppedDiff?: string[];
    }> = [];
    const runtime = failRuntime(recorded);
    const notes: string[] = [];
    const passed = await failOnDroppedDiff(
      runtime,
      task,
      1,
      1,
      paths,
      "bogus-head-rev",
      branch,
      { commit: head },
      notes,
    );
    expect(passed).toBe(false);
    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("preservation evidence incomplete");
    const failed = await failOnDroppedDiff(
      runtime,
      task,
      1,
      1,
      paths,
      head,
      branch,
      { commit: head },
      notes,
    );
    expect(failed).toBe(true);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.cause.kind).toBe("merge-failed");
    expect(recorded[0]!.cause.detail).toMatch(
      /squash merge dropped implement changes.*preservation evidence incomplete/s,
    );
  });

  it("bounds the recorded detail display while the record keeps every dropped path", async () => {
    repo = createTmpRepo();
    repo.writeFile("seed.txt", "base\n");
    const base = repo.commit("base");
    repo.git(["checkout", "-b", "goal"]);
    repo.writeFile("seed.txt", "goal\n");
    const head = repo.commit("goal");
    repo.git(["checkout", "-b", "implement", base]);
    const expected = Array.from(
      { length: 25 },
      (_, i) => `f${String(i + 1).padStart(2, "0")}.txt`,
    );
    for (const file of expected) {
      repo.writeFile(file, `implement ${file}\n`);
    }
    const branch = repo.commit("implement");
    const paths = failPaths();
    const task = {} as unknown as Parameters<typeof failOnDroppedDiff>[1];
    const recorded: Array<{
      cause: { kind: string; detail: string };
      droppedDiff?: string[];
    }> = [];
    const runtime = failRuntime(recorded);
    const notes: string[] = [];
    // The result is the goal head, so every implement file is dropped.
    const result = head;
    const failed = await failOnDroppedDiff(
      runtime,
      task,
      1,
      1,
      paths,
      head,
      branch,
      { commit: result },
      notes,
    );
    expect(failed).toBe(true);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]!.cause.kind).toBe("merge-failed");
    expect(recorded[0]!.cause.detail).toContain("f20.txt");
    expect(recorded[0]!.cause.detail).toContain("+5 more");
    expect(recorded[0]!.cause.detail).not.toContain("f21.txt");
    expect(recorded[0]!.droppedDiff).toEqual(expected);
    expect(recorded[0]!.droppedDiff).toHaveLength(25);
  });
});
