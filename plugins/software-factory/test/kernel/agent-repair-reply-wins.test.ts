import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import yaml from "yaml";
import { Repo } from "../../src/core/git/repo.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { loadPrompts } from "../../src/kernel/prompts.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type {
  GoalPaths,
  KernelRuntime,
  ProcessConfig,
  RepoConfig,
  RunConfig,
} from "../../src/kernel/types.js";
import { TEST_ARCHITECTURE, TEST_BOUNDARY } from "./helpers.js";

const implementerVars = {
  task_path: "/g/tasks/a.md",
  report_path: "",
  front_pack: "",
  worktree: "/wt/a",
  resume_note: "",
  setup_command: "none",
  gate_commands: "none",
  base_gates: "not recorded",
  findings: "",
};

const reviewerVars = {
  task_path: "/g/tasks/a.md",
  worktree: "/wt/a",
  base_hash: "aaa",
  head_hash: "bbb",
  round: "1",
  max_rounds: "2",
  base_gates: "not recorded",
  prior_findings: "",
  upscope_ask: "",
  last_call: "false",
};

function runtimeFor(fake: FakeHarness, root: string): KernelRuntime {
  const process: ProcessConfig = {
    taskTypes: {},
    flows: {},
    boundary: TEST_BOUNDARY,
    architecture: TEST_ARCHITECTURE,
    reminders: 1,
  };
  const repo: RepoConfig = {
    baseBranch: "main",
    artifactRoot: ".factory/artifacts",
    setup: [],
    gates: [],
  };
  const run: RunConfig = {
    aliases: {
      architect: { harness: "fake", model: "fake-architect" },
      pm: { harness: "fake", model: "fake-pm" },
      implementer: { harness: "fake", model: "fake-implementer" },
      reviewer: { harness: "fake", model: "fake-reviewer" },
      steward: { harness: "fake", model: "fake-steward" },
      "plan-checker": { harness: "fake", model: "fake-check" },
      intent: { harness: "fake", model: "fake-intent" },
    },
    limits: {
      concurrency: { overall: 1, perSubscription: {}, perModel: {} },
      iterations: 1,
      planCheckRounds: 2,
    },
    sessions: { dir: "", keepRuns: 1, retention: "short" },
    records: { dir: "" },
  };
  const paths: GoalPaths = {
    repoRoot: root,
    goalDir: path.join(root, "goal"),
    goalCheckout: root,
    integrationBranch: "factory/g",
    worktreeRoot: root,
    recordsRoot: path.join(root, "goal", "records"),
    recordsDir: path.join(root, "goal", "records"),
    sessionsDir: path.join(root, "sessions"),
    artifacts: { backend: "folder", root },
  };
  const repoInstance = new Repo({ mainRoot: root, worktreeRoot: root });
  return {
    paths,
    configs: { repo, process, run },
    repo: repoInstance,
    repos: [repoInstance],
    repoPaths: [paths],
    store: createFolderStore(path.join(root, "goal"), undefined, {}),
    harnesses: new Map([["fake", fake]]),
    prompts: loadPrompts(process, root, {}),
    limits: {
      flows: {},
      iterations: 1,
      concurrency: { overall: 1, perSubscription: {}, perModel: {} },
      planCheckRounds: 2,
    },
    exhaustedPools: new Map(),
    priceSource: {
      cachePath: path.join(root, "price-cache.json"),
      fetchModels: async () => {
        throw new Error("price fetch disabled in tests");
      },
    },
  };
}

async function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "factory-reply-wins-"));
  const fake = new FakeHarness({ id: "fake" });
  const runtime = runtimeFor(fake, root);
  await runtime.store.ensureLayout();
  return { root, fake, runtime };
}

/** A final message whose last fenced block is this corrected outcome. */
function correctedOutcome(summary: string): string {
  return [
    "```yaml",
    "status: done",
    "summary: |-",
    `  ${summary}`,
    "verdict: approve",
    "```",
  ].join("\n");
}

function runReview(
  runtime: KernelRuntime,
  root: string,
  meta: { slug: string; round: number },
  repairTurns = 1,
) {
  return runAgentTurn(runtime, {
    target: resolveTurn(runtime, "reviewer", "reviewer"),
    cwd: root,
    meta: { iteration: 1, step: "review", ...meta },
    vars: reviewerVars,
    expectation: "review",
    repairTurns,
    sleep: async () => {},
  });
}

describe("agent repair: reply wins", () => {
  it("lets a corrected block in the repair reply supersede a contract-failing file", async () => {
    const { root, fake, runtime } = await setup();
    try {
      // The file parses, so before the reply is read it wins; a review step
      // still fails the contract for the missing verdict.
      fake.script((req, ctx) => {
        ctx.writeOutcome({
          status: "done",
          summary: "reviewed without a verdict",
        });
        return fakeTurnResult(req);
      });
      fake.script((req) =>
        fakeTurnResult(req, {
          text: correctedOutcome("reviewed with a verdict"),
        }),
      );

      const result = await runReview(runtime, root, { slug: "a", round: 1 });

      expect(fake.calls).toHaveLength(2);
      expect(result.outcome?.verdict).toBe("approve");
      expect(result.outcome?.summary.trim()).toBe("reviewed with a verdict");
      // The accepted reply is the record's outcome file, not the stale write.
      const file = runtime.store.records.file(result.record, "outcome.yaml");
      expect(yaml.parse(fs.readFileSync(file, "utf8")).verdict).toBe("approve");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the repaired file when the reply carries no fenced outcome", async () => {
    const { root, fake, runtime } = await setup();
    try {
      fake.script((req, ctx) => {
        ctx.writeOutcome({
          status: "done",
          summary: "reviewed without a verdict",
        });
        return fakeTurnResult(req);
      });
      fake.script((req, ctx) => {
        ctx.writeOutcome({
          status: "done",
          summary: "reviewed in the file",
          verdict: "approve",
        });
        return fakeTurnResult(req);
      });

      const result = await runReview(runtime, root, { slug: "b", round: 2 });

      expect(fake.calls).toHaveLength(2);
      expect(result.outcome?.verdict).toBe("approve");
      expect(result.outcome?.summary).toBe("reviewed in the file");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("reports the reply block's own failure, not the stale file's contract finding", async () => {
    const { root, fake, runtime } = await setup();
    try {
      fake.script((req, ctx) => {
        ctx.writeOutcome({
          status: "done",
          summary: "reviewed without a verdict",
        });
        return fakeTurnResult(req);
      });
      fake.script((req) =>
        fakeTurnResult(req, {
          text: "```yaml\nstatus: done\nsummary: [unclosed\n```",
        }),
      );

      const result = await runReview(runtime, root, { slug: "c", round: 1 });

      expect(fake.calls).toHaveLength(2);
      expect(result.outcome?.status).toBe("failed");
      expect(result.outcome?.summary).toContain("not valid YAML");
      expect(result.outcome?.summary).not.toContain("verdict is required");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

/**
 * The four i1 outcome-channel failure texts, each a plain-scalar `summary`
 * whose unquoted colon makes the outcome file a nested mapping. A record keeps
 * only the 80-column source line the YAML error prints, so each `failed` text
 * continues its recorded prefix to that colon; `accepted` is the summary the
 * record accepted after its one repair.
 */
const I1_FAILURES: { record: string; failed: string; accepted: string }[] = [
  {
    record: "00061",
    failed: `Added repo-root CONTRIBUTING.md documenting the verified setup (bun install: --frozen-lockfile, silent).`,
    accepted: `Added repo-root CONTRIBUTING.md documenting the verified setup command, self-build via the pinned bootstrap/promote.sh flow, the gates.sh command set with package-script equivalents, and repo conventions about testing real behavior, comment discipline, error handling, and not editing during a live run. Verified at head with the documented commands. Typecheck exit 0, tests 1671 pass with 3 skip and 0 fail, format exit 0, schema-validation exit 0. Lint exit 1 matches the recorded pre-existing base red from scenario6 noExcessiveLinesPerFunction and 2405 diagnostics, not introduced by this change.`,
  },
  {
    record: "00567",
    failed: `The flows-as-DAGs landing is complete on the merged tree. All eight scope files: flow-schema.ts, dag.ts, flow-context-step.ts and the scenario tests.`,
    accepted: `The flows-as-DAGs landing is complete on the merged tree. The done-when is proven: the scenario test "runs two parallel steps joining into a reviewer" executes cotaa, cotbb (both after empty), then the review step with after [cotaa, cotbb].`,
  },
  {
    record: "00678",
    failed: `The parked plan-review-prompt commit efcf17ac is already an ancestor of this branch: its implementation was verified present on the merged tree rather than re-applied.`,
    accepted: `The parked plan-review-prompt commit efcf17ac is an ancestor of this branch so its implementation was verified present on the merged tree rather than re-applied. All gates pass on the merged tree with typecheck clean, 1721 tests passing, format, lint and schema-validation exits clean.`,
  },
  {
    record: "00713",
    failed: `The parked branch's implementation was already landed in this tree's history: its tip ad0da909 is an ancestor of HEAD, so no merge or edit was needed.`,
    accepted: `The parked branch implementation was already landed in this tree history: its tip ad0da909 is an ancestor of HEAD, so no merge or edit was needed and the tree is untouched. Gates are green: typecheck 0, tests 0 with 1737 pass 1 skip 0 fail, format 0, lint 0, schema-validation 0.`,
  },
];

describe("agent repair: i1 outcome-channel fixtures", () => {
  it("repairs each recorded failure text in one turn", async () => {
    for (const { record, failed, accepted } of I1_FAILURES) {
      const { root, fake, runtime } = await setup();
      try {
        fake.script((req) => {
          const outcomePath = req.outcomePath;
          if (!outcomePath) throw new Error("request has no outcome path");
          fs.writeFileSync(
            outcomePath,
            `status: done\nsummary: ${failed}\n`,
            "utf8",
          );
          return fakeTurnResult(req);
        });
        fake.script((req) =>
          fakeTurnResult(req, { text: correctedOutcome(accepted) }),
        );

        const result = await runAgentTurn(runtime, {
          target: resolveTurn(runtime, "implementer", "implementer"),
          cwd: root,
          meta: {
            iteration: 1,
            slug: `i1-${record}`,
            step: "implement",
            round: 1,
          },
          vars: implementerVars,
          expectation: "any",
          repairTurns: 1,
          sleep: async () => {},
        });

        expect(fake.calls.length, record).toBe(2);
        expect(fake.calls[1]?.prompt ?? "", record).toContain(
          "not valid YAML: Nested mappings are not allowed in compact mappings",
        );
        expect(result.outcome?.status, record).toBe("done");
        expect(result.outcome?.summary.trim(), record).toBe(accepted.trim());
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  });
});
