import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { createRealModelCatalog } from "../src/cli/harnesses.js";
import { childEnv } from "../src/core/env.js";
import { runProcess } from "../src/core/proc.js";
import { currentLaunchId } from "../src/core/seam-marker.js";
import type { AcpxConfig } from "../src/harness/acpx/config.js";
import { AcpxHarness } from "../src/harness/acpx/harness.js";
import { OmpRpc } from "../src/harness/omp/rpc.js";
import { createAcpxStub } from "./harness/acpx-stub.js";
import { makeTmp } from "./helpers/tmp.js";

/** Planted in the factory's own environment; no child may inherit it unasked. */
const PLANTED = "FACTORY_PLANTED_SECRET";

const FAKE_ACPX: AcpxConfig = { agent: "fake-agent" };

/** Parses `env`/`printenv` output into name -> value. */
function parseEnv(stdout: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const line of stdout.split("\n")) {
    const at = line.indexOf("=");
    if (at > 0) env[line.slice(0, at)] = line.slice(at + 1);
  }
  return env;
}

function readEnvFile(file: string): Record<string, string> {
  return JSON.parse(fs.readFileSync(file, "utf8")) as Record<string, string>;
}

/** A ready-speaking omp stand-in that dumps its environment and exits on stdin EOF. */
function fakeOmpBinary(dir: string, envFile: string): string {
  const binary = path.join(dir, "fake-omp.js");
  fs.writeFileSync(
    binary,
    `#!/usr/bin/env bun
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(envFile)}, JSON.stringify(process.env));
process.stdout.write(JSON.stringify({ type: "ready", protocolVersion: 1 }) + "\\n");
process.stdin.resume();
process.stdin.on("end", () => process.exit(0));
`,
    { mode: 0o755 },
  );
  return binary;
}

/** An `omp models --json` stand-in that dumps its environment first. */
function fakeOmpModelsBinary(dir: string, envFile: string): string {
  const binary = path.join(dir, "fake-omp-models.js");
  fs.writeFileSync(
    binary,
    `#!/usr/bin/env bun
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(envFile)}, JSON.stringify(process.env));
process.stdout.write(JSON.stringify({ models: [{ provider: "p", id: "m" }] }) + "\\n");
`,
    { mode: 0o755 },
  );
  return binary;
}

describe("child environment allowlist", () => {
  it("keeps the base toolchain and drops everything else", () => {
    const env = childEnv({
      source: {
        PATH: "/usr/bin",
        HOME: "/home/operator",
        BUN_INSTALL: "/home/operator/.bun",
        LC_ALL: "C.UTF-8",
        [PLANTED]: "s3cret",
        OPENAI_API_KEY: "sk-test",
      },
    });

    expect(env.PATH).toBe("/usr/bin");
    expect(env.HOME).toBe("/home/operator");
    expect(env.BUN_INSTALL).toBe("/home/operator/.bun");
    expect(env.LC_ALL).toBe("C.UTF-8");
    expect(env[PLANTED]).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
  });

  it("adds configured names, and explicit values win over inherited ones", () => {
    const env = childEnv({
      source: { [PLANTED]: "inherited", UNLISTED: "hidden" },
      allow: [PLANTED],
      set: { [PLANTED]: "explicit" },
    });

    expect(env[PLANTED]).toBe("explicit");
    expect(env.UNLISTED).toBeUndefined();
  });

  it("preserves FACTORY_TEST_SLOT_HELD when set so nested test children skip admission", () => {
    expect(
      childEnv({ source: { FACTORY_TEST_SLOT_HELD: "1" } })
        .FACTORY_TEST_SLOT_HELD,
    ).toBe("1");
    expect(childEnv({ source: {} }).FACTORY_TEST_SLOT_HELD).toBeUndefined();
  });

  it("passes proxy and TLS-trust variables through by default in both cases", () => {
    const source: Record<string, string> = {
      HTTP_PROXY: "HTTP_PROXY-value",
      HTTPS_PROXY: "HTTPS_PROXY-value",
      NO_PROXY: "NO_PROXY-value",
      ALL_PROXY: "ALL_PROXY-value",
      http_proxy: "http_proxy-value",
      https_proxy: "https_proxy-value",
      no_proxy: "no_proxy-value",
      all_proxy: "all_proxy-value",
      NODE_EXTRA_CA_CERTS: "NODE_EXTRA_CA_CERTS-value",
      SSL_CERT_FILE: "SSL_CERT_FILE-value",
      SSL_CERT_DIR: "SSL_CERT_DIR-value",
      [PLANTED]: "secret",
    };

    const env = childEnv({ source });

    expect(env.HTTP_PROXY).toBe("HTTP_PROXY-value");
    expect(env.HTTPS_PROXY).toBe("HTTPS_PROXY-value");
    expect(env.NO_PROXY).toBe("NO_PROXY-value");
    expect(env.ALL_PROXY).toBe("ALL_PROXY-value");
    expect(env.http_proxy).toBe("http_proxy-value");
    expect(env.https_proxy).toBe("https_proxy-value");
    expect(env.no_proxy).toBe("no_proxy-value");
    expect(env.all_proxy).toBe("all_proxy-value");
    expect(env.NODE_EXTRA_CA_CERTS).toBe("NODE_EXTRA_CA_CERTS-value");
    expect(env.SSL_CERT_FILE).toBe("SSL_CERT_FILE-value");
    expect(env.SSL_CERT_DIR).toBe("SSL_CERT_DIR-value");
    expect(env[PLANTED]).toBeUndefined();

    const empty = childEnv({ source: {} });
    expect(empty.HTTP_PROXY).toBeUndefined();
    expect(empty.HTTPS_PROXY).toBeUndefined();
    expect(empty.NO_PROXY).toBeUndefined();
    expect(empty.ALL_PROXY).toBeUndefined();
    expect(empty.http_proxy).toBeUndefined();
    expect(empty.https_proxy).toBeUndefined();
    expect(empty.no_proxy).toBeUndefined();
    expect(empty.all_proxy).toBeUndefined();
    expect(empty.NODE_EXTRA_CA_CERTS).toBeUndefined();
    expect(empty.SSL_CERT_FILE).toBeUndefined();
    expect(empty.SSL_CERT_DIR).toBeUndefined();
  });
});

describe("seam marker", () => {
  it("never passes through from the parent environment", () => {
    const env = childEnv({ source: { FACTORY_SEAM: "forged:seam" } });
    expect(env.FACTORY_SEAM).toBeUndefined();
  });

  it("is injected from the seam option and wins over an explicit value", () => {
    const env = childEnv({
      seam: "turn-9",
      source: { FACTORY_SEAM: "forged:seam" },
      allow: ["FACTORY_SEAM"],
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
  it("runProcess spawns with only the allowlisted environment", async () => {
    process.env[PLANTED] = "s3cret";
    try {
      const res = await runProcess({ cmd: ["env"], cwd: process.cwd() });

      expect(res.code).toBe(0);
      expect(res.stdout).not.toContain("s3cret");
      const env = parseEnv(res.stdout);
      expect(env[PLANTED]).toBeUndefined();
      expect(env.PATH).toBe(process.env.PATH);
    } finally {
      delete process.env[PLANTED];
    }
  });

  it("runProcess inherits a name the config allows and a value the caller sets", async () => {
    process.env[PLANTED] = "inherited";
    try {
      const allowed = await runProcess({
        cmd: ["env"],
        cwd: process.cwd(),
        envAllowlist: [PLANTED],
      });
      expect(parseEnv(allowed.stdout)[PLANTED]).toBe("inherited");

      const explicit = await runProcess({
        cmd: ["env"],
        cwd: process.cwd(),
        env: { [PLANTED]: "explicit" },
      });
      expect(parseEnv(explicit.stdout)[PLANTED]).toBe("explicit");
    } finally {
      delete process.env[PLANTED];
    }
  });
}

function spawnedChildEnvironmentsPart2() {
  it("OmpRpc spawns with only the allowlisted environment", async () => {
    const dir = makeTmp("env-allowlist-omp-");
    const envFile = path.join(dir, "env.json");
    process.env[PLANTED] = "s3cret";
    try {
      const rpc = await OmpRpc.launch(
        { binary: fakeOmpBinary(dir, envFile), args: [], cwd: dir },
        5_000,
      );
      await rpc.close();

      const env = readEnvFile(envFile);
      expect(env[PLANTED]).toBeUndefined();
      expect(env.PATH).toBe(process.env.PATH);
    } finally {
      delete process.env[PLANTED];
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

function spawnedChildEnvironmentsPart3() {
  it("the omp model catalog probe inherits the configured allowlist", async () => {
    const dir = makeTmp("env-allowlist-catalog-");
    const envFile = path.join(dir, "env.json");
    const unshared = "FACTORY_PLANTED_UNSHARED";
    process.env[PLANTED] = "s3cret";
    process.env[unshared] = "s3cret";
    try {
      const catalog = createRealModelCatalog(
        { omp: fakeOmpModelsBinary(dir, envFile) },
        [PLANTED],
      );
      expect(await catalog("omp", "p/m")).toBe(true);

      const env = readEnvFile(envFile);
      expect(env[PLANTED]).toBe("s3cret");
      expect(env.PATH).toBe(process.env.PATH);
      expect(env[unshared]).toBeUndefined();
    } finally {
      delete process.env[PLANTED];
      delete process.env[unshared];
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

function spawnedChildEnvironmentsPart4() {
  it("AcpxHarness's prompt child inherits only the allowlisted environment", async () => {
    const dir = makeTmp("env-allowlist-acpx-");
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
      expect(env[PLANTED]).toBeUndefined();
      expect(env.PATH).toBe(process.env.PATH);
    } finally {
      delete process.env[PLANTED];
      stub.cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}

function spawnedChildEnvironmentsPart5() {
  it("AcpxHarness's prompt child inherits a name the config allows", async () => {
    const dir = makeTmp("env-allowlist-acpx-");
    const envFile = path.join(dir, "env.json");
    const stub = createAcpxStub({ envFile });
    const harness = new AcpxHarness({
      retention: "short" as const,
      id: "fake-agent",
      binary: stub.binary,
      sessionDir: path.dirname(stub.binary),
      acpx: FAKE_ACPX,
      envAllowlist: [PLANTED],
    });
    process.env[PLANTED] = "inherited";
    try {
      await harness.turn({
        model: { id: "fake-host/lamp-mini-free" },
        cwd: dir,
        prompt: "Say [[text:PONG]]",
        timeouts: { responseMs: 0, noProgressMs: 10_000, abortMs: 30_000 },
      });

      expect(readEnvFile(envFile)[PLANTED]).toBe("inherited");
    } finally {
      delete process.env[PLANTED];
      stub.cleanup();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
