import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
  visibleAskText,
} from "../../src/harness/fake/index.js";
import type { Caps } from "../../src/harness/types.js";
import { subarchitectDelivery } from "../../src/kernel/hierarchy.js";
import { cleanup, expectLaunch, makeGoal } from "./e2e-helpers.js";
import {
  ALPHA_PLAN,
  approver,
  BETA_PLAN,
  epicTask,
  GOAL_PLAN,
  implementer,
  SAGA_PROCESS,
} from "./saga-helpers.js";
import { ircLiveAgents, writeBetaTranscripts } from "./saga-irc.js";
import {
  iterationOf as recordOf,
  packOf,
  pmScope,
  readPack,
  steeredOutcome,
  turnRecord,
  writeEpicSteer,
} from "./saga-turns.js";
import {
  expectFirstSteered,
  expectHeldBack,
  expectIrcConsultAndState,
  expectIrcSteered,
  expectSteeredHosts,
  STEER,
  STEER_TEXT,
  type SteeredCtx,
  scriptSteeredI3Reports,
} from "./saga-steered-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

describe("subarchitect delivery strategy", () => {
  registerSubarchitectDeliveryStrategyPart1();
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

describe("saga steered consults", () => {
  it.skipIf(process.platform === "win32")(
    "hosts first consults, steers the chosen subset, and holds back the rest",
    async () => {
      const goal = makeGoal({ processYaml: SAGA_PROCESS });
      try {
        const ctx: SteeredCtx = {
          goal,
          alphaPlan: path.join(goal.goalDir, "epics/alpha.md"),
          betaPlan: path.join(goal.goalDir, "epics/beta.md"),
          childFile: path.join(goal.goalDir, "sessions", "epic-beta.jsonl"),
          alphaChildFile: path.join(
            goal.goalDir,
            "sessions",
            "epic-alpha.jsonl",
          ),
          harness: new FakeHarness({
            id: "fake",
            caps: { subagents: "steer" },
            live: () => agents,
          }),
          live: {
            childLive: false,
            polls: 0,
            childSteer: undefined,
            steers: [],
          },
          steerSnaps: {},
          alphaPreI3: "",
          betaPreI3: "",
          alphaPreI4: "",
          betaPreI4: "",
          compactionsI2: [],
        };
        const agents = ircLiveAgents(ctx.live, {
          alpha: ctx.alphaChildFile,
          beta: ctx.childFile,
        });
        // The registry lists scout and task; the transcript directory also
        // holds a child it never listed and a grandchild it must not flatten.
        writeBetaTranscripts(ctx.childFile);
        // Alpha's transcript directory path is a regular file: unreadable, not absent.
        fs.writeFileSync(
          ctx.alphaChildFile.replace(/\.jsonl$/, ""),
          "",
          "utf8",
        );
        scriptSteered(ctx);
        await expectLaunch(3, goal.repo, ctx.harness, 4);
        expectSteeredHosts(ctx);
        expectFirstSteered(ctx);
        expectIrcSteered(ctx);
        await expectIrcConsultAndState(ctx);
        expectHeldBack(ctx);
      } finally {
        cleanup(goal);
      }
    },
    300_000,
  );
});

/** Every scripted turn of the four-iteration steered launch. */
function scriptSteered(ctx: SteeredCtx): void {
  const { harness, live } = ctx;
  live.childSteer = (id, message) => {
    const epic = id === "epic-alpha" ? "alpha" : "beta";
    const plan = epic === "alpha" ? ctx.alphaPlan : ctx.betaPlan;
    const text = epic === "alpha" ? ALPHA_PLAN : BETA_PLAN;
    const visible = visibleAskText(message);
    const outcomePath = steeredOutcome(visible);
    const first = path.basename(outcomePath).startsWith("i1-");
    if (first) {
      const packPath = packOf(visible);
      expect(fs.readFileSync(packPath, "utf8")).toContain("(#paths)");
      const dataPath = packPath.replace(
        /context-pack\.md$/,
        "context-data.json",
      );
      expect(fs.readFileSync(dataPath, "utf8")).toContain(`epics/${epic}.md`);
    } else {
      // Beta's pack carries the steer until its iteration-2 direction
      // answers it; every later pack leaves the answered steer out.
      const pack = fs.readFileSync(packOf(visible), "utf8");
      const preAnswer =
        epic === "beta" && path.basename(outcomePath).startsWith("i2-");
      if (preAnswer) expect(pack).toContain(STEER);
      else expect(pack).not.toContain(STEER);
    }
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
    // A later consult answers the steer the report pass only presented, so
    // later iterations never see it expire.
    const answers =
      !first && epic === "beta" && path.basename(outcomePath).startsWith("i2-")
        ? { steerAnswers: [{ steer: STEER, answer: "beta will hold" }] }
        : {};
    fs.writeFileSync(
      outcomePath,
      JSON.stringify({
        status: "done",
        summary: first ? `epic ${epic} planned` : `epic ${epic} reviewed live`,
        concerns: [],
        forward: [],
        decision: "continue",
        ...answers,
      }),
      "utf8",
    );
    if (path.basename(outcomePath).startsWith("i2-")) {
      // The turn is closing; the next registry read fails, so the record
      // must carry the reason its spawns lean on the transcripts.
      live.listFailure = "registry closed";
    }
  };
  // Iteration 1: the top registers both epics without live children.
  harness.script(
    (req, turnedCtx) => {
      expect(promptWithFolder(req)).toContain("## Architect register");
      expect(promptWithFolder(req)).not.toContain(
        "## Subarchitects in this session",
      );
      expect(req.onLive).toBeUndefined();
      expect(live.steers).toEqual([]);
      fs.writeFileSync(ctx.goal.planPath, GOAL_PLAN, "utf8");
      turnedCtx.writeOutcome(
        outcome({ summary: "split into two epics", decision: "continue" }),
      );
      return fakeTurnResult(req);
    },
    { when: (req) => recordOf(req).includes("-i1-architect-") },
  );
  // Iteration 1's host opens both epics as live children.
  harness.script(
    (req, turnedCtx) => {
      expect(req.session?.id).toBeDefined();
      expect(promptWithFolder(req)).toContain(
        "## Subarchitects in this session",
      );
      expect(promptWithFolder(req)).toContain("- epic `alpha`");
      expect(promptWithFolder(req)).toContain("- epic `beta`");
      expect(req.onLive).toBeDefined();
      const agents = (
        req.opaque as { agents?: Array<{ name: string }> } | undefined
      )?.agents;
      if (Array.isArray(agents)) {
        expect(agents[0]?.name).toBe("subarchitect");
      } else {
        throw new Error("host turn carried no agent definitions");
      }
      live.childLive = true;
      turnedCtx.writeOutcome(outcome({ summary: "opened both epics" }));
      return fakeTurnResult(req);
    },
    { when: (req) => recordOf(req).includes("-i1-subarchitecthost-") },
  );
  for (const [epic, slug, file] of [
    ["alpha", "alpha.build", "alpha.txt"],
    ["beta", "beta.build", "beta.txt"],
  ] as const) {
    harness.script(
      (req, turnedCtx) => {
        expect(pmScope(req)).toBe(epic);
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
          pmScope(req) === epic &&
          recordOf(req).includes("-i1-") &&
          !promptWithFolder(req).includes(STEER_TEXT),
      },
    );
    harness.script(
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
    harness.script(approver(`${slug} is correct`), {
      when: (req) =>
        fakeTurnIdentity(req).slug === slug &&
        fakeTurnIdentity(req).step === "review",
    });
  }
  harness.script(
    (req, turnedCtx) => {
      expect(pmScope(req)).toBe("goal");
      turnedCtx.writeOutcome(outcome({ summary: "no goal-level tasks" }));
      return fakeTurnResult(req);
    },
    {
      when: (req) => pmScope(req) === "goal" && recordOf(req).includes("-i1-"),
    },
  );
  // Only beta's PM sees and routes the beta steer.
  harness.script(
    (req, turnedCtx) => {
      expect(pmScope(req)).toBe("beta");
      expect(promptWithFolder(req)).not.toContain("- goal:");
      expect(promptWithFolder(req)).toContain(STEER_TEXT);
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
        pmScope(req) === "beta" && promptWithFolder(req).includes(STEER_TEXT),
    },
  );
  // Iteration 2's bottom-up reports: both open epics report before the top turn.
  for (const epic of ["alpha", "beta"] as const) {
    harness.script(
      (req, turnedCtx) => {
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
          turnRecord(req).architect === epic,
      },
    );
  }
  // Iteration 2's top turn runs without live children, registers gamma, and
  // chooses only beta.
  harness.script(
    (req, turnedCtx) => {
      expect(promptWithFolder(req)).not.toContain(
        "## Subarchitects in this session",
      );
      expect(req.onLive).toBeUndefined();
      expect(
        (req.opaque as { agents?: unknown } | undefined)?.agents,
      ).toBeUndefined();
      ctx.steerSnaps[1] = live.steers.map((steer) => steer.id);
      live.steers.length = 0;
      harness.compactions.length = 0;
      expect(readPack(req)).not.toContain(STEER);
      fs.appendFileSync(
        ctx.goal.planPath,
        "- epic `gamma` | architect `subarchitect` | plan `epics/gamma.md` | scope `gamma.txt` | opened i2 | active\n",
        "utf8",
      );
      fs.appendFileSync(ctx.alphaPlan, "\nforeign main write\n", "utf8");
      fs.appendFileSync(
        ctx.goal.planPath,
        "\n## Milestone 2\n- hold.\n",
        "utf8",
      );
      turnedCtx.writeOutcome(
        outcome({
          summary: "direction holds",
          decision: "continue",
          epicConsults: ["beta"],
        }),
      );
      return fakeTurnResult(req);
    },
    { when: (req) => recordOf(req).includes("-i2-architect-") },
  );
  // Iteration 2's host resumes beta only: never the omitted alpha or gamma.
  harness.script(
    (req, turnedCtx) => {
      expect(req.session?.id).toBeDefined();
      expect(promptWithFolder(req)).toContain(
        "## Subarchitects in this session",
      );
      expect(promptWithFolder(req)).toContain("- epic `beta`");
      expect(promptWithFolder(req)).not.toContain("alpha");
      expect(promptWithFolder(req)).not.toContain("gamma");
      expect(req.onLive).toBeDefined();
      const agents = (
        req.opaque as { agents?: Array<{ name: string }> } | undefined
      )?.agents;
      if (Array.isArray(agents)) {
        expect(agents[0]?.name).toBe("subarchitect");
      } else {
        throw new Error("host turn carried no agent definitions");
      }
      live.childLive = true;
      turnedCtx.writeOutcome(outcome({ summary: "hosted beta" }));
      return fakeTurnResult(req);
    },
    { when: (req) => recordOf(req).includes("-i2-subarchitecthost-") },
  );
  scriptSteeredI3Reports(ctx);
  // Iteration 3 names epicConsults: []: no host turn, no child writes.
  harness.script(
    (req, turnedCtx) => {
      ctx.steerSnaps[2] = live.steers.map((steer) => steer.id);
      live.steers.length = 0;
      ctx.alphaPreI3 = fs.readFileSync(ctx.alphaPlan, "utf8");
      ctx.betaPreI3 = fs.readFileSync(ctx.betaPlan, "utf8");
      live.listFailure = undefined;
      fs.appendFileSync(
        ctx.goal.planPath,
        "\n## Milestone 3\n- hold.\n",
        "utf8",
      );
      turnedCtx.writeOutcome(
        outcome({
          summary: "direction holds",
          decision: "continue",
          epicConsults: [],
        }),
      );
      return fakeTurnResult(req);
    },
    { when: (req) => recordOf(req).includes("-i3-architect-") },
  );
  // Iteration 4 reports the two open epics; gamma stays done and skipped.
  for (const epic of ["alpha", "beta"] as const) {
    harness.script(
      (req, turnedCtx) => {
        turnedCtx.writeOutcome(
          outcome({ summary: `${epic} report`, decision: "continue" }),
        );
        return fakeTurnResult(req);
      },
      {
        when: (req) =>
          recordOf(req).includes("-i4-subarchitect-") &&
          turnRecord(req).architect === epic,
      },
    );
  }
  // Iteration 4 omits epicConsults: the host takes every open active epic; done gamma stays skipped.
  harness.script(
    (req, turnedCtx) => {
      ctx.steerSnaps[3] = live.steers.map((steer) => steer.id);
      live.steers.length = 0;
      ctx.alphaPreI4 = fs.readFileSync(ctx.alphaPlan, "utf8");
      ctx.betaPreI4 = fs.readFileSync(ctx.betaPlan, "utf8");
      fs.appendFileSync(
        ctx.goal.planPath,
        "\n## Milestone 4\n- hold.\n",
        "utf8",
      );
      turnedCtx.writeOutcome(
        outcome({ summary: "direction holds", decision: "continue" }),
      );
      return fakeTurnResult(req);
    },
    { when: (req) => recordOf(req).includes("-i4-architect-") },
  );
  harness.script(
    (req, turnedCtx) => {
      expect(promptWithFolder(req)).toContain("- epic `alpha`");
      expect(promptWithFolder(req)).toContain("- epic `beta`");
      expect(promptWithFolder(req)).not.toContain("gamma");
      live.childLive = true;
      turnedCtx.writeOutcome(outcome({ summary: "hosted" }));
      return fakeTurnResult(req);
    },
    { when: (req) => recordOf(req).includes("-i4-subarchitecthost-") },
  );
  for (const iteration of [2, 3, 4] as const) {
    harness.script(
      (req, turnedCtx) => {
        turnedCtx.writeOutcome(outcome({ summary: "no new tasks" }));
        return fakeTurnResult(req);
      },
      {
        fallback: true,
        when: (req) =>
          pmScope(req) !== undefined &&
          recordOf(req).includes(`-i${iteration}-`),
      },
    );
  }
}
