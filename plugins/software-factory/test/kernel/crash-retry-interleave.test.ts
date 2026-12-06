import { describe, expect, it } from "bun:test";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { INFRA_CRASH_LIMIT } from "../../src/kernel/fault-class.js";
import { DEFAULT_INFRA_RETRY_MS } from "../../src/kernel/launch-bounds.js";
import { noBound } from "../helpers/consult-bound.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  scriptDecider,
  scriptStallLeave,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";

describe("crash retry bound interleaved faults", () => {
  it("parks after the crash bound when quota and crash faults interleave", async () => {
    const { repo, goal } = setupFlowRepo({});
    try {
      const harness = new FakeHarness({ id: "fake" });
      let calls = 0;
      harness.script(
        (req) => {
          calls += 1;
          if (calls % 2 === 1) {
            return fakeTurnResult(req, {
              stop: {
                kind: "infra",
                cause: "quota",
                details: `pool spent ${calls}`,
              },
            });
          }
          throw new Error("simulated settle throw");
        },
        {
          when: whenTurn({ slug: "alpha", step: "implement" }),
          fallback: true,
        },
      );
      scriptDecider(harness, { summary: "retry approved", verdict: "approve" });
      scriptStallLeave(harness, ["alpha"]);
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      runtime.configs.run.onInfra = "wait-and-retry";
      await writeTask(runtime, task("alpha"));

      // The quotas latch the pool; clear it after every sleep so the latched
      // alias never blocks the turns whose faults this test counts.
      const sleeps: number[] = [];
      const sleep = async (ms: number): Promise<void> => {
        sleeps.push(ms);
        if (sleeps.length > INFRA_CRASH_LIMIT + 4) {
          throw new Error("unbounded wait-and-retry");
        }
        runtime.exhaustedPools.clear();
      };
      const result = await runDispatch(runtime, {
        ...noBound,
        iteration: 1,
        sleep,
      });

      expect(result.reason).toBe("boundary");
      // Each quota earns an in-wave backoff; each crash earns a crash-class
      // wait; the third crash parks instead of waiting a third time.
      expect(sleeps).toEqual([
        1_000,
        DEFAULT_INFRA_RETRY_MS,
        1_000,
        DEFAULT_INFRA_RETRY_MS,
        1_000,
      ]);
      const records = await runtime.store.listRecords();
      const quotas = records.filter(
        (r) =>
          r.slug === "alpha" &&
          r.stop?.kind === "infra" &&
          r.stop.cause === "quota",
      );
      expect(quotas).toHaveLength(INFRA_CRASH_LIMIT + 1);
      const crashes = records.filter(
        (r) =>
          r.slug === "alpha" &&
          r.stop?.kind === "infra" &&
          r.stop.cause === "crash",
      );
      expect(crashes).toHaveLength(INFRA_CRASH_LIMIT + 1);
      const park = records.find((r) => r.slug === "alpha" && r.step === "park");
      expect(park?.cause?.kind).toBe("infra-repeat");
      expect(park?.cause?.detail).toContain(
        `crashed ${INFRA_CRASH_LIMIT + 1} times`,
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
