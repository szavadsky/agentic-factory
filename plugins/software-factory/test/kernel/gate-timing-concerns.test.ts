import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { HOST_SPEED_MEASUREMENT_ENV } from "../../src/core/host-speed.js";
import { hostSpeed } from "../helpers/host-speed.js";
import {
  TEST_DURATIONS_PATH_ENV,
  TIMING_CONCERNS_PATH_ENV,
  flowKey,
  writeTestDurations,
} from "../../src/core/test-durations.js";
import { runGates } from "../../src/kernel/gates.js";
import { makeTmp } from "../helpers/tmp.js";
import { runtimeWith } from "./helpers.js";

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
      fs.rmSync(root, { recursive: true, force: true });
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
      fs.rmSync(root, { recursive: true, force: true });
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
      fs.rmSync(root, { recursive: true, force: true });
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
        `FACTORY_TEST_SLOTS=1 FACTORY_GATE_CPUS=1 FACTORY_TEST_SLOT_HELD=1`;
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
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
