import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { validateFile } from "../../src/cli/commands.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { taskWorktreePath } from "../../src/kernel/worktree/names.js";
import { promptVars } from "../../src/kernel/flow-context.js";
import { task } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  scriptStallLeave,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { runDispatchScenario, scriptPmNote } from "./scenario-helpers.js";

function writeClass(goalDir: string, text: string): void {
  fs.writeFileSync(path.join(goalDir, "class.yaml"), text, "utf8");
}

function readClass(goalDir: string): unknown {
  return yaml.parse(fs.readFileSync(path.join(goalDir, "class.yaml"), "utf8"));
}

function scriptReviewApprove(harness: FakeHarness, upscopeText?: string): void {
  harness.script((req, ctx) => {
    ctx.writeOutcome({
      ending: {
        ending: "integrate",
        ...(upscopeText ? { upscope: upscopeText } : {}),
      },
      summary: "looks right",
      verdict: "approve",
      changeSummary: "add task.txt",
      concerns: [],
      forward: [],
    });
    return fakeTurnResult(req);
  });
}

/** The CLI self-check of a review ending against the review record's own turn. */
async function selfCheckReviewUpscope(
  repo: string,
  recordsDir: string,
  upscopeText?: string,
): Promise<string[]> {
  const record = fs
    .readdirSync(recordsDir)
    .find((name) => name.includes("-review-"));
  const file = path.join(recordsDir, record!, "outcome.yaml");
  const ending = upscopeText
    ? `ending:\n  ending: integrate\n  upscope: ${upscopeText}\n`
    : "ending:\n  ending: integrate\n";
  fs.writeFileSync(
    file,
    `${ending}summary: s\nverdict: approve\nchangeSummary: c\n`,
    "utf8",
  );
  return (await validateFile(file, { repo })).findings;
}

describe("standalone upscope", () => {
  it("keeps the normal verdict path on review integrate without upscope", async () => {
    await runDispatchScenario({
      tasks: [task("solo", { scope: ["task.txt"] })],
      script: (harness) => {
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
          ctx.writeOutcome({
            ending: { ending: "integrate" },
            summary: "implemented",
            changeSummary: "add task.txt",
            concerns: [],
            forward: [],
          });
          return fakeTurnResult(req);
        });
        harness.script((req, ctx) => {
          ctx.writeOutcome({
            ending: { ending: "integrate" },
            summary: "looks right",
            verdict: "approve",
            changeSummary: "add task.txt",
            concerns: [],
            forward: [],
          });
          return fakeTurnResult(req);
        });
      },
      prime: (_runtime, { goalDir }) =>
        writeClass(goalDir, "class: task\nslug: solo\n"),
      assert: async ({ dispatch, goalDir, state, repo, recordsDir }) => {
        expect(dispatch.reason).toBe("boundary");

        expect(state.tasks.solo!.status).toBe("merged");
        expect(readClass(goalDir)).toEqual({ class: "task", slug: "solo" });
        expect(await selfCheckReviewUpscope(repo.dir, recordsDir)).toEqual([]);
      },
    });
  });

  it("merges a planned task with ending.upscope and records the remainder", async () => {
    await runDispatchScenario({
      tasks: [task("planned", { scope: ["task.txt"] })],
      script: (harness) => {
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
          ctx.writeOutcome({
            ending: { ending: "integrate" },
            summary: "implemented",
            changeSummary: "add task.txt",
            concerns: [],
            forward: [],
          });
          return fakeTurnResult(req);
        });
        scriptReviewApprove(harness, "remainder outside seam");
        scriptPmNote(harness);
      },
      prime: (runtime) => {
        const vars = promptVars(
          runtime,
          task("planned", { scope: ["task.txt"] }),
          "/worktrees/demo-tasks/planned",
          [],
          1,
          runtime.configs.process.flows["implement-review"]!,
        );
        expect(vars.upscope_ask).toBe("");
      },
      assert: async ({ dispatch, records, state, repo, recordsDir }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(state.tasks.planned?.status).toBe("merged");
        const remainders = records.filter((r) => r.step === "upscope-concern");
        expect(remainders).toHaveLength(1);
        expect(remainders[0]?.outcome?.concerns[0]?.text).toContain(
          "remainder outside seam",
        );
        expect(
          await selfCheckReviewUpscope(
            repo.dir,
            recordsDir,
            "remainder outside seam",
          ),
        ).toEqual([]);
      },
    });
  });

  it("merges the part without a class rewrite when class.yaml is missing", async () => {
    await runDispatchScenario({
      tasks: [task("solo", { scope: ["task.txt"] })],
      script: (harness) => {
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
          ctx.writeOutcome({
            ending: {
              ending: "integrate",
              upscope: "needs architecture input",
            },
            summary: "needs architecture input",
            changeSummary: "add task.txt",
            concerns: [],
            forward: [],
          });
          return fakeTurnResult(req);
        });
        scriptReviewApprove(harness);
        scriptPmNote(harness);
      },
      assert: ({ dispatch, goalDir, records, state }) => {
        expect(dispatch).toMatchObject({ reason: "boundary" });
        expect(state.tasks.solo!.status).toBe("merged");

        // An upscope is not a park: the reviewed part lands.
        const parks = records.filter(
          (r) => r.slug === "solo" && r.step === "park",
        );
        expect(parks).toHaveLength(0);

        const concerns = records.filter(
          (r) => r.slug === "solo" && r.step === "upscope-concern",
        );
        expect(concerns).toHaveLength(1);
        expect(concerns[0]?.outcome?.concerns[0]?.text).toContain(
          "needs architecture input",
        );
        expect(fs.existsSync(path.join(goalDir, "class.yaml"))).toBe(false);
      },
    });
  });

  it("refuses dispatch when class.yaml is invalid", async () => {
    const { repo, goal, goalDir } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
        ctx.writeOutcome({
          ending: {
            ending: "integrate",
            upscope: "needs architecture input",
          },
          summary: "needs architecture input",
          concerns: [],
          forward: [],
        });
        return fakeTurnResult(req);
      });
      scriptStallLeave(harness, ["solo"]);

      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("solo", { scope: ["task.txt"] }));

      // An invalid class.yaml throws at admission, before any turn or
      // outcome settle: dispatch's firewall, not the upscope raise.
      fs.writeFileSync(
        path.join(goalDir, "class.yaml"),
        "class: nope\n",
        "utf8",
      );

      await expect(runDispatch(runtime, { iteration: 1 })).rejects.toThrow(
        "class.yaml is invalid",
      );
      expect(fs.readFileSync(path.join(goalDir, "class.yaml"), "utf8")).toBe(
        "class: nope\n",
      );
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("merges the part when the class is already bigger", async () => {
    await runDispatchScenario({
      tasks: [task("planned", { scope: ["task.txt"] })],
      script: (harness) => {
        harness.script((req, ctx) => {
          fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
          ctx.writeOutcome({
            ending: {
              ending: "integrate",
              upscope: "needs architecture input",
            },
            summary: "needs architecture input",
            changeSummary: "add task.txt",
            concerns: [],
            forward: [],
          });
          return fakeTurnResult(req);
        });
        scriptReviewApprove(harness);
        scriptPmNote(harness);
      },
      prime: (_runtime, { goalDir }) => writeClass(goalDir, "class: bigger\n"),
      assert: ({ dispatch, goalDir, records, state }) => {
        expect(dispatch).toMatchObject({ reason: "boundary" });
        expect(state.tasks.planned!.status).toBe("merged");

        // An upscope is not a park: the reviewed part lands.
        const parks = records.filter(
          (r) => r.slug === "planned" && r.step === "park",
        );
        expect(parks).toHaveLength(0);

        expect(readClass(goalDir)).toEqual({ class: "bigger" });
      },
    });
  });
});

describe("standalone reviewer-less upscope", () => {
  it("asks a reviewer-less flow's last agent and escalates on upscope=yes", async () => {
    let prompt = "";
    let worktree = "";
    const solo = task("solo", { flow: "just-implement" });
    await runDispatchScenario({
      repo: { classYaml: "class: trivial\nslug: solo\n" },
      tasks: [solo],
      script: (harness) => {
        harness.script((req, ctx) => {
          prompt = promptWithFolder(req);
          // A trivial turn keeps the front session's cwd; the work goes to the
          // task's own worktree.
          fs.writeFileSync(path.join(worktree, "task.txt"), "v1\n", "utf8");
          ctx.writeOutcome({
            ending: {
              ending: "integrate",
              upscope: "needs an architect: two seams, not one",
            },
            summary: "needs an architect: two seams, not one",
            changeSummary: "add task.txt",
            concerns: [],
            forward: [],
          });
          return fakeTurnResult(req);
        });
        scriptPmNote(harness);
      },
      prime: async (runtime, { goalDir }) => {
        worktree = taskWorktreePath(runtime, "solo");
        // A trivial task implements in the front's session, so the front record
        // must carry the session the implement turn resumes.
        await runtime.store.appendRecord(
          {
            iteration: 1,
            step: "front",
            round: 1,
            actor: "agent",
            alias: "front",
            model: { id: "fake-front" },
          },
          {
            session: {
              harness: "fake",
              id: "front-solo",
              cwd: goalDir,
              model: { id: "fake-front" },
              lastRequestStartedAt: new Date().toISOString(),
              retentionTier: "short",
              compacted: false,
            },
          },
        );
        const records = await runtime.store.listRecords();
        const pack = path.join(goalDir, "iterations/1/context-pack.md");

        // Only the flow's last agent is asked: the same standalone task in a
        // review flow asks the reviewer, while its implementer gets no ask.
        const reviewFlow = runtime.configs.process.flows["implement-review"]!;
        expect(
          promptVars(
            runtime,
            solo,
            "/worktrees/demo-tasks/solo",
            records,
            1,
            reviewFlow,
            undefined,
            "implement",
          ).upscope_ask,
        ).toBe("");
        expect(
          promptVars(
            runtime,
            solo,
            "/worktrees/demo-tasks/solo",
            records,
            1,
            reviewFlow,
            undefined,
            "review",
          ).upscope_ask,
        ).toContain(pack);
        // A last agent whose schema takes no `upscope` is not asked for one.
        expect(
          promptVars(
            runtime,
            solo,
            "/worktrees/demo-tasks/solo",
            records,
            1,
            {
              steps: [
                { id: "note", prompt: "implementer", alias: "implementer" },
              ],
            },
            undefined,
            "note",
          ).upscope_ask,
        ).toBe("");
      },
      assert: ({ dispatch, goalDir, records, state }) => {
        expect(dispatch).toMatchObject({ reason: "boundary" });

        const pack = path.join(goalDir, "iterations/1/context-pack.md");
        expect(prompt).toContain(pack);
        expect(prompt).toContain("ending: integrate");

        expect(state.tasks.solo!.status).toBe("merged");

        // An upscope is not a park: the reviewed part lands.
        const parks = records.filter(
          (r) => r.slug === "solo" && r.step === "park",
        );
        expect(parks).toHaveLength(0);

        const concerns = records.filter(
          (r) => r.slug === "solo" && r.step === "upscope-concern",
        );
        expect(concerns).toHaveLength(1);
        expect(concerns[0]?.outcome?.concerns[0]?.text).toContain("two seams");

        expect(readClass(goalDir)).toEqual({ class: "bigger" });
      },
    });
  });

  it("does not escalate a reviewer-less standalone task when a repair round clears an earlier upscope", async () => {
    let worktree = "";
    let attempts = 0;
    const solo = task("solo", { flow: "just-implement" });
    await runDispatchScenario({
      repo: {
        classYaml: "class: trivial\nslug: solo\n",
        gates: [
          {
            id: "check",
            command:
              'test -f fixed.txt && echo ok || (echo "missing fixed.txt"; exit 1)',
          },
        ],
      },
      tasks: [solo],
      script: (harness) => {
        harness.script(
          (req, ctx) => {
            attempts += 1;
            if (attempts === 1) {
              fs.writeFileSync(path.join(worktree, "task.txt"), "v1\n", "utf8");
              ctx.writeOutcome({
                ending: {
                  ending: "integrate",
                  upscope: "initial guess: too big",
                },
                summary: "initial guess: too big",
                changeSummary: "add task.txt",
                concerns: [],
                forward: [],
              });
            } else {
              fs.writeFileSync(
                path.join(worktree, "fixed.txt"),
                "ok\n",
                "utf8",
              );
              ctx.writeOutcome({
                ending: { ending: "integrate" },
                summary: "completed inside seam",
                changeSummary: "add fixed.txt",
                concerns: [],
                forward: [],
              });
            }
            return fakeTurnResult(req);
          },
          { fallback: true },
        );
      },
      prime: async (runtime, { goalDir }) => {
        worktree = taskWorktreePath(runtime, "solo");
        await runtime.store.appendRecord(
          {
            iteration: 1,
            step: "front",
            round: 1,
            actor: "agent",
            alias: "front",
            model: { id: "fake-front" },
          },
          {
            session: {
              harness: "fake",
              id: "front-solo",
              cwd: goalDir,
              model: { id: "fake-front" },
              lastRequestStartedAt: new Date().toISOString(),
              retentionTier: "short",
              compacted: false,
            },
          },
        );
      },
      assert: ({ dispatch, goalDir, records, state }) => {
        expect(dispatch).toMatchObject({ reason: "boundary" });
        expect(attempts).toBe(2);
        expect(state.tasks.solo?.status).toBe("merged");
        expect(
          records.filter(
            (r) => r.slug === "solo" && r.step === "upscope-concern",
          ),
        ).toEqual([]);
        expect(readClass(goalDir)).toEqual({
          class: "trivial",
          slug: "solo",
        });
      },
    });
  });
});
