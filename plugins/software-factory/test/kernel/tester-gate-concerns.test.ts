import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { recordedConcernId } from "../../src/core/concerns.js";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { holdsDir } from "../../src/kernel/mailbox.js";
import { syncSeparateHolds } from "../../src/kernel/separate-hold.js";
import { makeTmp } from "../helpers/tmp.js";
import {
  cleanup,
  makeGoal,
  outcome as goalOutcome,
  type E2EGoal,
} from "./e2e-helpers.js";
import { task } from "./helpers.js";
import { makeRuntime, writeTask } from "./s2-helpers.js";
import { writePlan } from "./steer-holds-helpers.js";
import {
  gatesYaml,
  harnessHolding,
  launchWith,
  recordsOf,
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

function inbox(goal: E2EGoal): string[] {
  const dir = path.join(goal.goalDir, "mailbox/inbox");
  return fs.existsSync(dir) ? fs.readdirSync(dir).sort() : [];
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
      expect(concern?.evidence).toContain("e2e:");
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
      const [concern] = (
        records.find((r) => r.step === "tester" && r.actor === "script")
          ?.outcome?.concerns ?? []
      ).map(recordedConcernId);
      const hold = path.join(
        holdsDir(runtime.store),
        `separate-${concern}.yaml`,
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
        { when: (req) => req.prompt.includes("You are the tester") },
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

  it("posts nothing when a gates-only tester is skipped at drain", async () => {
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
              fs.existsSync(pidFile) && fs.readFileSync(pidFile, "utf8") !== "",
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
  }, 60_000);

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
