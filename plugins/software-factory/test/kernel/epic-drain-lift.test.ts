/**
 * A drained epic resumes in the same wave when its parallel consult and scoped
 * PM both finish: the task the PM derived dispatches before the goal boundary
 * while the other epics keep dispatching. A failed consult or PM keeps the
 * epic drained, and an epic at its per-epic bound starts no consult.
 */
import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { makeCause } from "../../src/kernel/cause.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { spawnEpicConsults } from "../../src/kernel/dispatch-epic-consult.js";
import { setEpicDrain } from "../../src/kernel/dispatch-state.js";
import {
  applyUrgentDrain,
  urgentSteers,
} from "../../src/kernel/dispatch-urgent.js";
import { holdsDir, postSteer, scanInbox } from "../../src/kernel/mailbox.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import {
  URGENT_ALPHA,
  answering,
  bound,
  decided,
  derivingPm,
  drainedState,
  goal,
  implemented,
  isPm,
  isSubarchitect,
  midWaveDrain,
  settle,
} from "./epic-consult-helpers.js";
import { writeHold } from "./steer-holds-helpers.js";
import { cleanupFlowRepo } from "./s2-helpers.js";

/** A failed consult or PM answers nothing: both snapshot steers stay unread. */
async function expectBothUnanswered(runtime: KernelRuntime): Promise<void> {
  const left = await scanInbox(runtime.store, { settleMs: 0 });
  expect(left.map((steer) => steer.id)).toEqual(["s1", "s2"]);
  const processed = await runtime.store.mailbox.files("processed");
  expect(processed).not.toContain("s1.md");
  expect(processed).not.toContain("s2.md");
  for (const id of ["s1", "s2"]) {
    expect(
      fs.existsSync(
        path.join(runtime.store.goalDir, `mailbox/outbox/steer-${id}.md`),
      ),
    ).toBe(false);
  }
}

describe("epic drain lift", () => {
  it("dispatches the PM-derived task in the same wave while other epics keep dispatching", async () => {
    const launch = bound(1);
    const ctx = await midWaveDrain(launch.consultBound);
    try {
      ctx.harness.script(answering({ s1: "the alpha rollout is paused" }), {
        when: isSubarchitect,
        fallback: true,
      });
      ctx.harness.script(derivingPm(ctx.runtime), {
        when: isPm,
        fallback: true,
      });
      await runDispatch(ctx.runtime, {
        iteration: 1,
        consultBound: ctx.consultBound,
      });

      const slugs = implemented(ctx.harness);
      expect(slugs).toContain("beta.later");
      expect(slugs).toContain("alpha.next");
      expect(ctx.harness.calls.filter(isPm)).toHaveLength(1);
      expect(launch.counter.spent).toBe(1);
      const pack = fs.readFileSync(
        path.join(
          ctx.runtime.store.goalDir,
          "iterations/1/epics/alpha/context-pack.md",
        ),
        "utf8",
      );
      expect(pack).toContain("1 pending steer: s1");
      expect(pack).toContain("(#steers)");
      expect(
        fs.readFileSync(
          path.join(
            ctx.runtime.store.goalDir,
            "iterations/1/epics/alpha/context-data.json",
          ),
          "utf8",
        ),
      ).toContain("mailbox/inbox/s1.md");
      expect(await ctx.runtime.store.mailbox.files("processed")).toContain(
        "s1.md",
      );
      expect(
        fs.readFileSync(
          path.join(ctx.runtime.store.goalDir, "mailbox/outbox/steer-s1.md"),
          "utf8",
        ),
      ).toContain("the alpha rollout is paused");
      expect(await scanInbox(ctx.runtime.store, { settleMs: 0 })).toEqual([]);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 180_000);

  it("consults a re-drained epic again and spends another unit of its per-epic bound, and an epic at its bound starts none", async () => {
    const launch = bound(2);
    const ctx = await goal();
    try {
      ctx.harness.script(decided(), { when: isSubarchitect, fallback: true });
      ctx.harness.script(derivingPm(ctx.runtime), {
        when: isPm,
        fallback: true,
      });
      const state = drainedState(ctx.runtime, ["alpha"], launch);
      expect(spawnEpicConsults(state)).toBe(true);
      await settle(state);
      expect(state.epicDrains.has("alpha")).toBe(false);
      expect(state.epicConsultsInFlight.has("alpha")).toBe(false);
      expect(launch.counter.spent).toBe(1);

      setEpicDrain(
        state,
        "alpha",
        makeCause("boundary", "alpha drained again"),
      );
      expect(spawnEpicConsults(state)).toBe(true);
      await settle(state);
      expect(launch.counter.spent).toBe(2);
      expect(ctx.harness.calls.filter(isSubarchitect)).toHaveLength(2);

      setEpicDrain(
        state,
        "alpha",
        makeCause("boundary", "alpha drained third"),
      );
      expect(spawnEpicConsults(state)).toBe(false);
      expect(state.epicDrains.has("alpha")).toBe(true);
      expect(ctx.harness.calls.filter(isSubarchitect)).toHaveLength(2);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 180_000);

  it("keeps the epic drained and in flight when the consult fails", async () => {
    const ctx = await goal();
    try {
      ctx.harness.script(
        (req) =>
          fakeTurnResult(req, { stop: { kind: "infra", cause: "quota" } }),
        { when: isSubarchitect },
      );
      const state = drainedState(ctx.runtime, ["alpha"]);
      spawnEpicConsults(state);
      await settle(state);

      expect(state.epicDrains.has("alpha")).toBe(true);
      expect(state.epicConsultsInFlight.has("alpha")).toBe(true);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 180_000);

  it("keeps the epic drained and in flight when the scoped PM fails", async () => {
    const ctx = await goal();
    try {
      ctx.harness.script(decided(), { when: isSubarchitect, fallback: true });
      ctx.harness.script(
        (req) =>
          fakeTurnResult(req, { stop: { kind: "infra", cause: "quota" } }),
        { when: isPm },
      );
      const state = drainedState(ctx.runtime, ["alpha"]);
      spawnEpicConsults(state);
      await settle(state);

      expect(state.epicDrains.has("alpha")).toBe(true);
      expect(state.epicConsultsInFlight.has("alpha")).toBe(true);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 180_000);

  it("answers the epic's urgent steer in its pack before lifting, leaving a non-urgent miss", async () => {
    const ctx = await goal();
    try {
      await postSteer(ctx.runtime.store, "s1", URGENT_ALPHA);
      await postSteer(
        ctx.runtime.store,
        "s2",
        "---\nepic: beta\nurgent: true\n---\nStop the beta rollout.\n",
      );
      await postSteer(
        ctx.runtime.store,
        "s3",
        "---\nepic: alpha\n---\nWait for the next boundary.\n",
      );
      writeHold(ctx.runtime, "s1", []);
      ctx.harness.script(answering({ s1: "the alpha rollout stays paused" }), {
        when: isSubarchitect,
        fallback: true,
      });
      ctx.harness.script(derivingPm(ctx.runtime), {
        when: isPm,
        fallback: true,
      });
      const launch = bound(1);
      const state = drainedState(ctx.runtime, ["alpha"], launch);
      const drainAtProcess: boolean[] = [];
      const mailbox = ctx.runtime.store.mailbox;
      const move = mailbox.move.bind(mailbox);
      mailbox.move = async (from, fromName, to, toName) => {
        if (from === "inbox" && to === "processed" && fromName === "s1.md") {
          drainAtProcess.push(state.epicDrains.has("alpha"));
        }
        return move(from, fromName, to, toName);
      };

      expect(spawnEpicConsults(state)).toBe(true);
      await settle(state);

      const pack = fs.readFileSync(
        path.join(
          ctx.runtime.store.goalDir,
          "iterations/1/epics/alpha/context-pack.md",
        ),
        "utf8",
      );
      expect(pack).toContain("pending steers: s1, s3");
      expect(pack).toContain("(#steers)");
      expect(
        fs.readFileSync(
          path.join(
            ctx.runtime.store.goalDir,
            "iterations/1/epics/alpha/context-data.json",
          ),
          "utf8",
        ),
      ).toContain("mailbox/inbox/s1.md");
      expect(
        fs.readFileSync(
          path.join(
            ctx.runtime.store.goalDir,
            "iterations/1/epics/alpha/context-data.json",
          ),
          "utf8",
        ),
      ).toContain("mailbox/inbox/s3.md");
      expect(pack).not.toContain("mailbox/inbox/s2.md");
      expect(await ctx.runtime.store.mailbox.files("processed")).toContain(
        "s1.md",
      );
      expect(
        fs.readFileSync(
          path.join(ctx.runtime.store.goalDir, "mailbox/outbox/steer-s1.md"),
          "utf8",
        ),
      ).toContain("the alpha rollout stays paused");
      expect(
        fs.existsSync(path.join(holdsDir(ctx.runtime.store), "s1.yaml")),
      ).toBe(false);
      expect(drainAtProcess).toEqual([true]);
      const left = await scanInbox(ctx.runtime.store, { settleMs: 0 });
      expect(left.map((steer) => steer.id)).toEqual(["s2", "s3"]);
      expect(
        fs.existsSync(
          path.join(ctx.runtime.store.goalDir, "mailbox/outbox/steer-s3.md"),
        ),
      ).toBe(false);
      expect(state.epicDrains.has("alpha")).toBe(false);
      expect(state.epicConsultsInFlight.has("alpha")).toBe(false);
      expect(launch.counter.spent).toBe(1);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 180_000);

  it("keeps both urgent steers in the inbox and the epic drained when the consult fails", async () => {
    const ctx = await goal();
    try {
      await postSteer(ctx.runtime.store, "s1", URGENT_ALPHA);
      await postSteer(ctx.runtime.store, "s2", URGENT_ALPHA);
      ctx.harness.script(
        (req) =>
          fakeTurnResult(req, { stop: { kind: "infra", cause: "quota" } }),
        { when: isSubarchitect },
      );
      const state = drainedState(ctx.runtime, ["alpha"]);
      spawnEpicConsults(state);
      await settle(state);

      expect(state.epicDrains.has("alpha")).toBe(true);
      expect(state.boundarySteers).toEqual(new Set());
      await expectBothUnanswered(ctx.runtime);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 180_000);

  it("keeps both urgent steers in the inbox and the epic drained when the scoped PM fails", async () => {
    const ctx = await goal();
    try {
      await postSteer(ctx.runtime.store, "s1", URGENT_ALPHA);
      await postSteer(ctx.runtime.store, "s2", URGENT_ALPHA);
      ctx.harness.script(answering({ s1: "the alpha rollout is paused" }), {
        when: isSubarchitect,
        fallback: true,
      });
      ctx.harness.script(
        (req) =>
          fakeTurnResult(req, { stop: { kind: "infra", cause: "quota" } }),
        { when: isPm },
      );
      const state = drainedState(ctx.runtime, ["alpha"]);
      spawnEpicConsults(state);
      await settle(state);

      expect(state.epicDrains.has("alpha")).toBe(true);
      expect(state.boundarySteers).toEqual(new Set());
      await expectBothUnanswered(ctx.runtime);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 180_000);

  it("answers only the pack-time snapshot: a later urgent steer drains the epic again", async () => {
    const ctx = await goal();
    try {
      await postSteer(ctx.runtime.store, "s1", URGENT_ALPHA);
      ctx.harness.script(
        async (req, turned) => {
          await postSteer(ctx.runtime.store, "s2", URGENT_ALPHA);
          return answering({ s1: "the alpha rollout is paused" })(req, turned);
        },
        { when: isSubarchitect, fallback: true },
      );
      ctx.harness.script(derivingPm(ctx.runtime), {
        when: isPm,
        fallback: true,
      });
      const launch = bound(2);
      const state = drainedState(ctx.runtime, ["alpha"], launch);

      spawnEpicConsults(state);
      await settle(state);
      expect(state.epicDrains.has("alpha")).toBe(false);
      expect(await ctx.runtime.store.mailbox.files("processed")).toContain(
        "s1.md",
      );
      expect(state.boundarySteers).toEqual(new Set());
      const left = await scanInbox(ctx.runtime.store, { settleMs: 0 });
      expect(left.map((steer) => steer.id)).toEqual(["s2"]);

      const urgent = urgentSteers(ctx.runtime, left, state.boundarySteers);
      expect(urgent?.epics).toEqual([{ id: "s2", epic: "alpha" }]);
      applyUrgentDrain(state, urgent!);
      expect(state.epicDrains.has("alpha")).toBe(true);
      expect(spawnEpicConsults(state)).toBe(true);
      await settle(state);

      expect(launch.counter.spent).toBe(2);
      expect(ctx.harness.calls.filter(isSubarchitect)).toHaveLength(2);
      expect(state.epicDrains.has("alpha")).toBe(false);
      // The second consult left s2 unanswered, so it is held, not consumed.
      expect(state.boundarySteers).toEqual(new Set(["s2"]));
      const held = await scanInbox(ctx.runtime.store, { settleMs: 0 });
      expect(held.map((steer) => steer.id)).toEqual(["s2"]);
      expect(await ctx.runtime.store.mailbox.files("processed")).not.toContain(
        "s2.md",
      );
      expect(
        fs.existsSync(
          path.join(ctx.runtime.store.goalDir, "mailbox/outbox/steer-s2.md"),
        ),
      ).toBe(false);
    } finally {
      cleanupFlowRepo(ctx.repo);
    }
  }, 180_000);
});
