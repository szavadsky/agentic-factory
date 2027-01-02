import fs from "node:fs";
import path from "node:path";
import { makeTmp, writeTmpFile } from "../helpers/tmp.js";
import {
  type DashboardFixture,
  writeRecord,
  writeTasks,
  writeTranscripts,
  writeYaml,
} from "./views-fixture-files.js";

function writeRecords(recordsDir: string, alphaTranscript: string): void {
  const agent = (
    seq: number,
    step: string,
    extra: Record<string, unknown> = {},
  ) => ({
    iteration: 1,
    round: 1,
    actor: "agent",
    alias: "implementer",
    model: { id: "fake-model" },
    seq,
    step,
    startedAt: `2026-03-04T0${seq}:00:00.000Z`,
    ...extra,
  });
  const ended = (seq: number) => ({
    endedAt: `2026-03-04T0${seq}:55:00.000Z`,
    ok: true,
  });
  writeRecord(
    recordsDir,
    "00001-i1-architect-r1",
    agent(1, "architect", { alias: "architect" }),
    ended(1),
    {
      status: "done",
      summary: "Arch summary",
      concerns: [
        {
          kind: "risk",
          text: "Open <risk> text",
          evidence: "plan.md",
        },
      ],
      forward: [],
      decision: "continue",
      decisions: [
        { decision: "Use dash", options: ["a", "b"], rationale: "reason" },
      ],
      tradeoffs: ["tradeoff one"],
    },
  );
  writeRecord(
    recordsDir,
    "00002-i1-alpha-implement-r1",
    agent(2, "implement", { slug: "alpha" }),
    {
      ...ended(2),
      transcript: alphaTranscript,
      usage: {
        in: 100,
        cacheRead: 50,
        cacheWrite5m: 0,
        cacheWrite1h: 0,
        out: 20,
        reasoningOut: 0,
        costUsd: 0.4,
        harnessCostUsd: 0.4,
      },
    },
    {
      ending: { ending: "integrate" },
      summary: "Implemented alpha",
      concerns: [
        {
          kind: "debt",
          text: "Debt from alpha",
          evidence: "src/a.ts",
        },
      ],
      forward: [],
      changeSummary: "add alpha",
    },
  );
  writeRecord(
    recordsDir,
    "00003-i1-beta-implement-r1",
    agent(3, "implement", { slug: "beta" }),
    undefined,
  );
  writeRecord(
    recordsDir,
    "00004-i1-alpha-review-r2",
    agent(4, "review", { slug: "alpha", round: 2, alias: "codereviewer" }),
    ended(4),
    {
      ending: { ending: "integrate" },
      summary: "Reviewed alpha",
      concerns: [],
      forward: [],
      verdict: "approve",
      changeSummary: "looks good",
    },
  );
  writeRecord(
    recordsDir,
    "00005-i1-alpha-merge-r2",
    agent(5, "merge", {
      slug: "alpha",
      round: 2,
      actor: "script",
      alias: undefined,
      model: undefined,
    }),
    { ...ended(5), commit: "abc123def4567890" },
  );
  writeRecord(
    recordsDir,
    "00006-i1-delta-review-r1",
    agent(6, "review", { slug: "delta", alias: "codereviewer" }),
    ended(6),
    {
      status: "blocked",
      summary: "Needs work",
      concerns: [],
      forward: [],
      verdict: "reject",
    },
  );
  writeRecord(
    recordsDir,
    "00007-i1-pm-r1",
    agent(7, "pm", { alias: "pm" }),
    ended(7),
    { status: "done", summary: "Iteration 1 PM", concerns: [], forward: [] },
  );
  writeRecord(
    recordsDir,
    "00008-i2-pm-r1",
    agent(8, "pm", { alias: "pm", iteration: 2 }),
    undefined,
  );
  writeRecord(
    recordsDir,
    "00009-i1-scout-r1",
    agent(9, "scout", { alias: "scout" }),
    ended(9),
    { status: "done", summary: "Code map", concerns: [], forward: [] },
  );
}

function writeStatusAndMetrics(goalDir: string): void {
  const costRow = (
    turns: number,
    tokens: number,
    cost: number,
    unpriced: number,
  ) => ({
    turns,
    tokens,
    harnessCostUsd: cost,
    listCostUsd: cost * 1.4,
    unpricedTurns: unpriced,
  });
  const workRow = (
    turns: number,
    edits: number,
    added: number,
    removed: number,
    tests: number,
  ) => ({
    turns,
    edits,
    addedLines: added,
    removedLines: removed,
    testRuns: tests,
  });
  const openTask = (
    slug: string,
    title: string,
    status: string,
    extra: Record<string, unknown> = {},
  ) => ({
    slug,
    title,
    status,
    kind: "development",
    round: 1,
    turns: status === "running" ? 1 : 0,
    ...extra,
  });
  const status = {
    goal: "fixture-goal",
    status: "active",
    iteration: 2,
    iterations: 2,
    updatedAt: "2026-03-04T06:05:00.000Z",
    summary: {
      source: "pm",
      text: "Iteration 2 summary text.",
      iteration: 2,
      record: "records/00007-i1-pm-r1",
    },
    tasks: {
      open: [
        openTask("beta", "Beta task", "running", {
          record: "records/00003-i1-beta-implement-r1",
        }),
        openTask("gamma", "Gamma task", "pending"),
        openTask("omega", "Omega task", "pending"),
      ],
      merged: [
        {
          ...openTask("alpha", "Alpha task", "merged", { epic: "core" }),
          round: 2,
          turns: 3,
          commit: "abc123def4567890",
          record: "records/00005-i1-alpha-merge-r2",
        },
      ],
      finished: [],
      parked: [
        {
          ...openTask("delta", "Delta task", "parked", {
            epic: "tools",
            kind: "spike",
          }),
          turns: 2,
          cause: { kind: "review-rejected", detail: "needs <work>" },
          record: "records/00006-i1-delta-review-r1",
        },
      ],
      superseded: [],
      cancelled: [],
    },
    distance: { pending: ["gamma", "omega"], parks: ["delta"], openDebt: 1 },
    recordedConcerns: 4,
    packBytes: 8412,
    openConcerns: [
      {
        id: "00001-i1-architect-r1#1",
        kind: "risk",
        text: "Open <risk> text",
        evidence: "plan.md",
        source: "architect r1",
        record: "records/00001-i1-architect-r1",
      },
      {
        id: "00002-i1-alpha-implement-r1#1",
        kind: "debt",
        text: "Debt from alpha",
        evidence: "src/a.ts",
        source: "alpha implement r1",
        record: "records/00002-i1-alpha-implement-r1",
      },
    ],
    steers: [
      { id: "s-waiting", state: "waiting" },
      {
        id: "s-answered",
        state: "answered",
        route: "task",
        answer: "Done <ok>",
        record: "records/00001-i1-architect-r1",
      },
    ],
    delivery: [
      { slug: "SlugAlpha", line: 3, satisfied: "alpha.ts", planned: [] },
      { slug: "SlugBeta", line: 4, planned: ["m2"] },
      { slug: "SlugTbd", line: 5, tbd: "no plan yet", planned: [] },
      {
        slug: "SlugEpic",
        line: 6,
        planned: [],
        epic: "tools",
        epicStatus: "1 of 2 tasks",
      },
    ],
    cost: {
      harnessCostUsd: 1.5,
      listCostUsd: 2.25,
      harnessCostPerMergedTask: 1.5,
      listCostPerMergedTask: 2.25,
      unpricedTurns: 1,
      byRole: {
        architect: costRow(1, 150, 0.5, 0),
        implementer: costRow(2, 200, 1, 1),
      },
      byModel: { "fake-model": costRow(3, 350, 1.5, 1) },
    },
    work: {
      turns: 4,
      edits: 3,
      addedLines: 20,
      removedLines: 5,
      testRuns: 2,
      byRole: {
        architect: workRow(1, 0, 0, 0, 0),
        implementer: workRow(2, 3, 20, 5, 2),
      },
      byModel: { "fake-model": workRow(3, 3, 20, 5, 2) },
    },
    epics: { core: ["alpha", "beta"], tools: ["delta", "gamma"] },
    architect: {
      summary: "Arch summary",
      iteration: 2,
      decision: "continue",
      record: "records/00001-i1-architect-r1",
      decisions: [
        { decision: "Use dash", options: ["a", "b"], rationale: "reason" },
      ],
      tradeoffs: ["tradeoff one"],
    },
    stop: { reason: "iteration-limit", cause: "iteration limit reached" },
    runLog: "/tmp/records/fixture-goal/logs/run-fixture.log",
    origins: {
      "architect-bullet": 3,
      "pm-follow-up": 1,
      "plan-check-new": 0,
      "plan-check-rework": 0,
      stall: 0,
      steer: 0,
      "pm-derive": 0,
    },
    summons: {
      initial: 1,
      concerns: 0,
      "iteration-done": 0,
      steer: 0,
      relaunch: 0,
      unknown: 0,
    },
  };
  writeTmpFile(goalDir, "status.json", JSON.stringify(status, null, 2));
  writeTmpFile(
    goalDir,
    "iterations/1/summary.md",
    "# Iteration 1\n\nLanded alpha.\n",
  );
  writeYaml(goalDir, "iterations/1/metrics.yaml", {
    architectCostUsd: 0.5,
    turns: 2,
    usage: {
      in: 100,
      cacheRead: 50,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
      out: 20,
      reasoningOut: 0,
      costUsd: 0.5,
      harnessCostUsd: 0.5,
    },
  });
  writeTmpFile(
    goalDir,
    "iterations/2/summary.md",
    "# Iteration 2\n\nStarted beta.\n",
  );
  writeYaml(goalDir, "iterations/2/metrics.yaml", {
    turns: 2,
    mergedTasks: ["alpha"],
  });
  writeYaml(goalDir, "metrics.yaml", { totalTurns: 4, costUsd: 1.5 });
}

function writeReports(goalDir: string): void {
  writeTmpFile(
    goalDir,
    "reports/2026-03-04T09-40-00.000Z.md",
    [
      "# Report fixture-goal 2026-03-04T09:40:00.000Z",
      "",
      "- trigger: trouble",
      "- window: 2026-03-04T09:30:00.000Z to 2026-03-04T09:40:00.000Z",
      "- goal: active, iteration 2",
      "",
      "Trouble in the window.",
      "",
    ].join("\n"),
  );
  writeTmpFile(
    goalDir,
    "reports/2026-03-04T10-00-00.000Z.md",
    [
      "# Report fixture-goal 2026-03-04T10:00:00.000Z",
      "",
      "- trigger: schedule",
      "- window: 2026-03-04T09:30:00.000Z to 2026-03-04T10:00:00.000Z",
      "- goal: active, iteration 2",
      "",
      "Iteration 2 summary text.",
      "",
      "## Tasks",
      "- open 3, merged 1, finished 0, parked 1, superseded 0, cancelled 0",
      "- pending: gamma, omega",
      "- parked delta — review-rejected: needs <work> (records/00006-i1-delta-review-r1)",
      "",
      "## Open concerns",
      "- 1 open: debt 1",
      "- 00002-i1-alpha-implement-r1#1 debt: Debt from alpha — alpha implement r1 (records/00002-i1-alpha-implement-r1)",
      "",
    ].join("\n"),
  );
  writeTmpFile(
    goalDir,
    "reports/2026-03-04T10-10-00.000Z-agent.md",
    [
      "alpha landed; beta still runs.",
      "",
      "Turns: records/00004-i1-alpha-review-r2 and concern 00001-i1-architect-r1#1.",
      "",
    ].join("\n"),
  );
  writeTmpFile(goalDir, "reports/notes.md", "not a report\n");
}
export function makeDashboardFixture(): DashboardFixture {
  const root = makeTmp("dashboard-views-");
  const goalDir = path.join(root, "artifacts", "fixture-goal");
  const recordsDir = path.join(root, "records", "fixture-goal");
  const sessionsDir = path.join(root, "sessions");
  fs.mkdirSync(goalDir, { recursive: true });
  fs.mkdirSync(recordsDir, { recursive: true });
  writeTasks(goalDir);
  const alphaTranscript = writeTranscripts(sessionsDir);
  writeRecords(recordsDir, alphaTranscript);
  writeStatusAndMetrics(goalDir);
  writeReports(goalDir);
  return { root, goalDir, recordsDir, sessionsDir };
}
