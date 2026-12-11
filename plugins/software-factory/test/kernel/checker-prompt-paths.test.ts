import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { writeArtifactLsp } from "../../src/kernel/artifact-lsp.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { contextPackRelPath } from "../../src/kernel/context-pack.js";
import { derive } from "../../src/kernel/derive.js";
import { PLAN_CHECK_STEP, runPlanCheck } from "../../src/kernel/plan-check.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { scriptBoundaryFollowThrough } from "./boundary-helpers.js";
import { outcome } from "./test-env.js";

const ALIASES = {
  architect: { harness: "fake", model: "fake-architect" },
  pm: { harness: "fake", model: "fake-pm" },
  implementer: { harness: "fake", model: "fake-impl" },
  reviewer: { harness: "fake", model: "fake-review" },
  steward: { harness: "fake", model: "fake-steward" },
  "plan-checker": { harness: "fake", model: "fake-check" },
  intent: { harness: "fake", model: "fake-intent" },
  "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
  "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
};

/** Absolute-path tokens a prompt names, punctuation stripped. */
function absolutePaths(prompt: string): string[] {
  const found = new Set<string>();
  for (const token of prompt.split(/[\s`]+/)) {
    if (token.startsWith("/"))
      found.add(token.replace(/["')\]]+$/, "").replace(/[,.;:]+$/, ""));
  }
  return [...found];
}

interface Captured {
  prompt: string;
  /** Named paths (outcome path excepted) missing at the moment the checker ran. */
  missing: string[];
}

/** A checker turn that records its prompt and which named paths existed then. */
function checkerHandler(captured: Captured): FakeTurnHandler {
  return (req, ctx) => {
    captured.prompt = req.prompt ?? "";
    const outcomePath = req.outcomePath
      ? path.resolve(req.cwd ?? ".", req.outcomePath)
      : undefined;
    captured.missing = absolutePaths(captured.prompt).filter(
      (named) => named !== outcomePath && !fs.existsSync(named),
    );
    ctx.writeOutcome(
      outcome({
        summary: "checked",
        planCheck: {
          verdict: "architect",
          evidence: [],
          followUps: [],
          concerns: [],
        },
      }),
    );
    return fakeTurnResult(req);
  };
}

async function setup() {
  const { repo, goal } = setupFlowRepo({ aliases: ALIASES });
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  // A launch materializes the goal schemas before its first turn; mirror it
  // so every path the checker prompt names starts out existing.
  await writeArtifactLsp(runtime.store.goalDir, runtime.store.recordsDir);
  fs.writeFileSync(
    path.join(runtime.store.goalDir, "plan.md"),
    "# Plan\n\n- beta — Beta.\n",
    "utf8",
  );
  await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
  return { repo, harness, runtime };
}

function writePack(
  runtime: Awaited<ReturnType<typeof setup>>["runtime"],
  iteration: number,
): string {
  const file = path.join(runtime.store.goalDir, contextPackRelPath(iteration));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "# pack\n", "utf8");
  return file;
}

describe("checker prompt paths", () => {
  it("at a boundary names no pack path and only paths that exist when it runs", async () => {
    const { repo, harness, runtime } = await setup();
    try {
      const previousPack = writePack(runtime, 1);
      const captured: Captured = { prompt: "", missing: [] };
      harness.script(checkerHandler(captured), {
        when: whenTurn({ step: PLAN_CHECK_STEP }),
      });
      scriptBoundaryFollowThrough(harness, runtime);

      await runBoundary(runtime, { iteration: 2, relaunch: false });

      expect(captured.prompt).not.toBe("");
      // The boundary checker runs before writePack: no current pack path,
      // and no previous iteration's pack either.
      expect(captured.prompt).not.toContain("context-pack.md");
      expect(captured.prompt).not.toContain(previousPack);
      expect(absolutePaths(captured.prompt)).toContain(
        path.join(runtime.store.goalDir, "intent.md"),
      );
      expect(captured.missing).toEqual([]);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 90_000);

  it("mid-iteration names the current pack, which exists, not a previous one", async () => {
    const { repo, harness, runtime } = await setup();
    try {
      const previousPack = writePack(runtime, 1);
      const currentPack = writePack(runtime, 2);
      const captured: Captured = { prompt: "", missing: [] };
      harness.script(checkerHandler(captured), {
        when: whenTurn({ step: PLAN_CHECK_STEP }),
      });

      await runPlanCheck(runtime, {
        iteration: 2,
        round: 1,
        state: derive(
          await runtime.store.listTasks(),
          await runtime.store.listRecords(),
          runtime.configs.process.flows,
        ),
      });

      expect(captured.prompt).not.toBe("");
      expect(captured.prompt).toContain(currentPack);
      expect(captured.prompt).not.toContain(previousPack);
      expect(captured.missing).toEqual([]);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
