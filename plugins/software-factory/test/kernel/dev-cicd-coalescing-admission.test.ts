import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { recordedConcernId } from "../../src/core/concerns.js";
import { CICD_ESCALATION_STEP } from "../../src/kernel/cicd-repair-types.js";
import { runDevPipeline } from "../../src/kernel/dev-cicd.js";
import type { CicdIncidentDisposition } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import {
  concern,
  disposition,
  ESCALATION_CONCERN,
  runtimeFor,
  setPipeline,
} from "./dev-cicd-coalescing-helpers.js";
import { task } from "./helpers.js";
import { cleanupFlowRepo, setupFlowRepo, writeTask } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const reposToClean: ReturnType<typeof setupFlowRepo>["repo"][] = [];

afterEach(() => {
  while (reposToClean.length > 0) cleanupFlowRepo(reposToClean.pop()!);
});

function flowRepo() {
  // Folder-backed: these cases read records and spawn only the configured
  // pipeline command, so Git history would add host-latency spawns only.
  const flow = setupFlowRepo({
    git: false,
    limits: {},
    gates: [{ id: "tests", command: "true" }],
  });
  reposToClean.push(flow.repo);
  return flow;
}

async function landedFunnelFix(links: {
  concerns?: string[];
  fixes?: string[];
}) {
  const { repo, goal } = flowRepo();
  const log = path.join(repo.dir, ".factory", "pipeline-runs.log");
  setPipeline(
    repo,
    `printf 'ran\\n' >> ${JSON.stringify(log)}\nprintf 'outcome: ok\\nsummary: fast gates green in raising worktree\\n' > "$FACTORY_CICD_OUTCOME_PATH"`,
  );
  const runtime = await runtimeFor(repo, goal);
  const meta = (step: string, slug?: string) => ({
    iteration: 1,
    step,
    round: 1,
    actor: "script" as const,
    ...(slug ? { slug } : {}),
  });
  await runtime.store.appendRecord(meta("merge"), { ok: true });
  await runtime.store.appendRecord(meta(CICD_ESCALATION_STEP), {
    ok: true,
    cicdEscalation: {
      concernSeq: 1,
      repairSlug: "cicd-repair-1",
      gating: false,
    },
    outcome: outcome({
      summary: "filed into the concerns funnel",
      concerns: [ESCALATION_CONCERN],
    }),
  });
  await runtime.store.appendRecord(meta("merge", "fix-tests"), { ok: true });
  const fixTask = task("fix-tests", links);
  const tasks = [task("dev-1"), task("dev-2"), fixTask];
  for (const entry of tasks) await writeTask(runtime, entry);
  const repeat: CicdIncidentDisposition = {
    ...disposition,
    seq: 1,
    resolvedSeq: 2,
  };
  const result = await runDevPipeline(runtime, 1, concern(repeat), tasks);
  return { log, result };
}

describe("dev CI/CD coalescing admission", () => {
  it("coalesces an owned repeat before the custom pipeline: no command runs", async () => {
    const { repo, goal } = flowRepo();
    const log = path.join(repo.dir, ".factory", "pipeline-runs.log");
    setPipeline(
      repo,
      `printf 'ran\\n' >> ${JSON.stringify(log)}\nprintf 'outcome: cannot close\\nsummary: CI requires matrix split\\n'`,
    );
    const runtime = await runtimeFor(repo, goal);
    await writeTask(runtime, task("dev-1"));
    await writeTask(runtime, task("dev-2"));

    const result = await runDevPipeline(runtime, 1, concern(disposition), [
      task("dev-1"),
      task("dev-2"),
    ]);

    expect(result.ok).toBe(true);
    expect(result.outcome).toBe("cannot close");
    expect(result.record.cicdPipeline?.coalesced).toEqual(disposition);
    expect(result.record.cicdPipeline?.summary).toContain(
      "coalesced to record #2",
    );
    expect(result.record.cicdPipeline?.summary).toContain(
      "escalated by cicd-escalation record #3",
    );
    expect(fs.existsSync(log)).toBe(false);
  }, 60_000);

  it("coalesces an owned repeat before the default suite: no declared gate runs", async () => {
    const log = path.join(makeTmp("cicd-repeat-suite-"), "runs.log");
    const flow = setupFlowRepo({
      git: false,
      limits: {},
      gates: [
        {
          id: "tests",
          command: `bash -c 'printf suite >> "$LOG"'`,
          env: { LOG: log },
        },
      ],
    });
    reposToClean.push(flow.repo);
    const runtime = await runtimeFor(flow.repo, flow.goal);
    await writeTask(runtime, task("dev-1"));
    await writeTask(runtime, task("dev-2"));

    const result = await runDevPipeline(runtime, 1, concern(disposition), [
      task("dev-1"),
      task("dev-2"),
    ]);

    expect(result.ok).toBe(true);
    expect(result.record.cicdPipeline?.coalesced).toEqual(disposition);
    expect(fs.existsSync(log)).toBe(false);
  }, 60_000);

  it("runs the custom pipeline after a green tester run, then keeps the record verdict", async () => {
    const { repo, goal } = flowRepo();
    const log = path.join(repo.dir, ".factory", "pipeline-runs.log");
    setPipeline(
      repo,
      `printf 'ran\\n' >> ${JSON.stringify(log)}\nprintf 'outcome: ok\\nsummary: fast gates green in raising worktree\\n' > "$FACTORY_CICD_OUTCOME_PATH"`,
    );
    const runtime = await runtimeFor(repo, goal);
    await writeTask(runtime, task("dev-1"));
    await writeTask(runtime, task("dev-2"));
    for (let i = 0; i < 3; i += 1) {
      await runtime.store.appendRecord(
        { iteration: 1, step: "merge", round: 1, actor: "script" },
        { ok: true },
      );
    }
    await runtime.store.appendRecord(
      { iteration: 1, step: "tester", round: 1, actor: "script" },
      {
        ok: true,
        checks: [
          {
            name: "tests",
            ok: true,
            summary: "green",
            output: "",
            fingerprint: "tests:green",
          },
        ],
      },
    );

    const result = await runDevPipeline(runtime, 1, concern(disposition), [
      task("dev-1"),
      task("dev-2"),
    ]);

    expect(result.ok).toBe(true);
    expect(result.outcome).toBe("ok");
    expect(result.record.cicdPipeline?.coalesced).toBeUndefined();
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual(["ran"]);
  }, 60_000);

  it("coalesces a repeat after a cleanup-unresolved pass but runs it after a settled pass", async () => {
    const { repo, goal } = flowRepo();
    const log = path.join(repo.dir, ".factory", "pipeline-runs.log");
    setPipeline(
      repo,
      `printf 'ran\\n' >> ${JSON.stringify(log)}\nprintf 'outcome: ok\\nsummary: fast gates green in raising worktree\\n' > "$FACTORY_CICD_OUTCOME_PATH"`,
    );
    const runtime = await runtimeFor(repo, goal);
    await writeTask(runtime, task("dev-1"));
    await writeTask(runtime, task("dev-2"));
    for (let i = 0; i < 3; i += 1) {
      await runtime.store.appendRecord(
        { iteration: 1, step: "merge", round: 1, actor: "script" },
        { ok: true },
      );
    }
    await runtime.store.appendRecord(
      { iteration: 1, step: "tester", round: 1, actor: "script" },
      {
        ok: false,
        checks: [
          {
            name: "tests",
            ok: true,
            summary: "green",
            output: "",
            fingerprint: "tests:green",
            details: {
              kind: "infra",
              cleanup: {
                cause: "seam cleanup unresolved: process table read failed",
              },
            },
          },
        ],
      },
    );

    const coalesced = await runDevPipeline(runtime, 1, concern(disposition), [
      task("dev-1"),
      task("dev-2"),
    ]);

    expect(coalesced.ok).toBe(true);
    expect(coalesced.record.cicdPipeline?.coalesced).toEqual(disposition);
    expect(fs.existsSync(log)).toBe(false);

    await runtime.store.appendRecord(
      { iteration: 1, step: "tester", round: 1, actor: "script" },
      {
        ok: true,
        checks: [
          {
            name: "tests",
            ok: true,
            summary: "green",
            output: "",
            fingerprint: "tests:green",
          },
        ],
      },
    );

    const settled = await runDevPipeline(runtime, 1, concern(disposition), [
      task("dev-1"),
      task("dev-2"),
    ]);

    expect(settled.ok).toBe(true);
    expect(settled.outcome).toBe("ok");
    expect(settled.record.cicdPipeline?.coalesced).toBeUndefined();
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual(["ran"]);
  }, 240_000);

  it("runs the custom pipeline after a green between the verdict and escalation record", async () => {
    const { repo, goal } = flowRepo();
    const log = path.join(repo.dir, ".factory", "pipeline-runs.log");
    setPipeline(
      repo,
      `printf 'ran\\n' >> ${JSON.stringify(log)}\nprintf 'outcome: cannot close\\nsummary: green happened before the escalation record\\n'`,
    );
    const runtime = await runtimeFor(repo, goal);
    await writeTask(runtime, task("dev-1"));
    await writeTask(runtime, task("dev-2"));
    for (let i = 0; i < 2; i += 1) {
      await runtime.store.appendRecord(
        { iteration: 1, step: "merge", round: 1, actor: "script" },
        { ok: true },
      );
    }
    await runtime.store.appendRecord(
      { iteration: 1, step: "tester", round: 1, actor: "script" },
      {
        ok: true,
        checks: [
          {
            name: "tests",
            ok: true,
            summary: "green",
            output: "",
            fingerprint: "tests:green",
          },
        ],
      },
    );
    await runtime.store.appendRecord(
      { iteration: 1, step: "cicd-escalation", round: 1, actor: "script" },
      { ok: true },
    );

    const result = await runDevPipeline(
      runtime,
      1,
      concern({ ...disposition, resolvedSeq: 4 }),
      [task("dev-1"), task("dev-2")],
    );

    expect(result.ok).toBe(true);
    expect(result.outcome).toBe("cannot close");
    expect(result.record.cicdPipeline?.coalesced).toBeUndefined();
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual(["ran"]);
  }, 60_000);

  it("runs the custom pipeline for a first report (no bypassed verdict)", async () => {
    const { repo, goal } = flowRepo();
    const log = path.join(repo.dir, ".factory", "pipeline-runs.log");
    setPipeline(
      repo,
      `printf 'ran\\n' >> ${JSON.stringify(log)}\nprintf 'outcome: cannot close\\nsummary: CI requires matrix split\\n' > "$FACTORY_CICD_OUTCOME_PATH"`,
    );
    const runtime = await runtimeFor(repo, goal);
    await writeTask(runtime, task("dev-2"));

    const result = await runDevPipeline(runtime, 1, concern(undefined), [
      task("dev-2"),
    ]);

    expect(result.ok).toBe(true);
    expect(result.outcome).toBe("cannot close");
    expect(result.record.cicdPipeline?.coalesced).toBeUndefined();
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual(["ran"]);
  }, 60_000);

  it("runs the custom pipeline after a matching green on a non-tester record", async () => {
    const { repo, goal } = flowRepo();
    const log = path.join(repo.dir, ".factory", "pipeline-runs.log");
    setPipeline(
      repo,
      `printf 'ran\\n' >> ${JSON.stringify(log)}\nprintf 'outcome: ok\\nsummary: fast gates green in raising worktree\\n' > "$FACTORY_CICD_OUTCOME_PATH"`,
    );
    const runtime = await runtimeFor(repo, goal);
    await writeTask(runtime, task("dev-1"));
    await writeTask(runtime, task("dev-2"));
    for (let i = 0; i < 3; i += 1) {
      await runtime.store.appendRecord(
        { iteration: 1, step: "merge", round: 1, actor: "script" },
        { ok: true },
      );
    }
    await runtime.store.appendRecord(
      { iteration: 1, step: "merge-checks", round: 1, actor: "script" },
      {
        ok: true,
        checks: [
          {
            name: "tests",
            ok: true,
            summary: "green",
            output: "",
            fingerprint: "tests:green",
          },
        ],
      },
    );

    const result = await runDevPipeline(runtime, 1, concern(disposition), [
      task("dev-1"),
      task("dev-2"),
    ]);

    expect(result.ok).toBe(true);
    expect(result.record.cicdPipeline?.coalesced).toBeUndefined();
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual(["ran"]);
  }, 60_000);

  it("runs the custom pipeline after its repair task landed, without any green", async () => {
    const { repo, goal } = flowRepo();
    const log = path.join(repo.dir, ".factory", "pipeline-runs.log");
    setPipeline(
      repo,
      `printf 'ran\\n' >> ${JSON.stringify(log)}\nprintf 'outcome: ok\\nsummary: fast gates green in raising worktree\\n' > "$FACTORY_CICD_OUTCOME_PATH"`,
    );
    const runtime = await runtimeFor(repo, goal);
    await writeTask(runtime, task("dev-1"));
    await writeTask(runtime, task("dev-2"));
    const taskDisposition: CicdIncidentDisposition = {
      ...disposition,
      kind: "task",
      slug: "cicd-repair-1",
      resolvedSeq: undefined,
    };
    for (let i = 0; i < 2; i += 1) {
      await runtime.store.appendRecord(
        { iteration: 1, step: "merge", round: 1, actor: "script" },
        { ok: true },
      );
    }
    await runtime.store.appendRecord(
      {
        iteration: 1,
        step: "merge",
        round: 1,
        actor: "script",
        slug: "cicd-repair-1",
      },
      { ok: true },
    );

    const result = await runDevPipeline(runtime, 1, concern(taskDisposition), [
      task("dev-1"),
      task("dev-2"),
    ]);

    expect(result.ok).toBe(true);
    expect(result.record.cicdPipeline?.coalesced).toBeUndefined();
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual(["ran"]);
  }, 60_000);

  it("runs the custom pipeline for a repeat with no evidence (uncertain identity)", async () => {
    const { repo, goal } = flowRepo();
    const log = path.join(repo.dir, ".factory", "pipeline-runs.log");
    setPipeline(
      repo,
      `printf 'ran\\n' >> ${JSON.stringify(log)}\nprintf 'outcome: ok\\nsummary: fast gates green in raising worktree\\n' > "$FACTORY_CICD_OUTCOME_PATH"`,
    );
    const runtime = await runtimeFor(repo, goal);
    await writeTask(runtime, task("dev-1"));
    await writeTask(runtime, task("dev-2"));
    const uncertain = concern(disposition);
    uncertain.evidence = undefined;

    const result = await runDevPipeline(runtime, 1, uncertain, [
      task("dev-1"),
      task("dev-2"),
    ]);

    expect(result.ok).toBe(true);
    expect(result.record.cicdPipeline?.coalesced).toBeUndefined();
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual(["ran"]);
  }, 60_000);
});

describe("dev CI/CD coalescing admission after escalation", () => {
  it("runs the custom pipeline after a linked funnel fix task lands following escalation", async () => {
    const { log, result } = await landedFunnelFix({
      fixes: [recordedConcernId(ESCALATION_CONCERN)],
    });

    expect(result.ok).toBe(true);
    expect(result.outcome).toBe("ok");
    expect(result.record.cicdPipeline?.coalesced).toBeUndefined();
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual(["ran"]);
  }, 60_000);

  it("coalesces a repeat after an unlinked funnel fix task lands following escalation", async () => {
    const { log, result } = await landedFunnelFix({});

    expect(result.ok).toBe(true);
    expect(result.outcome).toBe("cannot close");
    expect(result.record.cicdPipeline?.coalesced).toMatchObject({
      kind: "escalation",
      seq: 1,
      resolvedSeq: 2,
    });
    expect(fs.existsSync(log)).toBe(false);
  }, 60_000);
});
