import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  outcome,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import {
  approver,
  tasks as flowTasks,
  writePlan,
} from "./steer-holds-helpers.js";
import { noBound } from "../helpers/consult-bound.js";

const TICK_MS = 20;

/** The batch's one PM turn: every steer reached it and is routed. */
function steerTurnPm(
  ids: string[],
  texts: string[],
  ran?: () => void,
): FakeTurnHandler {
  return (req, ctx) => {
    for (const text of texts) expect(req.prompt).toContain(text);
    ctx.writeOutcome(
      outcome({
        summary: `routed ${ids.join(", ")}`,
        steerRoutes: ids.map((steer) => ({ steer, route: "architect" })),
      }),
    );
    ran?.();
    return fakeTurnResult(req);
  };
}

describe("steers dropped inside one debounce", () => {
  it("claims three steers across three dispatch passes as one PM turn", async () => {
    // Under induced load the three drops can span ~7.5s, so 15s keeps every
    // drop inside one debounce window while leaving the run under its 60s budget.
    const DEBOUNCE_MS = 15000;
    const { repo, goal } = setupFlowRepo({
      limits: {
        steerDebounceSeconds: DEBOUNCE_MS / 1000,
      },
    });
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    writePlan(runtime);
    const slugs = ["alpha", "beta", "gamma"];
    for (const slug of slugs) {
      await writeTask(runtime, task(slug, { scope: [`${slug}.txt`] }));
    }
    const steers = slugs.map((slug) => `Keep ${slug} unmerged.`);
    let drops = 0;
    let markPmRan!: () => void;
    const pmRan = new Promise<void>((resolve) => {
      markPmRan = resolve;
    });

    try {
      harness.script(
        async (req, ctx) => {
          const slug = path.basename(req.cwd!);
          drops += 1;
          await postSteer(runtime.store, `s-${slug}`, `Keep ${slug} unmerged.`);
          if (drops === slugs.length) {
            // The batch's PM turn must run while the last task is still live:
            // only the watch can bring it in before this turn ends.
            await pmRan;
          }
          fs.writeFileSync(
            path.join(req.cwd!, `${slug}.txt`),
            `${slug}\n`,
            "utf8",
          );
          ctx.writeOutcome(outcome({ summary: `${slug} implemented` }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "implement" }), fallback: true },
      );
      harness.script(approver("approved"), {
        when: whenTurn({ step: "review" }),
        fallback: true,
      });
      harness.script(
        steerTurnPm(
          slugs.map((slug) => `s-${slug}`),
          steers,
          markPmRan,
        ),
        { when: whenTurn({ step: "pm" }) },
      );
      harness.script(
        async (req, ctx) => {
          const { tasks } = await flowTasks(runtime);
          const parkedEntries = Object.entries(tasks).filter(
            ([, flow]) => flow.status === "parked",
          );
          for (const [, flow] of parkedEntries) {
            expect(flow.cause?.kind).toBe("containment");
          }
          const parkedSlugs = parkedEntries.map(([slug]) => slug);
          ctx.writeOutcome(
            outcome({
              summary: `leave parked tasks for the architect: ${parkedSlugs.join(", ")}`,
              stallRoutes: parkedSlugs.map((slug) => ({
                slug,
                action: "leave",
                reason: "containment park left for the architect",
              })),
            }),
          );
          return fakeTurnResult(req);
        },
        {
          when: (call) => {
            if (!whenTurn({ step: "pm" })(call)) return false;
            const stalledParks = call.prompt
              .match(/^-\s*stalled parks:\s*(.*)$/m)?.[1]
              ?.trim()
              .replace(/^`|`$/g, "");
            return stalledParks !== undefined && stalledParks !== "none";
          },
        },
      );

      const dispatched = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        seenSteers: [],
        steerWatchTickMs: TICK_MS,
      });

      expect(dispatched.reason).toBe("boundary");
      const batchPm = harness.calls.filter(
        (call) =>
          fakeTurnIdentity(call).step === "pm" &&
          steers.every((text) => call.prompt.includes(text)),
      );
      expect(batchPm).toHaveLength(1);
      for (const text of steers) expect(batchPm[0]!.prompt).toContain(text);
      expect(drops).toBe(slugs.length);
      const merged = (await flowTasks(runtime)).tasks;
      for (const slug of slugs) {
        // A containment false positive can park any settled task.
        expect(["merged", "parked"]).toContain(merged[slug]!.status);
      }
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("holds a pass with nothing in flight until the batch's window closes", async () => {
    const DEBOUNCE_MS = 1000;
    const { repo, goal } = setupFlowRepo({
      limits: {
        steerDebounceSeconds: DEBOUNCE_MS / 1000,
      },
    });
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    writePlan(runtime);
    const ids = ["alpha", "beta", "gamma"].map((slug) => `s-${slug}`);
    const steers = ["alpha", "beta", "gamma"].map(
      (slug) => `Keep ${slug} unmerged.`,
    );

    try {
      harness.script(steerTurnPm(ids, steers), {
        when: whenTurn({ step: "pm" }),
      });

      await postSteer(runtime.store, ids[0]!, steers[0]!);

      const dispatched = runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        seenSteers: [],
        steerWatchTickMs: TICK_MS,
      });

      await sleep(200);
      await postSteer(runtime.store, ids[1]!, steers[1]!);
      await sleep(200);
      await postSteer(runtime.store, ids[2]!, steers[2]!);

      expect((await dispatched).reason).toBe("boundary");
      const pm = harness.calls.filter(
        (call) => fakeTurnIdentity(call).step === "pm",
      );
      expect(pm).toHaveLength(1);
      for (const text of steers) expect(pm[0]!.prompt).toContain(text);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
