import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import type { CheckResult } from "../../src/core/checks/types.js";
import { recordedConcernId } from "../../src/core/concerns.js";
import { concernIdentitiesForRecord } from "../../src/kernel/concern-dispositions.js";
import {
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { holdsDir } from "../../src/kernel/mailbox.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { syncSeparateHolds } from "../../src/kernel/separate-hold.js";
import type { RecordedConcern } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { cleanup, type E2EGoal, makeGoal, recordsOf } from "./e2e-helpers.js";
import { task } from "./helpers.js";
import { makeRuntime, writeTask } from "./s2-helpers.js";
import { writePlan } from "./steer-holds-helpers.js";
import { outcome as goalOutcome, outcome as planOutcome } from "./test-env.js";
import {
  gatesYaml,
  harnessHolding,
  inbox,
  launchWith,
  runYaml,
  until,
} from "./tester-helpers.js";

const slowGate = (command: string) =>
  gatesYaml(`{ id: e2e, tier: slow, describe: e2e, command: "${command}" }`);

/** A launch whose tier is gates only: no `slow.prompt`, so no agent turn. */
async function launchGatesOnly(mode: string, command: string) {
  const goal = makeGoal({
    runYaml: runYaml(mode),
    repoYaml: slowGate(command),
  });
  await launchWith(
    goal,
    harnessHolding(() => testerEnded(goal)),
  );
  return goal;
}

function testerEnded(goal: E2EGoal): Promise<void> {
  return until(async () =>
    (await recordsOf(goal)).some(
      (r) => r.step === "tester" && r.actor === "script" && r.endedAt,
    ),
  );
}

function inboxText(goal: E2EGoal): string {
  const [file] = inbox(goal);
  return fs.readFileSync(
    path.join(goal.goalDir, "mailbox/inbox", file ?? ""),
    "utf8",
  );
}

const testerRecord = async (goal: E2EGoal) =>
  (await recordsOf(goal)).find(
    (r) => r.step === "tester" && r.actor === "script",
  );

describe("red slow gate raises a tester concern with no slow prompt", () => {
  it("posts one steer naming the red gate in mode steer", async () => {
    const goal = await launchGatesOnly("steer", "echo boom; exit 1");
    try {
      const [, ...rest] = inbox(goal);
      expect(rest).toEqual([]);
      const text = inboxText(goal);
      const record = await testerRecord(goal);
      const [concern] = record?.outcome?.concerns ?? [];
      expect(concern).toMatchObject({
        kind: "risk",
        calibration: "architect",
        text: "slow gate e2e is red",
      });
      expect(concern?.evidence).toBe("e2e");
      expect(text).toContain(concern?.id ?? "missing");
      expect(text).toContain("slow gate e2e is red");
    } finally {
      cleanup(goal);
    }
  }, 60_000);

  it("holds a feature task in mode separate", async () => {
    const goal = await launchGatesOnly("separate", "exit 1");
    try {
      expect(inbox(goal)).toEqual([]);
      const runtime = await makeRuntime(goal.repo, "demo", {});
      writePlan(runtime);
      await writeTask(
        runtime,
        task("feat-a", { body: "Do feat-a.\nDone when: feat-a works." }),
      );
      const records = await runtime.store.listRecords();
      await syncSeparateHolds(runtime, {
        iteration: 1,
        tasks: await runtime.store.listTasks(),
        records,
      });
      const testerRecord = records.find(
        (r) => r.step === "tester" && r.actor === "script",
      );
      const [concern] = testerRecord?.outcome?.concerns ?? [];
      const concernId = testerRecord
        ? concernIdentitiesForRecord(
            testerRecord,
            concern as RecordedConcern,
          )[0]
        : undefined;
      const hold = path.join(
        holdsDir(runtime.store),
        `separate-${concernId}.yaml`,
      );
      expect(yaml.parse(fs.readFileSync(hold, "utf8")).slugs).toEqual([
        "feat-a",
      ]);
    } finally {
      cleanup(goal);
    }
  }, 60_000);

  it("posts one steer naming a gate concern and an agent concern alike", async () => {
    const goal = makeGoal({
      runYaml: runYaml("steer", "run the e2e suite"),
      repoYaml: slowGate("exit 1"),
    });
    try {
      const harness = harnessHolding(() => testerEnded(goal));
      harness.script(
        (req, ctx) => {
          ctx.writeOutcome(
            goalOutcome({
              concerns: [
                {
                  kind: "risk",
                  calibration: "architect",
                  text: "e2e flakes on retry",
                },
              ],
            }),
          );
          return fakeTurnResult(req);
        },
        { when: (req) => fakeTurnIdentity(req).step === "tester" },
      );
      await launchWith(goal, harness);

      const [file, ...rest] = inbox(goal);
      expect(rest).toEqual([]);
      expect(file).toBeDefined();
      const concerns = (await recordsOf(goal))
        .filter((r) => r.step === "tester")
        .flatMap((r) => r.outcome?.concerns ?? []);
      expect(concerns.map((concern) => concern.text)).toEqual([
        "slow gate e2e is red",
        "e2e flakes on retry",
      ]);
      const text = inboxText(goal);
      for (const concern of concerns)
        expect(text).toContain(concern.id ?? "missing");
    } finally {
      cleanup(goal);
    }
  }, 60_000);

  it("raises no concern when a launch reuses a green verdict", async () => {
    const goal = makeGoal({
      runYaml: runYaml("steer"),
      repoYaml: slowGate("exit 0"),
    });
    try {
      const finished = async () =>
        (await recordsOf(goal)).filter(
          (r) => r.step === "tester" && r.actor === "script" && r.endedAt,
        );
      for (const launch of [1, 2]) {
        await launchWith(
          goal,
          harnessHolding(async () => {
            await until(async () => (await finished()).length === launch);
          }),
        );
      }
      const [first, second] = await finished();
      expect(second?.reusedFrom).toBe(first?.seq);
      expect(second?.outcome).toBeUndefined();
      expect(inbox(goal)).toEqual([]);
    } finally {
      cleanup(goal);
    }
  }, 90_000);

  it.skipIf(process.platform === "win32")(
    "posts nothing when a gates-only tester is skipped at drain",
    async () => {
      const pidFile = path.join(makeTmp("factory-tester-drain-"), "gate.pid");
      const goal = makeGoal({
        runYaml: runYaml("steer"),
        repoYaml: slowGate(`echo $$ > ${pidFile}; exec sleep 60`),
      });
      try {
        await launchWith(
          goal,
          harnessHolding(() =>
            until(
              () =>
                fs.existsSync(pidFile) &&
                fs.readFileSync(pidFile, "utf8") !== "",
            ),
          ),
        );
        const record = await testerRecord(goal);
        expect(record?.skipped).toBe(true);
        expect(record?.outcome).toBeUndefined();
        expect(inbox(goal)).toEqual([]);
      } finally {
        cleanup(goal);
      }
    },
    60_000,
  );

  it.each(["steer", "separate"])(
    "raises no concern and posts nothing for a green slow gate in mode %s",
    async (mode) => {
      const goal = await launchGatesOnly(mode, "exit 0");
      try {
        expect((await testerRecord(goal))?.outcome).toBeUndefined();
        expect(inbox(goal)).toEqual([]);
      } finally {
        cleanup(goal);
      }
    },
    60_000,
  );
});

describe("gate concern shape", () => {
  const advisory = `{ id: e2e, tier: slow, advisory: true, describe: e2e, command: "exit 1" }`;
  it.each(["steer", "separate"])(
    "raises no concern for an advisory red in mode %s",
    async (mode) => {
      const goal = makeGoal({
        runYaml: runYaml(mode),
        repoYaml: gatesYaml(advisory),
      });
      try {
        await launchWith(
          goal,
          harnessHolding(() => testerEnded(goal)),
        );
        expect((await testerRecord(goal))?.outcome).toBeUndefined();
        expect(inbox(goal)).toEqual([]);
      } finally {
        cleanup(goal);
      }
    },
    60_000,
  );

  it.each(["steer", "separate"])(
    "raises no concern for an infra red in mode %s",
    async (mode) => {
      const goal = await launchGatesOnly(mode, "exit 127");
      try {
        expect((await testerRecord(goal))?.outcome).toBeUndefined();
        expect(inbox(goal)).toEqual([]);
      } finally {
        cleanup(goal);
      }
    },
    60_000,
  );

  const junit = (testCase: string) =>
    `<testsuites><testsuite name="s" tests="1" failures="1"><testcase classname="c" name="${testCase}"><failure message="bad">x</failure></testcase></testsuite></testsuites>`;

  /** A slow gate whose JUnit report fails `case-a` on run 1, `case-b` on run 2. */
  function junitGoal(mode: string, dir: string) {
    fs.writeFileSync(path.join(dir, "run0.xml"), junit("case-a"));
    fs.writeFileSync(path.join(dir, "run1.xml"), junit("case-b"));
    const counter = path.join(dir, "n");
    const command = `n=$(cat ${counter} 2>/dev/null || echo 0); echo $((n+1)) > ${counter}; mkdir -p reports; cp ${dir}/run$n.xml $FACTORY_JUNIT_PATH; exit 1`;
    return makeGoal({
      runYaml: runYaml(mode),
      repoYaml: gatesYaml(
        `{ id: e2e, tier: slow, describe: e2e, command: "${command}", format: { junit: "reports/junit.xml" } }`,
      ),
    });
  }

  const finishedTesters = async (goal: E2EGoal) =>
    (await recordsOf(goal)).filter(
      (r) => r.step === "tester" && r.actor === "script" && r.endedAt,
    );

  const launchNth = (goal: E2EGoal, launch: number) =>
    launchWith(
      goal,
      harnessHolding(async () => {
        await until(
          async () => (await finishedTesters(goal)).length === launch,
        );
      }),
    );

  const fingerprintOf = (
    record: { checks?: readonly CheckResult[] } | undefined,
  ) =>
    (
      record?.checks?.[0]?.details as
        | { findings: { fingerprint: string }[] }
        | undefined
    )?.findings[0]?.fingerprint ?? "missing";

  it.skipIf(process.platform === "win32")(
    "keeps one concern id and names the second run's failing case in its steer",
    async () => {
      const dir = makeTmp("factory-gate-shape-");
      const goal = junitGoal("steer", dir);
      try {
        await launchNth(goal, 1);
        await launchNth(goal, 2);
        const [first, second] = await finishedTesters(goal);
        const ids = [first, second].map((r) =>
          (r?.outcome?.concerns ?? []).map(recordedConcernId),
        );
        expect(ids[0]).toHaveLength(1);
        expect(ids[1]).toEqual(ids[0]);
        const texts = inbox(goal).map((file) =>
          fs.readFileSync(
            path.join(goal.goalDir, "mailbox/inbox", file),
            "utf8",
          ),
        );
        expect(texts).toHaveLength(2);
        const [fingerprintA, fingerprintB] = [first, second].map(fingerprintOf);
        expect(fingerprintA).not.toBe(fingerprintB);
        expect(texts[0]).toContain(fingerprintA);
        expect(texts[1]).toMatch(/1 failing: .*case-b/);
        expect(texts[1]).toContain(fingerprintB);
        expect(texts[1]).not.toContain(fingerprintA);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        cleanup(goal);
      }
    },
    90_000,
  );

  it.skipIf(process.platform === "win32")(
    "keeps the hold across the architect turn and lifts it when the gate runs green",
    async () => {
      const dir = makeTmp("factory-gate-hold-");
      const goal = junitGoal("separate", dir);
      try {
        await launchNth(goal, 1);
        const runtime = await makeRuntime(goal.repo, "demo", {});
        writePlan(runtime);
        const [first] = await finishedTesters(goal);
        const [concern] = first?.outcome?.concerns ?? [];
        const concernId = first
          ? (concernIdentitiesForRecord(first, concern as RecordedConcern)[0] ??
            "")
          : "";
        const holdFiles = () =>
          fs
            .readdirSync(holdsDir(runtime.store))
            .filter((f) => f.startsWith("separate-"));
        await syncSeparateHolds(runtime, {
          iteration: 1,
          tasks: await runtime.store.listTasks(),
          records: await runtime.store.listRecords(),
        });
        expect(holdFiles()).toEqual([`separate-${concernId}.yaml`]);

        // The plan-check resolve is the hold's exit.
        await runtime.store.appendRecord(scriptMeta(1, "plancheck"), {
          ok: true,
          outcome: planOutcome({
            planCheck: {
              verdict: "progress",
              evidence: [],
              followUps: [],
              concerns: [{ id: concernId, action: "resolve", reason: "fixed" }],
            },
          }),
        });
        await syncSeparateHolds(runtime, {
          iteration: 1,
          tasks: await runtime.store.listTasks(),
          records: await runtime.store.listRecords(),
        });
        expect(holdFiles()).toEqual([]);

        // The next launch fails a new test case. A red gate's exits are a green
        // goal-head run or a PM hold close, so the boundary architect's turn
        // leaves the hold.
        await launchNth(goal, 2);
        const [, second] = await finishedTesters(goal);
        const [secondConcern] = second?.outcome?.concerns ?? [];
        const secondId = second
          ? (concernIdentitiesForRecord(
              second,
              secondConcern as RecordedConcern,
            )[0] ?? "")
          : "";
        // The second run fails a new test case: a new identity, not a re-raise.
        expect(secondId).not.toBe(concernId);
        await syncSeparateHolds(runtime, {
          iteration: 2,
          tasks: await runtime.store.listTasks(),
          records: await runtime.store.listRecords(),
        });
        expect(holdFiles()).toEqual([`separate-${secondId}.yaml`]);

        await runtime.store.appendRecord(scriptMeta(2, "tester"), {
          ok: true,
          checks: [
            {
              name: "e2e",
              ok: true,
              summary: "pass",
              output: "",
              fingerprint: "ok",
            },
          ],
        });
        await syncSeparateHolds(runtime, {
          iteration: 3,
          tasks: await runtime.store.listTasks(),
          records: await runtime.store.listRecords(),
        });
        expect(holdFiles()).toEqual([]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        cleanup(goal);
      }
    },
    90_000,
  );

  it.skipIf(process.platform === "win32")(
    "deduplicates identical slow-gate failures across launches in steer mode and routes once on regression",
    async () => {
      const dir = makeTmp("factory-gate-dedupe-");
      fs.writeFileSync(path.join(dir, "fail.xml"), junit("case-a"));
      fs.writeFileSync(
        path.join(dir, "pass.xml"),
        `<testsuites><testsuite name="s" tests="1" failures="0"><testcase classname="c" name="case-a"/></testsuite></testsuites>`,
      );
      const modeFile = path.join(dir, "mode");
      fs.writeFileSync(modeFile, "fail");
      const command = `m=$(cat ${modeFile}); mkdir -p reports; cp ${dir}/$m.xml $FACTORY_JUNIT_PATH; test $m = pass`;
      const goal = makeGoal({
        runYaml: runYaml("steer"),
        repoYaml: gatesYaml(
          `{ id: e2e, tier: slow, describe: e2e, command: "${command}", format: { junit: "reports/junit.xml" } }`,
        ),
      });
      try {
        await launchNth(goal, 1);
        await launchNth(goal, 2);
        await launchNth(goal, 3);
        expect(inbox(goal)).toHaveLength(1);

        fs.writeFileSync(modeFile, "pass");
        await launchNth(goal, 4);
        expect(inbox(goal)).toHaveLength(1);

        // Move the goal branch tree so Launch 5 re-runs the slow gate instead of reusing Launch 4's green tree verdict.
        goal.repo.writeFile("touch.txt", "regressed\n");
        goal.repo.commit("advance goal tree");
        fs.writeFileSync(modeFile, "fail");
        await launchNth(goal, 5);
        await launchNth(goal, 6);
        expect(inbox(goal)).toHaveLength(2);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
        cleanup(goal);
      }
    },
    90_000,
  );
});
