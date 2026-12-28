import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { makeCause } from "../../src/kernel/cause.js";
import { derive } from "../../src/kernel/derive.js";
import { runPm } from "../../src/kernel/pm.js";
import { planBulletEditFindings } from "../../src/kernel/pm/plan-bullets.js";
import { parseTaskFile, renderTaskFile } from "../../src/kernel/tasks.js";
import { deriveState as freshState } from "./helpers.js";
import { simpleTask } from "./e2e-helpers.js";
import {
  pmSetup,
  pmWriteTaskText,
  pmValidateRejections as rejections,
  readTaskFile as readTask,
  taskFilePath as taskPath,
} from "./pm-reconciliation-helpers.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { outcome } from "./test-env.js";

const PLAN_V1 = "# Plan\n\n- alpha — Create alpha.\n  - order: at once.\n";

/** Derives `files` under `plan` in iteration 1, leaving its baseline stored. */
async function derivedFixture(plan: string, files: Record<string, string>) {
  const setup = await pmSetup();
  fs.writeFileSync(setup.planPath, plan, "utf8");
  setup.fake.script((req, ctx) => {
    for (const [slug, text] of Object.entries(files)) {
      fs.writeFileSync(taskPath(setup.runtime, slug), text, "utf8");
    }
    ctx.writeOutcome(outcome({ summary: "derived" }));
    return fakeTurnResult(req);
  });
  const first = await runPm(setup.runtime, {
    iteration: 1,
    state: derive([], []),
    cwd: setup.root,
  });
  expect(first.status).toBe("done");
  return setup;
}

describe("derive write proof", () => {
  it("returns a missing new task alone, keeps sound edits, and advances once corrected", async () => {
    const { root, runtime, fake, planPath } = await derivedFixture(PLAN_V1, {
      alpha: simpleTask("alpha", "alpha.txt"),
    });
    fs.writeFileSync(
      planPath,
      `${PLAN_V1}- beta — Create beta.\n  - order: at once.\n`,
      "utf8",
    );
    let calls = 0;
    fake.script(
      (req, ctx) => {
        calls += 1;
        if (calls === 1) {
          // Summarizes done and edits alpha validly, but never writes beta.
          const file = taskPath(runtime, "alpha");
          fs.writeFileSync(
            file,
            fs
              .readFileSync(file, "utf8")
              .replace("Create alpha.txt.", "Update alpha.txt."),
            "utf8",
          );
        } else {
          pmWriteTaskText(runtime, simpleTask("beta", "beta.txt"));
        }
        ctx.writeOutcome(outcome({ summary: "filed" }));
        return fakeTurnResult(req);
      },
      { fallback: true },
    );
    const result = await runPm(runtime, {
      iteration: 2,
      state: await freshState(runtime),
      cwd: root,
    });
    expect(result.status).toBe("done");
    expect(calls).toBe(2);
    const failed = await rejections(runtime);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toContain('task \\"beta\\" has no file persisted');
    expect(failed[0]).not.toContain("tasks/alpha.md");
    // Per-item rejection: the sound edit to alpha stands while beta is returned.
    expect(readTask(runtime, "alpha").body).toContain("Update alpha.txt.");
    expect(readTask(runtime, "beta").body).toContain("Create beta.txt.");
    expect(
      await planBulletEditFindings(
        runtime,
        await runtime.store.listTasks(),
        await freshState(runtime),
      ),
    ).toEqual([]);
  });

  it("returns a stale changed brief to the PM despite a refreshed design excerpt", async () => {
    const designTask = (body: string) =>
      simpleTask("alpha", "alpha.txt", { body }).replace(
        "source: plan",
        'design: ["Design"]\nsource: plan',
      );
    const planV1 =
      "# Plan\n\n## Design\n\nThe original design.\n\n- alpha — Create alpha.\n  - order: at once.\n";
    const { root, runtime, fake, planPath } = await derivedFixture(planV1, {
      alpha: designTask("Why: alpha."),
    });
    fs.writeFileSync(
      planPath,
      planV1
        .replace("The original design.", "The revised design.")
        .replace("Create alpha.", "Create alpha very well."),
      "utf8",
    );
    let calls = 0;
    fake.script(
      (req, ctx) => {
        calls += 1;
        if (calls === 2) {
          const file = taskPath(runtime, "alpha");
          const current = parseTaskFile(
            fs.readFileSync(file, "utf8"),
            "alpha",
            runtime.configs.process.taskTypes,
          );
          fs.writeFileSync(
            file,
            renderTaskFile({
              ...current,
              revision: 1,
              body: current.body.replace(
                "Why: alpha.",
                "Why: alpha, very well.",
              ),
            }),
            "utf8",
          );
        }
        ctx.writeOutcome(outcome({ summary: "filed" }));
        return fakeTurnResult(req);
      },
      { fallback: true },
    );
    const result = await runPm(runtime, {
      iteration: 2,
      state: await freshState(runtime),
      cwd: root,
    });
    expect(result.status).toBe("done");
    expect(calls).toBe(2);
    const failed = await rejections(runtime);
    expect(failed).toHaveLength(1);
    expect(failed[0]).toContain(
      'task \\"alpha\\" bullet was edited in place without a revision bump',
    );
    const alpha = readTask(runtime, "alpha");
    expect(alpha.revision).toBe(1);
    expect(alpha.body).toContain("The revised design.");
    expect(alpha.body).toContain("Why: alpha, very well.");
    expect(
      await planBulletEditFindings(
        runtime,
        await runtime.store.listTasks(),
        await freshState(runtime),
      ),
    ).toEqual([]);
  });

  it("accepts a deps-only application without a revision bump and advances it", async () => {
    const planV1 =
      "# Plan\n\n- alpha — Create alpha.\n  - order: at once.\n- beta — Create beta.\n  - order: at once.\n- gamma — Create gamma.\n  - order: at once.\n";
    const { root, runtime, fake, planPath } = await derivedFixture(planV1, {
      alpha: simpleTask("alpha", "alpha.txt"),
      beta: simpleTask("beta", "beta.txt", { deps: ["alpha"] }),
      gamma: simpleTask("gamma", "gamma.txt"),
    });
    fs.writeFileSync(
      planPath,
      planV1.replace(
        "beta.\n  - order: at once.",
        "beta.\n  - order: after gamma.",
      ),
      "utf8",
    );
    let calls = 0;
    fake.script((req, ctx) => {
      calls += 1;
      const file = taskPath(runtime, "beta");
      fs.writeFileSync(
        file,
        fs.readFileSync(file, "utf8").replace("deps: [alpha]", "deps: [gamma]"),
        "utf8",
      );
      ctx.writeOutcome(outcome({ summary: "deps updated" }));
      return fakeTurnResult(req);
    });
    const result = await runPm(runtime, {
      iteration: 2,
      state: await freshState(runtime),
      cwd: root,
    });
    expect(result.status).toBe("done");
    expect(calls).toBe(1);
    expect(readTask(runtime, "beta").deps).toEqual(["gamma"]);
    expect(readTask(runtime, "beta").revision).toBe(0);
    expect(
      await planBulletEditFindings(
        runtime,
        await runtime.store.listTasks(),
        await freshState(runtime),
      ),
    ).toEqual([]);
  });

  it("does not demand a revision from a parked predecessor's changed bullet", async () => {
    const planV1 =
      "# Plan\n\n- alpha — Create alpha.\n  - order: at once.\n- beta — Create beta.\n  - order: at once.\n";
    const { root, runtime, fake, planPath } = await pmSetup();
    fs.writeFileSync(planPath, planV1, "utf8");
    fs.writeFileSync(
      taskPath(runtime, "alpha"),
      simpleTask("alpha", "alpha.txt"),
      "utf8",
    );
    fs.writeFileSync(
      taskPath(runtime, "beta"),
      simpleTask("beta", "beta.txt").replace(
        "source: plan",
        "base: alpha\nsource: plan",
      ),
      "utf8",
    );
    await runtime.store.iterations.write(
      1,
      "plan-bullets.json",
      `${JSON.stringify(
        {
          plans: {
            "plan.md": {
              alpha: "- alpha — Create alpha.\n  - order: at once.",
              beta: "- beta — Create beta.\n  - order: at once.",
            },
          },
          revisions: { alpha: 0, beta: 0 },
        },
        null,
        2,
      )}\n`,
    );
    await runtime.store.appendRecord(
      {
        iteration: 1,
        slug: "alpha",
        step: "implement",
        round: 1,
        actor: "agent",
      },
      { ok: true },
    );
    await runtime.store.appendRecord(
      scriptMeta(1, "park", { slug: "alpha", round: 1, revision: 0 }),
      { ok: true, cause: makeCause("failed", "runner crashed") },
    );
    fs.writeFileSync(
      planPath,
      planV1.replace("Create alpha.", "Create alpha very well."),
      "utf8",
    );
    let calls = 0;
    fake.script(
      (req, ctx) => {
        calls += 1;
        ctx.writeOutcome(outcome({ summary: "nothing to derive" }));
        return fakeTurnResult(req);
      },
      { fallback: true },
    );
    const result = await runPm(runtime, {
      iteration: 2,
      state: await freshState(runtime),
      cwd: root,
    });
    expect(result.status).toBe("done");
    expect(calls).toBe(1);
    expect(await rejections(runtime)).toEqual([]);
  });
});
