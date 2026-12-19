import { describe, expect, spyOn, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import {
  SCRATCH_OWNER_FILE,
  type ScratchOwner,
} from "../../src/core/scratch-owner.js";
import { waitDead } from "./process.js";
import { makeTmp, makeTmpPath, removeStubTree, tmpBase } from "./tmp.js";
import { STUB_OWNERS, type StubOwner } from "./stub-owner.js";

const PACKAGE_ROOT = path.resolve(import.meta.dir, "../..");
const TMP_MODULE = path.join(import.meta.dir, "tmp.ts");
const HOLDER = "setInterval(() => {}, 1_000);";

describe("makeTmp", () => {
  test("creates an existing directory named by the prefix under the tmp base", () => {
    const dir = makeTmp("tmp-helper-probe-");

    expect(fs.statSync(dir).isDirectory()).toBe(true);
    expect(path.dirname(dir)).toBe(tmpBase());
    expect(path.basename(dir).startsWith("tmp-helper-probe-")).toBe(true);
    const stampPath = path.join(dir, SCRATCH_OWNER_FILE);
    expect(fs.existsSync(stampPath)).toBe(true);
    const stamp = JSON.parse(
      fs.readFileSync(stampPath, "utf8"),
    ) as ScratchOwner;
    expect(stamp.pid).toBe(process.pid);
  });

  test.skipIf(process.platform === "win32")(
    "falls back to the host temp root when TMPDIR sits under a .factory directory",
    () => {
      const owner = makeTmp("tmp-helper-owner-");
      const factoryTmp = path.join(owner, ".factory-runtime");
      fs.mkdirSync(factoryTmp);
      const priorTmpdir = process.env.TMPDIR;
      process.env.TMPDIR = factoryTmp;
      try {
        const dir = makeTmp("tmp-helper-guard-");

        expect(tmpBase()).toBe(hostOs().nativeTempRoot());
        expect(path.dirname(dir)).toBe(hostOs().nativeTempRoot());
      } finally {
        if (priorTmpdir === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = priorTmpdir;
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "falls back to the host temp root when TMPDIR sits inside a git repository",
    () => {
      const repo = makeTmp("tmp-helper-repo-");
      fs.mkdirSync(path.join(repo, ".git"));
      const gateTmp = path.join(repo, ".cache/gate");
      fs.mkdirSync(gateTmp, { recursive: true });
      const priorTmpdir = process.env.TMPDIR;
      process.env.TMPDIR = gateTmp;
      try {
        const dir = makeTmp("tmp-helper-repo-guard-");

        expect(tmpBase()).toBe(hostOs().nativeTempRoot());
        expect(path.dirname(dir)).toBe(hostOs().nativeTempRoot());
      } finally {
        if (priorTmpdir === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = priorTmpdir;
      }
    },
  );

  test("removes its directory when the test file ends", () => {
    const work = makeTmp("tmp-helper-cleanup-");
    const reported = path.join(work, "dir.txt");
    const probe = path.join(work, "probe.test.ts");
    fs.writeFileSync(
      probe,
      [
        'import fs from "node:fs";',
        'import { test } from "bun:test";',
        `import { makeTmp } from ${JSON.stringify(TMP_MODULE)};`,
        'test("allocates a dir", () => {',
        `  fs.writeFileSync(${JSON.stringify(reported)}, makeTmp("tmp-helper-leak-"));`,
        "});",
      ].join("\n"),
    );

    const childEnv = { ...process.env };
    delete childEnv.FACTORY_JUNIT_PATH;
    delete childEnv.FACTORY_GATE_CPUS;

    const run = spawnSync(process.execPath, ["test", probe], {
      cwd: PACKAGE_ROOT,
      encoding: "utf8",
      env: childEnv,
      timeout: 60_000,
      windowsHide: true,
    });

    expect(run.status).toBe(0);
    const dir = fs.readFileSync(reported, "utf8");
    expect(path.basename(dir).startsWith("tmp-helper-leak-")).toBe(true);
    expect(fs.existsSync(dir)).toBe(false);
  }, 60_000);
});

describe("makeTmpPath", () => {
  test("returns distinct nonexistent paths directly under the tmp base with the given prefix", () => {
    const first = makeTmpPath("tmp-helper-path-");
    const second = makeTmpPath("tmp-helper-path-");

    expect(first).not.toBe(second);
    expect(fs.existsSync(first)).toBe(false);
    expect(fs.existsSync(second)).toBe(false);
    expect(path.dirname(first)).toBe(tmpBase());
    expect(path.dirname(second)).toBe(tmpBase());
    expect(path.basename(first).startsWith("tmp-helper-path-")).toBe(true);
    expect(path.basename(second).startsWith("tmp-helper-path-")).toBe(true);
  });
});

/** The host's opaque start token for `pid`, polled while it starts. */
async function startToken(pid: number): Promise<string> {
  const deadline = Date.now() + 5_000;
  let token = hostOs().processStartTime(pid);
  while (token === undefined && Date.now() < deadline) {
    await Bun.sleep(10);
    token = hostOs().processStartTime(pid);
  }
  if (token === undefined) {
    throw new Error(`the host never reported pid ${pid}'s start token`);
  }
  return token;
}

/** A live child standing in for a stub that recorded itself. */
async function spawnHolder(): Promise<{
  pid: number;
  start: string;
  stop: () => void;
}> {
  const child = spawn(process.execPath, ["-e", HOLDER], {
    stdio: "ignore",
    windowsHide: true,
  });
  const pid = child.pid;
  if (pid === undefined) throw new Error("the holder child did not start");
  return {
    pid,
    start: await startToken(pid),
    stop: () => {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // Already gone.
      }
    },
  };
}

/** A fresh temp dir holding the stub's ownership records. */
function recordStub(prefix: string, records: StubOwner[]): string {
  const dir = makeTmp(prefix);
  fs.writeFileSync(
    path.join(dir, STUB_OWNERS),
    records.map((record) => `${JSON.stringify(record)}\n`).join(""),
  );
  return dir;
}

describe("removeStubTree", () => {
  test("kills a recorded stub whose host start token still matches", async () => {
    const holder = await spawnHolder();
    const dir = recordStub("tmp-helper-stub-live-", [
      { pid: holder.pid, start: holder.start },
    ]);
    try {
      removeStubTree(dir);

      expect(await waitDead([holder.pid])).toEqual([]);
      expect(fs.existsSync(dir)).toBe(false);
    } finally {
      holder.stop();
    }
  }, 20_000);

  test("spares a pid whose host start token belongs to another process", async () => {
    const holder = await spawnHolder();
    let other = await spawnHolder();
    while (other.start === holder.start) {
      other.stop();
      await Bun.sleep(20);
      other = await spawnHolder();
    }
    // A pid reuser starts after the recorded stub exits, so a token that
    // names another process proves the pid is no longer the recorded stub.
    const dir = recordStub("tmp-helper-stub-reused-", [
      { pid: holder.pid, start: other.start },
    ]);
    try {
      removeStubTree(dir);

      expect(() => process.kill(holder.pid, 0)).not.toThrow();
      expect(fs.existsSync(dir)).toBe(false);
    } finally {
      holder.stop();
      other.stop();
    }
  }, 20_000);

  test("refuses to kill a live pid whose record has no start token", async () => {
    const holder = await spawnHolder();
    const dir = recordStub("tmp-helper-stub-unproven-", [{ pid: holder.pid }]);
    try {
      expect(() => removeStubTree(dir)).toThrow(/recorded no start token/);
      expect(() => process.kill(holder.pid, 0)).not.toThrow();
    } finally {
      holder.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("refuses to kill a live pid whose start token the host cannot report", async () => {
    const holder = await spawnHolder();
    const dir = recordStub("tmp-helper-stub-unreadable-", [
      { pid: holder.pid, start: holder.start },
    ]);
    const startTime = spyOn(hostOs(), "processStartTime").mockReturnValue(
      undefined,
    );
    try {
      expect(() => removeStubTree(dir)).toThrow(/reports no start token/);
      expect(() => process.kill(holder.pid, 0)).not.toThrow();
    } finally {
      startTime.mockRestore();
      holder.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("surfaces a stub that survives the kill instead of removing its tree", async () => {
    const holder = await spawnHolder();
    const dir = recordStub("tmp-helper-stub-survivor-", [
      { pid: holder.pid, start: holder.start },
    ]);
    const realKill = process.kill.bind(process);
    const kill = spyOn(process, "kill").mockImplementation(((
      pid: number,
      signal?: string | number,
    ) =>
      signal === "SIGKILL"
        ? true
        : realKill(pid, signal)) as typeof process.kill);
    try {
      expect(() => removeStubTree(dir)).toThrow(/survived SIGKILL/);
    } finally {
      kill.mockRestore();
      holder.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);

  test("removes the dir without signalling when the recorded pid is gone", () => {
    const exited = spawnSync(process.execPath, ["-e", ""], {
      windowsHide: true,
      timeout: 60_000,
    });
    expect(exited.status).toBe(0);
    if (exited.pid === undefined) throw new Error("the child did not start");
    const dir = recordStub("tmp-helper-stub-dead-", [
      { pid: exited.pid, start: "start:another-process" },
    ]);

    removeStubTree(dir);

    expect(fs.existsSync(dir)).toBe(false);
  }, 20_000);
});
