/**
 * A gate the host failed (wall timeout, cannot start, killed) runs once more
 * holding every slot of its semaphores, and that run alone is judged.
 */
import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import type { CheckResult } from "../../src/core/checks/types.js";
import { acquireLease } from "../../src/core/lease-store.js";
import {
  AcquireAborted,
  AcquireTimeoutError,
  Semaphores,
} from "../../src/core/semaphores.js";
import { isInfraCheck, runDeclaredGate } from "../../src/kernel/gates.js";
import { hostFaultFingerprint } from "../../src/kernel/infra-fingerprint.js";
import { isKilledGate, isTimeoutGate } from "../../src/kernel/infra-gates.js";
import type { GateConfig } from "../../src/kernel/types.js";
import { withLeaseDb } from "../helpers/lease-process.js";
import { makeTmp } from "../helpers/tmp.js";
import { waitUntil } from "./pm-flight-helpers.js";

/** A gate that counts its runs in `runs` and then behaves per run number. */
function countedGate(
  first: string,
  later: string,
  extra: Partial<GateConfig> = {},
): GateConfig {
  return {
    id: "probe",
    command: `echo x >> runs; if [ $(wc -l < runs) -eq 1 ]; then ${first}; else ${later}; fi`,
    ...extra,
  } as GateConfig;
}

function runCount(dir: string): number {
  const file = path.join(dir, "runs");
  return fs.existsSync(file)
    ? fs.readFileSync(file, "utf8").trim().split("\n").length
    : 0;
}

function firstRun(check: CheckResult): { summary: string; output: string } {
  return (check.details as { firstRun: { summary: string; output: string } })
    .firstRun;
}

/**
 * A command that kills itself, logging first.
 * On win32 an MSYS self-kill does not report a killed status, so use
 * `exit 137` (the 128+signal code a SIGKILL death reports) instead;
 * elsewhere keep the real `kill -9 $$`.
 */
function selfKilled(log: string): string {
  return process.platform === "win32"
    ? `echo ${log}; exit 137`
    : `echo ${log}; kill -9 $$`;
}

describe("gate run alone", () => {
  it("clears a gate that timed out once with a host-load note", async () => {
    const dir = makeTmp("gate-alone-");
    // Spawn latency is ~1.3 s idle, ~10 s loaded, so the passing alone
    // run (`true`) finishes well inside the 45s wall; the first run's
    // 60s sleep must outlast that wall so it reliably times out.
    const { check } = await runDeclaredGate(
      dir,
      countedGate("sleep 60", "true", { timeoutSec: 45 }),
    );
    expect(runCount(dir)).toBe(2);
    expect(check.ok).toBe(true);
    expect(check.summary).toStartWith(
      "pass; host-load note: passed alone after timed out after 45s (host load ",
    );
    expect(isInfraCheck(check)).toBe(false);
  });

  it.each([
    ["cannot start", "echo first-log; exit 127", "echo alone-log; exit 127"],
    ["is killed by the host", selfKilled("first-log"), selfKilled("alone-log")],
    [
      "has a child killed by the host",
      "echo first-log; sh -c 'kill -9 $$'; exit $?",
      "echo alone-log; sh -c 'kill -9 $$'; exit $?",
    ],
  ])("keeps both logs of a gate that %s twice", async (_, first, later) => {
    const dir = makeTmp("gate-alone-");
    const { check } = await runDeclaredGate(dir, countedGate(first, later));
    expect(runCount(dir)).toBe(2);
    expect(check.ok).toBe(false);
    expect(isInfraCheck(check)).toBe(true);
    expect(isTimeoutGate(check)).toBe(false);
    expect(firstRun(check).output).toContain("first-log");
    expect(check.output).toContain("alone-log");
    // A kill is per-run evidence, never a shared cannot-start host fault.
    expect(hostFaultFingerprint([check]) === undefined).toBe(
      isKilledGate(check),
    );
  });

  it("judges a different failure alone as the tree's own red", async () => {
    const dir = makeTmp("gate-alone-");
    const { check } = await runDeclaredGate(
      dir,
      countedGate("exit 126", "exit 1"),
    );
    expect(check.summary).toBe("exit 1");
    expect(isInfraCheck(check)).toBe(false);
  });

  it("does not repeat an ordinary red", async () => {
    const dir = makeTmp("gate-alone-");
    await runDeclaredGate(dir, countedGate("exit 1", "true"));
    expect(runCount(dir)).toBe(1);
  });

  it("waits for peers and holds every slot while it runs alone", async () => {
    const dir = makeTmp("gate-alone-");
    const semaphores = new Semaphores([{ name: "tests-gate", max: 2 }]);
    const peer = await semaphores.acquire(["tests-gate"]);
    const run = runDeclaredGate(
      dir,
      countedGate("exit 127", "while [ ! -f go ]; do sleep 0.05; done", {
        semaphores: ["tests-gate"],
      }),
      semaphores,
    );
    // The first run ran beside the peer; the run alone queues behind it.
    await waitUntil(
      () => runCount(dir) === 1 && semaphores.held("tests-gate") === 1,
    );
    expect(semaphores.tryAcquire(["tests-gate"])).toBeUndefined();
    expect(runCount(dir)).toBe(1);
    peer();
    await waitUntil(() => runCount(dir) === 2);
    expect(semaphores.held("tests-gate")).toBe(2);
    fs.writeFileSync(path.join(dir, "go"), "");
    expect((await run).check.ok).toBe(true);
    expect(semaphores.held("tests-gate")).toBe(0);
  });

  it("runs a gate refused its semaphore wait alone once the holder leaves", async () => {
    const dir = makeTmp("gate-alone-");
    const semaphores = new Semaphores([{ name: "tests-gate", max: 1 }]);
    const holder = await semaphores.acquire(["tests-gate"]);
    setTimeout(holder, 1_500);
    const { check } = await runDeclaredGate(
      dir,
      countedGate("true", "false", { semaphores: ["tests-gate"] }),
      semaphores,
      undefined,
      undefined,
      undefined,
      1_000,
    );
    expect(runCount(dir)).toBe(1);
    expect(check.summary).toContain("passed alone after semaphore wait");
  });

  it("keeps the first result when the slots never free up", async () => {
    const dir = makeTmp("gate-alone-");
    const semaphores = new Semaphores([{ name: "tests-gate", max: 2 }]);
    const holder = await semaphores.acquire(["tests-gate"]);
    const { check } = await runDeclaredGate(
      dir,
      countedGate("exit 127", "true", { semaphores: ["tests-gate"] }),
      semaphores,
      undefined,
      undefined,
      undefined,
      100,
    );
    expect(runCount(dir)).toBe(1);
    expect(check.summary).toBe(
      "exit 127; not run alone, its semaphores stayed busy",
    );
    expect(isInfraCheck(check)).toBe(true);
    expect(semaphores.held("tests-gate")).toBe(1);
    holder();
  });

  it("keeps the first result when the alone run cannot get its lease", async () => {
    const dir = makeTmp("gate-alone-refused-");
    const dbPath = path.join(dir, "leases.sqlite");
    const started = path.join(dir, "started");
    const gate = countedGate(
      `echo first-log; touch ${JSON.stringify(started)}; sleep 1; exit 127`,
      "echo alone-log; exit 0",
      { semaphores: ["gate"] },
    );
    const run = withLeaseDb(dbPath, () =>
      runDeclaredGate(
        dir,
        gate,
        undefined,
        undefined,
        undefined,
        undefined,
        1_000,
        {
          semaphores: [{ name: "gate", max: 1, declaredIn: "repo.yaml" }],
        },
      ),
    );
    await waitUntil(() => fs.existsSync(started));
    const competing = acquireLease(
      {
        semaphores: [{ name: "gate", max: 1, declaredIn: "repo.yaml" }],
        priority: 0,
        waitLimitMs: 5_000,
      },
      { dbPath, pollMs: 10 },
    );
    const { check } = await run;
    const lease = await competing;
    await lease.release();
    expect(runCount(dir)).toBe(1);
    expect(check.summary).toBe(
      "exit 127; not run alone, its semaphores stayed busy",
    );
    expect(check.output).toContain("first-log");
    expect(isInfraCheck(check)).toBe(true);
  });
});

describe("whole-semaphore hold", () => {
  it("is not starved by later single holders", async () => {
    const semaphores = new Semaphores([
      { name: "a", max: 2 },
      { name: "b", max: 1 },
    ]);
    const first = await semaphores.acquire(["a"]);
    const order: string[] = [];
    const whole = semaphores.acquireAll(["a"]).then((release) => {
      order.push("whole");
      return release;
    });
    expect(semaphores.tryAcquire(["a"])).toBeUndefined();
    const later = semaphores.acquire(["a"]).then((release) => {
      order.push("later");
      return release;
    });
    // Names it does not drain stay available.
    semaphores.tryAcquire(["b"])!();
    first();
    const releaseWhole = await whole;
    expect(semaphores.held("a")).toBe(2);
    expect(order).toEqual(["whole"]);
    releaseWhole();
    (await later)();
    expect(semaphores.held("a")).toBe(0);
  });

  it("stops draining once its wait is refused or aborted", async () => {
    const semaphores = new Semaphores([{ name: "a", max: 2 }]);
    const holder = await semaphores.acquire(["a"]);
    const refused = semaphores.acquireAll(["a"], undefined, 20);
    const behindRefused = semaphores.acquire(["a"]);
    await expect(refused).rejects.toBeInstanceOf(AcquireTimeoutError);
    (await behindRefused)();

    const controller = new AbortController();
    const aborted = semaphores.acquireAll(["a"], controller.signal);
    const behindAborted = semaphores.acquire(["a"]);
    controller.abort();
    await expect(aborted).rejects.toBeInstanceOf(AcquireAborted);
    (await behindAborted)();
    holder();
    expect(semaphores.held("a")).toBe(0);
  });
});
