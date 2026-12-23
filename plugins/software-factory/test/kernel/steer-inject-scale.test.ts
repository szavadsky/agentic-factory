import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import type { LiveAgents, TurnRequest } from "../../src/harness/types.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { noBound } from "../helpers/consult-bound.js";
import { deferred, task, within } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import {
  approver,
  implementer,
  inboxHas,
  outboxOf,
  stateOf,
  writePlan,
} from "./steer-helpers.js";
import { outcome } from "./test-env.js";
import { folderOf, promptWithFolder } from "./launch-folder-helpers.js";

const TICK_MS = 20;
const DEBOUNCE_SECONDS = 0.01;
/** Single-line multibyte payload well over 48 KiB UTF-8. */
const LARGE_STEER = `Keep beta bounded. ${"界🙂é".repeat(6000)}`;

/** Counts PM turns and whether any two overlapped. */
function pmGate() {
  return {
    calls: 0,
    active: 0,
    maxActive: 0,
    enter() {
      this.calls++;
      this.maxActive = Math.max(this.maxActive, ++this.active);
    },
    leave() {
      this.active--;
    },
  };
}

/** Appends the task-file change a task steer's accepted answer needs. */
function appendAlpha(runtime: KernelRuntime, note: string): void {
  const file = path.join(runtime.store.tasksDir, "alpha.md");
  fs.appendFileSync(file, `\nPM amendment: ${note}\n`, "utf8");
}

/** A plan and one task; optional live handles let the watch inject. */
async function liveScope(live?: (req: TurnRequest) => LiveAgents) {
  const { repo, goal } = setupFlowRepo({
    limits: { steerDebounceSeconds: DEBOUNCE_SECONDS },
  });
  const harness = new FakeHarness({
    id: "fake",
    ...(live ? { live } : {}),
  });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  writePlan(runtime);
  await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
  return { repo, runtime, harness };
}

/** Runs one dispatch iteration with the steer watch at the test cadence. */
function dispatchOnce(runtime: KernelRuntime) {
  return runDispatch(runtime, {
    ...noBound,
    iteration: 1,
    steerWatchTickMs: TICK_MS,
  });
}

interface LiveCapture {
  outcomePath: string;
  message: string;
}

/** A live handle that records the message before an optional outcome. */
function captureAgents(capture: LiveCapture, after?: () => void): LiveAgents {
  return {
    list: async () => [],
    steer: async () => {},
    steerSession: async (message) => {
      capture.message = message;
      after?.();
    },
  };
}

/** Asserts the live message carries the steer as a cause message. */
function expectLiveCause(capture: LiveCapture, expected: string): void {
  expect(capture.message).toContain(expected);
}

/** Every context-map artifact under a directory tree. */
function mapFilesUnder(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const found: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...mapFilesUnder(full));
    } else if (entry.name.startsWith("context-map-")) {
      found.push(full);
    }
  }
  return found.sort();
}

function registerLiveLargeSteer(): void {
  it("delivers a large multibyte live steer as a cause message", async () => {
    expect(Buffer.byteLength(LARGE_STEER, "utf8")).toBeGreaterThan(48 * 1024);
    const capture: LiveCapture = {
      outcomePath: "",
      message: "",
    };
    const injectedOnce = deferred<string>();
    const agents = captureAgents(capture, () => injectedOnce.resolve("sent"));
    const { repo, runtime, harness } = await liveScope((req) => {
      capture.outcomePath = req.outcomePath ?? "";
      return agents;
    });
    try {
      const pm = pmGate();
      const pmTurn: FakeTurnHandler = async (req, ctx) => {
        pm.enter();
        try {
          await postSteer(runtime.store, "s2", LARGE_STEER);
          await within(
            injectedOnce.promise,
            10_000,
            "the running PM turn was not steered",
          );
          appendAlpha(runtime, "alpha stays small, beta bounded");
          ctx.writeOutcome(
            outcome({
              summary: "routed s1 and s2",
              steerRoutes: [
                { steer: "s1", route: "task", answer: "alpha kept small" },
                { steer: "s2", route: "task", answer: "beta bounded" },
              ],
            }),
          );
          return fakeTurnResult(req);
        } finally {
          pm.leave();
        }
      };
      harness.script(
        implementer("alpha.txt", async () => {
          await postSteer(runtime.store, "s1", "Keep alpha small.");
        }),
        { when: whenTurn({ slug: "alpha", step: "implement" }) },
      );
      harness.script(pmTurn, { when: whenTurn({ step: "pm" }) });
      harness.script(approver("alpha is correct"), {
        when: whenTurn({ slug: "alpha", step: "review" }),
      });

      const dispatched = await dispatchOnce(runtime);
      expect(dispatched.reason).toBe("boundary");
      expect(pm.calls).toBe(1);
      expect(pm.maxActive).toBe(1);
      expect(inboxHas(runtime, "s1")).toBe(false);
      expect(inboxHas(runtime, "s2")).toBe(false);
      expect(outboxOf(runtime, "s1")).toContain("alpha kept small");
      expect(outboxOf(runtime, "s2")).toContain("beta bounded");
      expect((await stateOf(runtime)).tasks.alpha!.status).toBe("merged");
      expectLiveCause(capture, LARGE_STEER);
      expect(mapFilesUnder(runtime.store.recordsDir)).toEqual([]);
      const routes = (await runtime.store.listRecords()).filter(
        (record) => record.step === "steer-routes",
      );
      expect(routes).toHaveLength(1);
      expect(
        routes[0]!.outcome?.steerRoutes?.map((entry) => [
          entry.steer,
          entry.route,
          entry.answer,
        ]),
      ).toEqual([
        ["s1", "task", "alpha kept small"],
        ["s2", "task", "beta bounded"],
      ]);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

function registerNextRungClaims(): void {
  it("keeps claimed steers bounded on the next actual PM rung", async () => {
    const capture: LiveCapture = {
      outcomePath: "",
      message: "",
    };
    const injectedOnce = deferred<string>();
    const agents = captureAgents(capture, () => injectedOnce.resolve("sent"));
    const { repo, runtime, harness } = await liveScope((req) => {
      if (capture.outcomePath === "") {
        capture.outcomePath = req.outcomePath ?? "";
      }
      return agents;
    });
    try {
      const pm = pmGate();
      let rungs = 0;
      let firstFolder = "";
      let secondFolder = "";
      const prompts: string[] = [];
      const pmTurn: FakeTurnHandler = async (req, ctx) => {
        pm.enter();
        try {
          rungs += 1;
          prompts.push(promptWithFolder(req));
          if (rungs === 1) firstFolder = folderOf(req.prompt);
          else secondFolder = folderOf(req.prompt);
          if (rungs === 1) {
            expect(prompts[0]).not.toContain(LARGE_STEER);
            await postSteer(runtime.store, "s2", LARGE_STEER);
            await within(
              injectedOnce.promise,
              10_000,
              "the running PM turn was not steered",
            );
            ctx.writeOutcome(
              outcome({
                status: "blocked",
                summary: "needs another rung",
                steerRoutes: [
                  { steer: "s1", route: "architect" },
                  { steer: "s2", route: "architect" },
                ],
              }),
            );
          } else {
            expect(prompts[1]).toContain(LARGE_STEER);
            expect(prompts[1]).toContain("Keep alpha small.");
            appendAlpha(runtime, "alpha stays small, beta bounded");
            ctx.writeOutcome(
              outcome({
                summary: "routed s1 and s2",
                steerRoutes: [
                  { steer: "s1", route: "task", answer: "alpha kept small" },
                  { steer: "s2", route: "task", answer: "beta bounded" },
                ],
              }),
            );
          }
          return fakeTurnResult(req);
        } finally {
          pm.leave();
        }
      };
      harness.script(
        implementer("alpha.txt", async () => {
          await postSteer(runtime.store, "s1", "Keep alpha small.");
        }),
        { when: whenTurn({ slug: "alpha", step: "implement" }) },
      );
      harness.script(pmTurn, {
        when: whenTurn({ step: "pm" }),
        fallback: true,
      });
      harness.script(approver("alpha is correct"), {
        when: whenTurn({ slug: "alpha", step: "review" }),
      });

      const dispatched = await dispatchOnce(runtime);
      expect(dispatched.reason).toBe("boundary");
      expect(rungs).toBe(2);
      expect(pm.calls).toBe(2);
      expect(pm.maxActive).toBe(1);
      expect(prompts[0]).not.toContain(LARGE_STEER);
      expect(prompts[1]!.split(LARGE_STEER)).toHaveLength(2);
      expect(secondFolder).toBe(firstFolder);
      expect(fs.existsSync(secondFolder)).toBe(true);
      expect(inboxHas(runtime, "s1")).toBe(false);
      expect(inboxHas(runtime, "s2")).toBe(false);
      expect(outboxOf(runtime, "s1")).toContain("alpha kept small");
      expect(outboxOf(runtime, "s2")).toContain("beta bounded");
      expect((await stateOf(runtime)).tasks.alpha!.status).toBe("merged");
      expectLiveCause(capture, LARGE_STEER);
      expect(mapFilesUnder(runtime.store.recordsDir)).toEqual([]);
      const records = await runtime.store.listRecords();
      expect(records.some((record) => record.step === "pm-validate")).toBe(
        true,
      );
      const routes = records.filter((record) => record.step === "steer-routes");
      expect(routes).toHaveLength(1);
      expect(
        routes[0]!.outcome?.steerRoutes?.map((entry) => entry.steer),
      ).toEqual(["s1", "s2"]);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

function registerRefusedLargeSteer(): void {
  it("leaves a large live steer unclaimed when the send refuses it", async () => {
    const capture: LiveCapture = {
      outcomePath: "",
      message: "",
    };
    const attempted = deferred<void>();
    const refusedWarning = deferred<void>();
    let attempts = 0;
    const agents = captureAgents(capture, () => {
      attempts += 1;
      attempted.resolve();
      throw new Error("harness refused");
    });
    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (msg: string) => {
      warnings.push(msg);
      if (msg.includes('steer "s2" not injected')) refusedWarning.resolve();
    };
    const { repo, runtime, harness } = await liveScope((req) => {
      if (capture.outcomePath === "") {
        capture.outcomePath = req.outcomePath ?? "";
      }
      return agents;
    });
    try {
      await postSteer(runtime.store, "s1", "Keep alpha small.");
      const pm = pmGate();
      const firstPm: FakeTurnHandler = async (req, ctx) => {
        pm.enter();
        try {
          expect(promptWithFolder(req)).toContain("Keep alpha small.");
          await postSteer(runtime.store, "s2", LARGE_STEER);
          await within(
            attempted.promise,
            10_000,
            "the live session was never offered the steer",
          );
          await within(
            refusedWarning.promise,
            10_000,
            "the refused steer warning",
          );
          // Let the refusal's watch wake land before this turn ends.
          await sleep(0);
          appendAlpha(runtime, "alpha amended");
          ctx.writeOutcome(
            outcome({
              summary: "routed s1",
              steerRoutes: [
                { steer: "s1", route: "task", answer: "alpha amended" },
              ],
            }),
          );
          return fakeTurnResult(req);
        } finally {
          pm.leave();
        }
      };
      const secondPm: FakeTurnHandler = async (req, ctx) => {
        pm.enter();
        try {
          const prompt = promptWithFolder(req);
          expect(prompt).toContain(LARGE_STEER);
          expect(prompt).not.toContain("Keep alpha small.");
          appendAlpha(runtime, "beta kept");
          ctx.writeOutcome(
            outcome({
              summary: "routed s2",
              steerRoutes: [
                { steer: "s2", route: "task", answer: "beta kept" },
              ],
            }),
          );
          return fakeTurnResult(req);
        } finally {
          pm.leave();
        }
      };
      harness.script(firstPm, { when: whenTurn({ step: "pm" }) });
      harness.script(secondPm, { when: whenTurn({ step: "pm" }) });
      harness.script(implementer("alpha.txt"), {
        when: whenTurn({ slug: "alpha", step: "implement" }),
      });
      harness.script(approver("alpha is correct"), {
        when: whenTurn({ slug: "alpha", step: "review" }),
      });

      const dispatched = await dispatchOnce(runtime);
      expect(dispatched.reason).toBe("boundary");
      expect(attempts).toBe(1);
      expect(warnings.some((w) => w.includes('steer "s2" not injected'))).toBe(
        true,
      );
      expect(pm.calls).toBe(2);
      expect(pm.maxActive).toBe(1);
      expectLiveCause(capture, LARGE_STEER);
      expect(mapFilesUnder(runtime.store.recordsDir)).toEqual([]);
      expect(inboxHas(runtime, "s1")).toBe(false);
      expect(inboxHas(runtime, "s2")).toBe(false);
      expect(outboxOf(runtime, "s1")).toContain("alpha amended");
      expect(outboxOf(runtime, "s2")).toContain("beta kept");
      expect((await stateOf(runtime)).tasks.alpha!.status).toBe("merged");
      const routes = (await runtime.store.listRecords())
        .filter((record) => record.step === "steer-routes")
        .flatMap((record) => record.outcome?.steerRoutes ?? []);
      expect(routes.map((entry) => entry.steer).sort()).toEqual(["s1", "s2"]);
    } finally {
      console.warn = originalWarn;
      cleanupFlowRepo(repo);
    }
  }, 60_000);
}

describe("live steer cause messages", () => {
  registerLiveLargeSteer();
  registerNextRungClaims();
  registerRefusedLargeSteer();
});
