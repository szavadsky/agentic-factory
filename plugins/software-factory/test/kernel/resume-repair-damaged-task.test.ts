import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeFileSync, removeTreeSync } from "../../src/core/fs-retry.js";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import type { ArtifactStore, KernelRuntime } from "../../src/kernel/types.js";
import { expectDispatch } from "./e2e-helpers.js";
import {
  digestScoutTurn,
  digestSteerId,
  goalStore,
  queueDigestSteer,
} from "./resume-helpers.js";
import {
  techLeadTurn,
  interruptedAfterAlpha,
  queueTask,
} from "./resume-repair-helpers.js";
import { whenTurn } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

/** The digest-steer turn that files beta-2 and repoints gamma's dep. */
function digestRepairHandler(
  goalDir: string,
  taskDir: string,
): FakeTurnHandler {
  return (req, ctx) => {
    const id = digestSteerId(req);
    const holds = path.join(goalDir, "mailbox", "holds");
    removeFileSync(holds);
    fs.mkdirSync(holds, { recursive: true });
    fs.writeFileSync(
      path.join(taskDir, "beta-2.md"),
      [
        "---",
        "slug: beta-2",
        "title: Create beta",
        "kind: task",
        "flow: implement-review",
        "deps: []",
        "replaces: [beta]",
        "scope: [beta.txt]",
        `source: "steer: ${id}"`,
        "---",
        "",
        "Create beta.txt. This continues the quarantined beta file.",
        "",
      ].join("\n"),
      "utf8",
    );
    const gamma = fs.readFileSync(path.join(taskDir, "gamma.md"), "utf8");
    fs.writeFileSync(
      path.join(taskDir, "gamma.md"),
      gamma.replace("deps: [beta]", "deps: [beta-2]"),
      "utf8",
    );
    ctx.writeOutcome(
      outcome({
        summary: `digest steer ${id}: beta's file was quarantined`,
        steerRoutes: [
          {
            steer: id,
            route: "task",
            answer: "beta-2 continues beta; gamma now waits on beta-2",
          },
        ],
      }),
    );
    return fakeTurnResult(req);
  };
}

/** Queues the repaired resume: digest steer, digest scout, tasks, done. */
function scriptRepairSecondLaunch(
  second: FakeHarness,
  taskDir: string,
  goalDir: string,
): void {
  queueDigestSteer(second, digestRepairHandler(goalDir, taskDir));
  second.script(digestScoutTurn(goalDir, 1), {
    when: whenTurn({ step: "digest" }),
  });
  queueTask(second, "beta-2", "beta.txt");
  queueTask(second, "gamma", "gamma.txt");
  queueTask(second, "delta", "delta.txt");
  second.script(techLeadTurn("architect"), {
    when: whenTurn({ step: "techlead" }),
  });
  second.script((req, ctx) => {
    ctx.writeOutcome(outcome({ summary: "goal met", decision: "done" }));
    return fakeTurnResult(req);
  });
}

/** Asserts the repaired resume kept one PM repair turn and landed everything. */
async function expectRepairedResume(
  store: ArtifactStore,
  records: Awaited<ReturnType<KernelRuntime["store"]["listRecords"]>>,
  state: ReturnType<typeof derive>,
): Promise<void> {
  // The resume quarantined the damaged task and hold files and handed the
  // digest to the PM; no architect turn joined the resumed iteration.
  expect(
    records.filter((r) => r.step === "task-quarantine" && r.iteration === 1),
  ).toHaveLength(1);
  expect(
    records.filter((r) => r.step === "hold-quarantine" && r.iteration === 1),
  ).toHaveLength(1);
  expect(
    records.filter((r) => r.step === "digest" && r.iteration === 1),
  ).toHaveLength(1);
  expect(
    records.filter(
      (r) => r.actor === "agent" && r.step === "architect" && r.iteration === 1,
    ).length,
  ).toBe(1);
  // One PM repair turn (the digest steer turn) on top of the first launch's
  // derive PM turn. The tech lead runs before the architect consult even
  // though no open work remained.
  expect(
    records.filter(
      (r) => r.actor === "agent" && r.step === "pm" && r.iteration === 1,
    ),
  ).toHaveLength(2);
  const repair = records.find(
    (r) => r.step === "steer-routes" && r.iteration === 1,
  );
  expect(repair).toBeDefined();
  expect(records.filter((r) => r.step === "techlead")).toHaveLength(1);
  // Dispatch continued: the repaired continuation and its dependents landed.
  expect(state.tasks["beta-2"]!.status).toBe("merged");
  expect(state.tasks.gamma!.status).toBe("merged");
  expect(state.tasks.delta!.status).toBe("merged");
  expect(state.tasks.beta).toBeUndefined();
  expect((await store.readTask("beta-2"))!.source).toMatch(/^steer: digest-1-/);
  expect((await store.readTask("beta-2"))!.replaces).toEqual(["beta"]);
  expect((await store.readTask("gamma"))!.deps).toEqual(["beta-2"]);
  expect(state.goal).toBe("done");
}

describe("resume repair — nothing dispatchable", () => {
  it("repairs unreadable task and hold files with one PM turn and dispatch continues", async () => {
    const { repo, goalDir, taskDir } = await interruptedAfterAlpha();
    try {
      // A damaged task file: the store quarantines beta at launch, so gamma's
      // dep can never land and the resumed iteration has nothing dispatchable.
      fs.writeFileSync(
        path.join(taskDir, "beta.md"),
        "not a task file\n",
        "utf8",
      );
      // An unreadable holds entry: nothing can be scanned from the mailbox.
      // The goal layout may already have created holds as a directory, so
      // remove it first or the file state is unreachable.
      const holdsPath = path.join(goalDir, "mailbox", "holds");
      removeTreeSync(holdsPath);
      fs.writeFileSync(holdsPath, "\nnot a directory\n", "utf8");

      const second = new FakeHarness({ id: "fake" });
      scriptRepairSecondLaunch(second, taskDir, goalDir);

      await expectDispatch(
        0,
        ["run", "--repo", repo.dir, "--goal", "demo", "--iterations", "3"],
        { harnesses: { fake: second } },
      );

      const store = goalStore(goalDir);
      const records = await store.listRecords();
      const state = derive(await store.listTasks(), records);
      await expectRepairedResume(store, records, state);
    } finally {
      repo.cleanup();
    }
  });
});
