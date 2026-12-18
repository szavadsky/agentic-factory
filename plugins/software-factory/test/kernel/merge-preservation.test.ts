import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { droppedImplementDiff } from "../../src/kernel/integrate/preservation.js";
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
  fs.rmSync(path.join(repo.dir, "gone.txt"));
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
  }, 300_000);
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
  }, 300_000);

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
  }, 300_000);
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
  }, 300_000);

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
  }, 300_000);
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
  }, 300_000);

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
  }, 300_000);
});

/** Base, a goal head, and an implement edit the goal edit fully contains. */
function subsumedHistory(): { head: string; branch: string } {
  repo = createTmpRepo();
  const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
  repo.writeFile("shared.txt", `${lines.join("\n")}\n`);
  const base = repo.commit("base");
  repo.git(["checkout", "-b", "goal"]);
  const goalLines = [...lines];
  goalLines[0] = "shared line 1";
  goalLines[11] = "goal line 12";
  repo.writeFile("shared.txt", `${goalLines.join("\n")}\n`);
  const head = repo.commit("goal");
  repo.git(["checkout", "-b", "implement", base]);
  const branchLines = [...lines];
  branchLines[0] = "shared line 1";
  repo.writeFile("shared.txt", `${branchLines.join("\n")}\n`);
  const branch = repo.commit("implement");
  return { head, branch };
}

describe("droppedImplementDiff on an implement edit the goal head subsumes", () => {
  it("flags nothing when the result is the goal tree, which already carries the edit", async () => {
    const { head, branch } = subsumedHistory();
    expect(await droppedImplementDiff(repo!.dir, head, branch, head)).toEqual(
      [],
    );
  }, 300_000);

  it("flags nothing in the clean merge", async () => {
    const { head, branch } = subsumedHistory();
    repo!.git(["checkout", "goal"]);
    const merged = repo!.git(["merge", "--no-edit", branch]);
    expect(merged.code).toBe(0);
    const result = repo!.git(["rev-parse", "HEAD"]).stdout.trim();
    expect(await droppedImplementDiff(repo!.dir, head, branch, result)).toEqual(
      [],
    );
    expect(repo!.readFile("shared.txt")).toContain("shared line 1");
    expect(repo!.readFile("shared.txt")).toContain("goal line 12");
  }, 300_000);
});

/** Base, a goal head, and an implement branch that only makes script.sh executable. */
function modeOnlyHistory(): { head: string; branch: string } {
  repo = createTmpRepo();
  repo.writeFile("script.sh", "echo base\n");
  const base = repo.commit("base");
  repo.git(["checkout", "-b", "goal"]);
  repo.writeFile("goal.txt", "goal\n");
  const head = repo.commit("goal");
  repo.git(["checkout", "-b", "implement", base]);
  repo.git(["update-index", "--chmod=+x", "script.sh"]);
  fs.chmodSync(path.join(repo.dir, "script.sh"), 0o755);
  repo.git(["commit", "-m", "implement"]);
  const branch = repo.git(["rev-parse", "HEAD"]).stdout.trim();
  return { head, branch };
}

describe("droppedImplementDiff on a mode-only implement change", () => {
  it("flags the path at the old mode and flags nothing in a clean merge", async () => {
    const { head, branch } = modeOnlyHistory();
    expect(await droppedImplementDiff(repo!.dir, head, branch, head)).toEqual([
      "script.sh",
    ]);
    repo!.git(["checkout", "goal"]);
    const merged = repo!.git(["merge", "--no-edit", branch]);
    expect(merged.code).toBe(0);
    const result = repo!.git(["rev-parse", "HEAD"]).stdout.trim();
    expect(await droppedImplementDiff(repo!.dir, head, branch, result)).toEqual(
      [],
    );
    expect(repo!.git(["ls-tree", "HEAD", "script.sh"]).stdout).toContain(
      "100755",
    );
  }, 300_000);
});

/** Base, a goal head and an implement branch; sameLine conflicts on line 1. */
function thirdVersionHistory(sameLine: boolean): {
  head: string;
  branch: string;
} {
  repo = createTmpRepo();
  const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
  repo.writeFile("shared.txt", `${lines.join("\n")}\n`);
  const base = repo.commit("base");
  repo.git(["checkout", "-b", "goal"]);
  const goalLines = [...lines];
  goalLines[0] = "goal line 1";
  repo.writeFile("shared.txt", `${goalLines.join("\n")}\n`);
  const head = repo.commit("goal");
  repo.git(["checkout", "-b", "implement", base]);
  const branchLines = [...lines];
  branchLines[sameLine ? 0 : 11] = sameLine
    ? "implement line 1"
    : "implement line 12";
  repo.writeFile("shared.txt", `${branchLines.join("\n")}\n`);
  const branch = repo.commit("implement");
  return { head, branch };
}

describe("droppedImplementDiff on a third-version result", () => {
  it("flags a manual third version that drops the implement line instead of the clean blend", async () => {
    const { head, branch } = thirdVersionHistory(false);
    repo!.git(["checkout", "goal"]);
    const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
    lines[0] = "goal line 1";
    lines[5] = "resolved line 6";
    repo!.writeFile("shared.txt", `${lines.join("\n")}\n`);
    const result = repo!.commit("result");
    expect(await droppedImplementDiff(repo!.dir, head, branch, result)).toEqual(
      ["shared.txt"],
    );
  }, 300_000);

  it("flags a manual third-version resolution that drops the implement line", async () => {
    const { head, branch } = thirdVersionHistory(true);
    repo!.git(["checkout", "goal"]);
    const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
    lines[0] = "goal line 1";
    lines[1] = "resolved line 2";
    repo!.writeFile("shared.txt", `${lines.join("\n")}\n`);
    const result = repo!.commit("result");
    expect(await droppedImplementDiff(repo!.dir, head, branch, result)).toEqual(
      ["shared.txt"],
    );
  }, 300_000);
});

/**
 * Goal edits script.sh contents and conflict.txt; implement only makes
 * script.sh executable and edits conflict.txt the same line as the goal,
 * so git cannot merge the sides cleanly.
 */
function modeOnlyFallbackHistory(): { head: string; branch: string } {
  repo = createTmpRepo();
  const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
  repo.writeFile("script.sh", `${lines.join("\n")}\n`);
  repo.writeFile("conflict.txt", "base conflict\n");
  const base = repo.commit("base");
  repo.git(["checkout", "-b", "goal"]);
  const goalLines = [...lines];
  goalLines[0] = "goal line 1";
  repo.writeFile("script.sh", `${goalLines.join("\n")}\n`);
  repo.writeFile("conflict.txt", "goal conflict\n");
  const head = repo.commit("goal");
  repo.git(["checkout", "-b", "implement", base]);
  repo.writeFile("conflict.txt", "implement conflict\n");
  repo.git(["add", "-A"]);
  repo.git(["update-index", "--chmod=+x", "script.sh"]);
  fs.chmodSync(path.join(repo.dir, "script.sh"), 0o755);
  repo.git(["commit", "-m", "implement"]);
  const branch = repo.git(["rev-parse", "HEAD"]).stdout.trim();
  return { head, branch };
}

describe("droppedImplementDiff on a mode-only change in a third-version result", () => {
  it("flags the mode-only path a third-version result drops at the old mode", async () => {
    const { head, branch } = modeOnlyFallbackHistory();
    repo!.git(["checkout", "goal"]);
    const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
    lines[0] = "goal line 1";
    lines[1] = "resolved line 2";
    repo!.writeFile("script.sh", `${lines.join("\n")}\n`);
    repo!.writeFile("conflict.txt", "resolved conflict\n");
    const result = repo!.commit("result");
    expect(await droppedImplementDiff(repo!.dir, head, branch, result)).toEqual(
      ["conflict.txt", "script.sh"],
    );
  }, 300_000);
});

/**
 * Goal and implement each add added.txt with their own content and edit
 * conflict.txt on the same line, so git cannot merge the sides cleanly.
 */
function addedThirdVersionHistory(): { head: string; branch: string } {
  repo = createTmpRepo();
  repo.writeFile("conflict.txt", "base conflict\n");
  const base = repo.commit("base");
  repo.git(["checkout", "-b", "goal"]);
  repo.writeFile("conflict.txt", "goal conflict\n");
  repo.writeFile("added.txt", "goal added\n");
  const head = repo.commit("goal");
  repo.git(["checkout", "-b", "implement", base]);
  repo.writeFile("conflict.txt", "implement conflict\n");
  repo.writeFile("added.txt", "implement added\n");
  const branch = repo.commit("implement");
  return { head, branch };
}

describe("droppedImplementDiff on a third-version path the implement branch added", () => {
  it("flags the added path landed as a third version in the fallback", async () => {
    const { head, branch } = addedThirdVersionHistory();
    repo!.git(["checkout", "goal"]);
    repo!.writeFile("conflict.txt", "implement conflict\n");
    repo!.writeFile("added.txt", "resolved added\n");
    const result = repo!.commit("result");
    expect(await droppedImplementDiff(repo!.dir, head, branch, result)).toEqual(
      ["added.txt"],
    );
  }, 300_000);
});
