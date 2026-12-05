import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  type FakeTurnContext,
  fakeTurnIdentity,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { noBound } from "../helpers/consult-bound.js";
import { task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  scriptStallLeave,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

/** The bounded finish the rescue grants; a judge without it parks this tree. */
const BOUNDED_FINISH = "## Bounded finish";

const GATE_ID = "check";

/** The fixture's failing check names the one call the tree misses. */
const CHECK = `import { headline } from "./impl.ts";

const got = headline("x");
if (got !== "[x]") {
  console.error('impl.ts: headline("x") must call render(label)');
  process.exit(1);
}
`;

/** One wire short: headline returns its label instead of rendering it. */
const ONE_WIRE_SHORT = `export function render(label: string): string {
  return \`[\${label}]\`;
}

export function headline(label: string): string {
  return label;
}
`;

/** The named call is applied, but render itself is broken: the re-run stays red. */
const STILL_RED = `export function render(label: string): string {
  return label;
}

export function headline(label: string): string {
  return label;
}
`;

/** A broad gap: the check names a missing feature, not one call. */
const WIDE_GAP = `export function headline(_label: string): string {
  throw new Error("headline is not implemented");
}
`;

/** A repo whose only gate runs the fixture's check; green until check.ts exists. */
function setupRescueRepo() {
  const command = `if [ -f check.ts ]; then '${process.execPath}' check.ts; fi`;
  const { repo, goal } = setupFlowRepo({
    gates: [{ id: GATE_ID, command }],
  });
  return { repo, goal };
}

/** The gate command the rescue prompt names. */
function gateCommand(prompt: string): string {
  const prefix = `- ${GATE_ID}: `;
  const line = prompt
    .split("\n")
    .find((entry) => entry.startsWith(prefix))
    ?.slice(prefix.length);
  const command = line?.split(" — ")[0];
  if (!command) throw new Error("the rescue prompt names no check command");
  return command;
}

function runCheck(command: string, cwd: string) {
  return spawnSync("sh", ["-c", command], { cwd, encoding: "utf8" });
}

function checkOutput(result: ReturnType<typeof runCheck>): string {
  return `${result.stdout}${result.stderr}`;
}

function writeFixture(cwd: string, impl: string): void {
  fs.writeFileSync(path.join(cwd, "impl.ts"), impl, "utf8");
  fs.writeFileSync(path.join(cwd, "check.ts"), CHECK, "utf8");
}

/** The exact edit the failing check names. */
function applyNamedCall(cwd: string): void {
  const file = path.join(cwd, "impl.ts");
  const source = fs.readFileSync(file, "utf8");
  if (!source.includes("return label;"))
    throw new Error("the fixture carries no named call to close");
  fs.writeFileSync(
    file,
    source.replace("return label;", "return render(label);"),
  );
}

/** Implement, the unfinished reminder, then the rescue's bounded finish. */
function scriptOneWireShort(
  harness: FakeHarness,
  onRescue: (req: Parameters<FakeHarness["turn"]>[0]) => void,
): void {
  harness.script((req) => {
    writeFixture(req.cwd!, ONE_WIRE_SHORT);
    return fakeTurnResult(req, { text: "wrote the fixture" });
  });
  harness.script((req) => fakeTurnResult(req, { text: "still no outcome" }));
  harness.script((req, ctx) => {
    onRescue(req);
    ctx.writeOutcome(
      outcome({
        summary: "wired render(label); the check is green",
        changeSummary: "wire render(label)",
      }),
    );
    return fakeTurnResult(req);
  });
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(
        outcome({
          summary: "approved",
          verdict: "approve",
          changeSummary: "wire render(label)",
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "review" }) },
  );
}

/** Implement and its reminder with no outcome, then the rescue's own verdict. */
function scriptRescueVerdict(
  harness: FakeHarness,
  impl: string,
  onRescue: (
    req: Parameters<FakeHarness["turn"]>[0],
    ctx: FakeTurnContext,
  ) => void,
): void {
  harness.script((req) => {
    writeFixture(req.cwd!, impl);
    return fakeTurnResult(req, { text: "wrote the fixture" });
  });
  harness.script((req) => fakeTurnResult(req, { text: "still no outcome" }));
  harness.script((req, ctx) => {
    onRescue(req, ctx);
    return fakeTurnResult(req);
  });
  scriptStallLeave(harness, ["task"]);
}

/** The harness calls the task's implement step made, reminders included. */
function implementCalls(harness: FakeHarness) {
  return harness.calls.filter(
    (call) => fakeTurnIdentity(call).step === "implement",
  );
}

async function dispatchTask(
  repo: ReturnType<typeof setupFlowRepo>["repo"],
  goal: string,
  harness: FakeHarness,
) {
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  await writeTask(runtime, task("task", { scope: ["impl.ts", "check.ts"] }));
  const result = await runDispatch(runtime, { ...noBound, iteration: 1 });
  const records = await runtime.store.listRecords();
  const state = derive(
    await runtime.store.listTasks(),
    records,
    runtime.configs.process.flows,
  );
  return { result, records, state };
}

function recordFor(
  records: Awaited<ReturnType<typeof dispatchTask>>["records"],
  step: string,
) {
  return records.find((rec) => rec.slug === "task" && rec.step === step);
}

describe("bounded finish of the rescue turn", () => {
  it("ends done with the check green over a tree one wire short", async () => {
    const { repo, goal } = setupRescueRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      let rescuePrompt = "";
      let rescueCheck = "";
      scriptOneWireShort(harness, (req) => {
        rescuePrompt = req.prompt;
        expect(req.prompt).toContain(BOUNDED_FINISH);
        rescueCheck = gateCommand(req.prompt);
        const red = runCheck(rescueCheck, req.cwd!);
        expect(red.status).toBe(1);
        expect(checkOutput(red)).toContain("must call render(label)");
        applyNamedCall(req.cwd!);
        expect(runCheck(rescueCheck, req.cwd!).status).toBe(0);
      });

      const { result, records, state } = await dispatchTask(
        repo,
        goal,
        harness,
      );
      expect(result.reason).toBe("boundary");
      expect(state.tasks.task!.status).toBe("merged");
      expect(implementCalls(harness)).toHaveLength(3);
      const implement = recordFor(records, "implement")!;
      expect(implement.asks).toEqual(["unfinished", "rescue"]);
      expect(implement.outcome?.status).toBe("done");
      expect(recordFor(records, "checks")?.ok).toBe(true);
      expect(rescuePrompt).toContain(`- ${GATE_ID}: `);
      expect(rescueCheck).not.toBe("");
      // The merged tree carries the one call the rescue applied.
      expect(
        repo.git(["show", "factory-task/demo/task:impl.ts"]).stdout,
      ).toContain("return render(label);");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("parks failed when the failing check names no one-call fix", async () => {
    const { repo, goal } = setupRescueRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      scriptRescueVerdict(harness, WIDE_GAP, (req, ctx) => {
        expect(req.prompt).toContain(BOUNDED_FINISH);
        const command = gateCommand(req.prompt);
        const red = runCheck(command, req.cwd!);
        expect(red.status).toBe(1);
        expect(checkOutput(red)).toContain("headline is not implemented");
        expect(checkOutput(red)).not.toContain("must call");
        ctx.writeOutcome(
          outcome({
            status: "failed",
            summary:
              "headline is not implemented; the check names no one-call fix",
          }),
        );
      });

      const { result, records, state } = await dispatchTask(
        repo,
        goal,
        harness,
      );
      expect(result.reason).toBe("boundary");
      expect(state.tasks.task!.status).toBe("parked");
      expect(implementCalls(harness)).toHaveLength(3);
      const implement = recordFor(records, "implement")!;
      expect(implement.asks).toEqual(["unfinished", "rescue"]);
      expect(implement.outcome?.status).toBe("failed");
      expect(recordFor(records, "qa")).toBeUndefined();
      expect(recordFor(records, "review")).toBeUndefined();
      expect(
        repo.git(["show", "factory-task/demo/task:impl.ts"]).stdout,
      ).not.toContain("render(label)");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("parks failed when the named edit leaves the check red", async () => {
    const { repo, goal } = setupRescueRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      scriptRescueVerdict(harness, STILL_RED, (req, ctx) => {
        const command = gateCommand(req.prompt);
        expect(runCheck(command, req.cwd!).status).toBe(1);
        applyNamedCall(req.cwd!);
        const rerun = runCheck(command, req.cwd!);
        expect(rerun.status).toBe(1);
        expect(checkOutput(rerun)).toContain("must call render(label)");
        ctx.writeOutcome(
          outcome({
            status: "failed",
            summary: "render(label) itself is broken; the re-run stays red",
          }),
        );
      });

      const { records, state } = await dispatchTask(repo, goal, harness);
      expect(state.tasks.task!.status).toBe("parked");
      expect(implementCalls(harness)).toHaveLength(3);
      const implement = recordFor(records, "implement")!;
      expect(implement.asks).toEqual(["unfinished", "rescue"]);
      expect(implement.outcome?.status).toBe("failed");
      // The one named call was applied; the verdict still parks on its red.
      expect(
        repo.git(["show", "factory-task/demo/task:impl.ts"]).stdout,
      ).toContain("return render(label);");
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
