import { expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import type { LiveAgents } from "../../src/harness/types.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { task } from "./helpers.js";
import {
  makeRuntime,
  outcome,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { approver, editPlan, implementer, writePlan } from "./steer-helpers.js";

export const WATCH_TICK_MS = 20;
const DEBOUNCE_SECONDS = 0.03;
export const SETTLE_WAIT_MS = 120;

export interface LiveRecorder {
  agents: LiveAgents;
  injected: string[];
}

export function liveRecorder(): LiveRecorder {
  const injected: string[] = [];
  const agents: LiveAgents = {
    list: async () => [],
    steer: async () => {},
    steerSession: async (message) => {
      injected.push(message);
    },
  };
  return { agents, injected };
}

export function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

export async function setupScope(opts: {
  overall?: number;
  live?: () => LiveAgents;
}) {
  const { repo, goal } = setupFlowRepo({
    semaphores: [{ name: "overall", max: opts.overall ?? 1 }],
    limits: {
      overallSemaphore: "overall",
      steerDebounceSeconds: DEBOUNCE_SECONDS,
    },
  });
  const harness = new FakeHarness({
    id: "fake",
    ...(opts.live ? { live: opts.live } : {}),
  });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  writePlan(runtime);
  await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
  await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
  return { repo, runtime, harness };
}

export function scriptTask(
  harness: FakeHarness,
  slug: string,
  before?: () => Promise<void> | void,
): void {
  harness.script(implementer(`${slug}.txt`, before), {
    when: whenTurn({ slug, step: "implement" }),
  });
  harness.script(approver(`${slug} is correct`), {
    when: whenTurn({ slug, step: "review" }),
  });
}

export function scriptUrgentPm(
  harness: FakeHarness,
  runtime: KernelRuntime,
  {
    text,
    wait = false,
    afterWait,
    done,
  }: {
    text: string;
    wait?: boolean;
    afterWait?: () => Promise<void> | void;
    done: () => void;
  },
): void {
  harness.script(
    async (req, ctx) => {
      expect(req.prompt).toContain("s1");
      await postSteer(runtime.store, "s2", `---\nurgent: true\n---\n${text}`);
      if (wait) {
        await sleep(SETTLE_WAIT_MS);
        await afterWait?.();
      }
      fs.appendFileSync(
        path.join(runtime.store.tasksDir, "alpha.md"),
        "\nPM amended: edge X.\n",
        "utf8",
      );
      ctx.writeOutcome(
        outcome({
          summary: "routed s1",
          steerRoutes: [{ steer: "s1", route: "task", answer: "edge X" }],
        }),
      );
      done();
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }) },
  );
}

export function scriptConsultAnswers(
  harness: FakeHarness,
  runtime: KernelRuntime,
  steerId: string,
  expectedText: string,
  answer: string,
): void {
  harness.script(
    (req, ctx) => {
      expect(req.prompt).toContain(
        `- ${steerId} (mailbox/inbox/${steerId}.md)`,
      );
      expect(req.prompt).toContain(expectedText);
      editPlan(runtime);
      ctx.writeOutcome(
        outcome({
          summary: `answered ${steerId}`,
          decision: "continue",
          steerAnswers: [{ steer: steerId, answer }],
        }),
      );
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "architect" }) },
  );
  harness.script(
    (req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "tasks unchanged" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }) },
  );
}
