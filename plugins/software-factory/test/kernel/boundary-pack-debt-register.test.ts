import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { recordedConcernId } from "../../src/core/concerns.js";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { runBoundary } from "../../src/kernel/boundary.js";
import { contextPackRelPath } from "../../src/kernel/context-pack.js";
import { openDebts } from "../../src/kernel/derive.js";
import { holdsDir } from "../../src/kernel/mailbox.js";
import { PLAN_CHECK_STEP } from "../../src/kernel/plan-check.js";
import { scriptBoundaryFollowThrough } from "./boundary-helpers.js";
import { task } from "./helpers.js";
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

const REGISTER_DEBT = {
  kind: "debt" as const,
  calibration: "architect" as const,
  text: "the retry helper duplicates the gate probe",
};
const FOLDED_CONCERN = {
  kind: "risk" as const,
  calibration: "architect" as const,
  text: "the probe rename breaks the old dashboard",
};
const STALE_CONCERN = {
  kind: "risk" as const,
  calibration: "architect" as const,
  text: "an old note about the dashboard",
};
const CROSS_CONCERN = {
  kind: "risk" as const,
  calibration: "architect" as const,
  text: "the interface changes across layers",
  evidence: "plan.md",
};

describe("boundary debt register", () => {
  it("drops checker-closed debt from the register and digests PM-settled concerns", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      fs.writeFileSync(
        path.join(runtime.store.goalDir, "plan.md"),
        PLAN,
        "utf8",
      );
      await writeRuntimeTask(
        runtime,
        task("owner", {
          scope: ["owner.txt"],
          concerns: [recordedConcernId(FOLDED_CONCERN)],
        }),
      );
      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: "raiser",
          step: "implement",
          round: 1,
          actor: "agent",
        },
        {
          ok: true,
          outcome: outcome({
            summary: "raiser shipped",
            concerns: [
              REGISTER_DEBT,
              FOLDED_CONCERN,
              STALE_CONCERN,
              CROSS_CONCERN,
            ],
          }),
        },
      );
      const [debt] = openDebts(await runtime.store.listRecords());
      if (!debt?.id) throw new Error("the raised debt is not in the register");
      const staleId = recordedConcernId(STALE_CONCERN);
      fs.mkdirSync(holdsDir(runtime.store), { recursive: true });
      fs.writeFileSync(
        path.join(holdsDir(runtime.store), `${staleId}.yaml`),
        yaml.stringify({ slugs: [], goal: false, closed: "fixed on head" }),
        "utf8",
      );
      await runtime.store.appendRecord(
        {
          iteration: 1,
          round: 1,
          slug: undefined,
          step: PLAN_CHECK_STEP,
          actor: "agent",
        },
        {
          ok: true,
          outcome: outcome({
            summary: "checked",
            planCheck: {
              verdict: "architect",
              evidence: [],
              followUps: [],
              concerns: [],
            },
            debtClosed: [{ id: debt.id, reason: "the helper is gone" }],
          }),
        },
      );
      scriptBoundaryFollowThrough(harness, runtime);
      const boundary = await runBoundary(runtime, {
        relaunch: false,
        iteration: 2,
      });
      expect(boundary.decision).toBe("continue");
      const pack = fs.readFileSync(
        path.join(runtime.store.goalDir, contextPackRelPath(2)),
        "utf8",
      );
      const register = pack.slice(pack.indexOf("## Debt register"));
      expect(register).toContain("- none open");
      expect(register).not.toContain(REGISTER_DEBT.text);
      const forwarded = pack.slice(
        pack.indexOf("## Forwarded concerns"),
        pack.indexOf("## Debt register"),
      );
      expect(forwarded).toContain(
        `- [architect/risk] ${CROSS_CONCERN.text} (${CROSS_CONCERN.evidence}) — raiser implement r1`,
      );
      expect(forwarded.match(/^- \[/gm)).toHaveLength(1);
      expect(forwarded.match(/handled below/g)).toHaveLength(2);
      expect(forwarded).toContain(`handled below: ${FOLDED_CONCERN.text}`);
      expect(forwarded).toContain(`handled below: ${STALE_CONCERN.text}`);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 90_000);
});
