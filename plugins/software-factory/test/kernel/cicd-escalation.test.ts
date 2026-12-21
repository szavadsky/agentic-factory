/**
 * The kernel's cicd-escalation writer: one script record per due incident,
 * orphaned skips handed to plan ownership, the concern entering the generic
 * funnel on the PM fast path, and no double-filing from a stale snapshot.
 */

import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { Repo } from "../../src/core/git/repo.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { writeDueCicdEscalations } from "../../src/kernel/cicd-escalation.js";
import {
  CICD_ARCHITECT_OWNER,
  CICD_ESCALATION_STEP,
} from "../../src/kernel/cicd-repair-types.js";
import { readSkips } from "../../src/kernel/cicd-skip.js";
import { deriveConcerns } from "../../src/kernel/concern-dispositions.js";
import {
  loadConfigs,
  resolveGoalPaths,
  toLimits,
} from "../../src/kernel/config.js";
import { openConcerns } from "../../src/kernel/context-pack/misc.js";
import { derive } from "../../src/kernel/derive.js";
import { loadInfraHandling } from "../../src/kernel/infra-handling.js";
import {
  concernsToJudge,
  isFastPathConcern,
} from "../../src/kernel/pm/holds.js";
import { loadPrompts } from "../../src/kernel/prompts.js";
import { createArtifactStore } from "../../src/kernel/store-backend.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { makeTmp, removeTree } from "../helpers/tmp.js";
import { DEFAULT_ALIASES } from "./s2-helpers.js";

import {
  CICD_TEST_CAUSE as CAUSE,
  CICD_TEST_FILE as TEST_FILE,
  parkedRepairIncident,
} from "./cicd-escalation-helpers.js";

const GOAL = "demo";

/**
 * A folder-backed runtime on plain config files. The escalation path reads
 * only records, tasks and skips; preparing a git integration checkout would
 * add nothing but host-latency spawns to this file.
 */
async function makeFlowRuntime(): Promise<{
  root: string;
  runtime: KernelRuntime;
}> {
  const parent = makeTmp("factory-cicd-escalation-");
  const root = path.join(parent, "repo");
  const goalDir = path.join(root, ".factory", "artifacts", GOAL);
  fs.mkdirSync(goalDir, { recursive: true });
  fs.writeFileSync(
    path.join(root, ".factory", "repo.yaml"),
    yaml.stringify({
      baseBranch: "main",
      artifactRoot: ".factory/artifacts",
      setup: [],
      gates: [{ id: "readme", command: "test -f README.md" }],
    }),
  );
  fs.writeFileSync(
    path.join(root, ".factory", "run.yaml"),
    yaml.stringify({
      semaphores: [{ name: "overall", max: 2 }],
      aliases: DEFAULT_ALIASES,
      limits: {
        iterations: 1,
        overallSemaphore: "overall",
        steerDebounceSeconds: 0.0001,
      },
    }),
  );
  fs.writeFileSync(
    path.join(goalDir, "intent.md"),
    "# Goal\n\nTest goal.\n",
    "utf8",
  );
  const configs = loadConfigs(root);
  const paths = resolveGoalPaths(configs, root, GOAL);
  const store = createArtifactStore(paths, configs.process.taskTypes);
  await store.ensureLayout();
  const repo = new Repo({
    mainRoot: root,
    worktreeRoot: paths.worktreeRoot,
    identity: configs.repo.identity,
  });
  const fake = new FakeHarness({ id: "fake" });
  return {
    root: parent,
    runtime: {
      paths,
      configs,
      repo,
      repos: [repo],
      repoPaths: [paths],
      store,
      harnesses: new Map([["fake", fake]]),
      prompts: loadPrompts(configs.process, root, {
        aliases: configs.run.aliases,
        run: configs.run,
        repo: configs.repo,
        goalDir: paths.goalDir,
        runConfigPath: configs.files?.run,
      }),
      limits: toLimits(configs),
      exhaustedPools: new Map(),
      infraHandling: await loadInfraHandling(paths.recordsDir),
      priceSource: {
        cachePath: path.join(root, ".factory", "price-cache.json"),
        fetchModels: async () => {
          throw new Error("price fetch disabled in tests");
        },
      },
    },
  };
}

describe("writeDueCicdEscalations", () => {
  const roots: string[] = [];

  afterEach(() => {
    while (roots.length > 0) removeTree(roots.pop()!);
  });

  it("files one kernel record per due incident, hands orphaned skips to plan ownership, and is idempotent", async () => {
    const { root, runtime } = await makeFlowRuntime();
    roots.push(root);

    const { repairSlug, concernSeq } = await parkedRepairIncident(runtime);
    const state = derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
      runtime.configs.process.flows,
    );
    expect(state.cicdEscalationsDue).toMatchObject([
      {
        concernSeq,
        slug: "dev-1",
        kind: "flaky",
        repairSlug,
        repairStatus: "parked",
        gating: false,
      },
    ]);

    // The second call replays the same stale snapshot: still one record.
    await writeDueCicdEscalations(runtime, state);
    await writeDueCicdEscalations(runtime, state);

    const records = await runtime.store.listRecords();
    const escalations = records.filter(
      (rec) => rec.step === CICD_ESCALATION_STEP,
    );
    expect(escalations).toHaveLength(1);
    const escalation = escalations[0]!;
    expect(escalation.actor).toBe("script");
    expect(escalation.cicdEscalation).toEqual({
      concernSeq,
      repairSlug,
      gating: false,
    });
    expect(escalation.outcome?.status).toBe("done");
    expect(escalation.outcome?.concerns).toHaveLength(1);
    expect(escalation.outcome?.concerns[0]).toMatchObject({
      kind: "risk",
      calibration: "architect",
      text: `flaky CI/CD concern still open after repair ${repairSlug} closed parked (gates: still red): flaky goal gates`,
      evidence:
        "skipped flaky test; repair cause: gates: still red; raised by dev-1",
    });

    const skips = readSkips(runtime.store.goalDir);
    expect(skips).toHaveLength(1);
    expect(skips[0]?.repairSlug).toBe(CICD_ARCHITECT_OWNER);
    expect(skips[0]?.tests).toEqual([TEST_FILE]);
    expect(skips[0]?.cause).toBe(CAUSE);

    const after = derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
      runtime.configs.process.flows,
    );
    expect(after.cicdEscalationsDue ?? []).toEqual([]);
    expect(after.cicdConcern).toBeUndefined();

    // The kernel record's concern is in the generic funnel, on the fast path.
    const text = escalation.outcome!.concerns[0]!.text;
    const derived = [...deriveConcerns(records).concerns.values()].find(
      (concern) => concern.text === text,
    );
    expect(derived).toBeDefined();
    expect(derived!.raisers.some((r) => r.step === CICD_ESCALATION_STEP)).toBe(
      true,
    );
    expect(isFastPathConcern(derived!, new Set())).toBe(true);
    const tasks = await runtime.store.listTasks();
    expect(
      concernsToJudge(records, new Set(), tasks).map((c) => c.id),
    ).toContain(derived!.id);
    expect(openConcerns(records, tasks).map((c) => c.id)).toContain(
      derived!.id,
    );
  }, 60_000);

  it("writes nothing when no incident is due", async () => {
    const { root, runtime } = await makeFlowRuntime();
    roots.push(root);

    const state = derive(
      await runtime.store.listTasks(),
      await runtime.store.listRecords(),
      runtime.configs.process.flows,
    );
    expect(state.cicdEscalationsDue ?? []).toEqual([]);
    await writeDueCicdEscalations(runtime, state);
    expect(
      (await runtime.store.listRecords()).filter(
        (rec) => rec.step === CICD_ESCALATION_STEP,
      ),
    ).toEqual([]);
  }, 60_000);
});
