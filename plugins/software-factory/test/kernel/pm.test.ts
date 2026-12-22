import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  type FakeHarness,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runPm } from "../../src/kernel/pm.js";
import { parseTaskFile } from "../../src/kernel/tasks.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { simpleTask } from "./e2e-helpers.js";
import { cause, causeText } from "./helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import { pmSetup } from "./pm-reconciliation-helpers.js";

async function marksMergedFinishedTasksFrozenReadPart1(
  planPath: string,
  runtime: KernelRuntime,
) {
  fs.writeFileSync(
    planPath,
    "# Plan\n\n## alpha\nCreate alpha.\n\n## probe\nProbe.\n\n## work\nWork.\n\n## later\nLater.\n",
    "utf8",
  );
  for (const text of [
    simpleTask("alpha", "alpha.txt"),
    simpleTask("probe", "finding.md", { kind: "spike", flow: "spike" }),
    simpleTask("work", "work.txt"),
    simpleTask("later", "later.txt", { deps: ["work"] }),
  ]) {
    await runtime.store.writeTask(
      parseTaskFile(text, /^slug:\s*(\S+)/m.exec(text)![1]!),
    );
  }
  await runtime.store.appendRecord(
    {
      iteration: 1,
      slug: "alpha",
      step: "merge",
      round: 1,
      actor: "script",
    },
    { ok: true },
  );
  await runtime.store.appendRecord(
    {
      iteration: 1,
      slug: "probe",
      step: "finish",
      round: 1,
      actor: "script",
    },
    { ok: true },
  );
  const state = derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
  );
  expect(state.tasks.alpha!.status).toBe("merged");
  expect(state.tasks.probe!.status).toBe("finished");
  expect(state.tasks.later!.status).toBe("pending");

  return { state };
}

async function marksMergedFinishedTasksFrozenReadPart2(
  runtime: KernelRuntime,
  fake: FakeHarness,
  root: string,
  scope: Awaited<ReturnType<typeof marksMergedFinishedTasksFrozenReadPart1>>,
) {
  const { state } = scope;
  const frozenBefore = new Map(
    ["alpha", "probe"].map((slug) => [
      slug,
      fs.readFileSync(path.join(runtime.store.tasksDir, `${slug}.md`), "utf8"),
    ]),
  );

  fake.script((req, ctx) => {
    const line = (slug: string) =>
      promptWithFolder(req)
        .split("\n")
        .find((candidate) => candidate.includes(`- ${slug} |`)) ?? "";
    expect(line("alpha")).toBe("");
    expect(line("probe")).toBe("");
    expect(line("later")).not.toContain("frozen");
    fs.appendFileSync(
      path.join(runtime.store.tasksDir, "later.md"),
      "\nPM edit.\n",
      "utf8",
    );
    ctx.writeOutcome({
      status: "done",
      summary: "edited the pending task",
      concerns: [],
      forward: [],
    });
    return fakeTurnResult(req);
  });

  const result = await runPm(runtime, {
    iteration: 1,
    state,
    cwd: root,
  });
  expect(result.status).toBe("done");

  return { ...scope, frozenBefore };
}

async function marksMergedFinishedTasksFrozenReadPart3(
  runtime: KernelRuntime,
  scope: Awaited<ReturnType<typeof marksMergedFinishedTasksFrozenReadPart2>>,
) {
  const { frozenBefore } = scope;
  for (const [slug, text] of frozenBefore) {
    expect(
      fs.readFileSync(path.join(runtime.store.tasksDir, `${slug}.md`), "utf8"),
    ).toBe(text);
  }
  expect(
    fs.readFileSync(path.join(runtime.store.tasksDir, "later.md"), "utf8"),
  ).toContain("PM edit.");
  const records = await runtime.store.listRecords();
  expect(records.filter((record) => record.step === "pm-reconcile")).toEqual(
    [],
  );
}

async function restoresMergedTaskFinishedSpikePMPart1(runtime: KernelRuntime) {
  const alpha = simpleTask("alpha", "alpha.txt");
  const probe = simpleTask("probe", "finding.md", {
    kind: "spike",
    flow: "spike",
  });
  await runtime.store.writeTask(parseTaskFile(alpha, "alpha"));
  await runtime.store.writeTask(parseTaskFile(probe, "probe"));
  const before = new Map(
    ["alpha", "probe"].map((slug) => [
      slug,
      fs.readFileSync(path.join(runtime.store.tasksDir, `${slug}.md`), "utf8"),
    ]),
  );
  await runtime.store.appendRecord(
    {
      iteration: 1,
      slug: "alpha",
      step: "merge",
      round: 1,
      actor: "script",
    },
    { ok: true },
  );
  await runtime.store.appendRecord(
    {
      iteration: 1,
      slug: "probe",
      step: "finish",
      round: 1,
      actor: "script",
    },
    { ok: true },
  );
  const state = derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
  );
  expect(state.tasks.alpha!.status).toBe("merged");
  expect(state.tasks.probe!.status).toBe("finished");

  return { before, state };
}

async function restoresMergedTaskFinishedSpikePMPart2(
  runtime: KernelRuntime,
  fake: FakeHarness,
  scope: Awaited<ReturnType<typeof restoresMergedTaskFinishedSpikePMPart1>>,
) {
  const { before } = scope;
  fake.script((req, ctx) => {
    expect(promptWithFolder(req)).toContain(
      "[pm/frozen-readonly] A task whose status is",
    );
    for (const slug of ["alpha", "probe"]) {
      fs.appendFileSync(
        path.join(runtime.store.tasksDir, `${slug}.md`),
        "\nPM edit.\n",
        "utf8",
      );
    }
    ctx.writeOutcome({
      status: "done",
      summary: "edited frozen work",
      concerns: [],
      forward: [],
    });
    return fakeTurnResult(req);
  });
  fake.script((req, ctx) => {
    expect(promptWithFolder(req)).toContain(
      '[pm/frozen-readonly] frozen task "alpha" was edited; restored',
    );
    expect(promptWithFolder(req)).toContain(
      '[pm/frozen-readonly] frozen task "probe" was edited; restored',
    );
    for (const slug of ["alpha", "probe"]) {
      expect(
        fs.readFileSync(
          path.join(runtime.store.tasksDir, `${slug}.md`),
          "utf8",
        ),
      ).toBe(before.get(slug)!);
    }
    ctx.writeOutcome({
      status: "done",
      summary: "acknowledged",
      concerns: [],
      forward: [],
    });
    return fakeTurnResult(req);
  });
}

async function restoresMergedTaskFinishedSpikePMPart3(
  runtime: KernelRuntime,
  root: string,
  scope: Awaited<ReturnType<typeof restoresMergedTaskFinishedSpikePMPart1>>,
) {
  const { state, before } = scope;
  const result = await runPm(runtime, {
    iteration: 1,
    state,
    cwd: root,
  });
  expect(result.status).toBe("done");
  for (const slug of ["alpha", "probe"]) {
    expect(
      fs.readFileSync(path.join(runtime.store.tasksDir, `${slug}.md`), "utf8"),
    ).toBe(before.get(slug)!);
  }
  const records = await runtime.store.listRecords();
  const reconcile = records.find((r) => r.step === "pm-reconcile");
  expect(reconcile?.ok).toBe(false);
  expect(causeText(reconcile?.cause)).toContain(
    '[pm/frozen-readonly] frozen task "alpha"',
  );
  expect(causeText(reconcile?.cause)).toContain(
    '[pm/frozen-readonly] frozen task "probe"',
  );
}

function registerPMTurnReconciliationPart1(): void {
  it("ends the iteration after a second validation failure", async () => {
    const { root, runtime, fake, planPath } = await pmSetup();
    try {
      fake.script((req, ctx) => {
        fs.writeFileSync(
          path.join(runtime.store.tasksDir, "b.md"),
          simpleTask("b", "b.txt", { deps: ["missing"] }),
          "utf8",
        );
        ctx.writeOutcome({
          status: "done",
          summary: "filed b",
          concerns: [],
          forward: [],
        });
        return fakeTurnResult(req);
      });
      let secondAsk = "";
      fake.script((req, ctx) => {
        secondAsk = promptWithFolder(req);
        fs.writeFileSync(
          path.join(runtime.store.tasksDir, "c.md"),
          simpleTask("c", "c.txt", { deps: ["c"] }),
          "utf8",
        );
        ctx.writeOutcome({
          status: "done",
          summary: "filed c",
          concerns: [],
          forward: [],
        });
        return fakeTurnResult(req);
      });

      const result = await runPm(runtime, {
        iteration: 1,
        state: derive([], []),
        cwd: root,
      });
      expect(result.status).toBe("exhausted");
      expect(result.rungs).toHaveLength(2);
      expect(fake.calls).toHaveLength(2);
      expect(secondAsk).toContain(
        'depends on missing task or milestone "missing"',
      );
      const records = await runtime.store.listRecords();
      expect(
        records.some((r) => r.step === "pm-validate" && r.ok === false),
      ).toBe(true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function registerPMTurnReconciliationPart2(): void {
  it("restores a merged task and a finished spike the PM touched and reports both", async () => {
    const { root, runtime, fake, planPath } = await pmSetup();
    try {
      const scope1 = await restoresMergedTaskFinishedSpikePMPart1(runtime);
      await restoresMergedTaskFinishedSpikePMPart2(runtime, fake, scope1);
      await restoresMergedTaskFinishedSpikePMPart3(runtime, root, scope1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("leaves merged and finished tasks out of the brief while pending tasks stay editable", async () => {
    const { root, runtime, fake, planPath } = await pmSetup();
    try {
      const scope1 = await marksMergedFinishedTasksFrozenReadPart1(
        planPath,
        runtime,
      );
      const scope2 = await marksMergedFinishedTasksFrozenReadPart2(
        runtime,
        fake,
        root,
        scope1,
      );
      await marksMergedFinishedTasksFrozenReadPart3(runtime, scope2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

function registerPMTurnReconciliationPart19(): void {
  it("refuses a derived task chained behind a parked dependency", async () => {
    const { root, runtime, fake } = await pmSetup();
    try {
      await runtime.store.writeTask(
        parseTaskFile(simpleTask("alpha", "alpha.txt"), "alpha"),
      );
      await runtime.store.appendRecord(
        {
          iteration: 1,
          slug: "alpha",
          step: "park",
          round: 1,
          actor: "script",
        },
        { ok: true, cause: cause("blocked: alpha stuck") },
      );
      const state = derive(
        await runtime.store.listTasks(),
        await runtime.store.listRecords(),
      );
      expect(state.tasks.alpha!.status).toBe("parked");
      let lastAsk = "";
      for (let i = 0; i < 2; i++) {
        fake.script((req, ctx) => {
          lastAsk = promptWithFolder(req);
          fs.writeFileSync(
            path.join(runtime.store.tasksDir, "beta.md"),
            simpleTask("beta", "beta.txt", { deps: ["alpha"] }),
            "utf8",
          );
          ctx.writeOutcome({
            status: "done",
            summary: "filed beta",
            concerns: [],
            forward: [],
          });
          return fakeTurnResult(req);
        });
      }

      const result = await runPm(runtime, { iteration: 1, state, cwd: root });
      expect(result.status).toBe("exhausted");
      expect(result.rungs).toHaveLength(2);
      const finding =
        'task "beta" depends on "alpha", which is parked with no landed continuation; a parked dependency is satisfied only by one that landed';
      expect(lastAsk).toContain(finding);
      const records = await runtime.store.listRecords();
      expect(
        causeText(records.find((r) => r.step === "pm-validate")!.cause),
      ).toContain(finding);
      expect(fs.existsSync(path.join(runtime.store.tasksDir, "beta.md"))).toBe(
        false,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
}

describe("PM turn reconciliation", () => {
  registerPMTurnReconciliationPart1();

  registerPMTurnReconciliationPart2();

  registerPMTurnReconciliationPart19();
});
