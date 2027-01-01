import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { commitAll } from "../../src/core/git/commit.js";
import { HOST_SPEED_MEASUREMENT_ENV } from "../../src/core/host-speed.js";
import {
  flowKey,
  TEST_DURATIONS_PATH_ENV,
  TIMING_CONCERNS_PATH_ENV,
  writeTestDurations,
} from "../../src/core/test-durations.js";
import { deriveConcerns } from "../../src/kernel/concern-dispositions.js";
import { runTaskGates } from "../../src/kernel/flow-gates.js";
import { runGates } from "../../src/kernel/gates.js";
import { ensureTaskWorktree } from "../../src/kernel/worktree.js";
import { hostSpeed } from "../helpers/host-speed.js";
import { makeTmp } from "../helpers/tmp.js";
import { cleanup, makeGoal, recordsOf } from "./e2e-helpers.js";
import { runtimeWith, task } from "./helpers.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";
import {
  gatesYaml,
  harnessHoldingTester,
  launchWith,
  runYaml,
  until,
} from "./tester-helpers.js";

const RUNNER = path.resolve(import.meta.dir, "../../scripts/run-tests.ts");

const CONCERN = {
  flow: "test/cli/e2e.test.ts > main flow",
  durationMs: 4200,
  hostSlowdown: 1,
  normalizedMs: 4200,
  baselineMedianMs: 1000,
  baselineMadMs: 100,
  thresholdMs: 1500,
  sampleCount: 5,
};

describe("gate timing concerns", () => {
  const JUNIT = `<testsuites><testsuite name="test/cli/e2e.test.ts" file="test/cli/e2e.test.ts">
  <testcase name="main flow" file="test/cli/e2e.test.ts" time="4.2" /></testsuite></testsuites>`;

  it("keeps the gate green, records details.timingConcerns, updates summary and consumes the record", async () => {
    const root = makeTmp("gate-timing-concern-");
    try {
      fs.writeFileSync(path.join(root, "junit.xml"), JUNIT);
      const gate = {
        id: "e2e",
        command:
          'mkdir -p reports && cp junit.xml "$FACTORY_JUNIT_PATH" && ' +
          `if [ -n "$EMIT_CONCERN" ]; then printf '%s' '${JSON.stringify([CONCERN])}' > "$${TIMING_CONCERNS_PATH_ENV}"; fi`,
        format: { junit: "reports/junit.xml" },
      };

      const [withConcern] = await runGates(
        runtimeWith(root, [
          {
            ...gate,
            command: `EMIT_CONCERN=1; export EMIT_CONCERN; ${gate.command}`,
          },
        ]),
        root,
      );
      expect(withConcern!.ok).toBe(true);
      expect(withConcern!.summary).toBe("pass; 1 timing concern");
      expect(
        (withConcern!.details as { timingConcerns?: unknown }).timingConcerns,
      ).toEqual([CONCERN]);
      expect(fs.readdirSync(path.join(root, "reports"))).toEqual([]);

      // Next clean run inherits nothing.
      const [clean] = await runGates(runtimeWith(root, [gate]), root);
      expect(clean!.ok).toBe(true);
      expect(clean!.summary).toBe("pass");
      expect(
        (clean!.details as { timingConcerns?: unknown }).timingConcerns,
      ).toBeUndefined();
    } finally {
      removeTreeSync(root);
    }
  });

  it("records a note and keeps the gate green when the timing concerns file is unreadable", async () => {
    const root = makeTmp("gate-timing-bad-");
    try {
      fs.writeFileSync(path.join(root, "junit.xml"), JUNIT);
      const [check] = await runGates(
        runtimeWith(root, [
          {
            id: "e2e",
            command:
              'mkdir -p reports && cp junit.xml "$FACTORY_JUNIT_PATH" && ' +
              `printf "not json" > "$${TIMING_CONCERNS_PATH_ENV}"`,
            format: { junit: "reports/junit.xml" },
          },
        ]),
        root,
      );
      expect(check!.ok).toBe(true);
      expect(check!.summary).toContain("timing concerns record unreadable");
      expect(
        (check!.details as { timingConcerns?: unknown }).timingConcerns,
      ).toBeUndefined();
      expect(fs.readdirSync(path.join(root, "reports"))).toEqual([]);
    } finally {
      removeTreeSync(root);
    }
  });

  it("clears a stale timing concerns record before running the gate", async () => {
    const root = makeTmp("gate-timing-stale-");
    try {
      fs.writeFileSync(path.join(root, "junit.xml"), JUNIT);
      fs.mkdirSync(path.join(root, "reports"));
      fs.writeFileSync(
        path.join(root, "reports/junit.xml.timing-concerns.json"),
        JSON.stringify([CONCERN]),
      );
      const [clean] = await runGates(
        runtimeWith(root, [
          {
            id: "e2e",
            command: 'mkdir -p reports && cp junit.xml "$FACTORY_JUNIT_PATH"',
            format: { junit: "reports/junit.xml" },
          },
        ]),
        root,
      );
      expect(clean!.ok).toBe(true);
      expect(
        (clean!.details as { timingConcerns?: unknown }).timingConcerns,
      ).toBeUndefined();
    } finally {
      removeTreeSync(root);
    }
  });

  it("surfaces a slowdown concern from the real tests runner without failing the gate", async () => {
    const root = makeTmp("gate-timing-runner-");
    try {
      const store = path.join(root, "durations.json");
      const key = flowKey("flow-e2e.test.ts", "slow user flow");
      fs.writeFileSync(
        path.join(root, "flow-e2e.test.ts"),
        [
          'import { expect, it } from "bun:test";',
          'it("slow user flow", async () => {',
          "  await Bun.sleep(150);",
          "  expect(true).toBe(true);",
          "});",
          "",
        ].join("\n"),
      );
      writeTestDurations(store, {
        version: 1,
        files: {},
        flows: {
          [key]: [
            { durationMs: 20, hostSlowdown: 1 },
            { durationMs: 20, hostSlowdown: 1 },
            { durationMs: 20, hostSlowdown: 1 },
          ],
        },
      });
      const env =
        `${TEST_DURATIONS_PATH_ENV}="${store}" ` +
        `${HOST_SPEED_MEASUREMENT_ENV}='${JSON.stringify(hostSpeed(1))}' ` +
        `FACTORY_GATE_CPUS=1`;
      const [check] = await runGates(
        runtimeWith(root, [
          {
            id: "e2e",
            command: `${env} "${process.execPath}" "${RUNNER}" flow-e2e.test.ts`,
            format: { junit: "reports/junit.xml" },
          },
        ]),
        root,
      );
      expect(check!.ok).toBe(true);
      expect(check!.summary).toBe("pass; 1 timing concern");
      const concerns = (
        check!.details as { timingConcerns?: Array<{ flow: string }> }
      ).timingConcerns;
      expect(concerns).toHaveLength(1);
      expect(concerns?.[0]?.flow).toBe(key);
      expect(fs.readdirSync(path.join(root, "reports"))).toEqual([]);
    } finally {
      removeTreeSync(root);
    }
  });

  it("raises one concern per flow and keeps each single when the tree verdict is reused", async () => {
    const otherConcern = {
      ...CONCERN,
      flow: "test/cli/e2e.test.ts > other flow",
      durationMs: 4300,
      normalizedMs: 4300,
    };
    const junit =
      '<testsuites><testsuite name="test/cli/e2e.test.ts" file="test/cli/e2e.test.ts"><testcase name="main flow" file="test/cli/e2e.test.ts" time="4.2" /></testsuite></testsuites>';
    const concernsJson = JSON.stringify([CONCERN, otherConcern]);
    const { repo, goal } = setupFlowRepo({
      gates: [
        {
          id: "e2e",
          command:
            `mkdir -p reports && printf '%s' '${junit}' > "$FACTORY_JUNIT_PATH" && ` +
            `printf '%s' '${concernsJson}' > "$${TIMING_CONCERNS_PATH_ENV}"`,
          format: { junit: "reports/junit.xml" },
        },
      ],
    });
    try {
      const runtime = await makeRuntime(repo, goal, {});
      const file = task("timing-reuse");
      const ensured = await ensureTaskWorktree(runtime, file);
      fs.writeFileSync(path.join(ensured.path, "note.txt"), "work\n", "utf8");
      await commitAll(runtime.repo, ensured.path, "factory: work");
      const meta = { iteration: 1, slug: file.slug, round: 1 };
      await runTaskGates(
        runtime,
        file,
        meta,
        ensured.path,
        new Set(),
        await runtime.store.listRecords(),
      );
      const first = (await runtime.store.listRecords()).find(
        (record) => record.step === "checks",
      );
      expect(first?.ok).toBe(true);
      expect(first?.outcome?.concerns).toHaveLength(2);
      const firstConcerns = [...deriveConcerns([first!]).concerns.values()];
      expect(firstConcerns.map((concern) => concern.kind)).toEqual([
        "debt",
        "debt",
      ]);
      for (const source of [CONCERN, otherConcern]) {
        expect(
          firstConcerns.some((concern) => concern.text.includes(source.flow)),
        ).toBe(true);
        expect(
          firstConcerns.some((concern) =>
            (concern.evidence ?? "").includes("e2e"),
          ),
        ).toBe(true);
      }
      await runTaskGates(
        runtime,
        file,
        meta,
        ensured.path,
        new Set(),
        await runtime.store.listRecords(),
      );
      const checks = (await runtime.store.listRecords()).filter(
        (record) => record.step === "checks",
      );
      expect(checks).toHaveLength(2);
      const reused = checks[1]!;
      expect(reused.reusedFrom).toBe(first!.seq);
      expect(reused.ok).toBe(true);
      expect(reused.outcome).toBeUndefined();
      const after = [...deriveConcerns(checks).concerns.values()];
      expect(after).toHaveLength(2);
      for (const concern of after) expect(concern.occurrences).toBe(1);
    } finally {
      cleanupFlowRepo(repo);
    }
  });

  it("raises one timing concern from a green slow gate and keeps it single on reuse", async () => {
    const dir = makeTmp("factory-tester-timing-");
    const flow = "test/cli/e2e.test.ts > main flow";
    fs.writeFileSync(
      path.join(dir, "pass.xml"),
      `<testsuites><testsuite name="test/cli/e2e.test.ts" file="test/cli/e2e.test.ts"><testcase name="main flow" file="test/cli/e2e.test.ts" time="4.2" /></testsuite></testsuites>`,
    );
    fs.writeFileSync(
      path.join(dir, "timing.json"),
      JSON.stringify([
        {
          flow,
          durationMs: 4200,
          hostSlowdown: 1,
          normalizedMs: 4200,
          baselineMedianMs: 1000,
          baselineMadMs: 100,
          thresholdMs: 1500,
          sampleCount: 5,
        },
      ]),
    );
    const commandDir = dir.replaceAll("\\", "/");
    const command = `mkdir -p reports && cp ${commandDir}/pass.xml $FACTORY_JUNIT_PATH && cp ${commandDir}/timing.json $FACTORY_TIMING_CONCERNS_PATH && exit 0`;
    const goal = makeGoal({
      runYaml: runYaml("steer"),
      repoYaml: gatesYaml(
        `{ id: e2e, tier: slow, describe: e2e, command: "${command}", format: { junit: "reports/junit.xml" } }`,
      ),
    });
    try {
      const finished = async () =>
        (await recordsOf(goal)).filter(
          (r) => r.step === "tester" && r.actor === "script" && r.endedAt,
        );
      for (const launch of [1, 2]) {
        await launchWith(
          goal,
          harnessHoldingTester(async () => {
            await until(async () => (await finished()).length === launch);
          }),
        );
      }
      const [first, second] = await finished();
      expect(first?.ok).toBe(true);
      expect(first?.outcome?.concerns).toHaveLength(1);
      const [concern] = first?.outcome?.concerns ?? [];
      expect(concern?.kind).toBe("debt");
      expect(concern?.text).toContain(flow);
      expect(concern?.evidence).toContain("e2e");
      expect(second?.ok).toBe(true);
      expect(second?.reusedFrom).toBe(first?.seq);
      expect(second?.outcome).toBeUndefined();
      const inboxDir = path.join(goal.goalDir, "mailbox/inbox");
      const inbox = fs.readdirSync(inboxDir).sort();
      expect(inbox).toHaveLength(1);
      const text = fs.readFileSync(path.join(inboxDir, inbox[0]!), "utf8");
      expect(text).toContain(concern?.id ?? "missing");
      expect(text).toContain(flow);
    } finally {
      removeTreeSync(dir);
      cleanup(goal);
    }
  });
});
