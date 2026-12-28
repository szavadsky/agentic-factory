import { describe, expect, it } from "bun:test";
import { recordedConcernId } from "../../src/core/concerns.js";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { GATE_LEDGER_FILE } from "../../src/kernel/gate-identity-ledger-types.js";
import { collectSteerRoutes } from "../../src/kernel/mailbox.js";
import { startTester } from "../../src/kernel/tester.js";
import { noBound } from "../helpers/consult-bound.js";
import { cleanup, type E2EGoal, makeGoal, recordsOf } from "./e2e-helpers.js";
import { task } from "./helpers.js";
import { makeRuntime, writeTask } from "./s2-helpers.js";
import {
  approver,
  implementer,
  writeHold,
  writePlan,
} from "./steer-helpers.js";
import { outcome as goalOutcome, outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import {
  gatesYaml,
  harnessHolding,
  inbox as inboxFiles,
  launchWith,
  runYaml,
  until,
} from "./tester-helpers.js";

const TESTER_CONCERNS = [
  { kind: "risk", calibration: "architect", text: "e2e flakes on retry" },
  {
    kind: "debt",
    calibration: "fyi",
    text: "no coverage of export",
    evidence: "src/export.ts",
  },
];

const FLAKE_ID = recordedConcernId({
  kind: "risk",
  text: "e2e flakes on retry",
});

const testerDone = async (goal: E2EGoal) =>
  (await recordsOf(goal)).filter(
    (r) => r.step === "tester" && r.actor === "script" && r.endedAt,
  );

/** Scripts the tester to answer `concerns` on its first turn only. */
function scriptTester(harness: FakeHarness, concerns: unknown[]): void {
  let answered = false;
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(goalOutcome({ concerns: answered ? [] : concerns }));
      answered = true;
      return fakeTurnResult(req);
    },
    { when: (req) => fakeTurnIdentity(req).step === "tester" },
  );
}

describe("tester concerns routed as a steer", () => {
  it("posts one steer naming every concern id that the next dispatch's PM turn routes", async () => {
    const goal = makeGoal({
      runYaml: runYaml("steer", "run the e2e suite"),
      repoYaml: gatesYaml("{ id: fast, command: 'true' }"),
    });
    try {
      const first = harnessHolding(() =>
        until(async () => (await testerDone(goal)).length === 1),
      );
      scriptTester(first, TESTER_CONCERNS);
      await launchWith(goal, first);

      const files = inboxFiles(goal);
      expect(files).toHaveLength(1);
      const file = files[0] ?? "";
      const steerId = file.replace(/\.md$/, "");
      const text = fs.readFileSync(
        path.join(goal.goalDir, "mailbox/inbox", files[0]!),
        "utf8",
      );
      const turn = (await recordsOf(goal)).find(
        (r) => r.step === "tester" && r.actor === "agent",
      );
      const ids = (turn?.outcome?.concerns ?? []).map((c) => c.id ?? "");
      expect(ids).toHaveLength(2);
      for (const id of ids) expect(text).toContain(id);
      expect(text).toContain("e2e flakes on retry");
      expect(text).toContain("src/export.ts");

      // The steer waited with no iteration open; the next dispatch's PM turn answers it.
      const next = new FakeHarness({ id: "fake" });
      const runtime = await makeRuntime(goal.repo, "demo", { fake: next });
      writePlan(runtime);
      await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
      let pmPrompt = "";
      next.script(
        (req, ctx) => {
          pmPrompt = promptWithFolder(req);
          writeHold(runtime, steerId, []);
          ctx.writeOutcome(
            outcome({
              summary: "tester concerns routed",
              steerRoutes: [{ steer: steerId, route: "architect" }],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: (req) => promptWithFolder(req).includes(steerId) },
      );
      // The mid-iteration concern turn judges what the steer named, in
      // concerns mode; scope the flow scripts so PM turns cannot take them.
      next.script(
        (req, ctx) => {
          writeHold(runtime, FLAKE_ID, []);
          ctx.writeOutcome(outcome({ summary: "concerns forwarded" }));
          return fakeTurnResult(req);
        },
        {
          when: (req) => fakeTurnIdentity(req).step === "pm",
          fallback: true,
        },
      );
      next.script(implementer("alpha.txt"), {
        when: (req) => fakeTurnIdentity(req).step === "implement",
      });
      next.script(approver("alpha is correct"), {
        when: (req) => fakeTurnIdentity(req).step === "review",
      });
      await runDispatch(runtime, { ...noBound, iteration: 1 });
      for (const id of ids) expect(pmPrompt).toContain(id);
      expect(pmPrompt).toContain("e2e flakes on retry");
      expect(
        collectSteerRoutes(await runtime.store.listRecords()).get(steerId)
          ?.route,
      ).toBe("architect");
    } finally {
      cleanup(goal);
    }
  });

  it("posts no steer when the tester raises no concern", async () => {
    const goal = makeGoal({
      runYaml: runYaml("steer", "run the e2e suite"),
      repoYaml: gatesYaml("{ id: fast, command: 'true' }"),
    });
    try {
      const harness = harnessHolding(() =>
        until(async () => (await testerDone(goal)).length === 1),
      );
      scriptTester(harness, []);
      await launchWith(goal, harness);
      expect(inboxFiles(goal)).toEqual([]);
    } finally {
      cleanup(goal);
    }
  });

  it("posts no steer under mode separate", async () => {
    const goal = makeGoal({
      runYaml: runYaml("separate", "run the e2e suite"),
      repoYaml: gatesYaml("{ id: fast, command: 'true' }"),
    });
    try {
      const harness = harnessHolding(() =>
        until(async () => (await testerDone(goal)).length === 1),
      );
      scriptTester(harness, TESTER_CONCERNS);
      await launchWith(goal, harness);
      expect(inboxFiles(goal)).toEqual([]);
    } finally {
      cleanup(goal);
    }
  });

  it("posts nothing from a tester killed at drain", async () => {
    const goal = makeGoal({
      runYaml: runYaml("steer", "run the e2e suite"),
      repoYaml: gatesYaml("{ id: fast, command: 'true' }"),
    });
    try {
      let testerStarted = () => {};
      const started = new Promise<void>((resolve) => {
        testerStarted = resolve;
      });
      const harness = harnessHolding(() => started);
      harness.script(
        async (req, ctx) => {
          testerStarted();
          await new Promise<void>((resolve) =>
            req.signal?.addEventListener("abort", () => resolve(), {
              once: true,
            }),
          );
          ctx.writeOutcome(goalOutcome({ concerns: TESTER_CONCERNS }));
          return fakeTurnResult(req);
        },
        { when: (req) => fakeTurnIdentity(req).step === "tester" },
      );
      await launchWith(goal, harness);
      expect(inboxFiles(goal)).toEqual([]);
    } finally {
      cleanup(goal);
    }
  });

  it("finishes posting a gate steer when stop arrives after its record settles", async () => {
    const goal = makeGoal({
      runYaml: runYaml("steer"),
      repoYaml: gatesYaml(
        '{ id: e2e, tier: slow, describe: e2e, command: "exit 1" }',
      ),
    });
    try {
      const runtime = await makeRuntime(goal.repo, "demo", {});
      let markCommit!: () => void;
      let releaseHold!: () => void;
      const atCommit = new Promise<void>((resolve) => {
        markCommit = resolve;
      });
      const hold = new Promise<void>((resolve) => {
        releaseHold = resolve;
      });
      const writeFile = runtime.store.writeFile.bind(runtime.store);
      let recordEnded = false;
      const startRecord = runtime.store.startRecord.bind(runtime.store);
      runtime.store.startRecord = async (meta) => {
        const record = await startRecord(meta);
        if (meta.step !== "tester") return record;
        const finish = record.finish.bind(record);
        record.finish = async (end) => {
          const finished = await finish(end);
          recordEnded = true;
          return finished;
        };
        return record;
      };
      runtime.store.writeFile = async (...args) => {
        await writeFile(...args);
        if (recordEnded && String(args[0]) === GATE_LEDGER_FILE) {
          recordEnded = false;
          markCommit();
          await hold;
        }
      };
      const tester = await startTester(runtime, "steer");
      expect(tester).toBeDefined();
      await atCommit;
      const stopping = tester!.stop();
      releaseHold();
      await stopping;
      expect(inboxFiles(goal)).toHaveLength(1);
    } finally {
      cleanup(goal);
    }
  });
});
