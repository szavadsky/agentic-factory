import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { dispatch } from "../../src/cli/dispatch.js";
import type { Usage } from "../../src/harness/types.js";
import { loadConfigs, resolveGoalPaths } from "../../src/kernel/config.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { SLOW_FAST_MODE_STEP } from "../../src/kernel/slow-fast.js";
import { createFolderStore } from "../../src/kernel/store.js";
import type {
  ArtifactStore,
  Outcome,
  RotationPolicy,
  StepRecord,
} from "../../src/kernel/types.js";

export interface RepoFixture {
  repoDir: string;
  policyPath: string;
  runConfigPath: string;
  recordsDir: string;
  goalDir: string;
  journalPath: string;
  store: ArtifactStore;
}

export function makeOutcome(
  partial: Partial<Outcome> & Pick<Outcome, "summary">,
): Outcome {
  return {
    concerns: [],
    forward: [],
    ...partial,
  };
}

export async function captureDispatch(
  args: string[],
): Promise<{ code: number; out: string; err: string }> {
  const originalLog = console.log;
  const originalErr = console.error;
  const out: string[] = [];
  const err: string[] = [];
  console.log = (...parts: unknown[]) => out.push(parts.map(String).join(" "));
  console.error = (...parts: unknown[]) =>
    err.push(parts.map(String).join(" "));
  try {
    const code = await dispatch(args);
    return { code, out: out.join("\n"), err: err.join("\n") };
  } finally {
    console.log = originalLog;
    console.error = originalErr;
  }
}

export function writeYamlFile(dir: string, rel: string, data: unknown): string {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, yaml.stringify(data), "utf8");
  return file;
}

export function fakeUsage(
  inTokens: number,
  outTokens: number,
  costUsd?: number,
): Usage {
  return {
    in: inTokens,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    out: outTokens,
    reasoningOut: 0,
    ...(costUsd !== undefined ? { costUsd } : {}),
  };
}

function fakePolicy(): RotationPolicy {
  return {
    dimensions: [
      {
        id: "impl-harness",
        slug: "FakeHarnesses",
        layer: "run",
        location: "aliases.implementer.harness",
        hold: "rotate",
        values: [
          {
            name: "fake-a",
            fragment: {
              aliases: {
                implementer: { harness: "fake-a", model: "fake/m1" },
              },
            },
          },
          {
            name: "fake-b",
            fragment: {
              aliases: {
                implementer: { harness: "fake-b", model: "fake/m2" },
              },
            },
          },
        ],
      },
      {
        id: "slow-fast-gate",
        slug: "FastSlowRotate",
        layer: "run",
        location: "slowFastGate.mode",
        hold: "rotate",
        values: [
          { name: "off", fragment: { slowFastGate: { mode: "off" } } },
          { name: "steer", fragment: { slowFastGate: { mode: "steer" } } },
          {
            name: "separate",
            fragment: { slowFastGate: { mode: "separate" } },
          },
        ],
      },
    ],
    order: ["impl-harness", "slow-fast-gate"],
    relativeCost: {
      architect: 50,
      implementer: 2,
      reviewer: 1,
    },
  };
}

export function writeRunLog(
  recordsDir: string,
  launchId: string,
  lines: Array<{ stamp: string; text: string }>,
): string {
  const logPath = path.join(recordsDir, "logs", `run-${launchId}.log`);
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const body = lines.map((line) => `${line.stamp} ${line.text}\n`).join("");
  fs.writeFileSync(logPath, body, "utf8");
  return logPath;
}

/** Rewrites `started.yaml` and `end.yaml` timestamps on a sealed record so fixtures have deterministic launch windows. */
export function stampRecordTimes(
  recordsDir: string,
  record: StepRecord,
  startedAt: string,
  endedAt?: string,
): void {
  const padded = String(record.seq).padStart(5, "0");
  const slugPart = record.slug ? `-${record.slug}` : "";
  const dir = path.join(
    recordsDir,
    `${padded}-i${record.iteration}${slugPart}-${record.step}-r${record.round}`,
  );
  const startedPath = path.join(dir, "started.yaml");
  const endPath = path.join(dir, "end.yaml");
  fs.chmodSync(dir, 0o755);
  fs.chmodSync(startedPath, 0o644);
  const startedData = yaml.parse(
    fs.readFileSync(startedPath, "utf8"),
  ) as Record<string, unknown>;
  startedData.startedAt = startedAt;
  fs.writeFileSync(startedPath, yaml.stringify(startedData), "utf8");
  if (endedAt !== undefined && fs.existsSync(endPath)) {
    fs.chmodSync(endPath, 0o644);
    const endData = yaml.parse(fs.readFileSync(endPath, "utf8")) as Record<
      string,
      unknown
    >;
    endData.endedAt = endedAt;
    fs.writeFileSync(endPath, yaml.stringify(endData), "utf8");
  }
}

export function setupRepoFixture(root: string): RepoFixture {
  const repoDir = path.join(root, "repo");
  const policyPath = writeYamlFile(root, "rotation-policy.yaml", fakePolicy());
  writeYamlFile(repoDir, ".factory/repo.yaml", {
    artifactRoot: ".factory/goals",
  });
  const runConfigPath = writeYamlFile(root, "run-a.yaml", {
    worktreeRoot: path.join(root, "worktrees"),
    records: { dir: path.join(root, "records") },
    sessions: { dir: path.join(root, "sessions"), retention: "short" },
    slowFastGate: { mode: ["off", "steer", "separate"] },
    aliases: {
      architect: { harness: "fake-a", model: "fake/arch" },
      implementer: { harness: "fake-a", model: "fake/m1" },
      reviewer: { harness: "fake-a", model: "fake/rev" },
    },
  });
  const configs = loadConfigs(repoDir, { runConfigPath });
  const paths = resolveGoalPaths(configs, repoDir, "demo");
  fs.mkdirSync(paths.goalDir, { recursive: true });
  const store = createFolderStore(
    paths.goalDir,
    undefined,
    configs.process.taskTypes,
    undefined,
    paths.recordsDir,
  );
  return {
    repoDir,
    policyPath,
    runConfigPath,
    recordsDir: paths.recordsDir,
    goalDir: paths.goalDir,
    journalPath: path.join(root, "LOG.md"),
    store,
  };
}

/** Launch 1 (10:00:00Z..10:01:00Z): 4 turns (1 waste), 2200 tokens, relCost=55, 1 merge. */
export async function seedLaunchOne(fx: RepoFixture): Promise<void> {
  writeRunLog(fx.recordsDir, "launch-1", [
    { stamp: "2026-01-01T10:00:00.000Z", text: "launch-1 start" },
    { stamp: "2026-01-01T10:01:00.000Z", text: "launch-1 end" },
  ]);
  const mode = await fx.store.appendRecord(scriptMeta(1, SLOW_FAST_MODE_STEP), {
    slowFastMode: "off",
  });
  stampRecordTimes(
    fx.recordsDir,
    mode,
    "2026-01-01T10:00:01.000Z",
    "2026-01-01T10:00:01.100Z",
  );
  const arch = await fx.store.appendRecord(
    {
      iteration: 1,
      step: "architect",
      round: 1,
      actor: "agent",
      alias: "architect",
      model: { id: "fake/arch" },
    },
    {
      usage: fakeUsage(700, 300, 99.0),
      outcome: makeOutcome({ status: "done", summary: "planned" }),
    },
  );
  stampRecordTimes(
    fx.recordsDir,
    arch,
    "2026-01-01T10:00:05.000Z",
    "2026-01-01T10:00:20.000Z",
  );
  const implFail = await fx.store.appendRecord(
    {
      iteration: 1,
      slug: "t1",
      step: "implement",
      round: 1,
      actor: "agent",
      alias: "implementer",
      model: { id: "fake/m1" },
    },
    {
      usage: fakeUsage(300, 200, 5.0),
      outcome: makeOutcome({ status: "failed", summary: "broke" }),
    },
  );
  stampRecordTimes(
    fx.recordsDir,
    implFail,
    "2026-01-01T10:00:25.000Z",
    "2026-01-01T10:00:35.000Z",
  );
  const implOk = await fx.store.appendRecord(
    {
      iteration: 1,
      slug: "t1",
      step: "implement",
      round: 2,
      actor: "agent",
      alias: "implementer",
      model: { id: "fake/m1" },
    },
    {
      usage: fakeUsage(300, 200, 5.0),
      edits: { files: 1, added: 5, removed: 0 },
      outcome: makeOutcome({
        ending: { ending: "integrate" },
        summary: "fixed",
      }),
    },
  );
  stampRecordTimes(
    fx.recordsDir,
    implOk,
    "2026-01-01T10:00:40.000Z",
    "2026-01-01T10:00:50.000Z",
  );
  const rev = await fx.store.appendRecord(
    {
      iteration: 1,
      slug: "t1",
      step: "review",
      round: 1,
      actor: "agent",
      alias: "reviewer",
      model: { id: "fake/rev" },
    },
    {
      usage: fakeUsage(150, 50, 1.0),
      outcome: makeOutcome({
        ending: { ending: "integrate" },
        verdict: "approve",
        summary: "ok",
      }),
    },
  );
  stampRecordTimes(
    fx.recordsDir,
    rev,
    "2026-01-01T10:00:51.000Z",
    "2026-01-01T10:00:55.000Z",
  );
  const merge = await fx.store.appendRecord(
    scriptMeta(1, "merge", { slug: "t1" }),
    { ok: true },
  );
  stampRecordTimes(
    fx.recordsDir,
    merge,
    "2026-01-01T10:00:58.000Z",
    "2026-01-01T10:00:59.000Z",
  );
}

/** Launch 2 (11:00:00Z..11:01:30Z): 4 turns (0 waste), 1200 tokens, relCost=6, 2 merges + 1 unfinished turn. */
export async function seedLaunchTwo(fx: RepoFixture): Promise<void> {
  writeRunLog(fx.recordsDir, "launch-2", [
    { stamp: "2026-01-01T11:00:00.000Z", text: "launch-2 start" },
    { stamp: "2026-01-01T11:01:30.000Z", text: "launch-2 end" },
  ]);
  const mode = await fx.store.appendRecord(scriptMeta(1, SLOW_FAST_MODE_STEP), {
    slowFastMode: "steer",
  });
  stampRecordTimes(
    fx.recordsDir,
    mode,
    "2026-01-01T11:00:02.000Z",
    "2026-01-01T11:00:02.100Z",
  );
  for (const [slug, iter, implStart, revStart, mergeStart] of [
    [
      "t2",
      1,
      "2026-01-01T11:00:10.000Z",
      "2026-01-01T11:00:26.000Z",
      "2026-01-01T11:00:38.000Z",
    ],
    [
      "t3",
      2,
      "2026-01-01T11:00:45.000Z",
      "2026-01-01T11:01:05.000Z",
      "2026-01-01T11:01:20.000Z",
    ],
  ] as const) {
    const impl = await fx.store.appendRecord(
      {
        iteration: iter,
        slug,
        step: "implement",
        round: 1,
        actor: "agent",
        alias: "implementer",
        model: { id: "fake/m2" },
      },
      {
        usage: fakeUsage(200, 100, 999.0),
        edits: { files: 1, added: 3, removed: 1 },
        outcome: makeOutcome({
          ending: { ending: "integrate" },
          summary: `done ${slug}`,
        }),
      },
    );
    stampRecordTimes(fx.recordsDir, impl, implStart, implStart);
    const rev = await fx.store.appendRecord(
      {
        iteration: iter,
        slug,
        step: "review",
        round: 1,
        actor: "agent",
        alias: "reviewer",
        model: { id: "fake/rev" },
      },
      {
        usage: fakeUsage(200, 100, 1.0),
        outcome: makeOutcome({
          ending: { ending: "integrate" },
          verdict: "approve",
          summary: "ok",
        }),
      },
    );
    stampRecordTimes(fx.recordsDir, rev, revStart, revStart);
    const merge = await fx.store.appendRecord(
      scriptMeta(iter, "merge", { slug }),
      { ok: true },
    );
    stampRecordTimes(fx.recordsDir, merge, mergeStart, mergeStart);
  }
  const unfinished = await fx.store.startRecord({
    iteration: 2,
    slug: "t4",
    step: "implement",
    round: 1,
    actor: "agent",
    alias: "implementer",
  });
  stampRecordTimes(fx.recordsDir, unfinished.meta, "2026-01-01T11:01:25.000Z");
}
