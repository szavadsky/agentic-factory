import { describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { acquireLease } from "../../src/core/lease-store.js";
import { hostOs } from "../../src/core/os/index.js";
import { runProcess } from "../../src/core/proc.js";
import { acquireTestSlot } from "../../src/core/test-slots.js";
import { makeTmp } from "../helpers/tmp.js";

const PACKAGE_ROOT = path.resolve(import.meta.dir, "../..");
const RUNNER = path.resolve(PACKAGE_ROOT, "scripts/run-tests.ts");

function unslottedEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const name of [
    "FACTORY_TEST_SLOT_HELD",
    "FACTORY_TEST_SLOT_RUNNER",
    "BUN_TEST_WORKER_ID",
    "FACTORY_RUN_WAITS_PATH",
    "FACTORY_RUN_BUDGET",
  ]) {
    delete env[name];
  }
  return { ...env, ...extra };
}

function writeTestFile(dir: string, name: string, body: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, body);
  return file;
}

describe("clean-env preload", () => {
  it("test runs do not inherit the operator's FACTORY_RUN_CONFIG", () => {
    expect(process.env.FACTORY_RUN_CONFIG).toBeUndefined();
  });

  it("isolates default lease store reads and writes from host-wide stores", async () => {
    const dir = makeTmp("clean-env-lease-");
    const hostHome = path.join(dir, "host-home");
    const hostXdgState = path.join(dir, "host-xdg-state");
    const hostHomeDb = path.join(
      hostHome,
      ".local",
      "state",
      "factory",
      "leases.sqlite",
    );
    const hostXdgDb = path.join(hostXdgState, "factory", "leases.sqlite");
    const hostEnvDb = path.join(dir, "host-env", "leases.sqlite");
    const hold = (dbPath: string, name: string) =>
      acquireLease(
        {
          semaphores: [{ name, max: 1, declaredIn: `${name}.yaml` }],
          priority: 1,
          waitLimitMs: 1_000,
        },
        { dbPath },
      );
    const hostLeases = await Promise.all([
      hold(hostHomeDb, "host-home-lease"),
      hold(hostXdgDb, "host-xdg-lease"),
      hold(hostEnvDb, "host-env-lease"),
    ]);

    const statusMod = path.resolve(PACKAGE_ROOT, "src/kernel/status.ts");
    const folderMod = path.resolve(PACKAGE_ROOT, "src/kernel/store/folder.ts");
    const leaseMod = path.resolve(PACKAGE_ROOT, "src/core/lease-store.ts");
    const testFile = writeTestFile(
      dir,
      "lease-isolation.test.ts",
      [
        'import { expect, it } from "bun:test";',
        `import { acquireLease, defaultLeaseStorePath } from ${JSON.stringify(leaseMod)};`,
        `import { collectStatus } from ${JSON.stringify(statusMod)};`,
        `import { createFolderStore } from ${JSON.stringify(folderMod)};`,
        'it("sees only its own default-store lease", async () => {',
        `  for (const db of ${JSON.stringify([hostHomeDb, hostXdgDb, hostEnvDb])}) {`,
        "    expect(defaultLeaseStorePath()).not.toBe(db);",
        "  }",
        `  const store = createFolderStore(${JSON.stringify(path.join(dir, "goal"))}, undefined, {}, undefined, ${JSON.stringify(path.join(dir, "records"))});`,
        "  await store.ensureLayout();",
        "  expect((await collectStatus({ store, flows: {} })).leases).toBeUndefined();",
        '  await using _own = await acquireLease({ semaphores: [{ name: "own-lease", max: 1, declaredIn: "suite.yaml" }], priority: 1, waitLimitMs: 1_000 });',
        "  const after = await collectStatus({ store, flows: {} });",
        "  const names = (after.leases?.holds ?? []).flatMap((h) => h.semaphores.map((s) => s.name));",
        '  expect(names).toEqual(["own-lease"]);',
        "}, 60_000);",
      ].join("\n"),
    );

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      HOME: hostHome,
      USERPROFILE: hostHome,
      XDG_STATE_HOME: hostXdgState,
      FACTORY_LEASE_DB: hostEnvDb,
    };
    delete env.FACTORY_JUNIT_PATH;
    delete env.FACTORY_FLAKE_PATH;

    try {
      const result = spawnSync(process.execPath, ["test", testFile], {
        cwd: PACKAGE_ROOT,
        encoding: "utf8",
        env,
        timeout: 60_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(0);
    } finally {
      await Promise.all(hostLeases.map((lease) => lease.release()));
    }
  });

  it("exposes FACTORY_TEST_SLOT_HELD and clears runner and worker markers", () => {
    expect(process.env.FACTORY_TEST_SLOT_HELD).toBe("1");
    expect(process.env.FACTORY_TEST_SLOT_RUNNER).toBeUndefined();
    expect(process.env.BUN_TEST_WORKER_ID).toBeUndefined();
  });

  it("queues a raw bun test until a held slot frees", async () => {
    const dir = makeTmp("clean-env-queue-");
    const slotDir = path.join(dir, "slots");
    const marker = path.join(dir, "ran.txt");
    const testFile = writeTestFile(
      dir,
      "queued.test.ts",
      [
        'import { expect, it } from "bun:test";',
        'import fs from "node:fs";',
        'it("marks run", () => {',
        `  fs.writeFileSync(${JSON.stringify(marker)}, process.env.FACTORY_TEST_SLOT_HELD ?? "");`,
        '  expect(process.env.FACTORY_TEST_SLOT_HELD).toBe("1");',
        "});",
      ].join("\n"),
    );

    const release = await acquireTestSlot({
      dir: slotDir,
      slots: 1,
      hostOs: hostOs(),
    });
    expect(release).toBeDefined();

    const child = spawn(process.execPath, ["test", testFile], {
      cwd: PACKAGE_ROOT,
      env: unslottedEnv({
        FACTORY_TEST_SLOTS: "1",
        FACTORY_TEST_SLOT_DIR: slotDir,
      }),
      stdio: ["ignore", "pipe", "pipe"],
    });

    try {
      await new Promise<void>((resolve, reject) => {
        let stderr = "";
        const onData = (chunk: Buffer) => {
          stderr += chunk.toString();
          if (
            stderr.includes("bun test: waiting for one of 1 host test slots")
          ) {
            child.stderr.off("data", onData);
            child.off("close", onClose);
            resolve();
          }
        };
        const onClose = (code: number | null) => {
          child.stderr.off("data", onData);
          reject(new Error(`raw bun test exited early (${code}): ${stderr}`));
        };
        child.stderr.on("data", onData);
        child.on("close", onClose);
      });
      expect(fs.existsSync(marker)).toBe(false);
      release?.();
      const code = await new Promise<number>((resolve) => {
        child.on("close", (status) => resolve(status ?? -1));
      });
      expect(code).toBe(0);
      expect(fs.readFileSync(marker, "utf8")).toBe("1");
    } catch (error) {
      child.kill("SIGKILL");
      throw error;
    } finally {
      release?.();
    }
  });

  it("times out waiting for an aged tokenless slot claim", () => {
    const dir = makeTmp("clean-env-aged-claim-");
    const slotDir = path.join(dir, "slots");
    const claimPath = path.join(slotDir, "slot-0");
    const claimContent = `${process.pid} -`;
    try {
      fs.mkdirSync(slotDir, { recursive: true });
      fs.writeFileSync(claimPath, claimContent);
      const aged = new Date(Date.now() - 3 * 60 * 60 * 1000);
      fs.utimesSync(claimPath, aged, aged);

      const testFile = writeTestFile(
        dir,
        "aged-claim.test.ts",
        [
          'import { expect, it } from "bun:test";',
          'it("passes", () => {',
          '  expect(process.env.FACTORY_TEST_SLOT_HELD).toBe("1");',
          "});",
        ].join("\n"),
      );

      const result = spawnSync(process.execPath, ["test", testFile], {
        cwd: PACKAGE_ROOT,
        encoding: "utf8",
        env: unslottedEnv({
          FACTORY_TEST_SLOTS: "1",
          FACTORY_SLOT_WAIT_SEC: "1",
          FACTORY_TEST_SLOT_DIR: slotDir,
        }),
      });

      expect(result.status).not.toBe(0);
      const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
      expect(output).toContain("bun test: test slot wait exceeded");
      expect(output).toContain(claimPath);
      expect(output).toContain(`held by pid ${process.pid}`);
      expect(fs.readFileSync(claimPath, "utf8")).toBe(claimContent);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a raw bun test when the bounded slot wait expires", async () => {
    const dir = makeTmp("clean-env-slot-wait-");
    const slotDir = path.join(dir, "slots");
    const marker = path.join(dir, "ran.txt");
    const testFile = writeTestFile(
      dir,
      "refused.test.ts",
      [
        'import { expect, it } from "bun:test";',
        'import fs from "node:fs";',
        'it("marks run", () => {',
        `  fs.writeFileSync(${JSON.stringify(marker)}, "ran");`,
        "  expect(true).toBe(true);",
        "});",
      ].join("\n"),
    );

    const release = await acquireTestSlot({
      dir: slotDir,
      slots: 1,
      hostOs: hostOs(),
    });
    expect(release).toBeDefined();
    try {
      const result = spawnSync(process.execPath, ["test", testFile], {
        cwd: PACKAGE_ROOT,
        encoding: "utf8",
        env: unslottedEnv({
          FACTORY_TEST_SLOTS: "1",
          FACTORY_TEST_SLOT_DIR: slotDir,
          FACTORY_SLOT_WAIT_SEC: "1",
        }),
        timeout: 60_000,
      });
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(126);
      expect(result.stderr).toContain("bun test: test slot wait exceeded");
      expect(result.stderr).toContain(`held by pid ${process.pid}`);
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      release?.();
    }
  });
});

describe("clean-env preload slot admission", () => {
  it("refuses a parallel raw bun test before any test runs when the bounded slot wait expires", async () => {
    const dir = makeTmp("clean-env-parallel-slot-wait-");
    const slotDir = path.join(dir, "slots");
    const marker = path.join(dir, "ran.txt");
    const files = ["a.test.ts", "b.test.ts"].map((name) =>
      writeTestFile(
        dir,
        name,
        [
          'import { expect, it } from "bun:test";',
          'import fs from "node:fs";',
          `it(${JSON.stringify(name)}, () => {`,
          `  fs.appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(name)} + "\\n");`,
          "  expect(true).toBe(true);",
          "});",
        ].join("\n"),
      ),
    );

    const release = await acquireTestSlot({
      dir: slotDir,
      slots: 1,
      hostOs: hostOs(),
    });
    expect(release).toBeDefined();
    try {
      const result = spawnSync(
        process.execPath,
        ["test", "--parallel=2", ...files],
        {
          cwd: PACKAGE_ROOT,
          encoding: "utf8",
          env: unslottedEnv({
            FACTORY_TEST_SLOTS: "1",
            FACTORY_TEST_SLOT_DIR: slotDir,
            FACTORY_SLOT_WAIT_SEC: "1",
          }),
          timeout: 60_000,
        },
      );
      expect(result.error).toBeUndefined();
      expect(result.status).not.toBe(0);
      const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
      expect(output).toContain("bun test: test slot wait exceeded");
      expect(output).toContain(`held by pid ${process.pid}`);
      expect(output).toContain("worker crashed: exit code 126");
      expect(fs.existsSync(marker)).toBe(false);
    } finally {
      release?.();
    }
  });

  it("takes one slot per raw invocation across parallel workers and isolate files", async () => {
    const dir = makeTmp("clean-env-parallel-");
    const slotDir = path.join(dir, "slots");
    const observed = path.join(dir, "observed.log");
    const files = ["a.test.ts", "b.test.ts", "c.test.ts"].map((name) =>
      writeTestFile(
        dir,
        name,
        [
          'import { expect, it } from "bun:test";',
          'import fs from "node:fs";',
          `it(${JSON.stringify(name)}, () => {`,
          `  const slots = fs.readdirSync(${JSON.stringify(slotDir)}).filter((n) => n.startsWith("slot-")).sort();`,
          `  fs.appendFileSync(${JSON.stringify(observed)}, JSON.stringify(slots) + "\\n");`,
          '  expect(process.env.FACTORY_TEST_SLOT_HELD).toBe("1");',
          "});",
        ].join("\n"),
      ),
    );

    const release = await acquireTestSlot({
      dir: slotDir,
      slots: 2,
      hostOs: hostOs(),
    });
    expect(release).toBeDefined();
    try {
      const child = spawn(
        process.execPath,
        ["test", "--parallel=3", ...files],
        {
          cwd: PACKAGE_ROOT,
          env: unslottedEnv({
            FACTORY_TEST_SLOTS: "2",
            FACTORY_TEST_SLOT_DIR: slotDir,
          }),
          stdio: "pipe",
        },
      );
      const code = await new Promise<number>((resolve, reject) => {
        child.on("error", reject);
        child.on("close", (status) => resolve(status ?? -1));
      });
      expect(code).toBe(0);
      const lines = fs.readFileSync(observed, "utf8").trim().split("\n");
      expect(lines).toHaveLength(3);
      for (const line of lines) {
        expect(JSON.parse(line)).toEqual(["slot-0", "slot-1"]);
      }
      expect(
        fs
          .readFileSync(path.join(slotDir, "slot-1"), "utf8")
          .startsWith(`${child.pid} `),
      ).toBe(true);
    } finally {
      release?.();
    }

    // Also verify sequential --isolate files in one invocation share one slot.
    const isoResult = spawnSync(
      process.execPath,
      ["test", "--isolate", ...files.slice(0, 2)],
      {
        cwd: PACKAGE_ROOT,
        encoding: "utf8",
        env: unslottedEnv({
          FACTORY_TEST_SLOTS: "1",
          FACTORY_TEST_SLOT_DIR: slotDir,
        }),
      },
    );
    expect(isoResult.status).toBe(0);
  });

  it("lets a runner and a raw run spawned inside a raw test skip admission", () => {
    const dir = makeTmp("clean-env-nested-");
    const outerPool = path.join(dir, "outer-slots");
    const innerPool = path.join(dir, "inner-slots");
    const innerTest = writeTestFile(
      dir,
      "inner.test.ts",
      [
        'import { expect, it } from "bun:test";',
        'it("nested passes", () => {',
        '  expect(process.env.FACTORY_TEST_SLOT_HELD).toBe("1");',
        "});",
      ].join("\n"),
    );
    const outerTest = writeTestFile(
      dir,
      "outer.test.ts",
      [
        'import { expect, it } from "bun:test";',
        'import { spawnSync } from "node:child_process";',
        'import fs from "node:fs";',
        'import path from "node:path";',
        `import { hostOs } from ${JSON.stringify(path.resolve(PACKAGE_ROOT, "src/core/os/index.js"))};`,
        'it("spawns nested raw bun test and runner while inner pool is full", () => {',
        `  fs.mkdirSync(${JSON.stringify(innerPool)}, { recursive: true });`,
        `  fs.writeFileSync(path.join(${JSON.stringify(innerPool)}, "slot-0"), \`\${process.pid} \${hostOs().processStartTime(process.pid)}\`);`,
        "  const env = { ...process.env, FACTORY_TEST_SLOTS: '1', FACTORY_TEST_SLOT_DIR: " +
          JSON.stringify(innerPool) +
          " };",
        "  delete env.FACTORY_JUNIT_PATH;",
        "  delete env.FACTORY_FLAKE_PATH;",
        `  const raw = spawnSync(process.execPath, ["test", ${JSON.stringify(innerTest)}], { cwd: ${JSON.stringify(PACKAGE_ROOT)}, env, encoding: "utf8" });`,
        "  expect(raw.status).toBe(0);",
        `  const run = spawnSync(process.execPath, [${JSON.stringify(RUNNER)}, ${JSON.stringify(innerTest)}], { cwd: ${JSON.stringify(PACKAGE_ROOT)}, env, encoding: "utf8" });`,
        "  expect(run.status).toBe(0);",
        // This fixture runs outside every suite, so no hang bound reaches it and
        // bun's 5 s default is too short for the two nested runs on a loaded host.
        "}, 60_000);",
      ].join("\n"),
    );

    const result = spawnSync(process.execPath, ["test", outerTest], {
      cwd: PACKAGE_ROOT,
      encoding: "utf8",
      env: unslottedEnv({
        FACTORY_TEST_SLOTS: "1",
        FACTORY_TEST_SLOT_DIR: outerPool,
      }),
    });
    expect(result.status).toBe(0);
  });

  it("lets a runner spawned via runProcess inside a test skip admission", async () => {
    const dir = makeTmp("clean-env-runprocess-");
    const slotDir = path.join(dir, "slots");
    const innerTest = writeTestFile(
      dir,
      "inner.test.ts",
      [
        'import { expect, it } from "bun:test";',
        'it("passes", () => {',
        '  expect(process.env.FACTORY_TEST_SLOT_HELD).toBe("1");',
        "});",
      ].join("\n"),
    );

    const release = await acquireTestSlot({
      dir: slotDir,
      slots: 1,
      hostOs: hostOs(),
    });
    expect(release).toBeDefined();
    try {
      const res = await runProcess({
        cmd: [process.execPath, RUNNER, innerTest],
        cwd: PACKAGE_ROOT,
        // Only a hang backstop: the one-second slot wait is the admission
        // verdict, so a loaded host's slow start cannot null the exit code.
        timeoutSec: 45,
        env: {
          FACTORY_TEST_SLOTS: "1",
          FACTORY_TEST_SLOT_DIR: slotDir,
          FACTORY_SLOT_WAIT_SEC: "1",
        },
      });
      expect(res).toMatchObject({ timedOut: false, code: 0 });
    } finally {
      release?.();
    }
  });
});
