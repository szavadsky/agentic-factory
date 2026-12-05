import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { validateFile } from "../../src/cli/commands.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { loadConfigs } from "../../src/kernel/config.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { noBound } from "../helpers/consult-bound.js";
import { makeTmp } from "../helpers/tmp.js";
import { writeFile } from "../helpers/validate.js";
import { rec, script, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

describe("per-role outcome schemas: flow, upscope, and pre-change derive", () => {
  it("rejects an implementer outcome carrying decision and triggers a repair turn", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      let implCalls = 0;
      let repairPrompt = "";
      harness.script(
        (req, ctx) => {
          implCalls += 1;
          if (implCalls === 1) {
            fs.writeFileSync(path.join(req.cwd!, "a.txt"), "v1\n", "utf8");
            ctx.writeOutcome(
              outcome({
                summary: "implemented",
                changeSummary: "add a.txt",
                decision: "continue",
              }),
            );
          } else {
            repairPrompt = req.prompt;
            ctx.writeOutcome(
              outcome({
                summary: "implemented cleanly",
                changeSummary: "add a.txt",
              }),
            );
          }
          return fakeTurnResult(req);
        },
        {
          when: whenTurn({ slug: "alpha", step: "implement" }),
          fallback: true,
        },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "qa ok",
              qa: { verdict: "accept", findings: [] },
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: "alpha", step: "qa" }) },
      );
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            outcome({
              summary: "approved",
              verdict: "approve",
              changeSummary: "add a.txt",
            }),
          );
          return fakeTurnResult(req);
        },
        { when: whenTurn({ slug: "alpha", step: "review" }) },
      );

      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("alpha", { scope: ["a.txt"] }));
      const result = await runDispatch(runtime, { ...noBound, iteration: 1 });
      expect(result.reason).toBe("boundary");
      expect(implCalls).toBe(2);
      expect(repairPrompt).toContain("decision");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("parks when QA or adjudicator answers upscope: yes", async () => {
    const root = makeTmp("qa-adjudicate-upscope-");
    try {
      const flow = loadConfigs(root).process.flows["implement-review"]!;
      const qaParked = derive(
        [task("t-qa")],
        [
          rec(1, { slug: "t-qa", step: "implement", tree: "t1" }),
          script(2, { slug: "t-qa", step: "checks", ok: true, tree: "t1" }),
          rec(3, {
            slug: "t-qa",
            step: "qa",
            tree: "t1",
            outcome: outcome({
              summary: "needs bigger design",
              qa: { verdict: "accept", findings: [] },
              upscope: "yes",
            }),
          }),
        ],
        { "implement-review": flow },
      );
      expect(qaParked.tasks["t-qa"]?.phase).toBe("parked");
      expect(qaParked.tasks["t-qa"]?.park?.kind).toBe("upscope");
      expect(qaParked.tasks["t-qa"]?.cause?.kind).toBe("upscope");

      const adjFlow = {
        steps: [
          ...flow.steps.slice(0, 3),
          {
            id: "adjudicate",
            prompt: "adjudicator",
            alias: "reviewer",
            adjudicate: "last" as const,
          },
          flow.steps[3]!,
        ],
      };
      const adjParked = derive(
        [task("t-adj")],
        [
          rec(1, { slug: "t-adj", step: "implement", tree: "t1" }),
          script(2, { slug: "t-adj", step: "checks", ok: true, tree: "t1" }),
          rec(3, {
            slug: "t-adj",
            step: "qa",
            tree: "t1",
            outcome: outcome({ qa: { verdict: "accept", findings: [] } }),
          }),
          rec(4, {
            slug: "t-adj",
            step: "review",
            outcome: outcome({ verdict: "changes" }),
          }),
          rec(5, {
            slug: "t-adj",
            step: "adjudicate",
            outcome: outcome({
              summary: "adjudicator sees upscope",
              verdict: "approve",
              upscope: "yes",
            }),
          }),
        ],
        { "implement-review": adjFlow },
      );
      expect(adjParked.tasks["t-adj"]?.phase).toBe("parked");
      expect(adjParked.tasks["t-adj"]?.park?.kind).toBe("upscope");
      expect(adjParked.tasks["t-adj"]?.cause?.kind).toBe("upscope");

      const qaFile = writeFile(
        root,
        "qa/outcome.yaml",
        "status: done\nsummary: too broad\nqa:\n  verdict: accept\n  findings: []\nupscope: yes\n",
      );
      expect(
        (await validateFile(qaFile, { step: "qa", repo: root })).findings,
      ).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("still ingests and derives a pre-change record fixture carrying cross-role and retired fields", async () => {
    const root = makeTmp("pre-change-derive-");
    try {
      const store = createFolderStore(root, undefined, {});
      await store.ensureLayout();
      fs.writeFileSync(
        path.join(root, "tasks", "alpha.md"),
        "---\nslug: alpha\ntitle: Alpha\nkind: development\nflow: implement-review\ndeps: []\nsource: Plan\n---\nWhy: alpha\nDone when: alpha\n",
      );
      const r1 = path.join(root, "records", "00001-i1-alpha-implement-r1");
      fs.mkdirSync(r1, { recursive: true });
      fs.writeFileSync(
        path.join(r1, "started.yaml"),
        yaml.stringify({
          seq: 1,
          iteration: 1,
          slug: "alpha",
          step: "implement",
          round: 1,
          actor: "agent",
          startedAt: new Date(0).toISOString(),
        }),
      );
      fs.writeFileSync(
        path.join(r1, "outcome.yaml"),
        yaml.stringify({
          status: "done",
          summary: "implemented",
          decision: "continue",
          intentStatus: [{ slug: "Alpha", status: "done" }],
          changeSummary: "add alpha",
        }),
      );
      fs.writeFileSync(
        path.join(r1, "end.yaml"),
        yaml.stringify({
          tree: "tree-1",
          commit: "commit-1",
          endedAt: new Date(1000).toISOString(),
        }),
      );

      const records = await store.listRecords();
      expect(records).toHaveLength(1);
      const state = derive(
        await store.listTasks(),
        records,
        loadConfigs(root).process.flows,
      );
      expect(state.tasks.alpha?.status).toBe("ready");
      expect(state.tasks.alpha?.phase).toBe("checks");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
