import { expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { createDrainController } from "../../src/kernel/signals.js";
import { expectDispatch } from "./e2e-helpers.js";
import { goalStore, setupRepo, silenceWarn } from "./resume-helpers.js";
import { whenTurn } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const PLAN4 = `# Milestone 1 — files

## alpha
Create alpha.txt.

## beta
Create beta.txt.

## gamma
Create gamma.txt. Needs beta merged.

## delta
Create delta.txt.
`;

function task4(slug: string, deps: string[]): string {
  return [
    "---",
    `slug: ${slug}`,
    `title: Create ${slug}`,
    "kind: task",
    "flow: implement-review",
    `deps: [${deps.join(", ")}]`,
    `scope: [${slug}.txt]`,
    `source: Milestone 1 / ${slug}`,
    "---",
    "",
    `Create ${slug}.txt.`,
    "",
  ].join("\n");
}

function scriptFileFourTasks(first: FakeHarness, taskDir: string): void {
  first.script((req, ctx) => {
    fs.writeFileSync(
      path.join(taskDir, "alpha.md"),
      task4("alpha", []),
      "utf8",
    );
    fs.writeFileSync(
      path.join(taskDir, "beta.md"),
      task4("beta", ["alpha"]),
      "utf8",
    );
    fs.writeFileSync(
      path.join(taskDir, "gamma.md"),
      task4("gamma", ["beta"]),
      "utf8",
    );
    fs.writeFileSync(
      path.join(taskDir, "delta.md"),
      task4("delta", []),
      "utf8",
    );
    ctx.writeOutcome(outcome({ summary: "filed" }));
    return fakeTurnResult(req);
  });
}

/**
 * A first launch interrupted during alpha's review: alpha lands, beta and
 * delta stay ready, gamma waits on beta.
 */
export async function interruptedAfterAlpha(): Promise<{
  repo: ReturnType<typeof setupRepo>["repo"];
  goalDir: string;
  taskDir: string;
}> {
  const s = setupRepo();
  const controller = createDrainController();
  const restoreWarn = silenceWarn();
  try {
    const first = new FakeHarness({ id: "fake" });
    first.script((req, ctx) => {
      fs.writeFileSync(path.join(s.goalDir, "plan.md"), PLAN4, "utf8");
      ctx.writeOutcome(outcome({ summary: "planned", decision: "continue" }));
      return fakeTurnResult(req);
    });
    scriptFileFourTasks(first, s.taskDir);
    first.script((req, ctx) => {
      fs.writeFileSync(path.join(req.cwd!, "alpha.txt"), "alpha\n", "utf8");
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "alpha added",
          changeSummary: "add alpha.txt",
        }),
      );
      return fakeTurnResult(req);
    });
    first.script((req, ctx) => {
      controller.handleSignal("SIGINT");
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: "alpha approved",
          verdict: "approve",
          changeSummary: "add alpha.txt",
        }),
      );
      return fakeTurnResult(req);
    });
    await expectDispatch(130, ["run", "--repo", s.repo.dir, "--goal", "demo"], {
      harnesses: { fake: first },
      signals: controller,
    });
    const state = derive(
      await goalStore(s.goalDir).listTasks(),
      await goalStore(s.goalDir).listRecords(),
    );
    expect(state.tasks.alpha!.status).toBe("merged");
    expect(state.tasks.beta!.status).toBe("ready");
    expect(state.tasks.gamma!.status).toBe("pending");
    expect(state.tasks.delta!.status).toBe("ready");
    return s;
  } finally {
    restoreWarn();
  }
}

function implementsFile(slug: string, file: string): FakeTurnHandler {
  return (req, ctx) => {
    fs.writeFileSync(path.join(req.cwd!, file), `${file}\n`, "utf8");
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: `${slug} added`,
        changeSummary: `add ${file}`,
      }),
    );
    return fakeTurnResult(req);
  };
}

export function approves(slug: string): FakeTurnHandler {
  return (req, ctx) => {
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: `${slug} approved`,
        verdict: "approve",
        changeSummary: `add ${slug}`,
      }),
    );
    return fakeTurnResult(req);
  };
}

/**
 * Queues one slug's implement and review turns, bound to that slug.
 * When `onReview` is given, the review handler calls it before approving.
 */
export function queueTask(
  harness: FakeHarness,
  slug: string,
  file: string,
  onReview?: () => void,
): void {
  harness.script(implementsFile(slug, file), {
    when: whenTurn({ slug, step: "implement" }),
  });
  const approve = approves(slug);
  harness.script(
    (req, ctx) => {
      onReview?.();
      return approve(req, ctx);
    },
    { when: whenTurn({ slug, step: "review" }) },
  );
}

/** The tech lead's verdict once the resumed dispatch runs out. */
export function techLeadTurn(
  verdict: "architect" | "progress",
): FakeTurnHandler {
  return (req, ctx) => {
    ctx.writeOutcome(
      outcome({
        summary: `tech lead verdict ${verdict}`,
        planCheck: { verdict, evidence: [], followUps: [] },
      }),
    );
    return fakeTurnResult(req);
  };
}
