import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { git } from "../../src/core/git/exec.js";
import {
  type FakeHarness,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import {
  INFRA_REDISPATCH_DELAYS_MS,
  runDispatch,
} from "../../src/kernel/dispatch.js";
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
import { causeText, task } from "./helpers.js";
import {
  fakeSession,
  scriptBiggerFront,
  scriptInfraVerdict,
  scriptThrowingImplement,
} from "./infra-turn-helpers.js";
import { withFlow } from "./flow-harness.js";
import {
  DEFAULT_ALIASES,
  scriptDecider,
  scriptStallLeave,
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

describe("kernel exception verdicts clear and retry", () => {
  it("a red verdict parks the task blocked with the exception evidence", async () => {
    await withFlow(
      {
        process: INFRA_PROCESS,
        aliases: {
          ...DEFAULT_ALIASES,
          implementer: {
            harness: "fake",
            model: "fake-impl",
            fallbacks: [{ model: "fake-impl-b" }],
          },
        },
      },
      async ({ goalDir, harness, runtime }) => {
        const impl = { calls: 0 };
        let throwNext = false;
        harness.script(
          (req) => {
            impl.calls += 1;
            if (!throwNext) {
              return fakeTurnResult(req, {
                stop: {
                  kind: "infra",
                  cause: "network",
                  details: "socket reset",
                },
              });
            }
            throw new Error("simulated kernel throw");
          },
          {
            when: whenTurn({ slug: "alpha", step: "implement" }),
            fallback: true,
          },
        );
        const infra = { calls: 0, prompt: "" };
        scriptInfraVerdict(harness, goalDir, { verdict: "red" }, infra);
        scriptDecider(harness, { summary: "leave it", verdict: "reject" });
        scriptStallLeave(harness, ["alpha"]);
        await writeTask(runtime, task("alpha"));

        const sleeps: number[] = [];
        const result = await runDispatch(runtime, {
          ...noBound,
          iteration: 1,
          sleep: async (ms) => {
            sleeps.push(ms);
            throwNext = true;
          },
        });

        // Both tiers of the initial attempt end on the network; the retry
        // after the dispatch backoff is the kernel throw that reaches the red
        // verdict. The park answers alpha, so the wave ends at the boundary
        // without waiting on or stopping for the cleared outage.
        expect(impl.calls).toBe(3);
        expect(sleeps).toHaveLength(1);
        expect(sleeps[0]).toBe(INFRA_REDISPATCH_DELAYS_MS[0]);
        expect(result.reason).toBe("boundary");
        expect(result.infraOutage).toBeUndefined();
        expect(infra.calls).toBe(1);
        const records = await runtime.store.listRecords();
        const park = records.find(
          (r) => r.slug === "alpha" && r.step === "park",
        );
        expect(park?.cause?.kind).toBe("blocked");
        expect(park?.cause?.detail).toContain("simulated kernel throw");
        const state = derive(
          await runtime.store.listTasks(),
          records,
          runtime.configs.process.flows,
        );
        expect(state.tasks.alpha?.status).toBe("parked");
        expect(state.tasks.alpha?.cause?.kind).toBe("blocked");
      },
    );
  }, 60_000);

  it("a red verdict clears only its slug and leaves an unrelated fault as the stop cause", async () => {
    await withFlow(
      {
        process: INFRA_PROCESS,
        aliases: {
          ...DEFAULT_ALIASES,
          implementer: {
            harness: "fake",
            model: "fake-impl",
            fallbacks: [{ model: "fake-impl-b" }],
          },
        },
      },
      async ({ goalDir, harness, runtime }) => {
        let throwNext = false;
        harness.script(
          (req) => {
            if (!throwNext) {
              return fakeTurnResult(req, {
                stop: {
                  kind: "infra",
                  cause: "network",
                  details: "socket reset",
                },
              });
            }
            throw new Error("simulated kernel throw");
          },
          {
            when: whenTurn({ slug: "alpha", step: "implement" }),
            fallback: true,
          },
        );
        harness.script(
          (req) =>
            fakeTurnResult(req, {
              stop: {
                kind: "infra",
                cause: "timeout",
                details: "unrelated timeout",
              },
            }),
          {
            when: whenTurn({ slug: "beta", step: "implement" }),
            fallback: true,
          },
        );
        const infra = { calls: 0, prompt: "" };
        scriptInfraVerdict(harness, goalDir, { verdict: "red" }, infra);
        scriptDecider(harness, { summary: "leave it", verdict: "reject" });
        scriptStallLeave(harness, ["alpha"]);
        await writeTask(runtime, task("alpha"));
        await writeTask(runtime, task("beta"));

        const result = await runDispatch(runtime, {
          ...noBound,
          iteration: 1,
          sleep: async (ms) => {
            if (ms === INFRA_REDISPATCH_DELAYS_MS[0]) throwNext = true;
          },
        });

        expect(result.reason).toBe("infra");
        expect(result.infraOutage).toBe(false);
        const cause = causeText(result.cause);
        expect(cause).toContain("beta: timeout: unrelated timeout");
        expect(cause).not.toContain("alpha");
        const records = await runtime.store.listRecords();
        const park = records.find(
          (r) => r.slug === "alpha" && r.step === "park",
        );
        expect(park?.cause?.kind).toBe("blocked");
        expect(park?.cause?.detail).toContain("simulated kernel throw");
        const state = derive(
          await runtime.store.listTasks(),
          records,
          runtime.configs.process.flows,
        );
        expect(state.tasks.alpha?.status).toBe("parked");
        expect(state.tasks.alpha?.cause?.kind).toBe("blocked");
      },
    );
  }, 60_000);

  it("a prescribed retry runs the action once more, but a second throw never re-consults", async () => {
    await withFlow(
      { process: INFRA_PROCESS },
      async ({ goalDir, harness, runtime }) => {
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
      },
    );
  }, 60_000);

  it("unrelated histories reaches the infra agent once, reseeds, and the step then runs", async () => {
    await withFlow(
      { process: INFRA_PROCESS },
      async ({ goalDir, harness, runtime }) => {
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
      },
    );
  }, 90_000);
});
