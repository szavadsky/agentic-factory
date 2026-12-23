import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { type DispatchResult, runDispatch } from "../../src/kernel/dispatch.js";
import {
  holdsDir,
  postSteer,
  quarantineDir,
} from "../../src/kernel/mailbox.js";
import { noBound } from "../helpers/consult-bound.js";
import { task } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import {
  approver,
  editPlan,
  implementer,
  routesSteers,
  tasks,
  writeHold,
  writePlan,
} from "./steer-holds-helpers.js";
import { outcome } from "./test-env.js";

async function runGrowingSteerFirstPass(
  runtime: Awaited<ReturnType<typeof makeRuntime>>,
  harness: FakeHarness,
  inbox: string,
  file: string,
): Promise<string> {
  let writer: ReturnType<typeof setInterval> | undefined;
  let appends = 0;
  try {
    // The file must keep growing until the whole first dispatch resolves:
    // any pair of passes that sees the same content may claim the steer.
    writer = setInterval(() => {
      if (!fs.existsSync(file)) return;
      fs.appendFileSync(file, " unmerged until I answer.", "utf8");
      appends += 1;
    }, 5);

    harness.script(
      implementer("alpha.txt", () => {
        fs.mkdirSync(inbox, { recursive: true });
        fs.writeFileSync(file, "Keep alpha", "utf8");
      }),
    );
    harness.script(approver("alpha is correct"));

    let first: DispatchResult;
    try {
      first = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        seenSteers: [],
      });
    } finally {
      clearInterval(writer);
    }
    expect(first.reason).toBe("boundary");
    // The half-written steer is not claimed on that pass: no PM turn yet and
    // the drop stays in the inbox for a later reader.
    expect(
      (await runtime.store.listRecords()).filter(
        (record) => record.step === "pm",
      ),
    ).toHaveLength(0);
    expect(fs.existsSync(file)).toBe(true);
    expect(appends).toBeGreaterThan(0);

    const full = fs.readFileSync(file, "utf8").trim();
    expect(full).toContain("Keep alpha unmerged until I answer.");
    return full;
  } finally {
    if (writer) clearInterval(writer);
  }
}

async function runSettledSteerSecondPass(
  runtime: Awaited<ReturnType<typeof makeRuntime>>,
  harness: FakeHarness,
  full: string,
): Promise<void> {
  let keepAlphaCalls = 0;
  harness.script((req, ctx) => {
    expect(promptWithFolder(req)).toContain(full);
    if (promptWithFolder(req).includes("Keep alpha")) keepAlphaCalls += 1;
    ctx.writeOutcome(outcome({ summary: "structured the settled steer" }));
    return fakeTurnResult(req);
  });

  const second = await runDispatch(runtime, {
    ...noBound,
    iteration: 2,
    seenSteers: [],
  });
  expect(second.reason).toBe("boundary");
  expect(
    (await runtime.store.listRecords()).filter(
      (record) => record.step === "pm",
    ),
  ).toHaveLength(1);
  expect(keepAlphaCalls).toBe(1);
}

function registerMidRunSteerHoldsPart1(): void {
  it("does not claim a fresh steer that is still growing across the settle interval", async () => {
    const { repo, goal } = setupFlowRepo({
      // The settle window must outlast the writer's cadence.
      limits: { steerDebounceSeconds: 0.02 },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      writePlan(runtime);
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));

      const inbox = path.join(runtime.store.goalDir, "mailbox/inbox");
      const file = path.join(inbox, "s1.md");
      const full = await runGrowingSteerFirstPass(
        runtime,
        harness,
        inbox,
        file,
      );
      await runSettledSteerSecondPass(runtime, harness, full);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

function registerMidRunSteerHoldsPart2(): void {
  it("ignores a malformed hold left in the mailbox, leaves it for the launch sweep, and dispatches normally", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
      await writeTask(runtime, task("gamma", { scope: ["gamma.txt"] }));
      const dir = holdsDir(runtime.store);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(
        path.join(dir, "s1.yaml"),
        "slugs: alpha\ngoal: maybe\n",
        "utf8",
      );

      harness.script(implementer("alpha.txt"));
      harness.script(approver("alpha is correct"));
      harness.script(implementer("gamma.txt"));
      harness.script(approver("gamma is correct"));

      const dispatched = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        seenSteers: [],
      });
      expect(dispatched.reason).toBe("boundary");
      const state = await tasks(runtime);
      expect(state.tasks.alpha!.status).toBe("merged");
      expect(state.tasks.gamma!.status).toBe("merged");
      // Dispatch never sweeps: the file stays and no record is written.
      expect(fs.existsSync(path.join(dir, "s1.yaml"))).toBe(true);
      expect(fs.existsSync(quarantineDir(runtime.store))).toBe(false);
      expect(
        (await runtime.store.listRecords()).some(
          (r) => r.step === "hold-quarantine",
        ),
      ).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

async function leavesTaskAloneWhenSteerIdEqualsPart1(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
) {
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  writePlan(runtime);
  await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
  // The steer id collides with the task slug. Its hold blocks nothing, so
  // any effect on alpha comes from the steer records keyed by that slug.
  await postSteer(runtime.store, "alpha", "A steer sharing the task slug.");
  writeHold(runtime, "alpha", []);

  const ignoreSteer: FakeTurnHandler = (req, ctx) => {
    expect(promptWithFolder(req)).toContain(
      "- alpha (mailbox/inbox/alpha.md): A steer sharing the task slug.",
    );
    editPlan(runtime);
    ctx.writeOutcome(
      outcome({ summary: "ignored the steer", decision: "continue" }),
    );
    return fakeTurnResult(req);
  };
  const unchanged: FakeTurnHandler = (req, ctx) => {
    ctx.writeOutcome(outcome({ summary: "tasks unchanged" }));
    return fakeTurnResult(req);
  };

  harness.script(routesSteers([{ steer: "alpha", route: "architect" }]));
  harness.script(ignoreSteer);
  harness.script(unchanged);
  expect((await runBoundary(runtime, { relaunch: false })).decision).toBe(
    "continue",
  );
  harness.script(ignoreSteer);
  harness.script(unchanged);
  expect((await runBoundary(runtime, { relaunch: false })).decision).toBe(
    "continue",
  );

  const records = await runtime.store.listRecords();
  expect(
    records.filter((r) => r.step === "steer-presented" && r.slug === "alpha"),
  ).toHaveLength(1);
  expect(
    records.filter((r) => r.step === "steer-unanswered" && r.slug === "alpha"),
  ).toHaveLength(1);

  // The steer records share the task's slug but carry no task state.
  const state = await tasks(runtime);

  return { harness, runtime, state };
}

async function leavesTaskAloneWhenSteerIdEqualsPart2(
  scope: Awaited<ReturnType<typeof leavesTaskAloneWhenSteerIdEqualsPart1>>,
) {
  const { state, harness, runtime } = scope;
  const outbox = fs.readFileSync(
    path.join(runtime.store.goalDir, "mailbox/outbox/steer-alpha.md"),
    "utf8",
  );
  expect(outbox).toContain("# Steer alpha");
  expect(outbox).toContain(
    "steer alpha was left unanswered at two boundaries; its hold expired",
  );
  expect(outbox).toContain("Source: mailbox/inbox/alpha.md");
  expect(state.tasks.alpha!.status).toBe("ready");
  expect(state.tasks.alpha!.turns).toBe(0);
  expect(state.tasks.alpha!.round).toBe(1);
  expect(state.tasks.alpha!.phase).toBe("implement");
  expect(state.tasks.alpha!.park).toBeUndefined();
  expect(state.tasks.alpha!.cause).toBeUndefined();

  // The task still runs its flow to the end through the same records.
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "concerns passed on" }));
      return fakeTurnResult(req);
    },
    { when: (req) => fakeTurnIdentity(req).step === "pm", fallback: true },
  );
  harness.script(implementer("alpha.txt"), {
    when: (req) => fakeTurnIdentity(req).step === "implement",
  });
  harness.script(approver("alpha is correct"), {
    when: (req) => fakeTurnIdentity(req).step === "review",
  });
  const dispatched = await runDispatch(runtime, {
    ...noBound,
    iteration: 3,
    seenSteers: ["alpha"],
  });
  expect(dispatched.reason).toBe("boundary");
  expect((await tasks(runtime)).tasks.alpha!.status).toBe("merged");
}

function registerMidRunSteerHoldsPart5(): void {
  it("answers two different steers that carry identical text", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      writePlan(runtime);
      await postSteer(runtime.store, "s1", "Keep the API stable.");
      await postSteer(runtime.store, "s2", "Keep the API stable.");

      harness.script(
        routesSteers([
          { steer: "s1", route: "architect" },
          { steer: "s2", route: "architect" },
        ]),
      );
      harness.script((req, ctx) => {
        expect(promptWithFolder(req)).toContain(
          "- s1 (mailbox/inbox/s1.md): Keep the API stable.",
        );
        expect(promptWithFolder(req)).toContain(
          "- s2 (mailbox/inbox/s2.md): Keep the API stable.",
        );
        editPlan(runtime);
        ctx.writeOutcome(
          outcome({
            summary: "answered both steers",
            decision: "continue",
            forward: ["steer s1: names stay", "steer s2: internals only"],
          }),
        );
        return fakeTurnResult(req);
      });
      harness.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "tasks unchanged" }));
        return fakeTurnResult(req);
      });

      const boundary = await runBoundary(runtime, { relaunch: false });
      expect(boundary.decision).toBe("continue");
      for (const id of ["s1", "s2"]) {
        expect(
          fs.existsSync(
            path.join(runtime.store.goalDir, `mailbox/processed/${id}.md`),
          ),
        ).toBe(true);
        expect(
          fs.existsSync(
            path.join(runtime.store.goalDir, `mailbox/outbox/steer-${id}.md`),
          ),
        ).toBe(true);
      }
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

function registerMidRunSteerHoldsPart6(): void {
  it("leaves a task alone when a steer id equals its slug", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const scope1 = await leavesTaskAloneWhenSteerIdEqualsPart1(repo, goal);
      await leavesTaskAloneWhenSteerIdEqualsPart2(scope1);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

describe("mid-run steer holds", () => {
  registerMidRunSteerHoldsPart1();

  registerMidRunSteerHoldsPart2();

  registerMidRunSteerHoldsPart5();

  registerMidRunSteerHoldsPart6();
});
