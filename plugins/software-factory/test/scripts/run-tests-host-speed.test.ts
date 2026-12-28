import { beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hasTimeout, parseJunit } from "../../src/core/checks/junit.js";
import {
  HOST_SPEED_PATH_ENV,
  HOST_SPEED_SLOWDOWN_ENV,
  type HostSpeedMeasurement,
} from "../../src/core/host-speed.js";
import { GATE_DEADLINE_ENV } from "../../src/kernel/gates-deadline.js";
import { makeTmp } from "../helpers/tmp.js";

const RUNNER = path.resolve(import.meta.dir, "../../scripts/run-tests.ts");

describe("parseJunit timeout detection", () => {
  it("marks TimeoutError and timed-out failures while leaving normal failures unmarked", () => {
    const report = parseJunit(`<?xml version="1.0" encoding="UTF-8"?>
<testsuites>
  <testsuite name="a.test.ts" file="a.test.ts">
    <testcase name="hangs" file="a.test.ts">
      <failure type="TimeoutError" message="test timed out" />
    </testcase>
    <testcase name="asserts" file="a.test.ts">
      <failure type="Error" message="expect(1).toBe(2)" />
    </testcase>
    <testcase name="passes" file="a.test.ts" />
  </testsuite>
</testsuites>`);
    expect(hasTimeout(report)).toBe(true);
    expect(report.cases[0]?.timedOut).toBe(true);
    expect(report.cases[1]?.timedOut).toBeUndefined();
    expect(report.cases[2]?.timedOut).toBeUndefined();

    const nonTimeout = parseJunit(`<?xml version="1.0" encoding="UTF-8"?>
<testsuites>
  <testsuite name="b.test.ts" file="b.test.ts">
    <testcase name="asserts" file="b.test.ts">
      <failure type="Error" message="boom" />
    </testcase>
  </testsuite>
</testsuites>`);
    expect(hasTimeout(nonTimeout)).toBe(false);

    const timeoutWord = parseJunit(`<?xml version="1.0" encoding="UTF-8"?>
<testsuites>
  <testsuite name="timeout-word.test.ts" file="timeout-word.test.ts">
    <testcase name="asserts" file="timeout-word.test.ts">
      <failure type="Error" message="expect(1).toBe(2)">at /tmp/timeout-word.test.ts:5:5
test timed out after 150ms</failure>
    </testcase>
  </testsuite>
</testsuites>`);
    expect(timeoutWord.cases[0]?.timedOut).toBeUndefined();
    expect(hasTimeout(timeoutWord)).toBe(false);
    expect(hasTimeout(undefined)).toBe(false);
  });
});

describe("tests runner host speed", () => {
  let root: string;

  beforeAll(() => {
    root = makeTmp("run-tests-host-speed-");
    const files: Record<string, string> = {
      "exposes-env.test.ts": [
        'import { expect, it } from "bun:test";',
        'it("exposes slowdown and clears record path", () => {',
        `  const slowdown = Number(process.env.${HOST_SPEED_SLOWDOWN_ENV});`,
        "  expect(Number.isFinite(slowdown)).toBe(true);",
        "  expect(slowdown).toBeGreaterThanOrEqual(1);",
        `  expect(process.env.${HOST_SPEED_PATH_ENV}).toBeUndefined();`,
        "});",
        "",
      ].join("\n"),
      "timeout-then-pass.test.ts": [
        'import { it } from "bun:test";',
        'import fs from "node:fs";',
        'import path from "node:path";',
        'const marker = path.join(import.meta.dir, "timeout.marker");',
        'it("times out once then passes", async () => {',
        "  if (fs.existsSync(marker)) {",
        "    fs.rmSync(marker);",
        "    await new Promise((resolve) => setTimeout(resolve, 1_500));",
        "  }",
        "}, 150);",
        "",
      ].join("\n"),
      "assert-then-pass.test.ts": [
        'import { expect, it } from "bun:test";',
        'import fs from "node:fs";',
        'import path from "node:path";',
        'const marker = path.join(import.meta.dir, "assert.marker");',
        'it("fails assertion once then passes", () => {',
        "  if (fs.existsSync(marker)) {",
        "    fs.rmSync(marker);",
        "    expect(1).toBe(2);",
        "  }",
        "});",
        "",
      ].join("\n"),
      "timeout-word.test.ts": [
        'import { expect, it } from "bun:test";',
        'import fs from "node:fs";',
        'import path from "node:path";',
        'const marker = path.join(import.meta.dir, "timeout-word.marker");',
        'it("fails assertion once then passes", () => {',
        "  if (fs.existsSync(marker)) {",
        "    fs.rmSync(marker);",
        "    expect(1).toBe(2);",
        "  }",
        "});",
        "",
      ].join("\n"),
      "assert-then-timeout.test.ts": [
        'import { expect, it } from "bun:test";',
        'import fs from "node:fs";',
        'import path from "node:path";',
        'const marker = path.join(import.meta.dir, "assert-timeout.marker");',
        'const stamp = path.join(import.meta.dir, "assert-timeout.stamp");',
        'it("fails assertion once then times out on retry", async () => {',
        "  if (fs.existsSync(marker)) {",
        "    fs.writeFileSync(stamp, String(Date.now()));",
        "    await new Promise((resolve) => setTimeout(resolve, 1_500));",
        "  } else {",
        '    fs.writeFileSync(marker, "once\\n");',
        "    expect(1).toBe(2);",
        "  }",
        "}, 150);",
        "",
      ].join("\n"),
    };
    for (const [name, content] of Object.entries(files)) {
      fs.writeFileSync(path.join(root, name), content);
    }
  });

  function execRunner(file: string, speedPath: string) {
    const result = spawnSync(process.execPath, [RUNNER, file], {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        FACTORY_JUNIT_PATH: undefined,
        FACTORY_FLAKE_PATH: undefined,
        FACTORY_RUN_CONDITIONS_PATH: undefined,
        FACTORY_SUITE_TIMEOUT_SEC: "30",
        [GATE_DEADLINE_ENV]: undefined,
        FACTORY_TEST_SLOT_HELD: "1",
        [HOST_SPEED_PATH_ENV]: speedPath,
      },
    });
    return {
      code: result.status,
      stderr: result.stderr ?? "",
      stdout: result.stdout ?? "",
    };
  }

  it("measures at start, writes the record, and exposes slowdown without leaking the path", () => {
    const speedPath = path.join(root, "exposes.host-speed.json");
    const run = execRunner("exposes-env.test.ts", speedPath);
    expect(run.code).toBe(0);
    const lines = run.stderr
      .split("\n")
      .filter((line) => line.startsWith("tests gate: host speed "));
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("re-measured after timeout");

    const record = JSON.parse(
      fs.readFileSync(speedPath, "utf8"),
    ) as HostSpeedMeasurement;
    expect(record.slowdown).toBeGreaterThanOrEqual(1);
    expect(record.operations.processStart.slowdown).toBeGreaterThanOrEqual(1);
    expect(record.operations.diskWrite.slowdown).toBeGreaterThanOrEqual(1);
    expect(record.operations.gitCommit.slowdown).toBeGreaterThanOrEqual(1);
  });

  it("re-measures after a test timeout before retrying", () => {
    fs.writeFileSync(path.join(root, "timeout.marker"), "once\n");
    const speedPath = path.join(root, "timeout.host-speed.json");
    const run = execRunner("timeout-then-pass.test.ts", speedPath);
    expect(run.code).toBe(0);
    const lines = run.stderr
      .split("\n")
      .filter((line) => line.startsWith("tests gate: host speed "));
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("re-measured after timeout");
  });

  it("does not re-measure before retrying a normal assertion failure", () => {
    fs.writeFileSync(path.join(root, "assert.marker"), "once\n");
    const speedPath = path.join(root, "assert.host-speed.json");
    const run = execRunner("assert-then-pass.test.ts", speedPath);
    expect(run.code).toBe(0);
    const lines = run.stderr
      .split("\n")
      .filter((line) => line.startsWith("tests gate: host speed "));
    expect(lines).toHaveLength(1);
  });

  it("does not re-measure when a normal assertion failure mentions timeout in the filename", () => {
    fs.writeFileSync(path.join(root, "timeout-word.marker"), "once\n");
    const speedPath = path.join(root, "timeout-word.host-speed.json");
    const run = execRunner("timeout-word.test.ts", speedPath);
    expect(run.code).toBe(0);
    const lines = run.stderr
      .split("\n")
      .filter((line) => line.startsWith("tests gate: host speed "));
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("re-measured after timeout");
  });

  it("re-measures after a retry timeout following an assertion failure", () => {
    const speedPath = path.join(root, "assert-timeout.host-speed.json");
    const run = execRunner("assert-then-timeout.test.ts", speedPath);
    expect(run.code).toBe(1);
    const lines = run.stderr
      .split("\n")
      .filter((line) => line.startsWith("tests gate: host speed "));
    expect(lines).toHaveLength(2);
    expect(lines[1]).toContain("re-measured after timeout");

    const stamp = Number(
      fs.readFileSync(path.join(root, "assert-timeout.stamp"), "utf8"),
    );
    const record = JSON.parse(
      fs.readFileSync(speedPath, "utf8"),
    ) as HostSpeedMeasurement;
    expect(new Date(record.measuredAt).getTime()).toBeGreaterThanOrEqual(stamp);
  });

  it("removes its factory-tests-* scratch dir when hostSpeed.measure fails at startup", () => {
    const scratch = makeTmp("run-tests-speed-scratch-");
    const badSpeedPath = path.join(scratch, "speed-dir");
    fs.mkdirSync(badSpeedPath, { recursive: true });
    const result = spawnSync(
      process.execPath,
      [RUNNER, "exposes-env.test.ts"],
      {
        cwd: root,
        encoding: "utf8",
        env: {
          ...process.env,
          TMPDIR: scratch,
          TMP: scratch,
          TEMP: scratch,
          FACTORY_JUNIT_PATH: undefined,
          FACTORY_FLAKE_PATH: undefined,
          FACTORY_RUN_CONDITIONS_PATH: undefined,
          FACTORY_SUITE_TIMEOUT_SEC: "30",
          [GATE_DEADLINE_ENV]: undefined,
          FACTORY_TEST_SLOT_HELD: "1",
          [HOST_SPEED_PATH_ENV]: badSpeedPath,
        },
      },
    );
    expect(result.status).not.toBe(0);
    const leftover = fs
      .readdirSync(scratch)
      .filter((entry) => entry.startsWith("factory-tests-"));
    expect(leftover).toEqual([]);
  });
});
