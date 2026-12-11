import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { git } from "../../src/core/git/exec.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { openTaskWorktree } from "../../src/kernel/flow-worktree.js";
import { runFront } from "../../src/kernel/front.js";
import { infraPath } from "../../src/kernel/infra.js";
import { formatParkDefault } from "../../src/kernel/park-route.js";
import { appendPark } from "../../src/kernel/record.js";
import {
  causeKindSchema,
  storedCauseKindSchema,
} from "../../src/kernel/types/state.js";
import { noBound } from "../helpers/consult-bound.js";
import { makeTmp } from "../helpers/tmp.js";
import { task } from "./helpers.js";
import { fakeSession, scriptBiggerFront } from "./infra-turn-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  scriptDecider,
  scriptStallLeave,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const INFRA_PROCESS = {
  ingestion: [
    { id: "branch" },
    { id: "front" },
    { id: "infra", prompt: "infra", alias: "pm" },
  ],
};

interface InfraCapture {
  calls: number;
  prompt: string;
}

/** Scripts the infra turn: records the call, writes the incident verdict. */
function scriptInfraVerdict(
  harness: FakeHarness,
  goalDir: string,
  incident: Record<string, unknown>,
  capture: InfraCapture,
): void {
  harness.script(
    (req, ctx) => {
      capture.calls += 1;
      capture.prompt = req.prompt ?? "";
      fs.writeFileSync(
        infraPath(goalDir),
        yaml.stringify({ gates: [], incident }),
        "utf8",
      );
      ctx.writeOutcome(outcome({ summary: "kernel exception adjudicated" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "infra" }) },
  );
}

/** An implement turn that throws like a kernel exception in dispatch. */
function scriptThrowingImplement(
  harness: FakeHarness,
  capture: { calls: number },
  opts: { fallback?: boolean } = {},
): void {
  harness.script(
    () => {
      capture.calls += 1;
      throw new Error("simulated kernel throw");
    },
    {
      when: whenTurn({ slug: "alpha", step: "implement" }),
      fallback: opts.fallback ?? false,
    },
  );
}

describe("kernel exceptions reach the infra agent once", () => {
  it("a generic dispatch throw stops resumably on a stop verdict, with evidence and no park", async () => {
    const { repo, goalDir, goal } = setupFlowRepo({
      process: INFRA_PROCESS,
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const impl = { calls: 0 };
      scriptThrowingImplement(harness, impl);
      const infra = { calls: 0, prompt: "" };
      scriptInfraVerdict(
        harness,
        goalDir,
        { verdict: "infra", handling: "stop" },
        infra,
      );
      scriptDecider(harness, { summary: "leave it", verdict: "reject" });
      scriptStallLeave(harness, ["alpha"]);
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("alpha"));

      const result = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
      });

      expect(result.reason).toBe("infra");
      expect(infra.calls).toBe(1);
      expect(infra.prompt).toContain("simulated kernel throw");
      expect(infra.prompt).toContain('"alpha" round 1');
      // No crash retry: the throwing step ran once and no park was written.
      expect(impl.calls).toBe(1);
      const records = await runtime.store.listRecords();
      expect(records.some((r) => r.step === "park")).toBe(false);
      expect(
        records.some((r) => r.step === "infra" && r.stop?.kind === "done"),
      ).toBe(true);
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.alpha?.status).not.toBe("parked");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("a failed infra turn stops the launch resumably and never consults twice", async () => {
    const { repo, goal } = setupFlowRepo({ process: INFRA_PROCESS });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const impl = { calls: 0 };
      scriptThrowingImplement(harness, impl);
      const infra = { calls: 0 };
      harness.script(
        (req) => {
          infra.calls += 1;
          return fakeTurnResult(req, {
            stop: { kind: "infra", cause: "crash", details: "infra died" },
          });
        },
        { when: whenTurn({ step: "infra" }) },
      );
      scriptDecider(harness, { summary: "leave it", verdict: "reject" });
      scriptStallLeave(harness, ["alpha"]);
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("alpha"));

      const result = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
      });

      expect(result.reason).toBe("infra");
      expect(infra.calls).toBe(1);
      expect(impl.calls).toBe(1);
      const records = await runtime.store.listRecords();
      expect(records.some((r) => r.step === "park")).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("a lost infra resume on a kernel exception is not retried fresh", async () => {
    const sessDir = makeTmp("factory-kernel-infra-stale-");
    const { repo, goalDir, goal } = setupFlowRepo({
      process: INFRA_PROCESS,
      classYaml: null,
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      scriptBiggerFront(harness, goalDir);
      // The ingestion infra turn records a resumable session.
      harness.script(
        (req, ctx) => {
          fs.writeFileSync(infraPath(goalDir), "gates: []\n", "utf8");
          ctx.writeOutcome(outcome({ summary: "discovered gates" }));
          return fakeTurnResult(req, {
            session: fakeSession("ingest-stale-sess", sessDir, req),
          });
        },
        { when: whenTurn({ step: "infra" }) },
      );
      const impl = { calls: 0 };
      scriptThrowingImplement(harness, impl);
      const incident = { calls: 0, sessionId: "" as string | undefined };
      harness.script(
        (req, ctx) => {
          incident.calls += 1;
          incident.sessionId = req.session?.id;
          if (req.session) {
            return fakeTurnResult(req, {
              stop: {
                kind: "infra",
                cause: "crash",
                details: "session gone",
              },
            });
          }
          fs.writeFileSync(
            infraPath(goalDir),
            yaml.stringify({
              gates: [],
              incident: { verdict: "infra", handling: "retry" },
            }),
            "utf8",
          );
          ctx.writeOutcome(outcome({ summary: "recovered fresh" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "infra" }), fallback: true },
      );
      scriptDecider(harness, { summary: "leave it", verdict: "reject" });
      scriptStallLeave(harness, ["alpha"]);
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await runFront(runtime, {
        iteration: 1,
        state: derive([], [], runtime.configs.process.flows),
      });
      await writeTask(runtime, task("alpha"));

      const result = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
      });

      // The resumed session was lost, but a kernel-exception consult is
      // never retried fresh: one incident call, on the recorded session,
      // and the launch stops resumably with no park.
      expect(result.reason).toBe("infra");
      expect(incident.calls).toBe(1);
      expect(incident.sessionId).toBe("ingest-stale-sess");
      expect(impl.calls).toBe(1);
      const records = await runtime.store.listRecords();
      expect(records.some((r) => r.step === "park")).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
      fs.rmSync(sessDir, { recursive: true, force: true });
    }
  }, 60_000);

  it("a red verdict parks the task blocked with the exception evidence", async () => {
    const { repo, goalDir, goal } = setupFlowRepo({
      process: INFRA_PROCESS,
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      scriptThrowingImplement(harness, { calls: 0 });
      const infra = { calls: 0, prompt: "" };
      scriptInfraVerdict(harness, goalDir, { verdict: "red" }, infra);
      scriptDecider(harness, { summary: "leave it", verdict: "reject" });
      scriptStallLeave(harness, ["alpha"]);
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("alpha"));

      await runDispatch(runtime, { ...noBound, iteration: 1 });

      expect(infra.calls).toBe(1);
      const records = await runtime.store.listRecords();
      const park = records.find((r) => r.slug === "alpha" && r.step === "park");
      expect(park?.cause?.kind).toBe("blocked");
      expect(park?.cause?.detail).toContain("simulated kernel throw");
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.alpha?.status).toBe("parked");
      expect(state.tasks.alpha?.cause?.kind).toBe("blocked");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("a prescribed retry runs the action once more, but a second throw never re-consults", async () => {
    const { repo, goalDir, goal } = setupFlowRepo({
      process: INFRA_PROCESS,
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const impl = { calls: 0 };
      scriptThrowingImplement(harness, impl, { fallback: true });
      const infra = { calls: 0, prompt: "" };
      scriptInfraVerdict(
        harness,
        goalDir,
        { verdict: "infra", handling: "retry" },
        infra,
      );
      scriptDecider(harness, { summary: "leave it", verdict: "reject" });
      scriptStallLeave(harness, ["alpha"]);
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("alpha"));

      const result = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
      });

      expect(result.reason).toBe("infra");
      expect(infra.calls).toBe(1);
      // Throw, prescribed retry, throw again: two attempts, one consult.
      expect(impl.calls).toBe(2);
      const records = await runtime.store.listRecords();
      expect(records.some((r) => r.step === "park")).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("unrelated histories reaches the infra agent once, reseeds, and the step then runs", async () => {
    const { repo, goalDir, goal } = setupFlowRepo({
      process: INFRA_PROCESS,
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const impl = { calls: 0 };
      harness.script(
        (req, ctx) => {
          impl.calls += 1;
          fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "v1\n", "utf8");
          ctx.writeOutcome(
            outcome({ summary: "implemented", changeSummary: "add alpha" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: "alpha", step: "implement" }) },
      );
      const infra = { calls: 0, prompt: "" };
      scriptInfraVerdict(
        harness,
        goalDir,
        { verdict: "infra", handling: "retry" },
        infra,
      );
      scriptDecider(harness, { summary: "leave it", verdict: "reject" });
      scriptStallLeave(harness, ["alpha"]);
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      const file = task("alpha");
      await writeTask(runtime, file);

      // Put the task branch on an orphan root so the goal head shares no
      // ancestor with it: the pre-turn sync merge is refused.
      const state = derive(
        await runtime.store.listTasks(),
        await runtime.store.listRecords(),
        runtime.configs.process.flows,
      );
      const opened = await openTaskWorktree(
        runtime,
        file,
        state.tasks.alpha!,
        1,
      );
      if (!("ensured" in opened)) throw new Error("expected a worktree");
      const primary = opened.ensured.repos[0]!;
      await git(primary.path, ["checkout", "--orphan", "orphan-tmp"]);
      await git(primary.path, ["rm", "-rf", "."]);
      fs.writeFileSync(path.join(primary.path, "orphan.txt"), "orphan\n");
      await git(primary.path, ["add", "."]);
      await git(primary.path, ["commit", "-m", "orphan root"]);
      await git(primary.path, ["branch", "-f", primary.branch, "orphan-tmp"]);
      await git(primary.path, ["checkout", primary.branch]);
      await git(primary.path, ["branch", "-D", "orphan-tmp"]);

      await runDispatch(runtime, { ...noBound, iteration: 1 });

      expect(infra.calls).toBe(1);
      expect(infra.prompt).toContain("no shared ancestor");
      expect(impl.calls).toBe(1);
      const records = await runtime.store.listRecords();
      expect(records.some((r) => r.step === "park")).toBe(false);
      expect(
        records.some(
          (r) =>
            r.slug === "alpha" &&
            r.step === "implement" &&
            r.stop?.kind === "done",
        ),
      ).toBe(true);
      const after = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(after.tasks.alpha?.status).not.toBe("parked");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 90_000);
});

describe("legacy infra-repeat stores", () => {
  it("a HEAD-written infra-repeat park derives unchanged and keeps its park route", async () => {
    const { repo, goal } = setupFlowRepo({
      parkRoutes: {
        "infra-repeat": {
          action: "leave",
          reason: "legacy crash park from an older launch",
          exception: "the branch now syncs",
        },
      },
    });
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("alpha"));
      await appendPark(
        runtime.store,
        { iteration: 1, slug: "alpha", round: 1, revision: 0 },
        { kind: "infra-repeat", detail: "crash: boom; parked, not retried" },
      );

      const records = await runtime.store.listRecords();
      const state = derive(
        await runtime.store.listTasks(),
        records,
        runtime.configs.process.flows,
      );
      expect(state.tasks.alpha?.status).toBe("parked");
      expect(state.tasks.alpha?.cause?.kind).toBe("infra-repeat");
      expect(
        formatParkDefault(
          state.tasks.alpha!.cause!,
          runtime.configs.repo.parkRoutes,
        ),
      ).toContain("legacy crash park from an older launch");

      // Accepted-but-unproduced: the stored vocabulary reads it, the
      // producer vocabulary refuses it.
      expect(storedCauseKindSchema.safeParse("infra-repeat").success).toBe(
        true,
      );
      expect(causeKindSchema.safeParse("infra-repeat").success).toBe(false);
    } finally {
      cleanupFlowRepo(repo);
    }
  });
});
