import { describe, expect, it, setDefaultTimeout } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { createRealModelCatalog } from "../src/cli/harnesses.js";
import { childEnv } from "../src/core/env.js";
import { runProcess } from "../src/core/proc.js";
import { currentLaunchId } from "../src/core/seam-marker.js";
import { packageBinDir } from "../src/harness/acpx/command.js";
import type { AcpxConfig } from "../src/harness/acpx/config.js";
import { AcpxHarness } from "../src/harness/acpx/harness.js";
import { OmpRpc } from "../src/harness/omp/rpc.js";
import { createAcpxStub } from "./harness/acpx-stub.js";
import { writeStubExecutable } from "./helpers/stub-exe.js";
import { makeTmp, removeTree } from "./helpers/tmp.js";

if (process.platform === "win32") setDefaultTimeout(60_000);

/** Planted in the factory's own environment; children inherit it unless a caller deletes or overrides it. */
const PLANTED = "FACTORY_PLANTED_SECRET";

const FAKE_ACPX: AcpxConfig = { agent: "fake-agent" };

function readEnvFile(file: string): Record<string, string> {
  return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, string>;
}

/**
 * The child environment as JSON, dumped by the runtime itself: the one
 * executable every host has.
 */
async function spawnedEnv(
  options: { env?: Record<string, string | undefined>; seam?: string } = {},
): Promise<Record<string, string>> {
  const res = await runProcess({
    cmd: [process.execPath, "-e", "console.log(JSON.stringify(process.env))"],
    cwd: process.cwd(),
    ...options,
  });
  if (res.code !== 0) throw new Error(`env dump failed: ${res.stderr}`);
  return JSON.parse(res.stdout) as Record<string, string>;
}

/** A ready-speaking omp stand-in that dumps its environment and exits on stdin EOF. */
function fakeOmpBinary(dir: string, envFile: string): string {
  const binary = path.join(dir, "fake-omp.js");
  fs.writeFileSync(
    binary,
    `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(envFile)}, JSON.stringify(process.env));
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
`,
  );
  return binary;
}

/** An `omp models --json` stand-in that dumps its environment first. */
function fakeOmpModelsBinary(dir: string, envFile: string): string {
  return writeStubExecutable(
    dir,
    "fake-omp-models",
    `import fs from "node:fs";\nfs.writeFileSync(${JSON.stringify(envFile)}, JSON.stringify(process.env));\nprocess.stdout.write(JSON.stringify({ models: [{ provider: "p", id: "m" }] }) + "\\n");\n`,
  );
}

describe("child environment inheritance", () => {
  it("keeps the whole source environment, provider keys included", () => {
    const env = childEnv({
      source: {
        PATH: "/usr/bin",
        HOME: "/home/operator",
        BUN_INSTALL: "/home/operator/.bun",
        LC_ALL: "C.UTF-8",
        HTTP_PROXY: "http://proxy.invalid",
        FACTORY_TEST_SLOT_HELD: "1",
        [PLANTED]: "s3cret",
        OPENAI_API_KEY: "sk-test",
      },
    });

    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/home/operator");
    expect(env.BUN_INSTALL).toBe("/home/operator/.bun");
    expect(env.LC_ALL).toBe("C.UTF-8");
    expect(env.HTTP_PROXY).toBe("http://proxy.invalid");
    expect(env.FACTORY_TEST_SLOT_HELD).toBe("1");
    expect(env[PLANTED]).toBe("s3cret");
    expect(env.OPENAI_API_KEY).toBe("sk-test");
    expect(childEnv({ source: {} }).FACTORY_TEST_SLOT_HELD).toBeUndefined();
  });

  it("explicit values win over inherited ones", () => {
    const env = childEnv({
      source: { [PLANTED]: "inherited", UNLISTED: "still-inherited" },
      set: { [PLANTED]: "explicit" },
    });

    expect(env[PLANTED]).toBe("explicit");
    expect(env.UNLISTED).toBe("still-inherited");
  });
});

describe("seam marker", () => {
  it("passes through from the parent environment when no seam is given", () => {
    const env = childEnv({
      source: { FACTORY_SEAM: `${currentLaunchId()}:gate` },
    });
    expect(env.FACTORY_SEAM).toBe(`${currentLaunchId()}:gate`);
  });

  it("is injected from the seam option and wins over inherited and explicit values", () => {
    const env = childEnv({
      seam: "turn-9",
      source: { FACTORY_SEAM: "forged:seam" },
      set: { FACTORY_SEAM: "also:forged" },
    });
    expect(env.FACTORY_SEAM).toBe(`${currentLaunchId()}:turn-9`);
  });
});

describe("spawned child environments", () => {
  spawnedChildEnvironmentsPart1();
  spawnedChildEnvironmentsPart2();
  spawnedChildEnvironmentsPart3();
  spawnedChildEnvironmentsPart4();
  spawnedChildEnvironmentsPart5();
});

function spawnedChildEnvironmentsPart1() {
  it("runProcess spawns with the factory's full inherited environment", async () => {
    process.env[PLANTED] = "s3cret";
    try {
      const env = await spawnedEnv();

      expect(env[PLANTED]).toBe("s3cret");
      expect(env.PATH).toBe(process.env.PATH);
    } finally {
      delete process.env[PLANTED];
    }
  });

  it("runProcess explicit env values win over the inherited environment", async () => {
    process.env[PLANTED] = "inherited";
    try {
      const explicit = await spawnedEnv({ env: { [PLANTED]: "explicit" } });
      expect(explicit[PLANTED]).toBe("explicit");
    } finally {
      delete process.env[PLANTED];
    }
  });

  it("runProcess deletes a name whose explicit value is undefined", async () => {
    process.env[PLANTED] = "inherited";
    try {
      const env = await spawnedEnv({ env: { [PLANTED]: undefined } });
      expect(env[PLANTED]).toBeUndefined();
      expect(env.PATH).toBe(process.env.PATH);
    } finally {
      delete process.env[PLANTED];
    }
  });

  it("runProcess stamps the seam marker when a seam is given", async () => {
    const env = await spawnedEnv({ seam: "gate-1" });
    expect(env.FACTORY_SEAM).toBe(`${currentLaunchId()}:gate-1`);
  });
}

function spawnedChildEnvironmentsPart2() {
  it("OmpRpc spawns with the factory's full inherited environment", async () => {
    const dir = makeTmp("env-inherit-omp-");
    const envFile = path.join(dir, "env.json");
    process.env[PLANTED] = "s3cret";
    try {
      const rpc = await OmpRpc.launch(
        {
          binary: process.execPath,
          args: [fakeOmpBinary(dir, envFile)],
          cwd: dir,
        },
        5_000,
      );
      await rpc.close();

      const env = readEnvFile(envFile);
      expect(env[PLANTED]).toBe("s3cret");
      expect(env.PATH).toBe(process.env.PATH);
    } finally {
      delete process.env[PLANTED];
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

function spawnedChildEnvironmentsPart3() {
  it("the omp model catalog probe inherits the factory environment", async () => {
    const dir = makeTmp("env-inherit-catalog-");
    const envFile = path.join(dir, "env.json");
    process.env[PLANTED] = "s3cret";
    try {
      const catalog = createRealModelCatalog({
        omp: fakeOmpModelsBinary(dir, envFile),
      });
      expect(await catalog("omp", "p/m")).toBe(true);

      const env = readEnvFile(envFile);
      expect(env[PLANTED]).toBe("s3cret");
      expect(env.PATH).toBe(process.env.PATH);
    } finally {
      delete process.env[PLANTED];
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

function spawnedChildEnvironmentsPart4() {
  it("AcpxHarness's prompt child inherits the factory environment", async () => {
    const dir = makeTmp("env-inherit-acpx-");
    const envFile = path.join(dir, "env.json");
    const stub = createAcpxStub({ envFile });
    const harness = new AcpxHarness({
      retention: "short" as const,
      id: "fake-agent",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: FAKE_ACPX,
    });
    process.env[PLANTED] = "s3cret";
    try {
      const result = await harness.turn({
        model: { id: "fake-host/lamp-mini-free" },
        cwd: dir,
        prompt: "Say [[text:PONG]]",
        timeouts: { responseMs: 0, noProgressMs: 10_000, abortMs: 30_000 },
      });

      expect(result.stop).toEqual({ kind: "done" });
      const env = readEnvFile(envFile);
      expect(env[PLANTED]).toBe("s3cret");
      const pathParts = [
        ...new Set(
          (process.env.PATH ?? "").split(path.delimiter).filter(Boolean),
        ),
      ];
      const binDir = packageBinDir();
      if (binDir && !pathParts.includes(binDir)) pathParts.push(binDir);
      expect(env.PATH).toBe(pathParts.join(path.delimiter));
    } finally {
      delete process.env[PLANTED];
      stub.cleanup();
      removeTree(dir);
    }
  });
}

function spawnedChildEnvironmentsPart5() {
  it("AcpxHarness's prompt child inherits an explicit entry env value over the factory's", async () => {
    const dir = makeTmp("env-inherit-acpx-");
    const envFile = path.join(dir, "env.json");
    const stub = createAcpxStub({ envFile });
    const harness = new AcpxHarness({
      retention: "short" as const,
      id: "fake-agent",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: FAKE_ACPX,
      options: { env: { [PLANTED]: "explicit" } },
    });
    process.env[PLANTED] = "inherited";
    try {
      await harness.turn({
        model: { id: "fake-host/lamp-mini-free" },
        cwd: dir,
        prompt: "Say [[text:PONG]]",
        timeouts: { responseMs: 0, noProgressMs: 10_000, abortMs: 30_000 },
      });

      expect(readEnvFile(envFile)[PLANTED]).toBe("explicit");
    } finally {
      delete process.env[PLANTED];
      stub.cleanup();
      removeTree(dir);
    }
  });
}
