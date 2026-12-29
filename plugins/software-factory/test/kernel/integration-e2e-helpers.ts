import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import {
  type FakeHarness,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import type { GoalMetrics } from "../../src/kernel/metrics.js";
import { whenTurn } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

export const PLAN_1 = `# Milestone 1

## alpha
Create alpha.txt.
Done when: alpha.txt exists.

## beta
Create beta.txt with the first direction.
Done when: beta.txt exists.

## gamma
Depends on beta landing; create gamma.txt.
Done when: gamma.txt exists.
`;

export const PLAN_2 = `# Milestone 1

## alpha
Merged; alpha.txt stays.

## beta2
Continue the parked beta work on its kept branch; beta2.txt completes it.
Done when: beta2.txt exists beside beta.txt.

## gamma
Depends on beta2 landing; create gamma.txt.
Done when: gamma.txt exists.
`;

function task(
  slug: string,
  file: string,
  opts: { deps?: string[]; base?: string; body?: string } = {},
): string {
  return [
    "---",
    `slug: ${slug}`,
    `title: Create ${file}`,
    "kind: task",
    "flow: implement-review",
    `deps: [${(opts.deps ?? []).join(", ")}]`,
    `scope: [${file}]`,
    ...(opts.base ? [`base: ${opts.base}`] : []),
    "source: plan",
    "---",
    "",
    opts.body ?? `Create ${file}.`,
    "",
    `Done when: ${file} exists.`,
    "",
  ].join("\n");
}

export const ALPHA = task("alpha", "alpha.txt");
export const BETA = task("beta", "beta.txt");
export const GAMMA_1 = task("gamma", "gamma.txt", { deps: ["beta"] });
export const BETA_2 = task("beta2", "beta2.txt", { base: "beta" });
export const GAMMA_2 = task("gamma", "gamma.txt", { deps: ["beta2"] });

export function write(goalDir: string, rel: string, text: string): void {
  fs.mkdirSync(path.dirname(path.join(goalDir, rel)), { recursive: true });
  fs.writeFileSync(path.join(goalDir, rel), text, "utf8");
}

export function writeTask(goalDir: string, slug: string, text: string): void {
  write(goalDir, `tasks/${slug}.md`, text);
}

/** One implement turn bound to its slug, so task order cannot borrow it. */
export function scriptWriteTurn(
  harness: FakeHarness,
  slug: string,
  text: string,
) {
  harness.script(
    (req, ctx) => {
      write(req.cwd!, `${slug}.txt`, text);
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary: `${slug} implemented`,
          changeSummary: `${slug}`,
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug, step: "implement" }) },
  );
}

/** One review turn bound to its slug, in call order for repeated rounds. */
export function scriptVerdictTurn(
  harness: FakeHarness,
  slug: string,
  summary: string,
  verdict: string,
): void {
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          ending: { ending: "integrate" },
          summary,
          verdict,
          changeSummary: `${slug}`,
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ slug, step: "review" }) },
  );
}

export function summaryOf(goalDir: string, iteration: number): string {
  return fs.readFileSync(
    path.join(goalDir, `iterations/${iteration}/summary.md`),
    "utf8",
  );
}

export async function metricsOf(goalDir: string): Promise<GoalMetrics> {
  return yaml.parse(
    fs.readFileSync(path.join(goalDir, "metrics.yaml"), "utf8"),
  ) as GoalMetrics;
}

export function runYaml(repoDir: string): string {
  const base = path.basename(repoDir);
  return [
    "aliases:",
    "  architect: { harness: fake, model: fake-architect }",
    "  pm: { harness: fake, model: fake-pm }",
    "  implementer: { harness: fake, model: fake-impl }",
    "  implementer-b: { harness: fake, model: fake-impl-b }",
    "  researcher: { harness: fake, model: fake-research }",
    "  reviewer: { harness: fake, model: fake-review }",
    "  qa: { harness: fake, model: fake-qa }",
    "  steward: { harness: fake, model: fake-steward }",
    "  plan-checker: { harness: fake, model: fake-check }",
    "  intent: { harness: fake, model: fake-intent }",
    "  plan-reviewer: { harness: fake, model: fake-plan-review }",
    "  pack-preparer: { harness: fake, model: fake-pack-prep }",
    "  digest: { harness: fake, model: fake-digest }",
    "limits: { iterations: 1 }",
    `worktreeRoot: ../${base}-wt`,
    `sessions: { dir: ../${base}-sessions, keepRuns: 2, retention: short }`,
    "",
  ].join("\n");
}
