import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { retryFsSync } from "../../src/core/fs-retry.js";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import type { TurnRequest } from "../../src/harness/types.js";
import { writeArtifactLsp } from "../../src/kernel/artifact-lsp.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import {
  contextPackRelPath,
  epicContextPackRelPath,
} from "../../src/kernel/context-pack.js";
import { TECH_LEAD_STEP } from "../../src/kernel/plan-check.js";
import { parseTaskFile, renderTaskFile } from "../../src/kernel/tasks.js";
import type { PlanCheck } from "../../src/kernel/types.js";
import { scriptBoundaryFollowThrough } from "./boundary-helpers.js";
import { task } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { ALPHA_PLAN, BETA_PLAN, GOAL_PLAN } from "./saga-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";

const ALIASES = {
  architect: { harness: "fake", model: "fake-architect" },
  pm: { harness: "fake", model: "fake-pm" },
  implementer: { harness: "fake", model: "fake-impl" },
  reviewer: { harness: "fake", model: "fake-review" },
  steward: { harness: "fake", model: "fake-steward" },
  "tech-lead": { harness: "fake", model: "fake-check" },
  intent: { harness: "fake", model: "fake-intent" },
  "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
  "pack-preparer": { harness: "fake", model: "fake-pack-prep" },
};

/**
 * Absolute-path tokens a prompt names, punctuation stripped. Tokens holding
 * `<` are write-target templates (`<slug>.md`, `<id>.yaml`), not paths.
 */
function absolutePaths(prompt: string): string[] {
  const found = new Set<string>();
  for (const token of prompt.split(/[\s`]+/)) {
    if (token.includes("<")) continue;
    if (token.startsWith("/"))
      found.add(token.replace(/["')\]]+$/, "").replace(/[,.;:]+$/, ""));
  }
  return [...found];
}

interface Captured {
  req?: TurnRequest;
  prompt: string;
  /** Named paths (outcome path excepted) missing at the moment the turn ran. */
  missing: string[];
}

/** Records a turn's prompt and which named paths existed at that moment. */
function capturePrompt(req: TurnRequest, captured: Captured): void {
  captured.req = req;
  captured.prompt = promptWithFolder(req);
  const outcomePath = req.outcomePath
    ? path.resolve(req.cwd ?? ".", req.outcomePath)
    : undefined;
  const namedOutcome = captured.prompt.match(/- outcome: `([^`]+)`/)?.[1];
  captured.missing = absolutePaths(captured.prompt).filter(
    (named) =>
      named !== outcomePath && named !== namedOutcome && !fs.existsSync(named),
  );
}

/** A tech lead turn carrying `planCheck`, its prompt captured. */
function techLeadHandler(
  captured: Captured,
  planCheck: PlanCheck,
): FakeTurnHandler {
  return (req, ctx) => {
    capturePrompt(req, captured);
    ctx.writeOutcome(outcome({ summary: "checked", planCheck }));
    return fakeTurnResult(req);
  };
}

const ARCHITECT_CHECK: PlanCheck = {
  verdict: "architect",
  evidence: [],
  followUps: [],
  concerns: [],
};

const PROGRESS_CHECK: PlanCheck = {
  verdict: "progress",
  evidence: [],
  followUps: [],
  concerns: [],
};

/** The tech lead routes beta's vague brief back to the PM for an amend. */
const AMEND_CHECK: PlanCheck = {
  verdict: "progress",
  evidence: [
    {
      item: "beta",
      status: "below-standard",
      evidence: "beta's brief does not say what proves it",
    },
  ],
  followUps: [
    {
      kind: "amend",
      slug: "beta",
      reason: "the brief was too vague to retry",
    },
  ],
  concerns: [],
};

/** The tech lead routes beta's dead dependency back to the PM. */
const DEAD_DEP_CHECK: PlanCheck = {
  verdict: "progress",
  evidence: [
    {
      item: "beta",
      status: "missing",
      evidence: "beta depends on gone, which no task declares",
    },
  ],
  followUps: [
    {
      kind: "missing-dep",
      slug: "beta",
      dep: "gone",
      reason: "the dead dep is not derivable from the plan",
    },
  ],
  concerns: [],
};

/** The PM amends the parked brief and continues the tech lead's follow-up. */
function amendingPmHandler(
  captured: Captured,
  taskPath: string,
): FakeTurnHandler {
  return (req, ctx) => {
    capturePrompt(req, captured);
    const current = parseTaskFile(fs.readFileSync(taskPath, "utf8"), "beta");
    fs.writeFileSync(
      taskPath,
      renderTaskFile({
        ...current,
        revision: 1,
        body: "Amended brief.\nDone when: beta.txt holds beta and a test reads it.",
      }),
      "utf8",
    );
    ctx.writeOutcome(
      outcome({
        summary: "amended beta",
        planCheckRoutes: [
          {
            slug: "beta",
            action: "continue",
            reason: "the brief was too vague to retry",
          },
        ],
      }),
    );
    return fakeTurnResult(req);
  };
}

/** The PM leaves the tech lead's follow-up for the architect. */
function leavingPmHandler(captured: Captured): FakeTurnHandler {
  return (req, ctx) => {
    capturePrompt(req, captured);
    ctx.writeOutcome(
      outcome({
        summary: "left beta for the architect",
        planCheckRoutes: [
          {
            slug: "beta",
            action: "leave",
            reason: "the dead dep is not the plan's to derive",
          },
        ],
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
  // so every path the tech lead and PM prompts name starts out existing.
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

async function boundaryAmendCaptures(
  tamper?: (runtime: Awaited<ReturnType<typeof setup>>["runtime"]) => void,
) {
  const { repo, harness, runtime } = await setup();
  const stalePack = writePack(runtime, 2);
  tamper?.(runtime);
  const techLead: Captured = { prompt: "", missing: [] };
  const pm: Captured = { prompt: "", missing: [] };
  harness.script(techLeadHandler(techLead, AMEND_CHECK), {
    when: whenTurn({ step: TECH_LEAD_STEP }),
  });
  harness.script(
    amendingPmHandler(pm, path.join(runtime.store.tasksDir, "beta.md")),
    { when: whenTurn({ step: "pm" }) },
  );
  const boundary = await runBoundary(runtime, {
    iteration: 2,
    relaunch: false,
  });
  return { repo, runtime, techLead, pm, boundary, stalePack };
}

/** A depth-2 boundary goal with two epics; the per-epic drain option stays unset. */
async function boundaryEpicSetup() {
  const { repo, goal } = setupFlowRepo({
    aliases: ALIASES,
    process: { hierarchy: { depth: 2 } },
  });
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  await writeArtifactLsp(runtime.store.goalDir, runtime.store.recordsDir);
  const goalDir = runtime.store.goalDir;
  fs.mkdirSync(path.join(goalDir, "epics"), { recursive: true });
  fs.writeFileSync(path.join(goalDir, "plan.md"), GOAL_PLAN, "utf8");
  fs.writeFileSync(path.join(goalDir, "epics/alpha.md"), ALPHA_PLAN, "utf8");
  fs.writeFileSync(path.join(goalDir, "epics/beta.md"), BETA_PLAN, "utf8");
  await writeTask(runtime, task("alpha.build", { epic: "alpha" }));
  // The goal already ran its first architect turn: the boundary runs the epic pass.
  await runtime.store.appendRecord(
    { iteration: 1, step: "architect", round: 1, actor: "agent" },
    {
      stop: { kind: "done" },
      outcome: outcome({ summary: "registered alpha", decision: "continue" }),
    },
  );
  return { repo, harness, runtime };
}

/** Alpha's epic check: its prompt names alpha's plan alone. */
function alphaEpicCheck(req: TurnRequest): boolean {
  if (!whenTurn({ step: TECH_LEAD_STEP })(req)) return false;
  const prompt = promptWithFolder(req);
  return prompt.includes("epics/alpha.md") && !prompt.includes("epics/beta.md");
}

/** The other tech lead scopes pass without capturing. */
function cleanCheck(): FakeTurnHandler {
  return (req, ctx) => {
    ctx.writeOutcome(
      outcome({ summary: "checked", planCheck: PROGRESS_CHECK }),
    );
    return fakeTurnResult(req);
  };
}

function scriptAlphaCheck(harness: FakeHarness, captured: Captured): void {
  harness.script(techLeadHandler(captured, PROGRESS_CHECK), {
    when: alphaEpicCheck,
  });
  // Beta's epic check, then the goal check.
  harness.script(cleanCheck(), { when: whenTurn({ step: TECH_LEAD_STEP }) });
  harness.script(cleanCheck(), { when: whenTurn({ step: TECH_LEAD_STEP }) });
}

describe("plan-check prompt paths", () => {
  it.skipIf(process.platform === "win32")(
    "at a boundary names no pack path and only paths that exist when it runs",
    async () => {
      const { repo, harness, runtime } = await setup();
      try {
        const previousPack = writePack(runtime, 1);
        const captured: Captured = { prompt: "", missing: [] };
        harness.script(techLeadHandler(captured, ARCHITECT_CHECK), {
          when: whenTurn({ step: TECH_LEAD_STEP }),
        });
        scriptBoundaryFollowThrough(harness, runtime);

        await runBoundary(runtime, { iteration: 2, relaunch: false });

        expect(captured.prompt).not.toBe("");
        // The boundary tech lead runs before writePack: no current pack path,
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
    },
  );

  it.skipIf(process.platform === "win32")(
    "at a boundary its PM rung names no pack left at the iteration's path",
    async () => {
      const { repo, runtime, techLead, pm, boundary, stalePack } =
        await boundaryAmendCaptures();
      try {
        expect(boundary.decision).toBe("continue");
        expect(pm.prompt).toContain(
          path.join(runtime.store.goalDir, "schemas", "task.schema.json"),
        );
        expect(pm.prompt).toContain(runtime.configs.files!.run);
        for (const captured of [techLead, pm]) {
          expect(captured.prompt).not.toBe("");
          expect(captured.prompt).not.toContain("context-pack.md");
          expect(captured.prompt).not.toContain(stalePack);
          expect(captured.missing).toEqual([]);
        }
      } finally {
        cleanupFlowRepo(repo);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "path check catches a goal schema the PM prompt names when it is absent",
    async () => {
      let schemaPath = "";
      const { repo, pm } = await boundaryAmendCaptures((runtime) => {
        schemaPath = path.join(
          runtime.store.goalDir,
          "schemas",
          "task.schema.json",
        );
        retryFsSync(() => fs.unlinkSync(schemaPath));
      });
      try {
        expect(pm.prompt).toContain(schemaPath);
        expect(pm.missing).toContain(schemaPath);
      } finally {
        cleanupFlowRepo(repo);
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "path check catches the run config the PM prompt names when it is absent",
    async () => {
      const { repo, runtime, pm } = await boundaryAmendCaptures();
      try {
        const runConfigPath = runtime.configs.files!.run;
        expect(pm.prompt).toContain(runConfigPath);
        expect(pm.missing).not.toContain(runConfigPath);
        // Deleting the run file before a fresh boundary trips config reload
        // (alias-less bundle) before any turn runs, so replaying capture on the
        // real PM request isolates existence at turn time for this path.
        retryFsSync(() => fs.unlinkSync(runConfigPath));
        const replay: Captured = { prompt: "", missing: [] };
        capturePrompt(pm.req!, replay);
        expect(replay.missing).toContain(runConfigPath);
      } finally {
        cleanupFlowRepo(repo);
      }
    },
  );

  it("mid-iteration names the current pack for the tech lead and its PM rung", async () => {
    const techLead: Captured = { prompt: "", missing: [] };
    const pm: Captured = { prompt: "", missing: [] };
    let currentPack = "";
    await runDispatchScenario({
      repo: { aliases: ALIASES, limits: { planCheckRounds: 1 } },
      tasks: [task("beta", { scope: ["beta.txt"], deps: ["gone"] })],
      prime: (runtime) => {
        fs.writeFileSync(
          path.join(runtime.store.goalDir, "plan.md"),
          "# Plan\n\n- beta — Beta.\n",
          "utf8",
        );
        currentPack = writePack(runtime, 1);
        // A pack at another iteration's path is not this round's pack.
        writePack(runtime, 2);
      },
      script: (harness) => {
        harness.script(techLeadHandler(techLead, DEAD_DEP_CHECK), {
          when: whenTurn({ step: TECH_LEAD_STEP }),
        });
        harness.script(leavingPmHandler(pm), {
          when: whenTurn({ step: "pm" }),
        });
      },
      assert: () => {
        for (const captured of [techLead, pm]) {
          expect(captured.prompt).toContain(currentPack);
          expect(captured.prompt).not.toContain(contextPackRelPath(2));
        }
      },
    });
  });

  it("mid-iteration with no pack written names no pack for the tech lead and its PM rung", async () => {
    const techLead: Captured = { prompt: "", missing: [] };
    const pm: Captured = { prompt: "", missing: [] };
    await runDispatchScenario({
      repo: { aliases: ALIASES, limits: { planCheckRounds: 1 } },
      tasks: [task("beta", { scope: ["beta.txt"], deps: ["gone"] })],
      prime: (runtime) => {
        fs.writeFileSync(
          path.join(runtime.store.goalDir, "plan.md"),
          "# Plan\n\n- beta — Beta.\n",
          "utf8",
        );
        // Only another iteration's pack exists; this round wrote none.
        writePack(runtime, 2);
      },
      script: (harness) => {
        harness.script(techLeadHandler(techLead, DEAD_DEP_CHECK), {
          when: whenTurn({ step: TECH_LEAD_STEP }),
        });
        harness.script(leavingPmHandler(pm), {
          when: whenTurn({ step: "pm" }),
        });
      },
      assert: () => {
        for (const captured of [techLead, pm]) {
          expect(captured.prompt).not.toBe("");
          expect(captured.prompt).not.toContain("context-pack.md");
        }
      },
    });
  });

  it.skipIf(process.platform === "win32")(
    "at a boundary the epic tech lead names its own plan and no pack left at the iteration's path",
    async () => {
      const { repo, harness, runtime } = await boundaryEpicSetup();
      try {
        const staleEpicPack = path.join(
          runtime.store.goalDir,
          epicContextPackRelPath(2, "alpha"),
        );
        fs.mkdirSync(path.dirname(staleEpicPack), { recursive: true });
        fs.writeFileSync(staleEpicPack, "# epic pack\n", "utf8");
        const captured: Captured = { prompt: "", missing: [] };
        scriptAlphaCheck(harness, captured);

        const boundary = await runBoundary(runtime, {
          iteration: 2,
          relaunch: false,
        });

        expect(boundary.decision).toBe("continue");
        expect(captured.prompt).not.toBe("");
        expect(captured.prompt).toContain("epics/alpha.md");
        expect(captured.prompt).not.toContain("epics/beta.md");
        expect(captured.prompt).not.toContain("context-pack.md");
        expect(captured.prompt).not.toContain(staleEpicPack);
        expect(captured.missing).toEqual([]);
      } finally {
        cleanupFlowRepo(repo);
      }
    },
  );
});
