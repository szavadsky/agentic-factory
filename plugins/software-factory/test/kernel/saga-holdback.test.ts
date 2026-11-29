import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import type { LiveAgents } from "../../src/harness/types.js";
import {
  cleanup,
  expectLaunch,
  makeGoal,
  outcome,
  pmScopeOf,
} from "./e2e-helpers.js";
import {
  ALPHA_PLAN,
  approver,
  BETA_PLAN,
  epicTask,
  GOAL_PLAN,
  implementer,
  iterationOf as recordOf,
  passOf,
  SAGA_PROCESS,
  steeredOutcome,
} from "./saga-helpers.js";

function setupHoldbackScenario(opts: {
  epicConsults?: string[];
  registerEpic?: string;
  onHost?: (
    req: Parameters<Parameters<FakeHarness["script"]>[0]>[0],
    setLive: () => void,
  ) => void;
}) {
  const goal = makeGoal({ processYaml: SAGA_PROCESS });
  const alphaPlan = path.join(goal.goalDir, "epics/alpha.md");
  const betaPlan = path.join(goal.goalDir, "epics/beta.md");
  const steers: string[] = [];
  let childLive = false;
  let childSteer: ((id: string, message: string) => void) | undefined;

  const agents: LiveAgents = {
    list: async () =>
      childLive
        ? (["alpha", "beta"] as const).map((epic) => ({
            id: `epic-${epic}`,
            agent: "subarchitect",
            status: "running",
            sessionFile: path.join(
              goal.goalDir,
              "sessions",
              `epic-${epic}.jsonl`,
            ),
          }))
        : [],
    steer: async (id, message) => {
      if (!childLive) throw new Error(`Subagent not running: ${id}`);
      steers.push(id);
      childSteer?.(id, message);
    },
  };

  childSteer = (id, message) => {
    const epic = id === "epic-alpha" ? "alpha" : "beta";
    const plan = epic === "alpha" ? alphaPlan : betaPlan;
    const base = epic === "alpha" ? ALPHA_PLAN : BETA_PLAN;
    const first = message.includes("- turn: `first`");
    if (first) {
      fs.mkdirSync(path.dirname(plan), { recursive: true });
      fs.writeFileSync(plan, base, "utf8");
    } else {
      fs.writeFileSync(
        plan,
        `${base.replace(
          `- \`${epic}.build\` — create ${epic}.txt.\n  - done: ${epic}.txt exists.\n`,
          `- \`${epic}.build\` — merged.\n`,
        )}\n## Milestone 2\n- child review.\n`,
        "utf8",
      );
    }
    const outcomePath = steeredOutcome(message);
    fs.mkdirSync(path.dirname(outcomePath), { recursive: true });
    fs.writeFileSync(
      outcomePath,
      JSON.stringify({
        status: "done",
        summary: `epic ${epic} ${first ? "planned" : "reviewed"} live`,
        concerns: [],
        forward: [],
        decision: "continue",
      }),
      "utf8",
    );
  };

  const harness = new FakeHarness({
    id: "fake",
    caps: { subagents: "steer" },
    live: () => agents,
  });

  harness.script(
    (req, ctx) => {
      fs.writeFileSync(goal.planPath, GOAL_PLAN, "utf8");
      ctx.writeOutcome(outcome({ summary: "two epics", decision: "continue" }));
      return fakeTurnResult(req);
    },
    { when: (req) => recordOf(req).includes("-i1-architect-") },
  );
  harness.script(
    (req, ctx) => {
      childLive = true;
      ctx.writeOutcome(outcome({ summary: "first consults hosted" }));
      return fakeTurnResult(req);
    },
    { when: (req) => recordOf(req).includes("-i1-subarchitecthost-") },
  );
  for (const [epic, slug, file] of [
    ["alpha", "alpha.build", "alpha.txt"],
    ["beta", "beta.build", "beta.txt"],
  ] as const) {
    harness.script(
      (req, ctx) => {
        fs.mkdirSync(goal.tasksDir, { recursive: true });
        fs.writeFileSync(
          path.join(goal.tasksDir, `${slug}.md`),
          epicTask(slug, epic, file),
          "utf8",
        );
        ctx.writeOutcome(outcome({ summary: `filed ${slug}` }));
        return fakeTurnResult(req);
      },
      {
        when: (req) =>
          pmScopeOf(req) === epic && recordOf(req).includes("-i1-"),
      },
    );
    harness.script(implementer(file), {
      when: (req) =>
        fakeTurnIdentity(req).slug === slug &&
        fakeTurnIdentity(req).step === "implement",
    });
    harness.script(approver(`${slug} ok`), {
      when: (req) =>
        fakeTurnIdentity(req).slug === slug &&
        fakeTurnIdentity(req).step === "review",
    });
    harness.script(
      (req, ctx) => {
        ctx.writeOutcome(
          outcome({ summary: `${epic} report`, decision: "continue" }),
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
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "goal pm" }));
      return fakeTurnResult(req);
    },
    {
      when: (req) =>
        pmScopeOf(req) === "goal" && recordOf(req).includes("-i1-"),
    },
  );
  harness.script(
    (req, ctx) => {
      expect(req.onLive).toBeUndefined();
      expect(req.prompt).not.toContain("## Subarchitects in this session");
      steers.length = 0;
      if (opts.registerEpic !== undefined) {
        fs.appendFileSync(
          goal.planPath,
          `- epic \`${opts.registerEpic}\` | architect \`subarchitect\` | plan \`epics/${opts.registerEpic}.md\` | scope \`${opts.registerEpic}.txt\` | opened i2 | active\n`,
          "utf8",
        );
      }
      fs.appendFileSync(goal.planPath, "\n## Milestone 2\n- hold.\n", "utf8");
      ctx.writeOutcome(
        outcome({
          summary: "direction choice",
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
  harness.script(
    (req, ctx) => {
      opts.onHost?.(req, () => {
        childLive = true;
      });
      ctx.writeOutcome(outcome({ summary: "hosted" }));
      return fakeTurnResult(req);
    },
    { when: (req) => recordOf(req).includes("-i2-subarchitecthost-") },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "no new tasks" }));
      return fakeTurnResult(req);
    },
    {
      fallback: true,
      when: (req) =>
        pmScopeOf(req) !== undefined && recordOf(req).includes("-i2-"),
    },
  );
  return { goal, alphaPlan, betaPlan, harness, steers };
}

describe("saga holdback on a steer-capable harness", () => {
  it("launches no host turn or child when the top outcome names epicConsults: []", async () => {
    const ctx = setupHoldbackScenario({ epicConsults: [] });
    try {
      await expectLaunch(3, ctx.goal.repo, ctx.harness, 2);
      expect(ctx.steers).toEqual([]);
      expect(
        ctx.harness.calls.some((call) =>
          recordOf(call).includes("-i2-subarchitecthost-"),
        ),
      ).toBe(false);
      const i2Subs = ctx.harness.calls.filter((call) =>
        recordOf(call).includes("-i2-subarchitect-"),
      );
      expect(i2Subs.map((call) => passOf(call))).toEqual(["report", "report"]);
      expect(fs.readFileSync(ctx.alphaPlan, "utf8")).not.toContain(
        "child review",
      );
      expect(fs.readFileSync(ctx.betaPlan, "utf8")).not.toContain(
        "child review",
      );
    } finally {
      cleanup(ctx.goal);
    }
  }, 30_000);

  it("hosts every active epic after the top outcome omits epicConsults", async () => {
    const ctx = setupHoldbackScenario({
      onHost: (req, setLive) => {
        expect(req.prompt).toContain("- epic `alpha`");
        expect(req.prompt).toContain("- epic `beta`");
        setLive();
      },
    });
    try {
      await expectLaunch(3, ctx.goal.repo, ctx.harness, 2);
      expect(ctx.steers).toEqual(["epic-alpha", "epic-beta"]);
      expect(fs.readFileSync(ctx.alphaPlan, "utf8")).toContain("child review");
      expect(fs.readFileSync(ctx.betaPlan, "utf8")).toContain("child review");
    } finally {
      cleanup(ctx.goal);
    }
  }, 30_000);

  it("holds back an epic registered during the top turn when the outcome omits it", async () => {
    const ctx = setupHoldbackScenario({
      epicConsults: ["beta"],
      registerEpic: "gamma",
      onHost: (req, setLive) => {
        expect(req.prompt).toContain("- epic `beta`");
        expect(req.prompt).not.toContain("- epic `gamma`");
        setLive();
      },
    });
    try {
      await expectLaunch(3, ctx.goal.repo, ctx.harness, 2);
      expect(ctx.steers).toEqual(["epic-beta"]);
      const gammaTurns = ctx.harness.calls.filter((call) => {
        const { step } = fakeTurnIdentity(call);
        const consult = step === "subarchitect" || step === "subarchitecthost";
        return consult && call.prompt.includes("gamma");
      });
      expect(gammaTurns).toEqual([]);
      expect(fs.existsSync(path.join(ctx.goal.goalDir, "epics/gamma.md"))).toBe(
        false,
      );
      expect(fs.readFileSync(ctx.betaPlan, "utf8")).toContain("child review");
      expect(fs.readFileSync(ctx.alphaPlan, "utf8")).not.toContain(
        "child review",
      );
    } finally {
      cleanup(ctx.goal);
    }
  }, 30_000);
});
