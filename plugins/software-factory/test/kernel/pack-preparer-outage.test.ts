import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import {
  contextDataRelPath,
  contextPackRelPath,
} from "../../src/kernel/context-pack.js";
import { PACK_PREP_STEP } from "../../src/kernel/pack-prep.js";
import { scriptBoundaryFollowThrough } from "./boundary-helpers.js";
import { causeText, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask as writeRuntimeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const PLAN = `# Milestone 1

## later
Nothing to dispatch yet; the plan is the architect's.
`;

const TEST_ALIASES = {
  architect: { harness: "fake", model: "fake-architect" },
  pm: { harness: "fake", model: "fake-pm" },
  digest: { harness: "fake", model: "fake-digest" },
  implementer: { harness: "fake", model: "fake-impl" },
  researcher: { harness: "fake", model: "fake-research" },
  reviewer: { harness: "fake", model: "fake-review" },
  qa: { harness: "fake", model: "fake-qa" },
  steward: { harness: "fake", model: "fake-steward" },
  "plan-checker": { harness: "fake", model: "fake-check" },
  intent: { harness: "fake", model: "fake-intent" },
  "plan-reviewer": { harness: "fake", model: "fake-plan-review" },
  "pack-preparer": {
    harness: "fake",
    model: "fake-pack-prep",
    fallbacks: [{ alias: "pack-preparer-backup" }],
  },
  "pack-preparer-backup": {
    harness: "fake",
    model: "fake-pack-prep-backup",
  },
};

async function runPrimaryInfraOutageTest() {
  const { repo, goal } = setupFlowRepo({
    aliases: TEST_ALIASES,
    onInfra: "stop",
  });
  try {
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    await writeRuntimeTask(runtime, task("alpha"));
    fs.writeFileSync(path.join(runtime.store.goalDir, "plan.md"), PLAN, "utf8");
    const packRel = contextPackRelPath(2);

    harness.script(
      (req) => fakeTurnResult(req, { stop: { kind: "infra", cause: "quota" } }),
      {
        when: (req) =>
          fakeTurnIdentity(req).step === PACK_PREP_STEP &&
          req.model.id === "fake-pack-prep",
      },
    );

    harness.script(
      (req, ctx) => {
        ctx.writeOutcome(
          outcome({
            summary: "backup selected the code map section",
            packSections: ["codeMap"],
          }),
        );
        return fakeTurnResult(req);
      },
      {
        when: (req) =>
          fakeTurnIdentity(req).step === PACK_PREP_STEP &&
          req.model.id === "fake-pack-prep-backup",
      },
    );

    scriptBoundaryFollowThrough(harness, runtime);

    const boundary = await runBoundary(runtime, {
      relaunch: false,
      iteration: 2,
    });
    expect(boundary.decision).toBe("continue");
    expect(boundary.packPath).toBe(packRel);
    const pack = fs.readFileSync(
      path.join(runtime.store.goalDir, packRel),
      "utf8",
    );
    expect(pack).toContain("## Code map");
    expect(pack).toContain(
      `- full: ${path.join(runtime.store.goalDir, contextDataRelPath(2))} (#codeMap)`,
    );
    const records = await runtime.store.listRecords();
    expect(records.some((r) => r.step === "packprep-fallback")).toBe(false);
  } finally {
    cleanupFlowRepo(repo);
  }
}

async function runAllPreparersInfraOutageTest() {
  const { repo, goal } = setupFlowRepo({
    aliases: TEST_ALIASES,
    onInfra: "stop",
  });
  try {
    const harness = new FakeHarness({ id: "fake" });
    const runtime = await makeRuntime(repo, goal, { fake: harness });
    await writeRuntimeTask(runtime, task("alpha"));
    fs.writeFileSync(path.join(runtime.store.goalDir, "plan.md"), PLAN, "utf8");

    harness.script(
      (req) => fakeTurnResult(req, { stop: { kind: "infra", cause: "quota" } }),
      {
        when: (req) =>
          fakeTurnIdentity(req).step === PACK_PREP_STEP &&
          req.model.id === "fake-pack-prep",
      },
    );

    harness.script(
      (req) => fakeTurnResult(req, { stop: { kind: "infra", cause: "quota" } }),
      {
        when: (req) =>
          fakeTurnIdentity(req).step === PACK_PREP_STEP &&
          req.model.id === "fake-pack-prep-backup",
      },
    );

    scriptBoundaryFollowThrough(harness, runtime);

    const boundary = await runBoundary(runtime, {
      relaunch: false,
      iteration: 2,
    });
    expect(boundary.decision).toBe("continue");
    expect(boundary.stop).toBeUndefined();

    const pack = fs.readFileSync(
      path.join(runtime.store.goalDir, contextPackRelPath(2)),
      "utf8",
    );
    expect(pack).toContain("(#tasks)");
    expect(pack).toContain("## Paths");

    const records = await runtime.store.listRecords();
    const fallback = records.find((r) => r.step === "packprep-fallback");
    expect(fallback?.ok).toBe(false);
    expect(causeText(fallback?.cause)).toContain(
      "turn stopped on infrastructure:",
    );
    expect(causeText(fallback?.cause)).toContain("no live tier");
  } finally {
    cleanupFlowRepo(repo);
  }
}

describe("pack-preparer outage handling", () => {
  it("advances to backup when primary preparer hits an infra outage", () =>
    runPrimaryInfraOutageTest());

  it("collapses every section when every preparer hits an infra outage", () =>
    runAllPreparersInfraOutageTest());
});
