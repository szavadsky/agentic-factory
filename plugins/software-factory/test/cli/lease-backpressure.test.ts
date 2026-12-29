import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { readLeaseStoreStatus } from "../../src/core/lease-store.js";
import {
  cleanupLeaseTest,
  makeTempDir,
  runFactory,
  writeInput,
} from "../helpers/lease-cli.js";
import { readLine, waitFor } from "../helpers/lease-process.js";

const tempDirs: string[] = [];
const spawned: ReturnType<typeof Bun.spawn>[] = [];

const HOLD_SCRIPT =
  "console.log('HELD');process.stdin.once('data',()=>process.exit(0));process.stdin.resume();";

afterEach(async () => {
  await cleanupLeaseTest(spawned, tempDirs);
});

function writeRepoConfig(repoDir: string): void {
  fs.mkdirSync(path.join(repoDir, ".factory"), { recursive: true });
  fs.writeFileSync(
    path.join(repoDir, ".factory", "repo.yaml"),
    [
      "baseBranch: main",
      "semaphores:",
      "  - name: gates",
      "    max: 1",
      "    backpressure:",
      "      - target: tasks",
      "        triggerAt: 2",
      "        releaseAt: 0",
      "        limit: 1",
      "  - name: tasks",
      "    max: 4",
      "",
    ].join("\n"),
    "utf8",
  );
}

function runHold(
  dbPath: string,
  repoDir: string,
  semaphore: string,
): ReturnType<typeof Bun.spawn> {
  return runFactory(
    [
      "lease",
      "run",
      "--repo",
      repoDir,
      "--semaphore",
      semaphore,
      "--",
      process.execPath,
      "-e",
      HOLD_SCRIPT,
    ],
    dbPath,
    spawned,
  );
}

function leasesNamed(dbPath: string, name: string) {
  const status = readLeaseStoreStatus({ dbPath });
  const hasName = (entry: (typeof status.holds)[number]) =>
    entry.semaphores.some((semaphore) => semaphore.name === name);
  return {
    holds: status.holds.filter(hasName),
    waiting: status.waiting.filter(hasName),
  };
}

async function stopHold(child: ReturnType<typeof Bun.spawn>): Promise<void> {
  writeInput(child, "go\n");
  expect(await child.exited).toBe(0);
}

describe("factory lease run configured backpressure", () => {
  it("slows new starts at the queue trigger, keeps running work, and releases at the lower level", async () => {
    const dir = makeTempDir(tempDirs, "lease-cli-bp-");
    const dbPath = path.join(dir, "leases.sqlite");
    const repoDir = path.join(dir, "repo");
    writeRepoConfig(repoDir);

    const taskA = runHold(dbPath, repoDir, "tasks");
    const taskB = runHold(dbPath, repoDir, "tasks");
    await readLine(taskA.stdout as ReadableStream<Uint8Array>, "HELD");
    await readLine(taskB.stdout as ReadableStream<Uint8Array>, "HELD");

    const gateHolder = runHold(dbPath, repoDir, "gates");
    await readLine(gateHolder.stdout as ReadableStream<Uint8Array>, "HELD");

    const gateWaiter1 = runHold(dbPath, repoDir, "gates");
    await waitFor(
      () =>
        leasesNamed(dbPath, "gates").waiting.length === 1 ? true : undefined,
      "first queued gate",
    );

    const taskC = runHold(dbPath, repoDir, "tasks");
    await readLine(taskC.stdout as ReadableStream<Uint8Array>, "HELD");

    const gateWaiter2 = runHold(dbPath, repoDir, "gates");
    await waitFor(
      () =>
        leasesNamed(dbPath, "gates").waiting.length === 2 ? true : undefined,
      "second queued gate reaches triggerAt",
    );

    const taskD = runHold(dbPath, repoDir, "tasks");
    await waitFor(
      () =>
        leasesNamed(dbPath, "tasks").waiting.length === 1 ? true : undefined,
      "new task slowed by queued gates",
    );
    expect(leasesNamed(dbPath, "tasks").holds).toHaveLength(3);
    expect(taskA.exitCode).toBeNull();
    expect(taskB.exitCode).toBeNull();
    expect(taskC.exitCode).toBeNull();

    await stopHold(taskA);
    expect(leasesNamed(dbPath, "tasks").waiting).toHaveLength(1);
    await stopHold(taskB);
    expect(leasesNamed(dbPath, "tasks").waiting).toHaveLength(1);
    await stopHold(taskC);
    await readLine(taskD.stdout as ReadableStream<Uint8Array>, "HELD");

    const taskE = runHold(dbPath, repoDir, "tasks");
    await waitFor(
      () =>
        leasesNamed(dbPath, "tasks").waiting.length === 1 ? true : undefined,
      "second task slowed by the one-start cap",
    );

    await stopHold(gateHolder);
    await readLine(gateWaiter1.stdout as ReadableStream<Uint8Array>, "HELD");
    await waitFor(
      () =>
        leasesNamed(dbPath, "gates").waiting.length === 1 ? true : undefined,
      "one gate still queued after the holder releases",
    );
    // gateHolder's release transaction already ran tryGrantQueue synchronously
    // before gateWaiter1 printed HELD; taskE stays queued while 1 gate waits (> releaseAt: 0).
    expect(leasesNamed(dbPath, "tasks").waiting).toHaveLength(1);
    expect(leasesNamed(dbPath, "tasks").holds).toHaveLength(1);
    expect(taskE.exitCode).toBeNull();

    await stopHold(gateWaiter1);
    await readLine(gateWaiter2.stdout as ReadableStream<Uint8Array>, "HELD");
    await readLine(taskE.stdout as ReadableStream<Uint8Array>, "HELD");

    await stopHold(gateWaiter2);
    await stopHold(taskD);
    await stopHold(taskE);
    expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
    expect(readLeaseStoreStatus({ dbPath }).waiting).toHaveLength(0);
  });
});
