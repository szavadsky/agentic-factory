import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { parseJunit } from "../../src/core/checks/junit.js";
import {
  encodeRunBudget,
  runWaitsMs,
  RUN_BUDGET_ENV,
  RUN_WAITS_PATH_ENV,
} from "../../src/core/run-budget.js";
import { makeTmp } from "../helpers/tmp.js";

const RUNNER = path.resolve(import.meta.dir, "../../scripts/run-tests.ts");

interface Run {
  code: number;
  output: string;
  stderr: string;
}

let root: string;

function writeFixture(name: string, lines: string[]): void {
  fs.writeFileSync(path.join(root, name), lines.join("\n"));
}

function run(
  patterns: string[],
  env: Record<string, string | undefined> = {},
  cwd: string = root,
): Run {
  const result = spawnSync(process.execPath, [RUNNER, ...patterns], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      FACTORY_JUNIT_PATH: undefined,
      FACTORY_FLAKE_PATH: undefined,
      FACTORY_RUN_CONDITIONS_PATH: undefined,
      FACTORY_GATE_CPUS: undefined,
      FACTORY_RUN_WAITS_PATH: undefined,
      FACTORY_RUN_BUDGET: undefined,
      FACTORY_SUITE_TIMEOUT_SEC: undefined,
      FACTORY_GATE_DEADLINE_AT_MS: undefined,
      FACTORY_TIMEOUT_ATTEMPTS: undefined,
      FACTORY_SKIP_TESTS_PATH: undefined,
      FACTORY_SKIP_TESTS_EXCEPT: undefined,
      FACTORY_TEST_SLOT_HELD: "1",
      ...env,
    },
  });
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  return { code: result.status ?? -1, output: `${stdout}${stderr}`, stderr };
}

beforeAll(() => {
  root = makeTmp("run-tests-timeout-retry-");
  writeFixture("timeout-once.test.ts", [
    'import { it } from "bun:test";',
    'import fs from "node:fs";',
    'import path from "node:path";',
    "",
    'const marker = path.join(import.meta.dir, "timeout-once.marker");',
    'it("times out once then passes", async () => {',
    "  if (!fs.existsSync(marker)) return;",
    "  fs.rmSync(marker);",
    "  await new Promise((resolve) => setTimeout(resolve, 400));",
    "}, 100);",
    "",
  ]);
  writeFixture("timeout-always.test.ts", [
    'import { it } from "bun:test";',
    'import fs from "node:fs";',
    'import path from "node:path";',
    "",
    'const marker = path.join(import.meta.dir, "timeout-always.marker");',
    'it("times out every attempt", async () => {',
    '  fs.appendFileSync(marker, "x");',
    "  await new Promise((resolve) => setTimeout(resolve, 400));",
    "}, 100);",
    "",
  ]);
  writeFixture("assertion.test.ts", [
    'import { expect, it } from "bun:test";',
    'import fs from "node:fs";',
    'import path from "node:path";',
    "",
    'const marker = path.join(import.meta.dir, "assertion.marker");',
    'it("fails its assertion", () => {',
    '  fs.appendFileSync(marker, "x");',
    '  expect("timed out").toBe("ok");',
    "});",
    "",
  ]);
  writeFixture("crash.test.ts", [
    'import fs from "node:fs";',
    'import path from "node:path";',
    "",
    'const marker = path.join(import.meta.dir, "crash.marker");',
    'fs.appendFileSync(marker, "x");',
    'throw new Error("timed out loading fixture");',
    "",
  ]);
  writeFixture("mixed.test.ts", [
    'import { describe, expect, it } from "bun:test";',
    'import fs from "node:fs";',
    'import path from "node:path";',
    "",
    'const recover = path.join(import.meta.dir, "mixed-recover.marker");',
    'const stays = path.join(import.meta.dir, "mixed-stays.marker");',
    "",
    'describe("mixed", () => {',
    '  it("recovers after a timeout", async () => {',
    "    if (!fs.existsSync(recover)) return;",
    "    fs.rmSync(recover);",
    "    await new Promise((resolve) => setTimeout(resolve, 400));",
    "  }, 100);",
    '  it("stays failed after timeouts", async () => {',
    '    fs.appendFileSync(stays, "x");',
    "    await new Promise((resolve) => setTimeout(resolve, 400));",
    "  }, 100);",
    '  it("passes beside them", () => {',
    "    expect(1).toBe(1);",
    "  });",
    "});",
    "",
  ]);
  writeFixture("shared-name-a.test.ts", [
    'import { it } from "bun:test";',
    'import fs from "node:fs";',
    'import path from "node:path";',
    "",
    'const runs = path.join(import.meta.dir, "shared-name-a.runs");',
    'it("shared case name", async () => {',
    '  fs.appendFileSync(runs, "x");',
    '  if (fs.readFileSync(runs, "utf8").length > 1) return;',
    "  await new Promise((resolve) => setTimeout(resolve, 400));",
    "}, 100);",
    "",
  ]);
  writeFixture("shared-name-b.test.ts", [
    'import { expect, it } from "bun:test";',
    'import fs from "node:fs";',
    'import path from "node:path";',
    "",
    'const otherRuns = path.join(import.meta.dir, "shared-name-b-other.runs");',
    'const sharedRuns = path.join(import.meta.dir, "shared-name-b-shared.runs");',
    'it("other timed out case", async () => {',
    '  fs.appendFileSync(otherRuns, "x");',
    '  if (fs.readFileSync(otherRuns, "utf8").length > 1) return;',
    "  await new Promise((resolve) => setTimeout(resolve, 400));",
    "}, 100);",
    'it("shared case name", () => {',
    '  fs.appendFileSync(sharedRuns, "x");',
    '  expect(fs.readFileSync(sharedRuns, "utf8")).toBe("x");',
    "});",
    "",
  ]);
  writeFixture("acquire-timeout.test.ts", [
    'import { it } from "bun:test";',
    'import fs from "node:fs";',
    'import path from "node:path";',
    "",
    'const marker = path.join(import.meta.dir, "acquire-timeout.marker");',
    'it("crashes with AcquireTimeoutError", () => {',
    '  fs.appendFileSync(marker, "x");',
    '  const error = new Error("timed out acquiring test slot");',
    '  error.name = "AcquireTimeoutError";',
    "  throw error;",
    "});",
    "",
  ]);
});

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe("tests gate timeout-only retries", () => {
  it("repeats a case that timed out once and records the pass as a flake", () => {
    fs.writeFileSync(path.join(root, "timeout-once.marker"), "once\n");
    const report = path.join(root, "once.junit.xml");
    const flakes = path.join(root, "once.flakes.json");
    const result = run(["timeout-once.test.ts"], {
      FACTORY_JUNIT_PATH: report,
      FACTORY_FLAKE_PATH: flakes,
    });
    expect(result.code).toBe(0);
    expect(result.output).toContain(
      "re-running 1 timed-out case(s) (attempt 2/3)",
    );
    const parsed = parseJunit(fs.readFileSync(report, "utf8"));
    expect(parsed.cases).toMatchObject([
      {
        name: "times out once then passes",
        status: "pass",
        file: "timeout-once.test.ts",
      },
    ]);
    expect(parsed.cases[0]?.durationMs).toBeGreaterThanOrEqual(0);
    expect(parsed.suiteFailed).toBe(false);
    const records = JSON.parse(fs.readFileSync(flakes, "utf8"));
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      file: "timeout-once.test.ts",
      test: "times out once then passes",
    });
  });

  it("fails a case after three timeouts in a row, counting the first", () => {
    const marker = path.join(root, "timeout-always.marker");
    fs.rmSync(marker, { force: true });
    const report = path.join(root, "always.junit.xml");
    const result = run(["timeout-always.test.ts"], {
      FACTORY_JUNIT_PATH: report,
    });
    expect(result.code).toBe(1);
    expect(fs.readFileSync(marker, "utf8")).toBe("xxx");
    expect(
      result.output.match(/re-running 1 timed-out case\(s\)/g) ?? [],
    ).toHaveLength(2);
    expect(result.output).toContain("(attempt 2/3)");
    expect(result.output).toContain("(attempt 3/3)");
    const failed = parseJunit(fs.readFileSync(report, "utf8")).cases.filter(
      (entry) => entry.status === "fail",
    );
    expect(failed).toHaveLength(1);
    expect(failed[0]?.name).toBe("times out every attempt");
    expect(failed[0]?.timedOut).toBe(true);
  });

  it("honors a configured number of timeouts in a row", () => {
    const marker = path.join(root, "timeout-always.marker");
    fs.rmSync(marker, { force: true });
    const result = run(["timeout-always.test.ts"], {
      FACTORY_TIMEOUT_ATTEMPTS: "2",
    });
    expect(result.code).toBe(1);
    expect(fs.readFileSync(marker, "utf8")).toBe("xx");
    expect(
      result.output.match(/re-running 1 timed-out case\(s\)/g) ?? [],
    ).toHaveLength(1);
    expect(result.output).toContain("(attempt 2/2)");
  });

  it("fails an assertion at once without repeating it", () => {
    const marker = path.join(root, "assertion.marker");
    fs.rmSync(marker, { force: true });
    const report = path.join(root, "assertion.junit.xml");
    const result = run(["assertion.test.ts"], {
      FACTORY_JUNIT_PATH: report,
    });
    expect(result.code).toBe(1);
    expect(fs.readFileSync(marker, "utf8")).toBe("x");
    expect(result.output).not.toContain("re-running");
    const failed = parseJunit(fs.readFileSync(report, "utf8")).cases.filter(
      (entry) => entry.status === "fail",
    );
    expect(failed).toHaveLength(1);
    expect(failed[0]?.timedOut).toBeUndefined();
  });

  it("fails a crash at once without repeating it", () => {
    const marker = path.join(root, "crash.marker");
    fs.rmSync(marker, { force: true });
    const result = run(["crash.test.ts"], {
      FACTORY_JUNIT_PATH: path.join(root, "crash.junit.xml"),
    });
    expect(result.code).toBe(1);
    expect(fs.readFileSync(marker, "utf8")).toBe("x");
    expect(result.output).not.toContain("re-running");
  });

  it("recovers one case while another stays failed in the same file", () => {
    const recover = path.join(root, "mixed-recover.marker");
    const stays = path.join(root, "mixed-stays.marker");
    fs.writeFileSync(recover, "once\n");
    fs.rmSync(stays, { force: true });
    const report = path.join(root, "mixed.junit.xml");
    const flakes = path.join(root, "mixed.flakes.json");
    const result = run(["mixed.test.ts"], {
      FACTORY_JUNIT_PATH: report,
      FACTORY_FLAKE_PATH: flakes,
    });
    expect(result.code).toBe(1);
    expect(fs.readFileSync(stays, "utf8")).toBe("xxx");
    expect(result.output).toContain(
      "re-running 2 timed-out case(s) (attempt 2/3)",
    );
    expect(result.output).toContain(
      "re-running 1 timed-out case(s) (attempt 3/3)",
    );
    const parsed = parseJunit(fs.readFileSync(report, "utf8"));
    const byName = new Map(
      parsed.cases.map((entry) => [entry.name, entry] as const),
    );
    expect(byName.get("mixed > recovers after a timeout")?.status).toBe("pass");
    expect(byName.get("mixed > stays failed after timeouts")?.status).toBe(
      "fail",
    );
    expect(byName.get("mixed > stays failed after timeouts")?.timedOut).toBe(
      true,
    );
    expect(byName.get("mixed > passes beside them")?.status).toBe("pass");
    expect(parsed.cases).toHaveLength(3);
    const records = JSON.parse(fs.readFileSync(flakes, "utf8"));
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({
      file: "mixed.test.ts",
      test: "mixed > recovers after a timeout",
    });
  });

  it("isolates retries per file when two files share a test name", () => {
    const aRuns = path.join(root, "shared-name-a.runs");
    const bOtherRuns = path.join(root, "shared-name-b-other.runs");
    const bSharedRuns = path.join(root, "shared-name-b-shared.runs");
    fs.rmSync(aRuns, { force: true });
    fs.rmSync(bOtherRuns, { force: true });
    fs.rmSync(bSharedRuns, { force: true });
    const report = path.join(root, "shared-name.junit.xml");
    const flakes = path.join(root, "shared-name.flakes.json");
    const result = run(["shared-name-a.test.ts", "shared-name-b.test.ts"], {
      FACTORY_JUNIT_PATH: report,
      FACTORY_FLAKE_PATH: flakes,
    });
    expect(result.code).toBe(0);
    expect(fs.readFileSync(aRuns, "utf8")).toBe("xx");
    expect(fs.readFileSync(bOtherRuns, "utf8")).toBe("xx");
    expect(fs.readFileSync(bSharedRuns, "utf8")).toBe("x");
    const parsed = parseJunit(fs.readFileSync(report, "utf8"));
    expect(parsed.suiteFailed).toBe(false);
    expect(parsed.cases).toHaveLength(3);
    const byKey = new Map(
      parsed.cases.map(
        (entry) => [`${entry.file}::${entry.name}`, entry] as const,
      ),
    );
    expect(byKey.get("shared-name-a.test.ts::shared case name")?.status).toBe(
      "pass",
    );
    expect(
      byKey.get("shared-name-b.test.ts::other timed out case")?.status,
    ).toBe("pass");
    expect(byKey.get("shared-name-b.test.ts::shared case name")?.status).toBe(
      "pass",
    );
    const records = JSON.parse(fs.readFileSync(flakes, "utf8"));
    expect(records).toHaveLength(2);
    expect(records).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          file: "shared-name-a.test.ts",
          test: "shared case name",
        }),
        expect.objectContaining({
          file: "shared-name-b.test.ts",
          test: "other timed out case",
        }),
      ]),
    );
  });

  it("fails immediately on a user-thrown AcquireTimeoutError crash", () => {
    const marker = path.join(root, "acquire-timeout.marker");
    fs.rmSync(marker, { force: true });
    const report = path.join(root, "acquire-timeout.junit.xml");
    const result = run(["acquire-timeout.test.ts"], {
      FACTORY_JUNIT_PATH: report,
    });
    expect(result.code).toBe(1);
    expect(fs.readFileSync(marker, "utf8")).toBe("x");
    expect(fs.readFileSync(report, "utf8")).toContain(
      'type="AcquireTimeoutError"',
    );
    const failed = parseJunit(fs.readFileSync(report, "utf8")).cases.filter(
      (entry) => entry.status === "fail",
    );
    expect(failed).toHaveLength(1);
    expect(failed[0]?.name).toBe("crashes with AcquireTimeoutError");
    expect(failed[0]?.timedOut).toBeUndefined();
    expect(result.output).not.toContain("re-running");
  });

  it("excludes a lease wait during a timed-out case retry from the run budget", () => {
    const waitsPath = path.join(root, "retry-waits.jsonl");
    fs.writeFileSync(waitsPath, "");
    fs.rmSync(path.join(root, "retry-wait.marker"), { force: true });
    const budgetModule = pathToFileURL(
      path.resolve(import.meta.dir, "../../src/core/run-budget.ts"),
    ).href;
    writeFixture("retry-wait.test.ts", [
      'import { expect, it } from "bun:test";',
      'import fs from "node:fs";',
      'import path from "node:path";',
      `import { beginRunWait } from ${JSON.stringify(budgetModule)};`,
      "",
      'const marker = path.join(import.meta.dir, "retry-wait.marker");',
      "const first = !fs.existsSync(marker);",
      'it("waits in its retry past the run budget", async () => {',
      "  if (first) {",
      '    fs.writeFileSync(marker, "once\\n");',
      "    await new Promise((resolve) => setTimeout(resolve, 500));",
      "    return;",
      "  }",
      "  const end = beginRunWait();",
      "  try { await Bun.sleep(3_000); } finally { end(); }",
      "  expect(1).toBe(1);",
      "}, first ? 100 : 10_000);",
      "",
    ]);
    const result = run(["retry-wait.test.ts"], {
      [RUN_BUDGET_ENV]: encodeRunBudget({
        version: 1,
        limitMs: 2_500,
        parts: [{ name: "handed", value: "yes" }],
      }),
      [RUN_WAITS_PATH_ENV]: waitsPath,
    });
    expect(result.code).toBe(0);
    expect(result.output).toContain("re-running 1 timed-out case(s)");
    expect(result.stderr).not.toContain("retry deadline");
    expect(runWaitsMs(waitsPath)).toBeGreaterThanOrEqual(2_900);
  });

  it("passes its acquired lease token to a timed-out case's retry child", () => {
    const leaseRepo = path.join(root, "lease-repo");
    fs.mkdirSync(path.join(leaseRepo, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(leaseRepo, ".factory", "repo.yaml"),
      [
        "baseBranch: main",
        "semaphores:",
        "  - name: tests-gate",
        "    max: 1",
        "gates:",
        "  - id: unused",
        '    command: "true"',
        "    semaphores: [tests-gate]",
        "    timeoutSec: 30",
        "",
      ].join("\n"),
    );
    fs.writeFileSync(
      path.join(leaseRepo, "lease-token.test.ts"),
      [
        'import { expect, it } from "bun:test";',
        'import fs from "node:fs";',
        'import path from "node:path";',
        "",
        'const marker = path.join(import.meta.dir, "lease-token.marker");',
        'const seen = path.join(import.meta.dir, "lease-token.txt");',
        'it("retries with the runner lease token", async () => {',
        "  if (!fs.existsSync(marker)) {",
        '    fs.writeFileSync(marker, "once");',
        "    await Bun.sleep(800);",
        "  }",
        '  const token = process.env.FACTORY_LEASE_TOKEN ?? "";',
        '  expect(token).not.toBe("");',
        "  fs.writeFileSync(seen, token);",
        "}, 500);",
        "",
      ].join("\n"),
    );

    const result = run(
      ["lease-token.test.ts"],
      {
        FACTORY_LEASE_DB: path.join(leaseRepo, "leases.sqlite"),
        FACTORY_LEASE_TOKEN: undefined,
        FACTORY_LEASE_FILE: undefined,
        FACTORY_TEST_SLOTS: "1",
        FACTORY_SLOT_WAIT_SEC: "2",
      },
      leaseRepo,
    );
    expect(result.code).toBe(0);
    expect(result.output).toContain(
      "re-running 1 timed-out case(s) (attempt 2/3)",
    );
    expect(
      fs.readFileSync(path.join(leaseRepo, "lease-token.txt"), "utf8"),
    ).not.toBe("");
  });
});
