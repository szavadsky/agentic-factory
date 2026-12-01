import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import type { Caps } from "../../src/harness/types.js";
import { subarchitectDelivery } from "../../src/kernel/hierarchy.js";
import {
  cleanup,
  expectLaunch,
  makeGoal,
  outcome,
  pmScopeOf,
  stateOf,
  storeOf,
} from "./e2e-helpers.js";
import {
  ALPHA_PLAN,
  approver,
  BETA_PLAN,
  epicTask,
  GOAL_PLAN,
  implementer,
  ircLiveAgents,
  iterationOf as recordOf,
  packOf,
  passOf,
  readPack,
  SAGA_PROCESS as PROCESS,
  type SagaIrcCtx,
  type SagaIrcState,
  steeredOutcome,
  writeBetaTranscripts,
  writeEpicSteer,
} from "./saga-helpers.js";

const STEER = "steer-beta";
const STEER_TEXT = "hold beta's interface steady";

describe("subarchitect delivery strategy", () => {
  registerSubarchitectDeliveryStrategyPart1();
  registerSubarchitectDeliveryStrategyPart2();
});

function registerSubarchitectDeliveryStrategyPart1(): void {
  it("selects steer only where the harness advertises it", async () => {
    const model = { id: "fake-model" };
    const steer = new FakeHarness({ caps: { subagents: "steer" } });
    const spawn = new FakeHarness({ caps: { subagents: "spawn" } });
    const none = new FakeHarness({ caps: { subagents: "none" } });
    expect(await subarchitectDelivery({ harness: steer, model })).toBe("steer");
    expect(await subarchitectDelivery({ harness: spawn, model })).toBe(
      "report",
    );
    expect(await subarchitectDelivery({ harness: none, model })).toBe("report");
  });

  it("keeps the written report when the capability probe fails", async () => {
    class BrokenCaps extends FakeHarness {
      override async caps(): Promise<Caps> {
        throw new Error("probe failed");
      }
    }
    expect(
      await subarchitectDelivery({
        harness: new BrokenCaps(),
        model: { id: "fake-model" },
      }),
    ).toBe("report");
  });
}

/** Iteration 1: the main architect registers two epics. */
function scriptIrcRegister(ctx: SagaIrcCtx): void {
  ctx.harness.script(
    (req, turnedCtx) => {
      expect(req.prompt).toContain("## Architect register");
      fs.writeFileSync(ctx.planPath, GOAL_PLAN, "utf8");
      turnedCtx.writeOutcome(
        outcome({ summary: "split into two epics", decision: "continue" }),
      );
      return fakeTurnResult(req);
    },
    { when: (req) => recordOf(req).includes("-i1-architect-") },
  );
}

/** Iteration 1's post-outcome host opens both epics as live children. */
function scriptIrcHostI1(ctx: SagaIrcCtx): void {
  ctx.harness.script(
    (req, turnedCtx) => {
      expect(req.session?.id).toBeDefined();
      expect(req.prompt).toContain("## Subarchitects in this session");
      expect(req.prompt).toContain("- epic `alpha`");
      expect(req.prompt).toContain("- epic `beta`");
      expect(req.prompt).toContain("write agent://");
      expect(req.onLive).toBeDefined();
      if (Array.isArray((req.opaque as any)?.agents)) {
        expect((req.opaque as any).agents[0].name).toBe("subarchitect");
      } else {
        throw new Error("host turn carried no agent definitions");
      }
      ctx.live.childLive = true;
      turnedCtx.writeOutcome(outcome({ summary: "opened both epics" }));
      return fakeTurnResult(req);
    },
    { when: (req) => recordOf(req).includes("-i1-subarchitecthost-") },
  );
}

/** The iteration-1 PM: each epic's own PM derives that epic's task. */
function scriptIrcPmI1(ctx: SagaIrcCtx): void {
  for (const [epic, slug, file] of [
    ["alpha", "alpha.build", "alpha.txt"],
    ["beta", "beta.build", "beta.txt"],
  ] as const) {
    ctx.harness.script(
      (req, turnedCtx) => {
        expect(pmScopeOf(req)).toBe(epic);
        fs.mkdirSync(ctx.goal.tasksDir, { recursive: true });
        fs.writeFileSync(
          path.join(ctx.goal.tasksDir, `${slug}.md`),
          epicTask(slug, epic, file),
          "utf8",
        );
        turnedCtx.writeOutcome(outcome({ summary: `filed ${slug}` }));
        return fakeTurnResult(req);
      },
      {
        when: (req) =>
          pmScopeOf(req) === epic &&
          recordOf(req).includes("-i1-") &&
          !req.prompt.includes(STEER_TEXT),
      },
    );
  }
  ctx.harness.script(
    (req, turnedCtx) => {
      expect(pmScopeOf(req)).toBe("goal");
      turnedCtx.writeOutcome(outcome({ summary: "no goal-level tasks" }));
      return fakeTurnResult(req);
    },
    {
      when: (req) =>
        pmScopeOf(req) === "goal" && recordOf(req).includes("-i1-"),
    },
  );
}

/** Iteration 1's steer turn: only beta's PM sees and routes the beta steer. */
function scriptIrcSteerPm(ctx: SagaIrcCtx): void {
  ctx.harness.script(
    (req, turnedCtx) => {
      expect(pmScopeOf(req)).toBe("beta");
      expect(req.prompt).not.toContain("- goal:");
      expect(req.prompt).toContain(STEER_TEXT);
      turnedCtx.writeOutcome(
        outcome({
          summary: "beta owns the steer",
          steerRoutes: [{ steer: STEER, route: "architect" }],
        }),
      );
      return fakeTurnResult(req);
    },
    {
      when: (req) =>
        pmScopeOf(req) === "beta" && req.prompt.includes(STEER_TEXT),
    },
  );
}

/** Both epics' task implement/approve turns. */
function scriptIrcTasks(ctx: SagaIrcCtx): void {
  for (const [slug, file] of [
    ["alpha.build", "alpha.txt"],
    ["beta.build", "beta.txt"],
  ] as const) {
    ctx.harness.script(
      implementer(
        file,
        slug === "beta.build"
          ? () => writeEpicSteer(ctx.goal.goalDir, STEER, "beta", STEER_TEXT)
          : undefined,
      ),
      {
        when: (req) =>
          fakeTurnIdentity(req).slug === slug &&
          fakeTurnIdentity(req).step === "implement",
      },
    );
    ctx.harness.script(approver(`${slug} is correct`), {
      when: (req) =>
        fakeTurnIdentity(req).slug === slug &&
        fakeTurnIdentity(req).step === "review",
    });
  }
}

/** Iteration 2's bottom-up reports: both open epics report before the top turn. */
function scriptIrcReportsI2(ctx: SagaIrcCtx): void {
  for (const epic of ["alpha", "beta"] as const) {
    ctx.harness.script(
      (req, turnedCtx) => {
        expect(passOf(req)).toBe("report");
        const pack = readPack(req);
        if (epic === "beta") expect(pack).toContain(STEER);
        else expect(pack).not.toContain(STEER);
        turnedCtx.writeOutcome(
          outcome({
            summary: `${epic} reports one open gap`,
            decision: "continue",
          }),
        );
        return fakeTurnResult(req);
      },
      {
        when: (req) =>
          recordOf(req).includes("-i2-subarchitect-") &&
          req.prompt.includes(`- epic: \`${epic}\``),
      },
    );
  }
}

/**
 * Iteration 2's top architect turn runs WITHOUT live children, then chooses
 * only beta in `epicConsults` (omitting alpha).
 */
function scriptIrcArchitectI2(
  ctx: SagaIrcCtx,
  opts: { epicConsults?: string[] } = { epicConsults: ["beta"] },
): void {
  ctx.harness.script(
    (req, turnedCtx) => {
      expect(req.prompt).not.toContain("## Subarchitects in this session");
      expect(req.onLive).toBeUndefined();
      expect((req.opaque as any)?.agents).toBeUndefined();
      ctx.live.steers.length = 0;
      ctx.harness.compactions.length = 0;
      expect(readPack(req)).not.toContain(STEER);
      fs.appendFileSync(ctx.planPath, "\n## Milestone 2\n- hold.\n", "utf8");
      fs.appendFileSync(ctx.alphaPlan, "\nforeign main write\n", "utf8");
      turnedCtx.writeOutcome(
        outcome({
          summary: "direction holds",
          decision: "continue",
          ...(opts.epicConsults !== undefined
            ? { epicConsults: opts.epicConsults }
            : {}),
        }),
      );
      return fakeTurnResult(req);
    },
    { when: (req) => recordOf(req).includes("-i2-architect-") },
  );
}

/**
 * Post-outcome host turn: resumes the architect's session and hosts ONLY
 * the epics named in `epicConsults` (never the omitted alpha).
 */
function scriptIrcHostI2(ctx: SagaIrcCtx): void {
  ctx.harness.script(
    (req, turnedCtx) => {
      expect(req.session?.id).toBeDefined();
      expect(req.prompt).toContain("## Subarchitects in this session");
      expect(req.prompt).toContain("- epic `beta`");
      expect(req.prompt).not.toContain("alpha");
      expect(req.prompt).toContain("write agent://");
      expect(req.onLive).toBeDefined();
      if (Array.isArray((req.opaque as any)?.agents)) {
        expect((req.opaque as any).agents[0].name).toBe("subarchitect");
      } else {
        throw new Error("host turn carried no agent definitions");
      }
      ctx.live.childLive = true;
      turnedCtx.writeOutcome(outcome({ summary: "hosted beta" }));
      return fakeTurnResult(req);
    },
    { when: (req) => recordOf(req).includes("-i2-subarchitecthost-") },
  );
}

/** The steer is the consult: each child edits its plan and writes its outcome. */
function scriptIrcChildSteer(ctx: SagaIrcCtx): void {
  ctx.live.childSteer = (id, message) => {
    const epic = id === "epic-alpha" ? "alpha" : "beta";
    const plan = epic === "alpha" ? ctx.alphaPlan : ctx.betaPlan;
    const text = epic === "alpha" ? ALPHA_PLAN : BETA_PLAN;
    const first = message.includes("- turn: `first`");
    if (!first) {
      const pack = fs.readFileSync(packOf(message), "utf8");
      if (epic === "beta") expect(pack).toContain(STEER);
      else expect(pack).not.toContain(STEER);
    }
    const outcomePath = steeredOutcome(message);
    fs.mkdirSync(path.dirname(plan), { recursive: true });
    fs.writeFileSync(
      plan,
      first
        ? text
        : `${text.replace(
            `- \`${epic}.build\` — create ${epic}.txt.\n  - done: ${epic}.txt exists.\n`,
            `- \`${epic}.build\` — merged.\n`,
          )}\n## Milestone 2\n- child review.\n`,
      "utf8",
    );
    fs.mkdirSync(path.dirname(outcomePath), { recursive: true });
    fs.writeFileSync(
      outcomePath,
      JSON.stringify({
        status: "done",
        summary: first ? `epic ${epic} planned` : `epic ${epic} reviewed live`,
        concerns: [],
        forward: [],
        decision: "continue",
      }),
      "utf8",
    );
    if (path.basename(outcomePath).startsWith("i2-")) {
      // The turn is closing; the next registry read fails, so the record
      // must carry the reason its spawns lean on the transcripts.
      ctx.live.listFailure = "registry closed";
    }
  };
}

/** The iteration-2 PM files no new tasks. */
function scriptIrcPmI2(ctx: SagaIrcCtx): void {
  ctx.harness.script(
    (req, turnedCtx) => {
      turnedCtx.writeOutcome(outcome({ summary: "no new tasks" }));
      return fakeTurnResult(req);
    },
    {
      fallback: true,
      when: (req) =>
        pmScopeOf(req) !== undefined && recordOf(req).includes("-i2-"),
    },
  );
}

/** Only beta ran as a steered child after the top outcome; alpha saw no direction turn. */
function expectIrcSteered(ctx: SagaIrcCtx): void {
  const hasReview = (epic: string) =>
    ctx.harness.calls.some(
      (call) =>
        recordOf(call).includes("-i2-planreview-") &&
        call.prompt.includes(`epics/${epic}.md`),
    );
  expect(ctx.live.steers.map((steer) => steer.id)).toEqual(["epic-beta"]);
  const i2Subarchitects = ctx.harness.calls.filter(
    (call) =>
      recordOf(call).includes("-i2-subarchitect-") &&
      (call.prompt.includes("- epic: `alpha`") ||
        call.prompt.includes("- epic: `beta`")),
  );
  expect(i2Subarchitects.map((call) => passOf(call))).toEqual([
    "report",
    "report",
  ]);
  expect(hasReview("beta")).toBe(true);
  expect(hasReview("alpha")).toBe(false);
  const compactions = ctx.harness.compactions.map((ref) => ref.id);
  expect(compactions).not.toContain(ctx.alphaChildFile);
  expect(compactions).toContain(ctx.childFile);
  const alphaText = fs.readFileSync(ctx.alphaPlan, "utf8");
  expect(alphaText).not.toContain("foreign main write");
  expect(alphaText).not.toContain("child review");
  expect(fs.readFileSync(ctx.betaPlan, "utf8")).toContain("child review");
}

/** Alpha keeps only its report; beta has the report plus the live child consult. */
async function expectIrcConsultAndState(ctx: SagaIrcCtx): Promise<void> {
  const store = storeOf(ctx.goal);
  const records = await store.listRecords();
  const consultsOf = (epic: string, iteration = 2) =>
    records.filter(
      (record) =>
        record.iteration === iteration &&
        record.step === "subarchitect" &&
        record.architect === epic,
    );
  const summaryOf = (epic: string) =>
    fs.readFileSync(
      path.join(ctx.goal.goalDir, `iterations/2/epics/${epic}/summary.md`),
      "utf8",
    );
  expect(consultsOf("alpha").map((r) => r.outcome?.summary)).toEqual([
    "alpha reports one open gap",
  ]);
  expect(summaryOf("alpha")).toContain("alpha reports one open gap");
  const betaConsults = consultsOf("beta");
  // One written report before the top turn, one steered child after its outcome.
  expect(betaConsults.map((r) => r.outcome?.summary)).toEqual([
    "beta reports one open gap",
    "epic beta reviewed live",
  ]);
  expect(betaConsults[1]?.session?.id).toBe(ctx.childFile);
  expect(betaConsults[1]?.session?.compacted).toBe(true);
  // Iteration 1 saw the live registry too; its rows dedupe against the transcripts.
  expect(
    consultsOf("beta", 1)
      .at(-1)
      ?.spawns?.map((spawn) => spawn.name),
  ).toEqual(["epic-beta.scout", "epic-beta.task", "epic-beta.extra"]);
  const betaDir = ctx.childFile.replace(/\.jsonl$/, "");
  // The registry listed none of beta's children; the transcripts supplied each.
  expect(betaConsults[1]?.spawns).toEqual([
    {
      name: "epic-beta.extra",
      kind: "scout",
      transcript: path.join(betaDir, "epic-beta.extra.jsonl"),
    },
    {
      name: "epic-beta.scout",
      kind: "scout",
      transcript: path.join(betaDir, "epic-beta.scout.jsonl"),
    },
    {
      name: "epic-beta.task",
      kind: "task",
      transcript: path.join(betaDir, "epic-beta.task.jsonl"),
    },
  ]);
  // The closing registry read failed; the record says so instead of swallowing it.
  expect(betaConsults[1]?.cause).toEqual({
    kind: "note",
    detail: "subagent registry read failed: registry closed",
  });
  expect(betaConsults[0]?.spawns).toBeUndefined();
  expect(betaConsults[0]?.cause).toBeUndefined();
  const alphaI1 = consultsOf("alpha", 1).at(-1); // unreadable dir: note, no spawns
  expect(alphaI1?.cause?.detail).toStartWith("transcript directory unreadable");
  expect(summaryOf("beta")).toContain("epic beta reviewed live");
  const state = await stateOf(ctx.goal.goalDir);
  expect(state.tasks["alpha.build"]?.status).toBe("merged");
  expect(state.tasks["beta.build"]?.status).toBe("merged");
}

function registerSubarchitectDeliveryStrategyPart2(): void {
  it("holds children until the top outcome names involved epics and skips omitted ones", async () => {
    const goal = makeGoal({ processYaml: PROCESS });
    try {
      const childFile = path.join(goal.goalDir, "sessions", "epic-beta.jsonl");
      const alphaChildFile = path.join(
        goal.goalDir,
        "sessions",
        "epic-alpha.jsonl",
      );
      const live: SagaIrcState = {
        childLive: false,
        polls: 0,
        childSteer: undefined,
        steers: [],
      };
      const agents = ircLiveAgents(live, {
        alpha: alphaChildFile,
        beta: childFile,
      });
      const ctx: SagaIrcCtx = {
        goal,
        planPath: goal.planPath,
        alphaPlan: path.join(goal.goalDir, "epics/alpha.md"),
        betaPlan: path.join(goal.goalDir, "epics/beta.md"),
        childFile,
        alphaChildFile,
        harness: new FakeHarness({
          id: "fake",
          caps: { subagents: "steer" },
          live: () => agents,
        }),
        live,
      };
      // The registry lists scout and task; the transcript directory also
      // holds a child it never listed and a grandchild it must not flatten.
      writeBetaTranscripts(childFile);
      // Alpha's transcript directory path is a regular file: unreadable, not absent.
      fs.writeFileSync(alphaChildFile.replace(/\.jsonl$/, ""), "", "utf8");
      scriptIrcRegister(ctx);
      scriptIrcHostI1(ctx);
      scriptIrcSteerPm(ctx);
      scriptIrcPmI1(ctx);
      scriptIrcTasks(ctx);
      scriptIrcReportsI2(ctx);
      scriptIrcArchitectI2(ctx, { epicConsults: ["beta"] });
      scriptIrcHostI2(ctx);
      scriptIrcChildSteer(ctx);
      scriptIrcPmI2(ctx);
      await expectLaunch(3, goal.repo, ctx.harness, 2);
      expectIrcSteered(ctx);
      await expectIrcConsultAndState(ctx);
    } finally {
      cleanup(goal);
    }
  }, 30_000);
}
