import { afterEach, describe, expect, it } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { renameSyncWithRetry } from "../../src/core/fs-retry.js";
import { hostOs } from "../../src/core/os/index.js";
import { disposeTree, makeTmp, writeTmpFile } from "../helpers/tmp.js";

const PACKAGE_ROOT = path.join(import.meta.dir, "..", "..");
const GATES = path.join(PACKAGE_ROOT, "scripts", "gates.sh");

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) disposeTree(root);
});

/**
 * Prints the installed dep and source marker. With `GATE_DEPS_WAIT_FILE` it
 * waits for a peer gate's signal before reading; with `GATE_DEPS_MUTATE` it
 * writes into its own `node_modules` after printing and then signals.
 */
function probeSource(): string {
  return [
    'import fs from "node:fs";',
    "const waitFile = process.env.GATE_DEPS_WAIT_FILE;",
    "if (waitFile) {",
    "  const deadline = Date.now() + 120_000;",
    "  while (!fs.existsSync(waitFile)) {",
    "    if (Date.now() > deadline) {",
    '      console.error("timed out waiting for peer gate");',
    "      process.exit(2);",
    "    }",
    "    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);",
    "  }",
    "}",
    'const dep = fs.readFileSync("node_modules/tinydep/index.txt", "utf8").trim();',
    'const src = fs.readFileSync("src.txt", "utf8").trim();',
    'console.log("dep=" + dep + " src=" + src);',
    "if (process.env.GATE_DEPS_MUTATE) {",
    '  fs.writeFileSync("node_modules/tinydep/index.txt", "evil\\n");',
    "}",
    "const signalFile = process.env.GATE_DEPS_SIGNAL_FILE;",
    'if (signalFile) fs.writeFileSync(signalFile, "written\\n");',
    'process.exit(dep === "v1" || dep === "v2" ? 0 : 1);',
    "",
  ].join("\n");
}

interface Fixture {
  root: string;
  pkg: string;
  gateTmp: string;
}

/**
 * A fixture package with one `file:` dependency. Its gate scripts print
 * the installed dep content and a dirty-source marker, so a run shows
 * which deps and which tree it actually saw.
 */
function makeFixture(): Fixture {
  const root = makeTmp("gates-deps-gate-");
  roots.push(root);
  const pkg = path.join(root, "pkg");
  const gateTmp = path.join(root, "gate-tmp");
  fs.mkdirSync(gateTmp, { recursive: true });
  writeTmpFile(
    pkg,
    "package.json",
    `${JSON.stringify(
      {
        name: "gate-deps-fixture",
        private: true,
        scripts: { typecheck: "bun probe.mjs", format: "bun probe.mjs" },
        dependencies: { tinydep: "file:./vendor/tinydep" },
      },
      null,
      2,
    )}\n`,
  );
  writeTmpFile(
    pkg,
    "vendor/tinydep/package.json",
    '{"name":"tinydep","version":"1.0.0"}\n',
  );
  writeTmpFile(pkg, "vendor/tinydep/index.txt", "v1\n");
  writeTmpFile(pkg, "src.txt", "src-v1\n");
  writeTmpFile(pkg, "probe.mjs", probeSource());
  const installed = spawnSync("bun", ["install", "--silent"], {
    cwd: pkg,
    encoding: "utf8",
  });
  expect(installed.status).toBe(0);
  return { root, pkg, gateTmp };
}

interface GateRun {
  code: number;
  output: string;
}

function gateEnv(
  fixture: Fixture,
  extra?: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return {
    ...process.env,
    ...hostOs().shell("").env,
    TMPDIR: fixture.gateTmp,
    ...extra,
  };
}

function runGate(fixture: Fixture, extra?: NodeJS.ProcessEnv): GateRun {
  const result = spawnSync(
    hostOs().shell("").executable,
    [GATES, "pkg", "typecheck"],
    {
      cwd: fixture.root,
      encoding: "utf8",
      env: gateEnv(fixture, extra),
    },
  );
  return {
    code: result.status ?? -1,
    output: `${result.stdout ?? ""}${result.stderr ?? ""}`,
  };
}

function runGateAsync(
  fixture: Fixture,
  extra?: NodeJS.ProcessEnv,
): Promise<GateRun> {
  return new Promise((resolve) => {
    const child = spawn(
      hostOs().shell("").executable,
      [GATES, "pkg", "typecheck"],
      {
        cwd: fixture.root,
        env: gateEnv(fixture, extra),
      },
    );
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      output += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      output += chunk;
    });
    child.on("close", (code) => resolve({ code: code ?? -1, output }));
  });
}

describe("gates.sh dependency isolation", () => {
  it("keeps a node_modules write in one run invisible to a concurrent gate and later runs", async () => {
    const fixture = makeFixture();
    const signal = path.join(fixture.root, "peer-signal.txt");
    const [writer, reader] = await Promise.all([
      runGateAsync(fixture, {
        GATE_DEPS_MUTATE: "1",
        GATE_DEPS_SIGNAL_FILE: signal,
      }),
      runGateAsync(fixture, { GATE_DEPS_WAIT_FILE: signal }),
    ]);
    expect(writer.code).toBe(0);
    expect(writer.output).toContain("dep=v1 src=src-v1");
    expect(reader.code).toBe(0);
    expect(reader.output).toContain("dep=v1 src=src-v1");
    expect(reader.output).not.toContain("dep=evil");

    const later = runGate(fixture);
    expect(later.code).toBe(0);
    expect(later.output).toContain("dep=v1 src=src-v1");
  });

  it("still exports the current tree: a dirty source file reaches the next run", () => {
    const fixture = makeFixture();
    expect(runGate(fixture).code).toBe(0);
    writeTmpFile(fixture.pkg, "src.txt", "src-v2\n");
    const dirty = runGate(fixture);
    expect(dirty.code).toBe(0);
    expect(dirty.output).toContain("dep=v1 src=src-v2");
  });

  it("installs the changed dependency after a lockfile change", () => {
    const fixture = makeFixture();
    expect(runGate(fixture).code).toBe(0);

    writeTmpFile(
      fixture.pkg,
      "vendor/tinydep2/package.json",
      '{"name":"tinydep","version":"2.0.0"}\n',
    );
    writeTmpFile(fixture.pkg, "vendor/tinydep2/index.txt", "v2\n");
    const pkgJson = path.join(fixture.pkg, "package.json");
    const parsed = JSON.parse(fs.readFileSync(pkgJson, "utf8")) as {
      dependencies: Record<string, string>;
    };
    parsed.dependencies.tinydep = "file:./vendor/tinydep2";
    fs.writeFileSync(pkgJson, `${JSON.stringify(parsed, null, 2)}\n`);
    const installed = spawnSync("bun", ["install", "--silent"], {
      cwd: fixture.pkg,
      encoding: "utf8",
    });
    expect(installed.status).toBe(0);

    const changed = runGate(fixture);
    expect(changed.code).toBe(0);
    expect(changed.output).toContain("dep=v2");
  });

  it("fails the install when the file: dep vanishes and recovers once restored", () => {
    const fixture = makeFixture();
    expect(runGate(fixture).code).toBe(0);

    renameSyncWithRetry(
      path.join(fixture.pkg, "vendor"),
      path.join(fixture.pkg, "vendor-away"),
    );
    expect(runGate(fixture).code).not.toBe(0);

    renameSyncWithRetry(
      path.join(fixture.pkg, "vendor-away"),
      path.join(fixture.pkg, "vendor"),
    );
    const restored = runGate(fixture);
    expect(restored.code).toBe(0);
    expect(restored.output).toContain("dep=v1");
  });
});
