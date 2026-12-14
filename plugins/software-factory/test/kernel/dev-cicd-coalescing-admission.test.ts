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
    kind: "architect",
    seq: 2,
    resolvedSeq: 3,
    outcome: "architect design needed",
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
    needsArchitect: false,
    ...(repeatOf ? { repeatOf } : {}),
  });

  function flowRepo() {
    const flow = setupFlowRepo({
      limits: {},
      gates: [{ id: "tests", command: "true" }],
    });
    reposToClean.push(flow.repo);
    return flow;
  }

  it("coalesces an owned repeat before the custom pipeline: no command runs", async () => {
    const { repo, goal } = flowRepo();
    const log = path.join(repo.dir, ".factory", "pipeline-runs.log");
    const cmd = writePipelineScript(
      repo,
      `printf 'ran\\n' >> ${JSON.stringify(log)}\nprintf 'outcome: architect design needed\\nsummary: CI requires matrix split\\n'`,
    );
    setDevPipeline(repo, [cmd]);
    const runtime = await makeRuntime(repo, goal, {
      fake: new FakeHarness({ id: "fake" }),
    });
    await writeTask(runtime, task("dev-1"));
    await writeTask(runtime, task("dev-2"));

    const result = await runDevPipeline(runtime, 1, concern(disposition), [
      task("dev-1"),
      task("dev-2"),
    ]);

    expect(result.ok).toBe(true);
    expect(result.outcome).toBe("architect design needed");
    expect(result.record.cicdPipeline?.coalesced).toEqual(disposition);
    expect(result.record.cicdPipeline?.summary).toContain(
      "coalesced to record #2",
    );
    expect(result.record.cicdPipeline?.summary).toContain(
      "resolved by architect record #3",
    );
    expect(fs.existsSync(log)).toBe(false);
  }, 60_000);

  it("coalesces an owned repeat before the default suite: no declared gate runs", async () => {
    const log = path.join(makeTmp("cicd-repeat-suite-"), "runs.log");
    const flow = setupFlowRepo({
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
    const runtime = await makeRuntime(flow.repo, flow.goal, {
      fake: new FakeHarness({ id: "fake" }),
    });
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
    const cmd = writePipelineScript(
      repo,
      `printf 'ran\\n' >> ${JSON.stringify(log)}\nprintf 'outcome: ok\\nsummary: fast gates green in raising worktree\\n' > "$FACTORY_CICD_OUTCOME_PATH"`,
    );
    setDevPipeline(repo, [cmd]);
    const runtime = await makeRuntime(repo, goal, {
      fake: new FakeHarness({ id: "fake" }),
    });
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

  it("runs the custom pipeline after a green between the verdict and architect resolution", async () => {
    const { repo, goal } = flowRepo();
    const log = path.join(repo.dir, ".factory", "pipeline-runs.log");
    const cmd = writePipelineScript(
      repo,
      `printf 'ran\\n' >> ${JSON.stringify(log)}\nprintf 'outcome: architect design needed\\nsummary: green happened before the architect resolution\\n'`,
    );
    setDevPipeline(repo, [cmd]);
    const runtime = await makeRuntime(repo, goal, {
      fake: new FakeHarness({ id: "fake" }),
    });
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
      { iteration: 1, step: "architect", round: 1, actor: "script" },
      { ok: true },
    );

    const result = await runDevPipeline(
      runtime,
      1,
      concern({ ...disposition, resolvedSeq: 4 }),
      [task("dev-1"), task("dev-2")],
    );

    expect(result.ok).toBe(true);
    expect(result.outcome).toBe("architect design needed");
    expect(result.record.cicdPipeline?.coalesced).toBeUndefined();
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual(["ran"]);
  }, 60_000);

  it("runs the custom pipeline for a first report (no bypassed verdict)", async () => {
    const { repo, goal } = flowRepo();
    const log = path.join(repo.dir, ".factory", "pipeline-runs.log");
    const cmd = writePipelineScript(
      repo,
      `printf 'ran\\n' >> ${JSON.stringify(log)}\nprintf 'outcome: architect design needed\\nsummary: CI requires matrix split\\n' > "$FACTORY_CICD_OUTCOME_PATH"`,
    );
    setDevPipeline(repo, [cmd]);
    const runtime = await makeRuntime(repo, goal, {
      fake: new FakeHarness({ id: "fake" }),
    });
    await writeTask(runtime, task("dev-2"));

    const result = await runDevPipeline(runtime, 1, concern(undefined), [
      task("dev-2"),
    ]);

    expect(result.ok).toBe(true);
    expect(result.outcome).toBe("architect design needed");
    expect(result.record.cicdPipeline?.coalesced).toBeUndefined();
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toEqual(["ran"]);
  }, 60_000);
});
