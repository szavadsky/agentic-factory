import { describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { noBound } from "../helpers/consult-bound.js";
import { deadOwner } from "./dead-owner.js";
import { recordStart, task } from "./helpers.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

describe("FI-102 replay across dispatch", () => {
  it("dispatch closes a stale dead-owner orphan younger than wall and dispatches the task in the same iteration", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "sim.txt"), "ok\n", "utf8");
        ctx.writeOutcome(
          outcome({
            summary: "done",
            changeSummary: "add sim.txt",
          }),
        );
        return fakeTurnResult(req);
      });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("sim-dummy", { flow: "just-implement" }));

      // Seed a dead-owner orphan younger than wall (without calling recoverLaunch first).
      await runtime.store.startRecord(
        recordStart({
          iteration: 1,
          slug: "sim-dummy",
          step: "implement",
          startedAt: new Date(Date.now() - 2_000).toISOString(),
          owner: deadOwner(),
        }),
      );

      const res = await runDispatch(runtime, { ...noBound, iteration: 1 });
      if (res.reason !== "boundary") {
        throw new Error(`unexpected dispatch result: ${JSON.stringify(res)}`);
      }
      expect(res.reason).toBe("boundary");

      const records = await runtime.store.listRecords();
      const closedOrphan = records.find(
        (r) => r.slug === "sim-dummy" && r.orphan !== undefined,
      );
      expect(closedOrphan?.orphan?.closedBy).toBe("dispatch");
      expect(closedOrphan?.endedAt).toBeDefined();
      expect(
        records.some(
          (r) => r.slug === "sim-dummy" && r.step === "merge" && r.ok === true,
        ),
      ).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("dispatch withholds a task with a live external owner from double-dispatch", async () => {
    const { repo, goal } = setupFlowRepo();
    const sleeper = spawn("sleep", ["120"], { stdio: "ignore" });
    try {
      const harness = new FakeHarness({ id: "fake" });
      let dispatchedSlugs: string[] = [];
      harness.script((req, ctx) => {
        dispatchedSlugs.push(req.cwd ?? "");
        ctx.writeOutcome(
          outcome({
            summary: "done",
            verdict: "approve",
            changeSummary: "done",
          }),
        );
        return fakeTurnResult(req);
      });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("live-other", { flow: "just-implement" }));

      // A genuinely external live owner: a live child pid under a foreign
      // launch id, with this host's boot id and process start time.
      const osDriver = hostOs();
      const childPid = sleeper.pid!;
      const bootId = osDriver.bootId();
      const processStartTime = osDriver.processStartTime(childPid);
      await runtime.store.startRecord(
        recordStart({
          iteration: 1,
          slug: "live-other",
          step: "implement",
          owner: {
            launchId: "external-launch",
            pid: childPid,
            host: os.hostname(),
            ...(bootId !== undefined ? { bootId } : {}),
            ...(processStartTime !== undefined ? { processStartTime } : {}),
          },
        }),
      );

      const res = await runDispatch(runtime, { ...noBound, iteration: 1 });
      expect(res.reason).toBe("boundary");
      expect(dispatchedSlugs).toEqual([]);
      const rec = (await runtime.store.listRecords()).find(
        (r) => r.slug === "live-other",
      )!;
      expect(rec.endedAt).toBeUndefined();
    } finally {
      sleeper.kill();
      cleanupFlowRepo(repo);
    }
  }, 60_000);

  it("dispatch retries a task whose stale record is owned by the current launch", async () => {
    const { repo, goal } = setupFlowRepo();
    try {
      const harness = new FakeHarness({ id: "fake" });
      harness.script((req, ctx) => {
        fs.writeFileSync(path.join(req.cwd!, "sim.txt"), "ok\n", "utf8");
        ctx.writeOutcome(
          outcome({
            summary: "done",
            changeSummary: "add sim.txt",
          }),
        );
        return fakeTurnResult(req);
      });
      const runtime = await makeRuntime(repo, goal, { fake: harness });
      await writeTask(runtime, task("sim-self", { flow: "just-implement" }));

      // Stale self-owned record (a turn that threw before finish), younger
      // than wall: the store stamps this process's owner identity.
      await runtime.store.startRecord(
        recordStart({
          iteration: 1,
          slug: "sim-self",
          step: "implement",
          startedAt: new Date(Date.now() - 2_000).toISOString(),
        }),
      );

      const res = await runDispatch(runtime, { ...noBound, iteration: 1 });
      expect(res.reason).toBe("boundary");
      const records = await runtime.store.listRecords();
      // The stale self-owned record stays open (an own turn, not an orphan)...
      expect(
        records.some(
          (r) =>
            r.slug === "sim-self" &&
            r.step === "implement" &&
            r.endedAt === undefined,
        ),
      ).toBe(true);
      // ...and the task still dispatched to completion in the same iteration.
      expect(
        records.some(
          (r) => r.slug === "sim-self" && r.step === "merge" && r.ok === true,
        ),
      ).toBe(true);
    } finally {
      cleanupFlowRepo(repo);
    }
  }, 60_000);
});
