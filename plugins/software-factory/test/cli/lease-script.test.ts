import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { renameSyncWithRetry } from "../../src/core/fs-retry.js";
import {
  acquireLease,
  readLeaseStoreStatus,
  repoLeaseScope,
} from "../../src/core/lease-store.js";
import { hostOs } from "../../src/core/os/index.js";
import {
  cleanupLeaseTest,
  collect,
  FACTORY_BIN,
  IS_WIN,
  makeTempDir,
  runFactory,
  writeInput,
} from "../helpers/lease-cli.js";
import { readLine, waitFor } from "../helpers/lease-process.js";
import { killPids } from "../helpers/process.js";

const tempDirs: string[] = [];
const spawned: ReturnType<typeof Bun.spawn>[] = [];
const SCRIPT_IO_TIMEOUT_MS = 30_000;

async function waitForQueued(dbPath: string, label: string): Promise<void> {
  await waitFor(
    () =>
      readLeaseStoreStatus({ dbPath }).waiting.length === 1 ? true : undefined,
    label,
    SCRIPT_IO_TIMEOUT_MS,
  );
}

afterEach(async () => {
  await cleanupLeaseTest(spawned, tempDirs);
});

describe("factory lease script form", () => {
  it.skipIf(IS_WIN)(
    "acquires a script lease owned by the calling script and releases idempotently",
    async () => {
      const dbPath = path.join(makeTempDir(tempDirs), "leases.sqlite");
      const script = [
        "set -eu",
        `LEASE_ID="$(${JSON.stringify(process.execPath)} ${JSON.stringify(FACTORY_BIN)} lease acquire --semaphore script=1 --min-memory-mb 1)"`,
        'echo "HELD:$$:$LEASE_ID"',
        "read _",
        `${JSON.stringify(process.execPath)} ${JSON.stringify(FACTORY_BIN)} lease release "$LEASE_ID"`,
        `${JSON.stringify(process.execPath)} ${JSON.stringify(FACTORY_BIN)} lease release "$LEASE_ID"`,
        'echo "RELEASED"',
      ].join("\n");
      const proc = Bun.spawn(["sh", "-c", script], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, FACTORY_LEASE_DB: dbPath },
      });
      spawned.push(proc);

      const line = await readLine(
        proc.stdout as ReadableStream<Uint8Array>,
        "HELD:",
        SCRIPT_IO_TIMEOUT_MS,
      );
      const [, pidStr, idStr] = line.split(":");
      const hold = readLeaseStoreStatus({ dbPath }).holds[0];
      expect(hold?.id).toBe(Number(idStr));
      expect(hold?.ownerPid).toBe(Number(pidStr));
      expect(hold?.minimum?.memoryMb).toBe(1);

      const blockedRes = await collect(
        runFactory(
          ["lease", "acquire", "--semaphore", "script=1", "--wait-ms", "120"],
          dbPath,
          spawned,
        ),
      );
      expect(blockedRes.code).toBe(75);
      expect(blockedRes.stdout.trim()).toBe("");

      writeInput(proc, "go\n");
      expect(
        await readLine(
          proc.stdout as ReadableStream<Uint8Array>,
          "RELEASED",
          SCRIPT_IO_TIMEOUT_MS,
        ),
      ).toBe("RELEASED");
      expect(await proc.exited).toBe(0);
      expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
    },
  );

  it("prints structured metadata from lease acquire --json and rejects invalid release ids", async () => {
    const dbPath = path.join(makeTempDir(tempDirs), "leases.sqlite");
    const res = await collect(
      runFactory(
        [
          "lease",
          "acquire",
          "--semaphore",
          "a=2",
          "--semaphore",
          "b=1",
          "--json",
        ],
        dbPath,
        spawned,
      ),
    );
    expect(res.code).toBe(0);
    const parsed = JSON.parse(res.stdout) as {
      id: number;
      ownerPid: number;
      semaphores: { name: string; max: number; tier: number }[];
    };
    expect(parsed.ownerPid).toBe(process.pid);
    expect(parsed.semaphores.map((s) => `${s.name}=${s.max}`)).toEqual([
      "a=2",
      "b=1",
    ]);
    expect(parsed.semaphores.every((s) => s.tier === 5)).toBe(true);
    expect(
      (
        await collect(
          runFactory(["lease", "release", String(parsed.id)], dbPath, spawned),
        )
      ).code,
    ).toBe(0);
    expect(
      (
        await collect(
          runFactory(["lease", "release", String(parsed.id)], dbPath, spawned),
        )
      ).code,
    ).toBe(0);
    expect(
      (await collect(runFactory(["lease", "release", "0"], dbPath, spawned)))
        .code,
    ).toBe(1);
    expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
  });

  it.skipIf(IS_WIN)(
    "frees a script lease automatically when the calling script dies with SIGKILL",
    async () => {
      const dbPath = path.join(makeTempDir(tempDirs), "leases.sqlite");
      const script = [
        "set -eu",
        `LEASE_ID="$(${JSON.stringify(process.execPath)} ${JSON.stringify(FACTORY_BIN)} lease acquire --semaphore die=1)"`,
        'echo "HELD:$$:$LEASE_ID"',
        "sleep 60",
      ].join("\n");
      const proc = Bun.spawn(["sh", "-c", script], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, FACTORY_LEASE_DB: dbPath },
      });
      spawned.push(proc);

      const line = await readLine(
        proc.stdout as ReadableStream<Uint8Array>,
        "HELD:",
        SCRIPT_IO_TIMEOUT_MS,
      );
      expect(readLeaseStoreStatus({ dbPath }).holds[0]?.ownerPid).toBe(
        Number(line.split(":")[1]),
      );
      const waiter = runFactory(
        [
          "lease",
          "run",
          "--semaphore",
          "die=1",
          "--wait-ms",
          "10000",
          "--",
          process.execPath,
          "-e",
          "console.log('GRANTED')",
        ],
        dbPath,
        spawned,
      );
      await waitForQueued(dbPath, "waiter queued behind script lease");
      proc.kill("SIGKILL");
      await proc.exited;
      const waiterRes = await collect(waiter);
      expect(waiterRes.code).toBe(0);
      expect(waiterRes.stdout).toContain("GRANTED");
      expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
    },
  );
});

describe("factory lease nested script form", () => {
  it.skipIf(IS_WIN)(
    "reuses an ancestor script lease for a nested lease acquire and releases it once",
    async () => {
      const dbPath = path.join(makeTempDir(tempDirs), "leases.sqlite");
      const bin = `${JSON.stringify(process.execPath)} ${JSON.stringify(FACTORY_BIN)}`;
      const script = [
        "set -eu",
        "OUTER_CODE=0",
        `OUTER_ID="$(${bin} lease acquire --semaphore gate=1 --scope machine --wait-ms 1000)" || OUTER_CODE=$?`,
        "NESTED_CODE=0",
        `NESTED_ID="$(${bin} lease acquire --semaphore gate=1 --scope machine --wait-ms 600)" || NESTED_CODE=$?`,
        'echo "HELD:$OUTER_CODE:$OUTER_ID:$NESTED_CODE:$NESTED_ID"',
        "read _",
        `${bin} lease release "$OUTER_ID"`,
        'echo "RELEASED"',
      ].join("\n");
      const proc = Bun.spawn(["sh", "-c", script], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, FACTORY_LEASE_DB: dbPath },
      });
      spawned.push(proc);

      const line = await readLine(
        proc.stdout as ReadableStream<Uint8Array>,
        "HELD:",
        SCRIPT_IO_TIMEOUT_MS,
      );
      const [, outerCodeStr, outerIdStr, nestedCodeStr, nestedIdStr] =
        line.split(":");
      expect(outerCodeStr).toBe("0");
      expect(nestedCodeStr).toBe("0");
      expect(nestedIdStr).toBe(outerIdStr);
      const holds = readLeaseStoreStatus({ dbPath }).holds;
      expect(holds).toHaveLength(1);
      expect(holds[0]?.id).toBe(Number(outerIdStr));

      writeInput(proc, "go\n");
      expect(
        await readLine(
          proc.stdout as ReadableStream<Uint8Array>,
          "RELEASED",
          SCRIPT_IO_TIMEOUT_MS,
        ),
      ).toBe("RELEASED");
      expect(await proc.exited).toBe(0);
      expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
    },
  );
});

describe("factory lease script form startup ownership", () => {
  it.skipIf(IS_WIN)(
    "frees a script lease when the calling script dies while lease acquire is starting",
    async () => {
      const dir = makeTempDir(tempDirs);
      const repoDir = path.join(dir, "repo");
      fs.mkdirSync(path.join(repoDir, ".factory"), { recursive: true });
      const configFifo = path.join(repoDir, ".factory", "repo.yaml");
      expect(Bun.spawnSync(["mkfifo", configFifo]).exitCode).toBe(0);

      const dbPath = path.join(dir, "leases.sqlite");
      const pidFile = path.join(dir, "acquire.pid");
      const outFile = path.join(dir, "acquire.out");
      const errFile = path.join(dir, "acquire.err");
      const initiator = Bun.spawn(
        [
          "sh",
          "-c",
          [
            "set -eu",
            `${JSON.stringify(process.execPath)} ${JSON.stringify(FACTORY_BIN)} lease acquire --repo ${JSON.stringify(repoDir)} --semaphore gate > ${JSON.stringify(outFile)} 2> ${JSON.stringify(errFile)} &`,
            `echo $! > ${JSON.stringify(pidFile)}`,
            "sleep 60",
          ].join("\n"),
        ],
        {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
          env: { ...process.env, FACTORY_LEASE_DB: dbPath },
        },
      );
      spawned.push(initiator);

      const config =
        "baseBranch: main\nsemaphores:\n  - name: gate\n    max: 1\n";
      const pids: number[] = [];
      let stopServing = false;
      // Gate only the first config read: the initiator dies while acquire is
      // blocked on the FIFO, and the path becomes a regular file before that
      // read is fed, so no later read can race the writer.
      const serveConfig = async (): Promise<void> => {
        while (!stopServing) {
          let fd: number;
          try {
            fd = fs.openSync(
              configFifo,
              fs.constants.O_WRONLY | fs.constants.O_NONBLOCK,
            );
          } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== "ENXIO" && code !== "EAGAIN") throw error;
            await new Promise((resolve) => setTimeout(resolve, 10));
            continue;
          }
          try {
            initiator.kill("SIGKILL");
            await initiator.exited;
            const regularConfig = `${configFifo}.regular`;
            fs.writeFileSync(regularConfig, config);
            renameSyncWithRetry(regularConfig, configFifo);
            fs.writeFileSync(fd, config);
          } finally {
            fs.closeSync(fd);
          }
          return;
        }
      };
      let serving: Promise<void> | undefined;
      try {
        const acquirePid = await waitFor(
          () => {
            if (!fs.existsSync(pidFile)) return undefined;
            const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
            return Number.isInteger(pid) && pid > 0 ? pid : undefined;
          },
          "lease acquire pid",
          SCRIPT_IO_TIMEOUT_MS,
        );
        pids.push(acquirePid);
        serving = serveConfig();
        await waitFor(
          () => (hostOs().isProcessAlive(acquirePid) ? undefined : true),
          "lease acquire to exit",
          SCRIPT_IO_TIMEOUT_MS,
        );
        const stderr = fs.existsSync(errFile)
          ? fs.readFileSync(errFile, "utf8").trim()
          : "";
        await waitFor(
          () => {
            if (!fs.existsSync(outFile)) return undefined;
            const id = Number(fs.readFileSync(outFile, "utf8").trim());
            return Number.isSafeInteger(id) && id > 0 ? true : undefined;
          },
          `lease acquire to exit with a valid lease id${stderr ? `: ${stderr}` : ""}`,
        );
        expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);

        const competitor = await collect(
          runFactory(
            [
              "lease",
              "run",
              "--semaphore",
              "gate=1",
              "--scope",
              repoLeaseScope(repoDir),
              "--wait-ms",
              "1000",
              "--",
              process.execPath,
              "-e",
              "console.log('GRANTED')",
            ],
            dbPath,
            spawned,
          ),
        );
        expect(competitor.code).toBe(0);
        expect(competitor.stdout.trim()).toBe("GRANTED");
        expect(readLeaseStoreStatus({ dbPath }).holds).toHaveLength(0);
      } finally {
        stopServing = true;
        if (serving !== undefined) await serving;
        if (initiator.exitCode === null) {
          initiator.kill("SIGKILL");
          await initiator.exited;
        }
        killPids(pids);
      }
    },
  );
});

describe("factory lease script form abort and wrappers", () => {
  it.skipIf(IS_WIN)(
    "aborts a queued lease acquire cleanly on SIGTERM",
    async () => {
      const dbPath = path.join(makeTempDir(tempDirs), "leases.sqlite");
      await using _hold = await acquireLease(
        {
          semaphores: [{ name: "q", max: 1, declaredIn: "test.yaml" }],
          priority: 0,
          waitLimitMs: 1_000,
        },
        { dbPath },
      );
      const waiter = runFactory(
        ["lease", "acquire", "--semaphore", "q=1", "--wait-ms", "10000"],
        dbPath,
        spawned,
      );
      await waitForQueued(dbPath, "acquire waiter queued");
      waiter.kill("SIGTERM");
      expect(await waiter.exited).toBe(143);
      expect(readLeaseStoreStatus({ dbPath }).waiting).toHaveLength(0);
    },
  );

  it.skipIf(IS_WIN)(
    "runs the documented shell wrapper with repo-scope contention and without factory on PATH",
    async () => {
      const dir = makeTempDir(tempDirs);
      const dbPath = path.join(dir, "leases.sqlite");
      const repoDir = path.join(dir, "repo");
      fs.mkdirSync(path.join(repoDir, ".factory"), { recursive: true });
      fs.writeFileSync(
        path.join(repoDir, ".factory", "repo.yaml"),
        "baseBranch: main\nsemaphores:\n  - name: gate\n    max: 1\n",
        "utf8",
      );
      const binDir = path.join(dir, "bin");
      fs.mkdirSync(binDir, { recursive: true });
      fs.writeFileSync(
        path.join(binDir, "factory"),
        `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FACTORY_BIN)} "$@"\n`,
        { mode: 0o755 },
      );
      const wrapper = [
        "set -eu",
        "if command -v factory >/dev/null 2>&1; then",
        '  exec factory lease run --repo . --semaphore gate -- "$@"',
        "fi",
        'exec "$@"',
      ].join("\n");

      const hold = await acquireLease(
        {
          semaphores: [
            {
              name: "gate",
              max: 1,
              declaredIn: path.join(repoDir, ".factory", "repo.yaml"),
              scope: repoLeaseScope(repoDir),
            },
          ],
          priority: 0,
          waitLimitMs: 1_000,
        },
        { dbPath },
      );
      const withFactory = Bun.spawn(
        ["/bin/sh", "-c", wrapper, "--", "/bin/sh", "-c", "echo RAN_WITH"],
        {
          cwd: repoDir,
          stdout: "pipe",
          stderr: "pipe",
          env: {
            ...process.env,
            FACTORY_LEASE_DB: dbPath,
            PATH: `${binDir}:${process.env.PATH ?? ""}`,
          },
        },
      );
      spawned.push(withFactory);
      await waitForQueued(
        dbPath,
        "documented wrapper queued behind repo-scoped gate lease",
      );
      expect(
        readLeaseStoreStatus({ dbPath }).waiting[0]?.semaphores[0]?.scope,
      ).toBe(repoLeaseScope(repoDir));
      await hold.release();

      const resWith = await collect(withFactory);
      expect(resWith.code).toBe(0);
      expect(resWith.stdout.trim()).toBe("RAN_WITH");

      const emptyBin = path.join(dir, "empty-bin");
      fs.mkdirSync(emptyBin, { recursive: true });
      const noDbPath = path.join(dir, "unused.sqlite");
      const withoutFactory = Bun.spawn(
        ["/bin/sh", "-c", wrapper, "--", "/bin/sh", "-c", "echo RAN_WITHOUT"],
        {
          cwd: repoDir,
          stdout: "pipe",
          stderr: "pipe",
          env: { ...process.env, FACTORY_LEASE_DB: noDbPath, PATH: emptyBin },
        },
      );
      spawned.push(withoutFactory);
      const resWithout = await collect(withoutFactory);
      expect(resWithout.code).toBe(0);
      expect(resWithout.stdout.trim()).toBe("RAN_WITHOUT");
      expect(fs.existsSync(noDbPath)).toBe(false);
    },
  );
});
