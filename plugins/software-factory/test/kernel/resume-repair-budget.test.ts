import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  FakeHarness,
  fakeTurnIdentity,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { createDrainController } from "../../src/kernel/signals.js";
import { readStatus } from "../../src/kernel/status.js";
import { expectDispatch } from "./e2e-helpers.js";
import {
  DIGEST_STEER_HEADER,
  digestSteerId,
  goalStore,
  queueDigestSteer,
  setLimits,
  silenceWarn,
} from "./resume-helpers.js";
import {
  checkerTurn,
  interruptedAfterAlpha,
  queueTask,
} from "./resume-repair-helpers.js";
import { promptWithFolder } from "./launch-folder-helpers.js";
import { outcome } from "./test-env.js";

/** A repair turn that changes nothing and routes nothing. */
const idleRepair: FakeTurnHandler = (req, ctx) => {
  ctx.writeOutcome(outcome({ summary: "nothing repaired" }));
  return fakeTurnResult(req);
};

/** An idle repair turn that records its prompt. */
function recordingRepair(prompts: string[]): FakeTurnHandler {
  return (req, ctx) => {
    prompts.push(promptWithFolder(req));
    return idleRepair(req, ctx);
  };
}

/** Replaces the shipped repair steer with one carrying only its inputs. */
function overlayRepairMessage(
  repo: Awaited<ReturnType<typeof interruptedAfterAlpha>>["repo"],
  includeTurn = true,
): void {
  const scope = "{%- comment -%}scope: iteration{%- endcomment -%}";
  const template = (...body: string[]) =>
    [
      scope,
      ...body,
      "{%- comment -%}definitions{%- endcomment -%}",
      "{%- comment -%}enddefinitions{%- endcomment -%}",
      "",
    ].join("\n");
  repo.writeFile(
    ".factory/prompts/top/messages/digest-steer.md",
    template(DIGEST_STEER_HEADER),
  );
  repo.writeFile(
    ".factory/prompts/top/messages/digest-steer-repair.md",
    template(
      ...(includeTurn
        ? ["<turn>{{ repair_turn }}/{{ repair_turns }}</turn>"]
        : []),
      "<broken>{{ broken_artifacts }}</broken>",
    ),
  );
}

/** The inputs `overlayRepairMessage` rendered into a PM prompt. */
function repairInputs(prompt: string): { turn: string; broken: string } {
  const match = /<turn>(.*?)<\/turn>\s*<broken>([\s\S]*?)<\/broken>/.exec(
    prompt,
  );
  if (!match) throw new Error("the PM prompt carries no repair inputs");
  return { turn: match[1]!, broken: match[2]! };
}

/** A repair turn that writes `slug` with a task route, recording its prompt. */
function filingRepair(
  taskDir: string,
  slug: string,
  deps: string[],
  prompts: string[],
  replaces?: string[],
): FakeTurnHandler {
  return (req, ctx) => {
    const id = digestSteerId(req);
    prompts.push(promptWithFolder(req));
    fs.writeFileSync(
      path.join(taskDir, `${slug}.md`),
      [
        "---",
        `slug: ${slug}`,
        `title: Create ${slug}`,
        "kind: task",
        "flow: implement-review",
        `deps: [${deps.join(", ")}]`,
        ...(replaces ? [`replaces: [${replaces.join(", ")}]`] : []),
        `scope: [${slug}.txt]`,
        `source: "steer: ${id}"`,
        "---",
        "",
        `Create ${slug}.txt.`,
        "",
      ].join("\n"),
      "utf8",
    );
    ctx.writeOutcome(
      outcome({
        summary: `filed ${slug}`,
        steerRoutes: [{ steer: id, route: "task", answer: `${slug} filed` }],
      }),
    );
    return fakeTurnResult(req);
  };
}

function damage(taskDir: string, slug: string): void {
  fs.writeFileSync(
    path.join(taskDir, `${slug}.md`),
    "not a task file\n",
    "utf8",
  );
}

/** The goal-done tail: the checker hands over and the architect closes. */
function queueDone(harness: FakeHarness): void {
  harness.script(checkerTurn("architect"), {
    when: (req) => fakeTurnIdentity(req).step === "plancheck",
  });
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "goal met", decision: "done" }));
      return fakeTurnResult(req);
    },
    { when: (req) => fakeTurnIdentity(req).step === "architect" },
  );
}

function scoutFallback(harness: FakeHarness): void {
  harness.script(idleRepair, {
    when: (req) => fakeTurnIdentity(req).step === "digest",
  });
}

function stepsRun(harness: FakeHarness, step: string): number {
  return harness.calls.filter((req) => fakeTurnIdentity(req).step === step)
    .length;
}

async function run(
  repoDir: string,
  harness: FakeHarness,
  exit: number,
  signals?: ReturnType<typeof createDrainController>,
): Promise<void> {
  await expectDispatch(
    exit,
    ["run", "--repo", repoDir, "--goal", "demo", "--iterations", "3"],
    { harnesses: { fake: harness }, ...(signals ? { signals } : {}) },
  );
}

async function stopCause(goalDir: string): Promise<string> {
  const status = JSON.parse((await readStatus(goalStore(goalDir)))!) as {
    stop?: { reason: string; cause?: string };
  };
  expect(status.stop?.reason).toBe("launch-bound");
  return status.stop!.cause!;
}

describe("resume repair budget", () => {
  it("tells a further turn what is still broken and stops turning once repaired", async () => {
    const { repo, goalDir, taskDir } = await interruptedAfterAlpha();
    const restoreWarn = silenceWarn();
    try {
      setLimits(repo, "resumeRepairTurns: 3");
      overlayRepairMessage(repo);
      damage(taskDir, "beta");
      const prompts: string[] = [];
      const harness = new FakeHarness({ id: "fake" });
      queueDigestSteer(harness, idleRepair);
      queueDigestSteer(
        harness,
        filingRepair(taskDir, "beta", ["alpha"], prompts),
      );
      scoutFallback(harness);
      queueTask(harness, "beta", "beta.txt");
      queueTask(harness, "gamma", "gamma.txt");
      queueTask(harness, "delta", "delta.txt");
      queueDone(harness);

      await run(repo.dir, harness, 0);

      expect(prompts).toHaveLength(1);
      const second = repairInputs(prompts[0]!);
      expect(second.turn).toBe("2/3");
      expect(second.broken).toContain("tasks/quarantine/beta.md");
      expect(second.broken).toContain("gamma");
      // The scout runs once: a further turn reuses the written digest.
      expect(stepsRun(harness, "digest")).toBe(1);
      const store = goalStore(goalDir);
      const state = derive(await store.listTasks(), await store.listRecords());
      expect(state.tasks.gamma!.status).toBe("merged");
      expect(state.goal).toBe("done");
    } finally {
      restoreWarn();
      repo.cleanup();
    }
  }, 180_000);

  it("keeps another quarantined task broken when one replacement is filed", async () => {
    const { repo, goalDir, taskDir } = await interruptedAfterAlpha();
    const restoreWarn = silenceWarn();
    try {
      overlayRepairMessage(repo);
      // No open task names either one: only a replacement clears them.
      damage(taskDir, "delta");
      damage(taskDir, "gamma");
      const prompts: string[] = [];
      const harness = new FakeHarness({ id: "fake" });
      queueDigestSteer(
        harness,
        filingRepair(taskDir, "refiled-delta", [], [], ["delta"]),
      );
      queueDigestSteer(harness, recordingRepair(prompts));
      scoutFallback(harness);

      await run(repo.dir, harness, 3);

      expect(prompts).toHaveLength(1);
      const { broken } = repairInputs(prompts[0]!);
      expect(broken).toContain("tasks/quarantine/gamma.md");
      expect(broken).not.toContain("tasks/quarantine/delta.md");
      const cause = await stopCause(goalDir);
      expect(cause).toContain("tasks/quarantine/gamma.md");
      expect(cause).not.toContain("tasks/quarantine/delta.md");
    } finally {
      restoreWarn();
      repo.cleanup();
    }
  }, 180_000);

  it("leaves a quarantined task broken when a prefix-named replacement omits replaces", async () => {
    const { repo, goalDir, taskDir } = await interruptedAfterAlpha();
    const restoreWarn = silenceWarn();
    try {
      overlayRepairMessage(repo);
      damage(taskDir, "delta");
      damage(taskDir, "gamma");
      const prompts: string[] = [];
      const harness = new FakeHarness({ id: "fake" });
      queueDigestSteer(harness, filingRepair(taskDir, "delta-2", [], []));
      queueDigestSteer(harness, recordingRepair(prompts));
      scoutFallback(harness);

      await run(repo.dir, harness, 3);

      expect(prompts).toHaveLength(1);
      const { broken } = repairInputs(prompts[0]!);
      expect(broken).toContain("tasks/quarantine/delta.md");
      expect(broken).toContain("tasks/quarantine/gamma.md");
      const cause = await stopCause(goalDir);
      expect(cause).toContain("tasks/quarantine/delta.md");
      expect(cause).toContain("tasks/quarantine/gamma.md");
    } finally {
      restoreWarn();
      repo.cleanup();
    }
  }, 180_000);

  it("stops at the default budget with artifact and cause, and a relaunch gets a fresh budget", async () => {
    const { repo, goalDir, taskDir } = await interruptedAfterAlpha();
    const restoreWarn = silenceWarn();
    try {
      // Nothing names delta, so only its missing file keeps it broken.
      damage(taskDir, "delta");
      for (const launch of [1, 2]) {
        const harness = new FakeHarness({ id: "fake" });
        queueDigestSteer(harness, idleRepair);
        queueDigestSteer(harness, idleRepair);
        scoutFallback(harness);

        await run(repo.dir, harness, 3);

        // Two PM turns and no task turn, although beta stayed ready.
        expect([launch, stepsRun(harness, "pm")]).toEqual([launch, 2]);
        expect(stepsRun(harness, "implement")).toBe(0);
        const cause = await stopCause(goalDir);
        expect(cause).toContain("budget of 2 PM turn(s)");
        expect(cause).toContain("tasks/quarantine/delta.md");
        expect(cause).toContain('task file "delta.md"');
        expect(await goalStore(goalDir).mailbox.files("inbox")).toEqual([]);
      }
    } finally {
      restoreWarn();
      repo.cleanup();
    }
  }, 180_000);

  it("runs consecutive turns and stops at budget when an overlay renders identical text", async () => {
    const { repo, goalDir, taskDir } = await interruptedAfterAlpha();
    const restoreWarn = silenceWarn();
    try {
      overlayRepairMessage(repo, false);
      damage(taskDir, "delta");
      const harness = new FakeHarness({ id: "fake" });
      queueDigestSteer(harness, idleRepair);
      queueDigestSteer(harness, idleRepair);
      scoutFallback(harness);

      await run(repo.dir, harness, 3);

      expect(stepsRun(harness, "pm")).toBe(2);
      expect(stepsRun(harness, "implement")).toBe(0);
      const store = goalStore(goalDir);
      expect(await store.mailbox.files("inbox")).toEqual([]);
      const processed = (await store.mailbox.files("processed")).filter(
        (name) => name.startsWith("digest-1-"),
      );
      expect(processed).toHaveLength(2);
      const [first, second] = await Promise.all(
        processed.map((name) => store.mailbox.read("processed", name)),
      );
      expect(first).toBe(second);
      const cause = await stopCause(goalDir);
      expect(cause).toContain("budget of 2 PM turn(s)");
      expect(cause).toContain("tasks/quarantine/delta.md");
    } finally {
      restoreWarn();
      repo.cleanup();
    }
  }, 180_000);

  it("stops with the holds named when the repair leaves them unreadable", async () => {
    const { repo, goalDir } = await interruptedAfterAlpha();
    const restoreWarn = silenceWarn();
    try {
      setLimits(repo, "resumeRepairTurns: 1");
      const holds = path.join(goalDir, "mailbox", "holds");
      fs.rmSync(holds, { recursive: true, force: true });
      fs.writeFileSync(holds, "not a directory\n", "utf8");
      const harness = new FakeHarness({ id: "fake" });
      queueDigestSteer(harness, idleRepair);
      scoutFallback(harness);

      await run(repo.dir, harness, 3);

      expect(stepsRun(harness, "pm")).toBe(1);
      expect(await stopCause(goalDir)).toContain("holds could not be read");
    } finally {
      restoreWarn();
      repo.cleanup();
    }
  }, 180_000);

  it("spends no further turn on a filed replacement, in this launch or the next", async () => {
    const { repo, goalDir, taskDir } = await interruptedAfterAlpha();
    const restoreWarn = silenceWarn();
    try {
      damage(taskDir, "delta");
      const controller = createDrainController();
      const first = new FakeHarness({ id: "fake" });
      const prompts: string[] = [];
      queueDigestSteer(
        first,
        filingRepair(taskDir, "delta-2", [], prompts, ["delta"]),
      );
      scoutFallback(first);
      queueTask(first, "beta", "beta.txt", () =>
        controller.handleSignal("SIGINT"),
      );

      await run(repo.dir, first, 130, controller);
      expect(stepsRun(first, "pm")).toBe(1);

      // A clean interrupt: the next launch resumes the same iteration with
      // nothing to recover, so only the landed repair keeps it from a turn.
      const second = new FakeHarness({ id: "fake" });
      queueDigestSteer(second, idleRepair);
      scoutFallback(second);
      queueTask(second, "delta-2", "delta-2.txt");
      queueTask(second, "gamma", "gamma.txt");
      queueDone(second);

      await run(repo.dir, second, 0);

      expect(stepsRun(second, "pm")).toBe(0);
      expect(stepsRun(second, "digest")).toBe(0);
      const store = goalStore(goalDir);
      const state = derive(await store.listTasks(), await store.listRecords());
      expect(state.tasks["delta-2"]!.status).toBe("merged");
    } finally {
      restoreWarn();
      repo.cleanup();
    }
  }, 180_000);

  it("ends the repair turns when the PM hands the artifact to the architect", async () => {
    const { repo, goalDir, taskDir } = await interruptedAfterAlpha();
    const restoreWarn = silenceWarn();
    try {
      setLimits(repo, "resumeRepairTurns: 3");
      damage(taskDir, "delta");
      const harness = new FakeHarness({ id: "fake" });
      queueDigestSteer(harness);
      scoutFallback(harness);
      let consulted = false;
      harness.script(
        (req, ctx) => {
          consulted = true;
          ctx.writeOutcome(outcome({ summary: "stop", decision: "blocked" }));
          return fakeTurnResult(req);
        },
        { when: (req) => fakeTurnIdentity(req).step === "architect" },
      );
      harness.script(checkerTurn("architect"), {
        when: (req) => fakeTurnIdentity(req).step === "plancheck",
      });

      await run(repo.dir, harness, 2);

      expect(stepsRun(harness, "pm")).toBe(1);
      expect(consulted).toBe(true);
      expect(
        (await goalStore(goalDir).listRecords()).some(
          (record) => record.step === "steer-routes",
        ),
      ).toBe(true);
    } finally {
      restoreWarn();
      repo.cleanup();
    }
  }, 180_000);
});
