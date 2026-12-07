import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import {
  markProcessed,
  postSteer,
  scanInbox,
} from "../../src/kernel/mailbox.js";
import { runPlanCheckPm, runStallPm } from "../../src/kernel/pm.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { parseTaskFile, renderTaskFile } from "../../src/kernel/tasks.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { withKernelRoleFallbacks } from "./fake-defaults.js";
import { cause, causeText, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { writeHold } from "./steer-helpers.js";
import { outcome } from "./test-env.js";

async function heldFixture() {
  const { repo, goal } = setupFlowRepo({ limits: {} });
  const harness = withKernelRoleFallbacks(new FakeHarness({ id: "fake" }));
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  fs.writeFileSync(
    path.join(runtime.store.goalDir, "plan.md"),
    "# Plan\n",
    "utf8",
  );
  await runtime.store.writeTask(
    task("alpha", {
      scope: ["alpha.txt"],
      body: "Do alpha.\nDone when: alpha works.",
    }),
  );
  await runtime.store.appendRecord(
    scriptMeta(1, "park", { slug: "alpha", round: 1 }),
    {
      ok: true,
      cause: cause("blocked: alpha stuck"),
    },
  );
  await postSteer(runtime.store, "s1", "Hold alpha for owner review.");
  writeHold(runtime, "s1", ["alpha"]);
  const state = derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
    runtime.configs.process.flows,
  );
  return { repo, runtime, harness, state };
}

/** The same amend the held and answered runs attempt: bump revision, extend the brief. */
function amendAlpha(runtime: KernelRuntime): void {
  const file = path.join(runtime.store.tasksDir, "alpha.md");
  const current = parseTaskFile(fs.readFileSync(file, "utf8"), "alpha");
  fs.writeFileSync(
    file,
    renderTaskFile({
      ...current,
      revision: current.revision + 1,
      body: `${current.body}\nKeep the kept work and finish it.`,
    }),
    "utf8",
  );
}

function scriptAmend(
  runtime: KernelRuntime,
  harness: FakeHarness,
  times: number,
): void {
  for (let i = 0; i < times; i++) {
    harness.script(
      (req, ctx) => {
        amendAlpha(runtime);
        ctx.writeOutcome(
          outcome({
            summary: "amend alpha",
            stallRoutes: [
              { slug: "alpha", action: "amend", reason: "retry in place" },
            ],
          }),
        );
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "pm" }) },
    );
  }
}

describe("stall refuses an amend for a held slug", () => {
  it("refuses the amend while s1 is pending, then accepts the same amend once s1 is answered", async () => {
    const { repo, runtime, harness, state } = await heldFixture();
    try {
      const before = fs.readFileSync(
        path.join(runtime.store.tasksDir, "alpha.md"),
        "utf8",
      );
      scriptAmend(runtime, harness, 2);
      const refused = await runStallPm(runtime, {
        iteration: 1,
        state,
        slugs: ["alpha"],
        cwd: runtime.paths.goalCheckout,
      });
      expect(refused).toEqual({ continued: [], left: ["alpha"] });
      expect(
        fs.readFileSync(path.join(runtime.store.tasksDir, "alpha.md"), "utf8"),
      ).toBe(before);
      const validations = (await runtime.store.listRecords()).filter(
        (r) => r.step === "pm-validate",
      );
      expect(validations.length).toBeGreaterThan(0);
      expect(causeText(validations[0]!.cause)).toContain('held by steer "s1"');
      expect(causeText(validations[0]!.cause)).toContain("amend is refused");

      const inbox = await scanInbox(runtime.store, { settleMs: 0 });
      const s1 = inbox.find((steer) => steer.id === "s1");
      expect(s1).toBeDefined();
      await markProcessed(runtime.store, s1!);

      scriptAmend(runtime, harness, 1);
      const answered = derive(
        await runtime.store.listTasks(),
        await runtime.store.listRecords(),
        runtime.configs.process.flows,
      );
      const accepted = await runStallPm(runtime, {
        iteration: 1,
        state: answered,
        slugs: ["alpha"],
        cwd: runtime.paths.goalCheckout,
      });
      expect(accepted).toEqual({ continued: ["alpha"], left: [] });
      const after = fs.readFileSync(
        path.join(runtime.store.tasksDir, "alpha.md"),
        "utf8",
      );
      expect(after).not.toBe(before);
      expect(parseTaskFile(after, "alpha").revision).toBe(
        parseTaskFile(before, "alpha").revision + 1,
      );
      const routes = (await runtime.store.listRecords()).filter(
        (r) => r.step === "stall-routes" && r.ok,
      );
      expect(routes.length).toBe(1);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("cancel on a held slug stays valid", async () => {
    const { repo, runtime, harness, state } = await heldFixture();
    try {
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "cancel alpha",
              stallRoutes: [
                {
                  slug: "alpha",
                  action: "cancel",
                  reason: "the direction is gone",
                },
              ],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      const result = await runStallPm(runtime, {
        iteration: 1,
        state,
        slugs: ["alpha"],
        cwd: runtime.paths.goalCheckout,
      });
      expect(result).toEqual({ continued: [], left: ["alpha"] });
      const records = await runtime.store.listRecords();
      expect(
        records.some((r) => r.step === "cancel" && r.slug === "alpha"),
      ).toBe(true);
      expect(records.some((r) => r.step === "stall-routes" && r.ok)).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("leave on a held slug stays valid", async () => {
    const { repo, runtime, harness, state } = await heldFixture();
    try {
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "leave alpha",
              stallRoutes: [
                {
                  slug: "alpha",
                  action: "leave",
                  reason: "waits for the owner",
                },
              ],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      const result = await runStallPm(runtime, {
        iteration: 1,
        state,
        slugs: ["alpha"],
        cwd: runtime.paths.goalCheckout,
      });
      expect(result).toEqual({ continued: [], left: ["alpha"] });
      const records = await runtime.store.listRecords();
      expect(records.some((r) => r.step === "stall-routes" && r.ok)).toBe(true);
      expect(
        records
          .filter((r) => r.step === "pm-validate")
          .map((r) => causeText(r.cause))
          .join("\n"),
      ).not.toContain("amend is refused");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("plan-check refuses the same held amend: continue is refused while s1 is pending", async () => {
    const { repo, goal } = setupFlowRepo({ limits: {} });
    const harness = withKernelRoleFallbacks(new FakeHarness({ id: "fake" }));
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    try {
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "plan.md"),
        "# Plan\n",
        "utf8",
      );
      await runtime.store.writeTask(
        task("beta", {
          scope: ["beta.txt"],
          body: "Do beta.\nDone when: beta works.",
        }),
      );
      await runtime.store.appendRecord(
        scriptMeta(1, "park", { slug: "beta", round: 1 }),
        { ok: true, cause: cause("blocked: beta stuck") },
      );
      await postSteer(runtime.store, "s1", "Hold beta for owner review.");
      writeHold(runtime, "s1", ["beta"]);
      const betaPath = path.join(runtime.store.tasksDir, "beta.md");
      const before = fs.readFileSync(betaPath, "utf8");
      const followUps = [
        { kind: "amend" as const, slug: "beta", reason: "the brief was thin" },
      ] as const;
      for (let i = 0; i < 2; i++) {
        harness.script(
          (req, ctx) => {
            const current = parseTaskFile(
              fs.readFileSync(betaPath, "utf8"),
              "beta",
            );
            fs.writeFileSync(
              betaPath,
              renderTaskFile({
                ...current,
                revision: current.revision + 1,
                body: `${current.body}\nKeep the kept work and finish it.`,
              }),
              "utf8",
            );
            ctx.writeOutcome(
              outcome({
                summary: "amend beta",
                planCheckRoutes: [
                  {
                    slug: "beta",
                    action: "continue",
                    reason: "retry in place",
                  },
                ],
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "pm" }) },
        );
      }
      const state = derive(
        await runtime.store.listTasks(),
        await runtime.store.listRecords(),
        runtime.configs.process.flows,
      );
      const refused = await runPlanCheckPm(runtime, {
        iteration: 1,
        state,
        followUps: [...followUps],
        cwd: runtime.paths.goalCheckout,
      });
      expect(refused.continued).toEqual([]);
      expect(fs.readFileSync(betaPath, "utf8")).toBe(before);
      const validations = (await runtime.store.listRecords()).filter(
        (r) => r.step === "pm-validate",
      );
      expect(validations.length).toBeGreaterThan(0);
      expect(causeText(validations[0]!.cause)).toContain('held by steer "s1"');
      expect(causeText(validations[0]!.cause)).toContain("amend is refused");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
