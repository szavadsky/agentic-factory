import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { runDevPipeline } from "../../src/kernel/dev-cicd.js";
import { cicdIncidentIdentity } from "../../src/kernel/dev-cicd-incidents.js";
import type {
  CicdIncidentDisposition,
  OpenDevCicdConcern,
} from "../../src/kernel/types.js";
import { taskWorktreePath } from "../../src/kernel/worktree/names.js";
import { task } from "./helpers.js";
import { makeTmp } from "../helpers/tmp.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import {
  setDevPipeline,
  writePipelineScript,
} from "./dev-cicd-dispatch-helpers.js";

const SUMMARY = "tests gate wrapper cannot start on Windows";
const EVIDENCE = "run-tests-cached.ts: turbo is not installed; exit 1";

describe("dev CI/CD coalescing admission", () => {
  const reposToClean: ReturnType<typeof setupFlowRepo>["repo"][] = [];

  afterEach(() => {
    while (reposToClean.length > 0) cleanupFlowRepo(reposToClean.pop()!);
  });

  const disposition: CicdIncidentDisposition = {
    identity: cicdIncidentIdentity({ kind: "failing", summary: SUMMARY }),
    kind: "escalation",
    seq: 2,
    resolvedSeq: 3,
    outcome: "cannot close",
    couldNotStart: true,
    source: "dev-1 implement r1",
    worktree: "/tmp/wt/dev-1",
  };

  const concern = (
    repeatOf: CicdIncidentDisposition | undefined,
  ): OpenDevCicdConcern => ({
    concernSeq: 4,
    slug: "dev-2",
    step: "implement",
    kind: "failing",
    summary: SUMMARY,
    evidence: EVIDENCE,
    ...(repeatOf ? { repeatOf } : {}),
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

  /** Writes the pipeline script and config on disk without committing either. */
  function setPipeline(
    repo: ReturnType<typeof setupFlowRepo>["repo"],
    scriptBody: string,
  ): void {
    const cmd = writePipelineScript(repo, scriptBody, { commit: false });
    setDevPipeline(repo, [cmd], { commit: false });
  }

  /**
   * Runtime without Git setup: every executed pipeline command writes absolute
   * paths from its raising task worktree, so an empty directory is enough and
   * skips the integration checkout's host-latency git spawns.
   */
  async function runtimeFor(
    repo: ReturnType<typeof setupFlowRepo>["repo"],
    goal: string,
  ) {
    const runtime = await makeRuntime(
      repo,
      goal,
      { fake: new FakeHarness({ id: "fake" }) },
      { prepareIntegrationCheckout: false },
    );
    fs.mkdirSync(taskWorktreePath(runtime, "dev-2"), { recursive: true });
    return runtime;
  }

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
});
