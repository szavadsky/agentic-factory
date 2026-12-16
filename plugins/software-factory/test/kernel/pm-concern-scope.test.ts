/**
 * A concerns turn's prompt states the scope its validation enforces: it
 * derives no plan bullet and re-derives no brief, its created tasks are
 * listed concerns' follow-ups, and the brief names running slugs so a
 * fold-pending judgement is possible before the turn writes.
 */
import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { existingTasks } from "../../src/kernel/pm/prompts.js";
import { pmRulesPrompt } from "../../src/kernel/pm/rules.js";
import { runStallPm } from "../../src/kernel/pm.js";
import { renderTaskFile } from "../../src/kernel/tasks.js";
import type { State } from "../../src/kernel/types.js";
import { CONCERN_ID, pmRefusal, stallWithConcern } from "./concern-fixtures.js";
import { task } from "./helpers.js";
import { promptWithMap } from "./turn-map-helpers.js";
import { cleanupFlowRepo, whenTurn } from "./s2-helpers.js";
import { writeHold } from "./steer-holds-helpers.js";
import { outcome } from "./test-env.js";

describe("concern scope rule", () => {
  it("states the no-derive scope in concerns modes only", () => {
    for (const mode of ["concerns", "stall-concerns"] as const) {
      const prompt = pmRulesPrompt(mode);
      expect(prompt).toContain("[pm/concern-scope]");
      expect(prompt).toContain("derives no plan bullet");
      expect(prompt).toContain("derivation is the boundary derive turn's");
    }
    expect(pmRulesPrompt("derive")).not.toContain("[pm/concern-scope]");
    expect(pmRulesPrompt("stall")).not.toContain("[pm/concern-scope]");
  });

  it("marks running slugs in the existing-tasks brief", () => {
    const state = {
      tasks: { gamma: { status: "ready" }, alpha: { status: "ready" } },
    } as unknown as State;
    const brief = existingTasks(
      state,
      [task("alpha"), task("gamma")],
      new Set(["gamma"]),
    );
    expect(brief).toContain("gamma | ready (running) |");
    expect(brief).toContain("alpha | ready |");
    expect(brief).not.toContain("alpha | ready (running)");
  });
});

describe("concerns turn deriving plan tasks", () => {
  it("rejects with concerns provenance wording and rolls the new task back", async () => {
    const { repo, runtime, harness, state } = await stallWithConcern();
    try {
      let pmCalls = 0;
      let firstPrompt = "";
      let secondPrompt = "";
      harness.script(
        (req, ctx) => {
          pmCalls += 1;
          if (pmCalls === 1) {
            firstPrompt = promptWithMap(req);
            fs.writeFileSync(
              path.join(runtime.store.tasksDir, "beta.md"),
              renderTaskFile(task("beta", { source: "plan: milestone" })),
              "utf8",
            );
            const gammaPath = path.join(runtime.store.tasksDir, "gamma.md");
            fs.writeFileSync(
              gammaPath,
              fs
                .readFileSync(gammaPath, "utf8")
                .replace("Do gamma.", "Re-derived gamma."),
              "utf8",
            );
          } else {
            secondPrompt = promptWithMap(req);
            writeHold(runtime, CONCERN_ID, []);
          }
          ctx.writeOutcome(outcome({ summary: `pm rung ${pmCalls}` }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );
      await runStallPm(runtime, {
        iteration: 1,
        state,
        slugs: [],
        cwd: runtime.paths.goalCheckout,
        running: new Set(["gamma"]),
      });
      expect(pmCalls).toBe(2);
      expect(firstPrompt).toContain("[pm/concern-scope]");
      expect(firstPrompt).toContain("gamma | ready (running) |");
      expect(secondPrompt).toContain(
        'new task "beta" has no provenance concern: 1; a concerns turn creates tasks only as a listed concern\'s follow-up with source concern: 1',
      );
      expect(secondPrompt).not.toContain(
        "a stall turn creates tasks only with source stall: 1",
      );
      const detail = await pmRefusal(runtime, "concerns turn creates tasks");
      expect(detail).toContain('new task "beta"');
      expect(detail).toContain(
        "a concerns turn edits a task only to fold a listed concern into it",
      );
      expect(fs.existsSync(path.join(runtime.store.tasksDir, "beta.md"))).toBe(
        false,
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 180_000);
});
