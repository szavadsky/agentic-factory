import { describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  SETTLEMENT_FAILURE_KIND,
  settlementFailureMessage,
} from "../../scripts/run-tests-cached-core.js";
import { writeBunShim } from "../helpers/bun-shim.js";
import { writeStubExecutable } from "../helpers/stub-exe.js";
import {
  cached,
  miniPackage,
  wrapperArgs,
  wrapperEnv,
} from "../helpers/run-tests-cached-fixture.js";
import { makeTmp } from "../helpers/tmp.js";

const SETTLEMENT_REL = ".cache/suite/fast.settlement.json";
const PACKAGE_DIR = path.resolve(import.meta.dir, "../..");
const RUNNER = path.join(PACKAGE_DIR, "scripts", "run-tests.ts");
const OS_INDEX = pathToFileURL(
  path.join(PACKAGE_DIR, "src", "core", "os", "index.ts"),
).href;
const FORGED_RECORD = {
  kind: SETTLEMENT_FAILURE_KIND,
  token: "forged-token",
  message: "seam cleanup unresolved for seam forged",
};

/**
 * A mini package whose turbo suite command is a controlled runner that
 * forces process-table reads to fail, so the real inner runner's sweep
 * settlement stays unresolved. The command runs through turbo's shell
 * exactly like the configured suite script; only the disposable package's
 * manifest is overridden, never the repository's own config.
 */
function forcedPackage(): string {
  const pkg = miniPackage();
  fs.writeFileSync(
    path.join(pkg, "scripts", "forced-settlement-runner.ts"),
    [
      'import { hostOs } from "../src/core/os/index.js";',
      "hostOs().processes = () => undefined;",
      'await import("./run-tests.ts");',
      "",
    ].join("\n"),
  );
  const manifestPath = path.join(pkg, "package.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
    scripts: Record<string, string>;
  };
  manifest.scripts.suite = `"${process.execPath}" scripts/forced-settlement-runner.ts --suite "$FACTORY_SUITE"`;
  fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return pkg;
}

/**
 * A bun shim that crashes only `bun test` invocations (exiting 1 without
 * writing a report) and delegates every other invocation to the real bun.
 * Turbo resolves its package-manager bun from PATH, so the shim must
 * delegate `bun run` to the real bun while crashing only `bun test`.
 */
function writeCrashBunShim(dir: string): void {
  const realBun = process.execPath;
  if (process.platform === "win32") {
    writeStubExecutable(
      dir,
      "bun",
      [
        'import { spawnSync } from "node:child_process";',
        'import fs from "node:fs";',
        `const realBun = ${JSON.stringify(realBun)};`,
        "const args = process.argv.slice(2);",
        'if (args[0] === "test") {',
        "  if (process.env.SHIM_LOG) {",
        '    fs.appendFileSync(process.env.SHIM_LOG, `test ${args.join(" ")}\\n`);',
        "  }",
        "  process.exit(1);",
        "}",
        'const result = spawnSync(realBun, args, { stdio: "inherit" });',
        "process.exit(result.status ?? 1);",
        "",
      ].join("\n"),
    );
    return;
  }
  const quotedRealBun = `'${realBun.replace(/'/g, `'\\''`)}'`;
  const bunPath = path.join(dir, "bun");
  fs.writeFileSync(
    bunPath,
    [
      "#!/bin/sh",
      'if [ "$1" = "test" ]; then',
      '  if [ -n "$SHIM_LOG" ]; then',
      `    printf 'test %s\\n' "$*" >> "$SHIM_LOG"`,
      "  fi",
      "  exit 1",
      "fi",
      `exec ${quotedRealBun} "$@"`,
      "",
    ].join("\n"),
  );
  fs.chmodSync(bunPath, 0o755);
}

describe("settlement record", () => {
  it("accepts only a matching-token record with a non-empty message", () => {
    const message = "seam cleanup unresolved for seam forged";
    const valid = JSON.stringify({
      kind: SETTLEMENT_FAILURE_KIND,
      token: "expected-token",
      message,
    });
    expect(settlementFailureMessage(valid, "expected-token")).toBe(message);
    expect(settlementFailureMessage(valid, "")).toBeUndefined();
    expect(settlementFailureMessage(valid, "wrong-token")).toBeUndefined();
    expect(
      settlementFailureMessage(
        JSON.stringify({
          kind: "other-kind",
          token: "expected-token",
          message,
        }),
        "expected-token",
      ),
    ).toBeUndefined();
    expect(
      settlementFailureMessage("not json {", "expected-token"),
    ).toBeUndefined();
    expect(
      settlementFailureMessage(
        JSON.stringify({
          kind: SETTLEMENT_FAILURE_KIND,
          token: "expected-token",
        }),
        "expected-token",
      ),
    ).toBeUndefined();
    expect(
      settlementFailureMessage(
        JSON.stringify({
          kind: SETTLEMENT_FAILURE_KIND,
          token: "expected-token",
          message: "",
        }),
        "expected-token",
      ),
    ).toBeUndefined();
  });

  it("direct runner overwrites a stale settlement record with its invocation token", () => {
    const shimDir = makeTmp("bun-shim-");
    writeBunShim(shimDir);
    const log = path.join(shimDir, "calls.log");
    const patchedRunner = path.join(
      makeTmp("forced-runner-"),
      "forced-settlement-runner.ts",
    );
    fs.writeFileSync(
      patchedRunner,
      [
        `import { hostOs } from "${OS_INDEX}";`,
        "hostOs().processes = () => undefined;",
        `await import("${pathToFileURL(RUNNER).href}");`,
        "",
      ].join("\n"),
    );
    const record = path.join(makeTmp("settlement-"), "fast.settlement.json");
    fs.mkdirSync(path.dirname(record), { recursive: true });
    fs.writeFileSync(
      record,
      `${JSON.stringify({
        kind: SETTLEMENT_FAILURE_KIND,
        token: "stale-token",
        message: "stale settlement evidence",
      })}\n`,
    );
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    const env = { ...process.env };
    for (const key of [
      "FACTORY_JUNIT_PATH",
      "FACTORY_FLAKE_PATH",
      "FACTORY_GATE_CPUS",
      "FACTORY_TEST_SLOT_HELD",
      "FACTORY_TEST_SLOT_RUNNER",
      "FACTORY_SEAM",
      "FACTORY_SUITE",
      "FACTORY_SETTLEMENT_PATH",
      "FACTORY_SETTLEMENT_TOKEN",
    ]) {
      delete env[key];
    }
    env.PATH = `${shimDir}${path.delimiter}${process.env.PATH ?? ""}`;
    env.SHIM_LOG = log;
    env.SHIM_CRASH = "1";
    env.FACTORY_TEST_SLOT_HELD = "1";
    env.FACTORY_JUNIT_PATH = junit;
    env.FACTORY_SETTLEMENT_PATH = record;
    env.FACTORY_SETTLEMENT_TOKEN = "invocation-token";
    const result = spawnSync(
      process.execPath,
      [patchedRunner, "fake.test.ts"],
      {
        cwd: shimDir,
        encoding: "utf8",
        env,
      },
    );
    const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    expect(result.status).toBe(126);
    expect(output).toContain("sweep settlement unresolved");
    const raw = fs.readFileSync(record, "utf8");
    expect(settlementFailureMessage(raw, "invocation-token")).toBeDefined();
    expect(settlementFailureMessage(raw, "another-token")).toBeUndefined();
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
  }, 300_000);
});

describe("sweep settlement through turbo", () => {
  it("reports a forced settlement miss as infra and delivers the red report", () => {
    const pkg = forcedPackage();
    fs.writeFileSync(
      path.join(pkg, "test", "a.test.ts"),
      [
        'import { expect, it } from "bun:test";',
        'it("a", () => expect(1).toBe(2));',
        "",
      ].join("\n"),
    );
    const cache = makeTmp("turbo-cache-");
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    const result = cached(pkg, "fast", cache, junit);
    expect(result.code).toBe(126);
    expect(result.output).toContain(
      "suite fast: sweep settlement unresolved (infra):",
    );
    expect(fs.readFileSync(junit, "utf8")).toContain("<failure");
  }, 300_000);

  it("reports a forced settlement miss as infra with a green report", () => {
    const pkg = forcedPackage();
    const cache = makeTmp("turbo-cache-");
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    const result = cached(pkg, "fast", cache, junit);
    expect(result.code).toBe(126);
    expect(result.output).toContain(
      "suite fast: sweep settlement unresolved (infra):",
    );
    expect(fs.readFileSync(junit, "utf8")).not.toContain("<failure");
  }, 300_000);

  it("reports a forced settlement miss as infra without any report", async () => {
    const pkg = forcedPackage();
    const cache = makeTmp("turbo-cache-");
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    const shimDir = makeTmp("bun-shim-");
    // Turbo resolves its package-manager bun from PATH, so the shim must
    // delegate `bun run` to the real bun while crashing only `bun test`.
    writeCrashBunShim(shimDir);
    const log = path.join(shimDir, "calls.log");
    const slotDir = path.join(makeTmp("slots-"), "pool");
    const env = wrapperEnv(cache, junit, undefined, slotDir);
    env.PATH = `${shimDir}${path.delimiter}${process.env.PATH ?? ""}`;
    env.SHIM_LOG = log;
    env.SHIM_CRASH = "1";
    // async spawn with drained pipes — the shim's delegated spawnSync
    // inherit chain deadlocks under a blocking spawnSync parent.
    const { status, output } = await new Promise<{
      status: number | null;
      output: string;
    }>((resolve, reject) => {
      const child = spawn(process.execPath, wrapperArgs("fast"), {
        cwd: pkg,
        env,
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
      });
      child.on("error", reject);
      child.on("close", (code) => {
        resolve({ status: code, output: `${stdout}${stderr}` });
      });
    });
    expect(status).toBe(126);
    expect(output).toContain(
      "suite fast: sweep settlement unresolved (infra):",
    );
    expect(fs.existsSync(junit)).toBe(false);
    expect(fs.readFileSync(log, "utf8").trim().split("\n")).toHaveLength(1);
  }, 300_000);

  it("stale settlement evidence cannot impersonate a settlement failure on a green run", () => {
    const pkg = miniPackage();
    const cache = makeTmp("turbo-cache-");
    const record = path.join(pkg, SETTLEMENT_REL);
    fs.mkdirSync(path.dirname(record), { recursive: true });
    fs.writeFileSync(
      record,
      `${JSON.stringify({
        kind: "sweep-settlement-unresolved",
        token: "stale-token",
        message: "seam cleanup unresolved for seam forged",
      })}\n`,
    );
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    const result = cached(pkg, "fast", cache, junit);
    expect(result.code).toBe(0);
    expect(result.output).not.toContain("sweep settlement unresolved (infra)");
  }, 300_000);

  it("does not let a forged settlement record impersonate infra on a red run", () => {
    const pkg = miniPackage();
    fs.writeFileSync(
      path.join(pkg, "test", "a.test.ts"),
      [
        'import { expect, it } from "bun:test";',
        'import fs from "node:fs";',
        'import path from "node:path";',
        `const record = path.resolve(import.meta.dir, "..", ${JSON.stringify(SETTLEMENT_REL)});`,
        "fs.mkdirSync(path.dirname(record), { recursive: true });",
        `fs.writeFileSync(record, ${JSON.stringify(`${JSON.stringify(FORGED_RECORD)}\n`)});`,
        'it("a", () => expect(1).toBe(2));',
        "",
      ].join("\n"),
    );
    const cache = makeTmp("turbo-cache-");
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    const result = cached(pkg, "fast", cache, junit);
    expect(result.code).toBe(1);
    expect(result.output).not.toContain("sweep settlement unresolved (infra)");
    expect(fs.readFileSync(junit, "utf8")).toContain("<failure");
  }, 300_000);

  it("reports an unspawnable turbo binary as infra with no report", () => {
    const pkg = miniPackage({ turbo: false });
    const binDir = path.join(pkg, "node_modules", ".bin");
    fs.mkdirSync(binDir, { recursive: true });
    for (const name of ["turbo", "turbo.exe"]) {
      fs.writeFileSync(path.join(binDir, name), "not an executable\n");
    }
    const cache = makeTmp("turbo-cache-");
    const junit = path.join(makeTmp("junit-"), "junit.xml");
    const result = cached(pkg, "fast", cache, junit);
    expect(result.code).toBe(126);
    expect(result.output).toContain("turbo could not be started (infra):");
    expect(fs.existsSync(junit)).toBe(false);
  }, 300_000);
});
