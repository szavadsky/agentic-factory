import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { dispatch } from "../../src/cli/dispatch.js";
import { loadConfigs, resolveGoalPaths } from "../../src/kernel/config.js";
import type { SinceReport } from "../../src/kernel/since-types.js";
import { makeTmp } from "../helpers/tmp.js";

const GOAL = "demo";

interface RunResult {
  code: number;
  out: string;
  err: string;
}

async function capture(run: () => Promise<number>): Promise<RunResult> {
  const logs: string[] = [];
  const errors: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  try {
    return { code: await run(), out: logs.join("\n"), err: errors.join("\n") };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

let repoRoot: string;

function writeRecord(
  dir: string,
  name: string,
  files: Record<string, unknown>,
): void {
  const recordDir = path.join(dir, name);
  fs.mkdirSync(recordDir, { recursive: true });
  for (const [file, value] of Object.entries(files)) {
    fs.writeFileSync(path.join(recordDir, file), yaml.stringify(value), "utf8");
  }
}

function taskMd(title: string): string {
  return [
    "---",
    `title: ${title}`,
    "kind: development",
    "flow: implement-review",
    "deps: []",
    "source: test",
    "---",
    "",
    "Body.",
    "",
  ].join("\n");
}

beforeAll(() => {
  repoRoot = makeTmp("factory-since-cli-");
  fs.mkdirSync(path.join(repoRoot, ".factory"), { recursive: true });
  const artifacts = path.join(repoRoot, "artifacts");
  const goalDir = path.join(artifacts, GOAL);
  fs.mkdirSync(path.join(goalDir, "tasks"), { recursive: true });
  fs.writeFileSync(
    path.join(repoRoot, ".factory", "repo.yaml"),
    yaml.stringify({ artifactRoot: artifacts }),
    "utf8",
  );
  fs.writeFileSync(path.join(goalDir, "tasks", "alpha.md"), taskMd("Alpha"));
  fs.writeFileSync(path.join(goalDir, "tasks", "beta.md"), taskMd("Beta"));
  // Records fall back read-only to <goalDir>/records when no records dir exists.
  const records = path.join(goalDir, "records");
  writeRecord(records, "00001-i1-architect-r1", {
    "started.yaml": {
      seq: 1,
      iteration: 1,
      step: "architect",
      round: 1,
      actor: "agent",
      alias: "architect",
      startedAt: "2026-11-29T10:00:01Z",
    },
    "end.yaml": { endedAt: "2026-11-29T10:00:02Z" },
  });
  writeRecord(records, "00002-i1-alpha-implement-r1", {
    "started.yaml": {
      seq: 2,
      iteration: 1,
      slug: "alpha",
      step: "implement",
      round: 1,
      actor: "agent",
      alias: "implementer",
      startedAt: "2026-11-29T10:00:02Z",
    },
    "end.yaml": { endedAt: "2026-11-29T10:00:03Z" },
    "outcome.yaml": {
      status: "done",
      summary: "built",
      concerns: [],
      forward: [],
    },
  });
  writeRecord(records, "00003-i1-alpha-merge-r1", {
    "started.yaml": {
      seq: 3,
      iteration: 1,
      slug: "alpha",
      step: "merge",
      round: 1,
      actor: "script",
      startedAt: "2026-11-29T10:00:03Z",
    },
    "end.yaml": {
      ok: true,
      commit: "abc1234",
      endedAt: "2026-11-29T10:00:04Z",
    },
  });
  writeRecord(records, "00004-i1-beta-qa-r1", {
    "started.yaml": {
      seq: 4,
      iteration: 1,
      slug: "beta",
      step: "qa",
      round: 1,
      actor: "agent",
      alias: "qa",
      startedAt: "2026-11-29T10:00:04Z",
    },
    "end.yaml": {
      launchKind: "qa-finding",
      endedAt: "2026-11-29T10:00:05Z",
    },
    "outcome.yaml": {
      status: "done",
      summary: "one finding",
      concerns: [
        { kind: "uncertainty", calibration: "fyi", text: "flake watch" },
      ],
      forward: [],
      qa: { verdict: "changes", findings: ["gap"] },
    },
  });
});

afterAll(() => {
  fs.rmSync(repoRoot, { recursive: true, force: true });
});

function runSince(args: string[]): Promise<RunResult> {
  return capture(() =>
    dispatch(["since", "--repo", repoRoot, "--goal", GOAL, ...args]),
  );
}

describe("factory since", () => {
  it("prints the human report for a seq bound", async () => {
    const result = await runSince(["--since", "3"]);
    expect(result.code).toBe(0);
    for (const section of [
      "goal demo since 3: 2 record(s), 00003..00004",
      "tasks first touched (1):",
      "beta — Beta [first 00004 qa]",
      "concerns raised (1):",
      "00004 uncertainty/fyi beta/qa: flake watch",
      "qa findings (1):",
      "00004 beta: 1 finding(s) — gap",
      "merges (1):",
      "00003 alpha ok abc1234",
    ]) {
      expect(result.out).toContain(section);
    }
  });

  it("prints valid JSON with ingested concern ids", async () => {
    const result = await runSince(["--since", "3", "--json"]);
    expect(result.code).toBe(0);
    const report = JSON.parse(result.out) as SinceReport;
    expect(report.goal).toBe("demo");
    expect(report.window).toEqual({ from: 3, to: 4, count: 2 });
    expect(report.tasksTouched.map((task) => task.slug)).toEqual(["beta"]);
    expect(report.concerns[0]?.id).toBe("00004-i1-beta-qa-r1#1");
    expect(report.rework.qaRelaunches).toHaveLength(1);
    expect(report.landings.merges.map((row) => row.slug)).toEqual(["alpha"]);
  });

  it("accepts an ISO timestamp bound", async () => {
    const result = await runSince(["--since", "2026-11-29T10:00:04Z"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("1 record(s), 00004..00004");
  });

  it("reads records from the run config's records dir despite retired keys", async () => {
    const alt = makeTmp("factory-since-runconfig-");
    try {
      const runConfig = path.join(alt, "run.yaml");
      fs.writeFileSync(
        runConfig,
        yaml.stringify({
          records: { dir: path.join(alt, "records-root") },
          limits: { concurrency: { overall: 1 } },
          retiredKey: true,
        }),
        "utf8",
      );
      const paths = resolveGoalPaths(
        loadConfigs(repoRoot, { runConfigPath: runConfig, lenient: true }),
        repoRoot,
        GOAL,
      );
      writeRecord(paths.recordsDir, "00005-i1-beta-park-r1", {
        "started.yaml": {
          seq: 5,
          iteration: 1,
          slug: "beta",
          step: "park",
          round: 1,
          actor: "script",
          startedAt: "2026-11-29T10:00:05Z",
        },
        "end.yaml": {
          ok: true,
          cause: { kind: "gates", detail: "tests" },
          endedAt: "2026-11-29T10:00:06Z",
        },
      });
      const result = await runSince([
        "--since",
        "5",
        "--run-config",
        runConfig,
      ]);
      expect(result.code).toBe(0);
      expect(result.out).toContain("1 record(s), 00005..00005");
      expect(result.out).toContain("parks (1):");
      expect(result.out).toContain("00005 beta cause=gates: tests");
    } finally {
      fs.rmSync(alt, { recursive: true, force: true });
    }
  });

  it("refuses a missing or invalid bound", async () => {
    expect((await runSince([])).code).toBe(1);
    const invalid = await runSince(["--since", "next friday"]);
    expect(invalid.code).toBe(1);
    expect(invalid.err).toContain("--since");
  });

  it("has a help page", async () => {
    const result = await runSince(["--since", "3", "--help"]);
    expect(result.code).toBe(0);
    expect(result.out).toContain("factory since");
  });
});
