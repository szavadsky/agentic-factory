/**
 * A drained epic's consult answers one urgent snapshot steer and leaves the
 * other: the answered one gets its outbox answer and exits the inbox, the
 * missed one stays held through the dispatch and its next boundary presents
 * it for the epic, and a later urgent steer for the same epic drains it again.
 */
import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { holdsDir, scanInbox } from "../../src/kernel/mailbox.js";
import {
  answering,
  bound,
  derivingPm,
  implemented,
  isPm,
  isSubarchitect,
  midWaveDrain,
  URGENT_ALPHA,
} from "./epic-consult-helpers.js";
import { cleanupFlowRepo, whenTurn } from "./s2-helpers.js";
import { writeHold } from "./steer-holds-helpers.js";
import { outcome } from "./test-env.js";

describe("epic drain steer answers", () => {
  it("answers one mid-wave urgent steer, holds the other through the boundary, and spends one of its epic's consult units", async () => {
    const launch = bound(2);
    const ctx = await midWaveDrain(launch.consultBound, [
      ["s1", URGENT_ALPHA],
      ["s2", URGENT_ALPHA],
    ]);
    try {
      writeHold(ctx.runtime, "s1", []);
      writeHold(ctx.runtime, "s2", []);
      ctx.harness.script(answering({ s1: "the alpha rollout is paused" }), {
        when: isSubarchitect,
        fallback: true,
      });
      ctx.harness.script(derivingPm(ctx.runtime), {
        when: isPm,
        fallback: true,
      });

      const dispatched = await runDispatch(ctx.runtime, {
        iteration: 1,
        consultBound: launch.consultBound,
      });
      expect(dispatched.reason).toBe("boundary");
      expect(dispatched.drainedEpics ?? []).toEqual([]);
      expect(implemented(ctx.harness)).toContain("alpha.next");
      expect(launch.counter.spent).toBe(1);
      expect(ctx.harness.calls.filter(isSubarchitect)).toHaveLength(1);
      // Only the epic's scoped PM ran: no steer turn claimed the held steer.
      expect(ctx.harness.calls.filter(isPm)).toHaveLength(1);

      expect(
        fs.readFileSync(
          path.join(ctx.runtime.store.goalDir, "mailbox/outbox/steer-s1.md"),
          "utf8",
        ),
      ).toContain("the alpha rollout is paused");
      expect(await ctx.runtime.store.mailbox.files("processed")).toContain(
        "s1.md",
      );
      expect(
        fs.existsSync(path.join(holdsDir(ctx.runtime.store), "s1.yaml")),
      ).toBe(false);
      const left = await scanInbox(ctx.runtime.store, { settleMs: 0 });
      expect(left.map((steer) => steer.id)).toEqual(["s2"]);
      expect(await ctx.runtime.store.mailbox.files("processed")).not.toContain(
        "s2.md",
      );
      expect(
        fs.existsSync(path.join(holdsDir(ctx.runtime.store), "s2.yaml")),
      ).toBe(true);
      expect(
        (await ctx.runtime.store.listRecords()).filter(
          (record) => record.step === "steer-presented",
        ),
      ).toEqual([]);

      // The next boundary presents the held steer for its own epic.
      ctx.harness.script(
        (req, turned) => {
          fs.appendFileSync(
            path.join(ctx.runtime.store.goalDir, "plan.md"),
            "\n## next\n",
            "utf8",
          );
          turned.writeOutcome(
            outcome({ summary: "consulted", decision: "continue" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }), fallback: true },
      );
      ctx.harness.script(
        (req, turned) => {
          turned.writeOutcome(outcome({ summary: "nothing to host" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "subarchitecthost" }), fallback: true },
      );
      const boundary = await runBoundary(ctx.runtime, { relaunch: false });
      expect(boundary.decision).toBe("continue");
      const presented = (await ctx.runtime.store.listRecords()).filter(
        (record) => record.step === "steer-presented",
      );
      expect(
        presented.map((record) => [record.slug, record.architect]),
      ).toEqual([["s2", "alpha"]]);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 90_000);
});
