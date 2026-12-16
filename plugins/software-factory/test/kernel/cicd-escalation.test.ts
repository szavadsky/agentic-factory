/**
 * The kernel's cicd-escalation writer: one script record per due incident,
 * orphaned skips handed to plan ownership, the concern entering the generic
 * funnel on the PM fast path, and no double-filing from a stale snapshot.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { writeDueCicdEscalations } from "../../src/kernel/cicd-escalation.js";
import {
  CICD_ARCHITECT_OWNER,
  CICD_ESCALATION_STEP,
} from "../../src/kernel/cicd-repair-types.js";
import { readSkips } from "../../src/kernel/cicd-skip.js";
import { deriveConcerns } from "../../src/kernel/concern-dispositions.js";
import { openConcerns } from "../../src/kernel/context-pack/misc.js";
import { derive } from "../../src/kernel/derive.js";
import {
  concernsToJudge,
  isFastPathConcern,
} from "../../src/kernel/pm/holds.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";

import {
  CICD_TEST_CAUSE as CAUSE,
  CICD_TEST_FILE as TEST_FILE,
  parkedRepairIncident,
} from "./cicd-escalation-helpers.js";

describe("writeDueCicdEscalations", () => {
  const reposToClean: ReturnType<typeof setupFlowRepo>["repo"][] = [];

  afterEach(() => {
    while (reposToClean.length > 0) cleanupFlowRepo(reposToClean.pop()!);
  });

  it("files one kernel record per due incident, hands orphaned skips to plan ownership, and is idempotent", async () => {
    const flowRepo = setupFlowRepo({
      semaphores: [{ name: "overall", max: 2 }],
      limits: { overallSemaphore: "overall" },
    });
    reposToClean.push(flowRepo.repo);
    const { repo, goal } = flowRepo;
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });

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
      text: `flaky CI/CD concern still open after repair ${repairSlug} closed parked: flaky goal gates`,
      evidence: "skipped flaky test; raised by dev-1",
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
    const flowRepo = setupFlowRepo({
      semaphores: [{ name: "overall", max: 2 }],
      limits: { overallSemaphore: "overall" },
    });
    reposToClean.push(flowRepo.repo);
    const { repo, goal } = flowRepo;
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });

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
