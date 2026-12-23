import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import type { Caps } from "../../src/harness/types.js";
import { derive } from "../../src/kernel/derive.js";
import { runPm } from "../../src/kernel/pm.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { simpleTask } from "./e2e-helpers.js";
import { withKernelRoleFallbacks } from "./fake-defaults.js";
import { pmWriteTaskText } from "./pm-reconciliation-helpers.js";
import { makeTestEnv, outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

/** A persisted task file; `revision` marks the rewrite a changed bullet requires. */
function taskFile(slug: string, revision = 0): string {
  const text = simpleTask(slug, `${slug}.txt`);
  return revision > 0
    ? text.replace("source: plan\n", `source: plan\nrevision: ${revision}\n`)
    : text;
}

function runtimeFor(fake: FakeHarness, root: string): KernelRuntime {
  return makeTestEnv(root, {
    fake,
    aliases: { pm: { harness: "fake", model: "fake-pm" } },
  });
}

async function setup(caps?: Partial<Caps>): Promise<{
  root: string;
  runtime: KernelRuntime;
  fake: FakeHarness;
  planPath: string;
}> {
  const root = makeTmp("factory-pm-diff-");
  const fake = withKernelRoleFallbacks(
    new FakeHarness({ id: "fake", ...(caps ? { caps } : {}) }),
  );
  const runtime = runtimeFor(fake, root);
  await runtime.store.ensureLayout();
  return {
    root,
    runtime,
    fake,
    planPath: path.join(runtime.store.goalDir, "plan.md"),
  };
}

async function runDerive(
  runtime: KernelRuntime,
  root: string,
  iteration: number,
): Promise<void> {
  await runPm(runtime, {
    iteration,
    state: derive([], []),
    cwd: root,
  });
}

describe("PM plan diff and session continuity", () => {
  it("shows the plan diff and resumes the compacted PM session on the second derive turn", async () => {
    const { root, runtime, fake, planPath } = await setup();
    try {
      fs.writeFileSync(
        planPath,
        "# Plan\n\n- alpha — Create alpha.\n- gamma — Create gamma.\n",
        "utf8",
      );
      pmWriteTaskText(runtime, taskFile("alpha"));
      pmWriteTaskText(runtime, taskFile("gamma"));
      let firstPrompt = "";
      fake.script((req, ctx) => {
        firstPrompt = promptWithFolder(req);
        ctx.writeOutcome(outcome({ summary: "first derive" }));
        return fakeTurnResult(req);
      });
      await runDerive(runtime, root, 1);
      expect(firstPrompt).not.toMatch(/^added:\s*$/m);
      expect(firstPrompt).not.toMatch(/^changed:\s*$/m);
      expect(firstPrompt).not.toMatch(/^cancelled:\s*$/m);
      const first = (await runtime.store.listRecords())
        .filter((record) => record.step === "pm")
        .at(-1);
      expect(first?.session).toBeDefined();
      expect(fake.compactions.map((ref) => ref.id)).toEqual([
        first!.session!.id,
      ]);

      fs.writeFileSync(
        planPath,
        "# Plan\n\n- alpha — Create alpha revised.\n- beta — Create beta.\ncancelled: gamma — obsolete\n",
        "utf8",
      );
      pmWriteTaskText(runtime, taskFile("alpha", 1));
      pmWriteTaskText(runtime, taskFile("beta"));
      let secondPrompt = "";
      fake.script((req, ctx) => {
        secondPrompt = promptWithFolder(req);
        expect(req.session?.id).toBe(first?.session?.id);
        expect(req.session?.compacted).toBe(true);
        ctx.writeOutcome(outcome({ summary: "second derive" }));
        return fakeTurnResult(req);
      });
      await runDerive(runtime, root, 2);
      expect(secondPrompt).toContain("added:");
      expect(secondPrompt).toContain("- beta — Create beta.");
      expect(secondPrompt).toContain(
        "changed:\n  - alpha — Create alpha revised.",
      );
      expect(secondPrompt).toContain("cancelled:\n  - gamma — obsolete");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("PM session across models", () => {
  for (const resumeAcrossModels of [true, false]) {
    it(`${resumeAcrossModels ? "resumes" : "starts de novo for"} the second derive on another model of one harness`, async () => {
      const { root, runtime, fake, planPath } = await setup({
        resumeAcrossModels,
      });
      try {
        fs.writeFileSync(
          planPath,
          "# Plan\n\n- alpha — Create alpha.\n",
          "utf8",
        );
        pmWriteTaskText(runtime, taskFile("alpha"));
        fake.script((req, ctx) => {
          ctx.writeOutcome(outcome({ summary: "first derive" }));
          return fakeTurnResult(req);
        });
        await runDerive(runtime, root, 1);
        const first = (await runtime.store.listRecords())
          .filter((record) => record.step === "pm")
          .at(-1);

        runtime.configs.run.aliases.pm = {
          harness: "fake",
          model: "fake-pm-strong",
        };
        fake.script((req, ctx) => {
          expect(req.model.id).toBe("fake-pm-strong");
          if (resumeAcrossModels) {
            expect(req.session?.id).toBe(first?.session?.id);
            expect(req.session?.compacted).toBe(true);
          } else {
            expect(req.session).toBeUndefined();
          }
          ctx.writeOutcome(outcome({ summary: "second derive" }));
          return fakeTurnResult(req);
        });
        await runDerive(runtime, root, 2);
        expect(fake.calls.at(-1)?.model.id).toBe("fake-pm-strong");
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });
  }
});

describe("PM plan diff without resume", () => {
  it("starts the second derive de novo on a non-resumable harness and still shows the diff", async () => {
    const { root, runtime, fake, planPath } = await setup({ resume: false });
    try {
      fs.writeFileSync(planPath, "# Plan\n\n- alpha — Create alpha.\n", "utf8");
      pmWriteTaskText(runtime, taskFile("alpha"));
      fake.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "first derive" }));
        return fakeTurnResult(req);
      });
      await runDerive(runtime, root, 1);

      fs.writeFileSync(
        planPath,
        "# Plan\n\n- alpha — Create alpha.\n- beta — Create beta.\n",
        "utf8",
      );
      pmWriteTaskText(runtime, taskFile("beta"));
      let secondPrompt = "";
      fake.script((req, ctx) => {
        secondPrompt = promptWithFolder(req);
        expect(req.session).toBeUndefined();
        ctx.writeOutcome(outcome({ summary: "second derive" }));
        return fakeTurnResult(req);
      });
      await runDerive(runtime, root, 2);
      expect(secondPrompt).toContain("added:");
      expect(secondPrompt).toContain("- beta — Create beta.");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("PM plan diff on a same-iteration re-derive", () => {
  it("shows the added/changed diff when the plan changes between derives in the same iteration", async () => {
    const { root, runtime, fake, planPath } = await setup();
    try {
      fs.writeFileSync(planPath, "# Plan\n\n- alpha — Create alpha.\n", "utf8");
      pmWriteTaskText(runtime, taskFile("alpha"));
      fake.script((req, ctx) => {
        ctx.writeOutcome(outcome({ summary: "first derive" }));
        return fakeTurnResult(req);
      });
      await runDerive(runtime, root, 1);

      fs.writeFileSync(
        planPath,
        "# Plan\n\n- alpha — Create alpha revised.\n- beta — Create beta.\n",
        "utf8",
      );
      pmWriteTaskText(runtime, taskFile("alpha", 1));
      pmWriteTaskText(runtime, taskFile("beta"));
      let secondPrompt = "";
      fake.script((req, ctx) => {
        secondPrompt = promptWithFolder(req);
        ctx.writeOutcome(outcome({ summary: "second derive" }));
        return fakeTurnResult(req);
      });
      await runDerive(runtime, root, 1);
      expect(secondPrompt).toContain("added:");
      expect(secondPrompt).toContain("- beta — Create beta.");
      expect(secondPrompt).toContain(
        "changed:\n  - alpha — Create alpha revised.",
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
