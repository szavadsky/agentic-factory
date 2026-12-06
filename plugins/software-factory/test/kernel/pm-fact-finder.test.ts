import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { recordedConcernId } from "../../src/core/concerns.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { openConcerns } from "../../src/kernel/context-pack.js";
import { partitionConcerns } from "../../src/kernel/context-pack/misc.js";
import { derive } from "../../src/kernel/derive.js";
import { holdsDir } from "../../src/kernel/mailbox.js";
import { runStallPm, unmarkedConcerns } from "../../src/kernel/pm.js";
import { FOLD_VALIDITY_ASK } from "../../src/kernel/pm/concern-fold.js";
import { renderTaskFile } from "../../src/kernel/tasks.js";
import {
  CONCERN_ID,
  CONCERN_TEXT,
  recordConcern,
} from "./concerns-funnel-helpers.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

/** The residual risk the fact-finder's outcome raises: a new concern identity. */
const RESIDUAL_TEXT = "the retry window needs a wider head lookup";
const RESIDUAL_ID = recordedConcernId({ kind: "risk", text: RESIDUAL_TEXT });

const PLAN = `# Goal plan

## m1 — Window work

done: the retry window keeps its head names.
direction: fix the window drop, then harden the lookup.
`;

describe("pm fact-finder", () => {
  it("suppresses the cited concern while the fact-finder runs, then lists its residual outcome", async () => {
    const { repo, goal } = setupFlowRepo({});
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    try {
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "plan.md"),
        PLAN,
        "utf8",
      );
      await writeTask(runtime, task("alpha"));
      await writeTask(runtime, task("beta"));
      await recordConcern(runtime, "beta");
      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: "beta",
          step: "merge",
          round: 1,
          actor: "script",
        },
        { ok: true },
      );
      const state = derive(
        await runtime.store.listTasks(),
        await runtime.store.listRecords(),
        runtime.configs.process.flows,
      );
      harness.script(
        (req, ctx) => {
          fs.writeFileSync(
            path.join(runtime.store.tasksDir, "finder.md"),
            renderTaskFile(
              task("finder", {
                type: "fact-finder",
                milestone: "m1",
                concerns: [CONCERN_ID],
                source: "concern: 1",
                body: `Check whether the retry window needs a decision above.\n${CONCERN_TEXT}\n${FOLD_VALIDITY_ASK}\nDone when: the finding answers it, raising the residual concern when one remains.`,
              }),
            ),
            "utf8",
          );
          ctx.writeOutcome(
            outcome({ summary: "filed a fact-finder for the retry concern" }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ step: "pm" }) },
      );
      const res = await runStallPm(runtime, {
        iteration: 1,
        state,
        slugs: [],
        cwd: runtime.paths.goalCheckout,
      });
      expect(res).toEqual({ continued: [], left: [] });
      expect(
        fs.existsSync(path.join(holdsDir(runtime.store), `${CONCERN_ID}.yaml`)),
      ).toBe(false);

      const filed = await runtime.store.listTasks();
      const filedRecords = await runtime.store.listRecords();
      expect(openConcerns(filedRecords, filed)).toEqual([]);
      const pack = partitionConcerns(filedRecords, { tasks: filed });
      expect(pack.open).toEqual([]);
      expect(pack.handled).toEqual([
        { id: CONCERN_ID, text: CONCERN_TEXT, how: "folded into finder" },
      ]);
      expect(await unmarkedConcerns(runtime)).toEqual([]);

      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: "alpha",
          step: "implement",
          round: 1,
          actor: "agent",
        },
        { ok: true, outcome: outcome({ summary: "alpha progresses" }) },
      );
      expect(
        openConcerns(
          await runtime.store.listRecords(),
          await runtime.store.listTasks(),
        ),
      ).toEqual([]);
      expect(await unmarkedConcerns(runtime)).toEqual([]);

      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: "finder",
          step: "implement",
          round: 1,
          actor: "agent",
        },
        {
          ok: true,
          outcome: outcome({
            summary: "the window needs a wider lookup",
            concerns: [
              { kind: "risk", calibration: "architect", text: RESIDUAL_TEXT },
            ],
          }),
        },
      );
      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: "finder",
          step: "finish",
          round: 1,
          actor: "script",
        },
        { ok: true },
      );
      expect(
        (await unmarkedConcerns(runtime)).map((concern) => concern.id),
      ).toEqual([RESIDUAL_ID]);
      expect(
        openConcerns(
          await runtime.store.listRecords(),
          await runtime.store.listTasks(),
        ).map((concern) => concern.id),
      ).toEqual([RESIDUAL_ID]);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
