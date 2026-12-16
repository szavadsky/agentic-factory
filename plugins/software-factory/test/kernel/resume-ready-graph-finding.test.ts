import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { hasUnreadableArtifact } from "../../src/kernel/resume.js";
import { taskStatuses, validateTaskGraph } from "../../src/kernel/tasks.js";
import { expectDispatch } from "./e2e-helpers.js";
import { goalStore } from "./resume-helpers.js";
import {
  checkerTurn,
  interruptedAfterAlpha,
  queueTask,
} from "./resume-repair-helpers.js";
import { whenTurn } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

/**
 * A readable graph finding (here: zeta depends on a missing task, the same
 * class as a stale base edge on a live continuation) is not an unreadable
 * artifact: the resumed iteration dispatches its ready work first, with no
 * digest, PM repair or plan-check turn before the first task turn.
 */
describe("resume repair — readable graph finding", () => {
  it("dispatches ready work before any digest, PM or checker turn", async () => {
    const { repo, goalDir, taskDir } = await interruptedAfterAlpha();
    try {
      fs.writeFileSync(
        path.join(taskDir, "zeta.md"),
        [
          "---",
          "slug: zeta",
          "title: Create zeta",
          "kind: task",
          "flow: implement-review",
          "deps: [missing-task]",
          "scope: [zeta.txt]",
          "source: Milestone 1 / zeta",
          "---",
          "",
          "Create zeta.txt.",
          "",
        ].join("\n"),
        "utf8",
      );

      const store = goalStore(goalDir);
      const beforeRecords = await store.listRecords();
      const beforeTasks = await store.listTasks();
      const before = derive(beforeTasks, beforeRecords);
      expect(before.interrupted).toBe(true);
      expect(before.iteration).toBe(1);
      expect(before.tasks.beta!.status).toBe("ready");
      expect(before.tasks.delta!.status).toBe("ready");
      expect(hasUnreadableArtifact(beforeRecords, 1)).toBe(false);
      expect(
        validateTaskGraph(beforeTasks, {
          status: taskStatuses(before),
        }),
      ).toContain(
        'task "zeta" depends on missing task or milestone "missing-task"',
      );
      const beforeSeq = Math.max(...beforeRecords.map((r) => r.seq));

      const second = new FakeHarness({ id: "fake" });
      queueTask(second, "beta", "beta.txt");
      queueTask(second, "gamma", "gamma.txt");
      queueTask(second, "delta", "delta.txt");
      // Fallbacks only: a repair-first kernel would spend these turns before
      // dispatch and fail the ordering assertions below instead of hanging.
      second.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "digest done" }));
          return fakeTurnResult(req);
        },
        {
          when: whenTurn({ step: "digest" }),
          fallback: true,
        },
      );
      second.script(
        (req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "nothing to repair" }));
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }), fallback: true },
      );
      second.script(checkerTurn("architect"), {
        when: whenTurn({ step: "plancheck" }),
        fallback: true,
      });
      second.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({ summary: "boundary after resume", decision: "blocked" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "architect" }), fallback: true },
      );

      await expectDispatch(
        2,
        ["run", "--repo", repo.dir, "--goal", "demo", "--iterations", "1"],
        { harnesses: { fake: second } },
      );

      const records = await store.listRecords();
      const state = derive(await store.listTasks(), records);
      expect(state.tasks.beta!.status).toBe("merged");
      expect(state.tasks.gamma!.status).toBe("merged");
      expect(state.tasks.delta!.status).toBe("merged");

      const secondLaunch = records.filter((r) => r.seq > beforeSeq);
      // The first agent turn of the relaunch is a task turn; no digest, PM
      // or checker turn precedes it in the resumed iteration.
      const firstAgent = secondLaunch.find((r) => r.actor === "agent");
      expect(firstAgent?.step).toBe("implement");
      const firstTaskSeq = firstAgent!.seq;
      for (const step of ["digest", "pm", "plancheck"]) {
        expect(
          secondLaunch.some(
            (r) =>
              r.actor === "agent" &&
              r.step === step &&
              r.iteration === 1 &&
              r.seq < firstTaskSeq,
          ),
        ).toBe(false);
      }
      expect(
        secondLaunch.some(
          (r) =>
            r.actor === "agent" && r.step === "digest" && r.iteration === 1,
        ),
      ).toBe(false);
    } finally {
      repo.cleanup();
    }
  }, 300_000);
});
