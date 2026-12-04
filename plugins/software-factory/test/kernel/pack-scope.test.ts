import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { git } from "../../src/core/git/exec.js";
import {
  codeMapRoots,
  PACK_SECTIONS,
  renderContextPack,
  type ContextPackInput,
} from "../../src/kernel/context-pack.js";
import { derive } from "../../src/kernel/derive.js";
import { contextCodeMapFields } from "../../src/kernel/ingestion.js";
import { task } from "./helpers.js";
import { cancelTask, mergedTask, parkTask } from "./derive-builders.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";

function write(root: string, rel: string, lines: number): void {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "x\n".repeat(lines), "utf8");
}

describe("pack scope line", () => {
  it("counts source and test files and lines under the code map's roots, with open and total tasks", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const root = runtime.paths.goalCheckout;
      const before = (await contextCodeMapFields(runtime)).scope;
      if (!before) throw new Error("no scope before fixture");
      write(root, "src/a.ts", 10);
      write(root, "src/deep/b.ts", 5);
      write(root, "test/a.test.ts", 7);
      write(root, "src/c.spec.ts", 3);
      write(root, "loose.ts", 100);
      await git(root, ["add", "."]);
      await git(root, ["commit", "-m", "fixture"]);

      const fields = await contextCodeMapFields(runtime);
      const scope = fields.scope;
      if (!scope) throw new Error("no scope after fixture");
      expect(scope.sourceFiles - before.sourceFiles).toBe(2);
      expect(scope.sourceLines - before.sourceLines).toBe(15);
      expect(scope.testFiles - before.testFiles).toBe(2);
      expect(scope.testLines - before.testLines).toBe(10);
      expect(scope.roots).toEqual(codeMapRoots(fields.codeMap));
      expect(scope.roots).toContain("src");

      const tasks = [task("a"), task("b"), task("c"), task("d")];
      const state = derive(tasks, [
        ...mergedTask("b", 1),
        cancelTask("c", 5),
        parkTask("d", 6),
      ]);
      const pack = renderContextPack({
        goal: "demo",
        iteration: 1,
        intentPath: "/goal/intent.md",
        planPath: "/goal/plan.md",
        checkout: root,
        integrationBranch: "factory/demo",
        headHash: "abcdef1234567890",
        tasksDir: "/goal/tasks",
        ...fields,
        fullSections: PACK_SECTIONS,
        tasks,
        state,
        steers: [],
        setup: [],
        gates: [],
        forwarded: [],
        debts: [],
      });
      expect(pack).toContain(
        `Scope: ${scope.sourceFiles} source files (${scope.sourceLines} lines), ${scope.testFiles} test files (${scope.testLines} lines) under ${scope.roots.map((r) => `${r}/`).join(", ")}; 1 open of 4 plan tasks`,
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("shows the scope line when the code map is collapsed and when it is full", () => {
    const tasks = [task("a"), task("b")];
    const input: ContextPackInput = {
      goal: "demo",
      iteration: 1,
      intentPath: "/goal/intent.md",
      planPath: "/goal/plan.md",
      checkout: "/wt/demo",
      integrationBranch: "factory/demo",
      headHash: "abcdef1234567890",
      tasksDir: "/goal/tasks",
      dataPath: "/goal/iterations/1/context-data.json",
      codeMap: ["src/ (2 files)"],
      scope: {
        roots: ["src"],
        sourceFiles: 2,
        sourceLines: 15,
        testFiles: 1,
        testLines: 7,
      },
      tasks,
      state: derive(tasks, []),
      steers: [],
      setup: [],
      gates: [],
      forwarded: [],
      debts: [],
    };
    const scopeLine =
      "Scope: 2 source files (15 lines), 1 test file (7 lines) under src/; 2 open of 2 plan tasks";
    const full = renderContextPack({ ...input, fullSections: PACK_SECTIONS });
    expect(full).toContain(scopeLine);
    const collapsed = renderContextPack({ ...input, fullSections: [] });
    expect(collapsed).toContain("1 code-map entry");
    expect(collapsed).toContain(scopeLine);
    expect(collapsed).toContain(
      "- full: /goal/iterations/1/context-data.json (#codeMap)",
    );
  });
});
