import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { reduceTask } from "../../src/kernel/derive-task-reduce.js";
import { OUTCOME_SCHEMAS } from "../../src/kernel/outcome-schemas.js";
import type { FlowDefinition } from "../../src/kernel/types.js";
import { rec, task } from "./helpers.js";
import { whenTurn } from "./s2-helpers.js";
import { runDispatchScenario } from "./scenario-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

function validateFlow(
  iterateAuthor: boolean,
  implementChangeRequests?: number,
): Record<string, FlowDefinition> {
  return {
    "implement-review": {
      steps: [
        {
          id: "implement",
          prompt: "implementer",
          schema: "implement",
          alias: "implementer",
          ...(implementChangeRequests !== undefined
            ? { changeRequests: implementChangeRequests }
            : {}),
        },
        {
          id: "review",
          prompt: "reviewer",
          alias: "reviewer",
          review: true,
          changeRequests: 2,
        },
        {
          id: "review2",
          prompt: "reviewer",
          alias: "reviewer",
          review: true,
          changeRequests: 2,
        },
        {
          id: "adjudicate",
          prompt: "adjudicator",
          alias: "reviewer",
          adjudicate: "all",
          iterateAuthor,
        },
        { id: "resolve", prompt: "steward", alias: "steward" },
      ],
    },
  };
}

function validateDefinition(iterateAuthor: boolean): FlowDefinition {
  return validateFlow(iterateAuthor)["implement-review"]!;
}

describe("review findings validate: schemas", () => {
  it("rejects findings on implement and accepts them on review and adjudication", () => {
    const withFindings = {
      ending: { ending: "integrate" },
      summary: "ok",
      concerns: [],
      forward: [],
      findings: ["src/a.ts:1 needs a guard"],
    };
    expect(() =>
      OUTCOME_SCHEMAS.implement.parse({ ...withFindings, verdict: undefined }),
    ).toThrow();
    expect(
      OUTCOME_SCHEMAS.review.parse({ ...withFindings, verdict: "changes" }),
    ).toMatchObject({ findings: ["src/a.ts:1 needs a guard"] });
    expect(
      OUTCOME_SCHEMAS.adjudication.parse({
        ...withFindings,
        verdict: "changes",
      }),
    ).toMatchObject({ findings: ["src/a.ts:1 needs a guard"] });
  });
});

describe("review findings validate: dispatch", () => {
  it("never launches the adjudicator when neither review reports findings", async () => {
    let adjudications = 0;
    await runDispatchScenario({
      repo: { process: { flows: validateFlow(true) } },
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => {
        harness.script(
          (req, ctx) => {
            fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "v1",
                changeSummary: "add task.txt",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "implement" }) },
        );
        for (const step of ["review", "review2"]) {
          harness.script(
            (_req, ctx) => {
              ctx.writeOutcome(
                outcome({
                  ending: { ending: "integrate" },
                  summary: "clean",
                  verdict: "approve",
                  changeSummary: `approve ${step}`,
                }),
              );
              return fakeTurnResult(_req);
            },
            { when: whenTurn({ step }) },
          );
        }
        harness.script(
          (req, ctx) => {
            adjudications += 1;
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "should not run",
                verdict: "approve",
                changeSummary: "no adjudication",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "adjudicate" }) },
        );
      },
      assert: ({ dispatch, records }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(adjudications).toBe(0);
        expect(
          records.some((r) => r.slug === "task" && r.step === "adjudicate"),
        ).toBe(false);
      },
    });
  });

  it("launches the adjudicator once with both outcomes when both report findings", async () => {
    let adjudications = 0;
    let adjudicatorPrompt = "";
    await runDispatchScenario({
      repo: { process: { flows: validateFlow(true) } },
      tasks: [task("task", { scope: ["task.txt"] })],
      script: (harness) => {
        harness.script(
          (req, ctx) => {
            fs.writeFileSync(path.join(req.cwd!, "task.txt"), "v1\n", "utf8");
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "v1",
                changeSummary: "add task.txt",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "implement" }) },
        );
        harness.script(
          (_req, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "first review",
                verdict: "changes",
                findings: ["task.txt:1 first wants v2"],
                changeSummary: "first findings",
              }),
            );
            return fakeTurnResult(_req);
          },
          { when: whenTurn({ step: "review" }) },
        );
        harness.script(
          (_req, ctx) => {
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "second review",
                verdict: "changes",
                findings: ["task.txt:1 second wants a test"],
                changeSummary: "second findings",
              }),
            );
            return fakeTurnResult(_req);
          },
          { when: whenTurn({ step: "review2" }) },
        );
        harness.script(
          (req, ctx) => {
            adjudications += 1;
            adjudicatorPrompt = promptWithFolder(req);
            ctx.writeOutcome(
              outcome({
                ending: { ending: "integrate" },
                summary: "merged",
                verdict: "approve",
                findings: [],
                changeSummary: "merge findings",
              }),
            );
            return fakeTurnResult(req);
          },
          { when: whenTurn({ step: "adjudicate" }) },
        );
      },
      assert: ({ dispatch }) => {
        expect(dispatch.reason).toBe("boundary");
        expect(adjudications).toBe(1);
        expect(adjudicatorPrompt).toContain("task.txt:1 first wants v2");
        expect(adjudicatorPrompt).toContain("task.txt:1 second wants a test");
      },
    });
  });
});

describe("review findings validate: reduce", () => {
  it("does not rewind on surviving findings with iterateAuthor false", () => {
    const flow = validateDefinition(false);
    const file = task("task", { scope: ["task.txt"] });
    const records = [
      rec(1, { slug: "task", step: "implement", round: 1 }),
      rec(2, {
        slug: "task",
        step: "review",
        round: 1,
        launchKind: "change-request",
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "first",
          verdict: "changes",
          findings: ["task.txt:1 first"],
          changeSummary: "first",
        }),
      }),
      rec(3, {
        slug: "task",
        step: "review2",
        round: 1,
        launchKind: "change-request",
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "second",
          verdict: "changes",
          findings: ["task.txt:1 second"],
          changeSummary: "second",
        }),
      }),
      rec(4, {
        slug: "task",
        step: "adjudicate",
        round: 1,
        launchKind: "change-request",
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "surviving",
          verdict: "changes",
          findings: ["task.txt:1 merged"],
          changeSummary: "merged",
        }),
      }),
    ];
    const reduced = reduceTask(file, records, flow);
    expect(reduced.phase).toBe("merge");
    expect(reduced.round).toBe(1);
    expect(reduced.launches["implement"]?.changeRequests ?? 0).toBe(0);
  });

  it("spends the author's bound and no review round with iterateAuthor true", () => {
    const flow = validateDefinition(true);
    const file = task("task", { scope: ["task.txt"] });
    const first = reduceTask(
      file,
      [
        rec(1, { slug: "task", step: "implement", round: 1 }),
        rec(2, {
          slug: "task",
          step: "review",
          round: 1,
          launchKind: "change-request",
          outcome: outcome({
            ending: { ending: "integrate" },
            summary: "first",
            verdict: "changes",
            findings: ["task.txt:1 first"],
            changeSummary: "first",
          }),
        }),
      ],
      flow,
    );
    expect(first.phase).toBe("review2");
    const reduced = reduceTask(
      file,
      [
        rec(1, { slug: "task", step: "implement", round: 1 }),
        rec(2, {
          slug: "task",
          step: "review",
          round: 1,
          launchKind: "change-request",
          outcome: outcome({
            ending: { ending: "integrate" },
            summary: "first",
            verdict: "changes",
            findings: ["task.txt:1 first"],
            changeSummary: "first",
          }),
        }),
        rec(3, {
          slug: "task",
          step: "review2",
          round: 1,
          launchKind: "change-request",
          outcome: outcome({
            ending: { ending: "integrate" },
            summary: "second",
            verdict: "changes",
            findings: ["task.txt:1 second"],
            changeSummary: "second",
          }),
        }),
        rec(4, {
          slug: "task",
          step: "adjudicate",
          round: 1,
          launchKind: "change-request",
          outcome: outcome({
            ending: { ending: "integrate" },
            summary: "surviving",
            verdict: "changes",
            findings: ["task.txt:1 merged"],
            changeSummary: "merged",
          }),
        }),
      ],
      flow,
    );
    expect(reduced.phase).toBe("implement");
    expect(reduced.round).toBe(2);
    expect(reduced.launches["implement"]?.changeRequests).toBe(1);
    expect(reduced.launches["review"]?.changeRequests ?? 0).toBe(0);
    expect(reduced.launches["review2"]?.changeRequests ?? 0).toBe(0);
  });

  it("proceeds past the step once the author bound is spent", () => {
    const flow = validateFlow(true, 1)["implement-review"]!;
    const file = task("task", { scope: ["task.txt"] });
    const changes = (summary: string) =>
      outcome({
        ending: { ending: "integrate" },
        summary,
        verdict: "changes",
        findings: ["task.txt:1 merged"],
        changeSummary: "merged",
      });
    const cycle = (round: number, seq: number) => [
      rec(seq, { slug: "task", step: "implement", round }),
      rec(seq + 1, {
        slug: "task",
        step: "review",
        round,
        launchKind: "change-request",
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "first",
          verdict: "changes",
          findings: ["task.txt:1 first"],
          changeSummary: "first",
        }),
      }),
      rec(seq + 2, {
        slug: "task",
        step: "review2",
        round,
        launchKind: "change-request",
        outcome: outcome({
          ending: { ending: "integrate" },
          summary: "second",
          verdict: "changes",
          findings: ["task.txt:1 second"],
          changeSummary: "second",
        }),
      }),
      rec(seq + 3, {
        slug: "task",
        step: "adjudicate",
        round,
        launchKind: "change-request",
        outcome: changes("surviving"),
      }),
    ];
    const first = reduceTask(file, cycle(1, 1), flow);
    expect(first.phase).toBe("implement");
    expect(first.round).toBe(2);
    expect(first.launches["implement"]?.changeRequests).toBe(1);
    const reduced = reduceTask(file, [...cycle(1, 1), ...cycle(2, 5)], flow);
    expect(reduced.phase).toBe("merge");
    expect(reduced.round).toBe(2);
    expect(reduced.launches["implement"]?.changeRequests).toBe(1);
  });

  it("still lands the author's last allowed iteration", () => {
    const flow = validateFlow(true, 1)["implement-review"]!;
    const file = task("task", { scope: ["task.txt"] });
    const reduced = reduceTask(
      file,
      [
        rec(1, { slug: "task", step: "implement", round: 1 }),
        rec(2, {
          slug: "task",
          step: "review",
          round: 1,
          launchKind: "change-request",
          outcome: outcome({
            ending: { ending: "integrate" },
            summary: "first",
            verdict: "changes",
            findings: ["task.txt:1 first"],
            changeSummary: "first",
          }),
        }),
        rec(3, {
          slug: "task",
          step: "review2",
          round: 1,
          launchKind: "change-request",
          outcome: outcome({
            ending: { ending: "integrate" },
            summary: "second",
            verdict: "changes",
            findings: ["task.txt:1 second"],
            changeSummary: "second",
          }),
        }),
        rec(4, {
          slug: "task",
          step: "adjudicate",
          round: 1,
          launchKind: "change-request",
          outcome: outcome({
            ending: { ending: "integrate" },
            summary: "surviving",
            verdict: "changes",
            findings: ["task.txt:1 merged"],
            changeSummary: "merged",
          }),
        }),
      ],
      flow,
    );
    expect(reduced.phase).toBe("implement");
    expect(reduced.round).toBe(2);
    expect(reduced.launches["implement"]?.changeRequests).toBe(1);
  });

  it("accepts a validate-review flow with iterateAuthor", async () => {
    const { flowSchema } = await import(
      "../../src/kernel/config/flow-schema.js"
    );
    const parsed = flowSchema.parse({
      steps: [
        { id: "implement", prompt: "implementer", alias: "implementer" },
        {
          id: "review",
          prompt: "reviewer",
          alias: "reviewer",
          review: true,
        },
        {
          id: "review2",
          prompt: "reviewer",
          alias: "reviewer",
          review: true,
        },
        {
          id: "adjudicate",
          prompt: "adjudicator",
          alias: "reviewer",
          adjudicate: "all",
          iterateAuthor: true,
        },
      ],
    });
    expect(parsed.steps[3]?.iterateAuthor).toBe(true);
    expect(() =>
      flowSchema.parse({
        steps: [
          { id: "implement", prompt: "implementer", alias: "implementer" },
          {
            id: "review",
            prompt: "reviewer",
            alias: "reviewer",
            review: true,
            iterateAuthor: true,
          },
        ],
      }),
    ).toThrow(/iterateAuthor/);
  });
});
