import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runGates } from "../../src/kernel/gates.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { writeBunShim } from "../helpers/bun-shim.js";

const RUNNER = path.resolve(import.meta.dir, "../../scripts/run-tests.ts");

function runtimeWith(
  root: string,
  gates: KernelRuntime["configs"]["repo"]["gates"],
): KernelRuntime {
  return {
    paths: { repoRoot: root },
    store: { goalDir: root },
    configs: { repo: { gates } },
  } as unknown as KernelRuntime;
}

describe("a gate whose test runner retried a red file to green", () => {
  const JUNIT = `<testsuites><testsuite name="a.test.ts" file="a.test.ts">
  <testcase name="works" file="a.test.ts" /></testsuite></testsuites>`;
  const gate = {
    id: "unit",
    // The runner receives both declared paths, as scripts/run-tests.ts does.
    command:
      'mkdir -p reports && cp junit.xml "$FACTORY_JUNIT_PATH" && ' +
      'if [ -n "$FLAKE" ]; then printf \'[{"file":"a.test.ts","test":"works","wall":1.5,"load":2}]\' > "$FACTORY_FLAKE_PATH"; fi',
    serial: [],
    format: { junit: "reports/junit.xml" },
  };

  it("names the retried file and test in CheckResult.flaky and consumes the record", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gate-flaky-"));
    try {
      fs.writeFileSync(path.join(root, "junit.xml"), JUNIT);
      const flakyGate = {
        ...gate,
        command: `FLAKE=1; export FLAKE; ${gate.command}`,
      };
      const [flaky] = await runGates(runtimeWith(root, [flakyGate]), root);
      expect(flaky!.ok).toBe(true);
      expect(flaky!.flaky).toEqual(["a.test.ts > works"]);
      expect(fs.readdirSync(path.join(root, "reports"))).toEqual([]);

      // The next clean run inherits nothing.
      const [clean] = await runGates(runtimeWith(root, [gate]), root);
      expect(clean!.ok).toBe(true);
      expect(clean!.flaky).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not let a stale record from an earlier run mark a clean run flaky", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gate-flaky-stale-"));
    try {
      fs.writeFileSync(path.join(root, "junit.xml"), JUNIT);
      fs.mkdirSync(path.join(root, "reports"));
      fs.writeFileSync(
        path.join(root, "reports/junit.xml.flakes.json"),
        '[{"file":"old.test.ts","test":"old"}]',
      );
      const [clean] = await runGates(runtimeWith(root, [gate]), root);
      expect(clean!.flaky).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps the recovered file on a still-red gate without clearing the red", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gate-flaky-red-"));
    try {
      fs.writeFileSync(
        path.join(root, "junit.xml"),
        `<testsuites>
  <testsuite name="recovered.test.ts" file="recovered.test.ts">
    <testcase name="flaky once" file="recovered.test.ts" />
  </testsuite>
  <testsuite name="red.test.ts" file="red.test.ts">
    <testcase name="stays red" file="red.test.ts"><failure message="still red" /></testcase>
  </testsuite>
</testsuites>`,
      );
      const [check] = await runGates(
        runtimeWith(root, [
          {
            ...gate,
            command:
              'mkdir -p reports && cp junit.xml "$FACTORY_JUNIT_PATH" && ' +
              'printf \'[{"file":"recovered.test.ts","test":"flaky once"}]\' > "$FACTORY_FLAKE_PATH" && exit 1',
          },
        ]),
        root,
      );
      expect(check!.ok).toBe(false);
      expect(check!.flaky).toEqual(["recovered.test.ts > flaky once"]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a gate running the real tests runner", () => {
  const withRoot = async (
    body: (root: string, dir: string) => Promise<void>,
  ): Promise<void> => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gate-runner-"));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-runner-shim-"));
    try {
      writeBunShim(dir);
      await body(root, dir);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  const runnerGate = (dir: string, env = "") => ({
    id: "unit",
    command: `PATH="${dir}:$PATH" SHIM_LOG="${dir}/calls.log" ${env} "${process.execPath}" "${RUNNER}" fake.test.ts`,
    serial: [],
    format: { junit: "reports/junit.xml" },
  });

  it("reports the case the runner retried green in CheckResult.flaky and consumes the record", async () => {
    await withRoot(async (root, dir) => {
      const [check] = await runGates(
        runtimeWith(root, [runnerGate(dir)]),
        root,
      );
      expect(check!.ok).toBe(true);
      expect(check!.flaky).toEqual(["fake.test.ts > fails"]);
      expect(fs.readdirSync(path.join(root, "reports"))).toEqual([]);
    });
  });

  it("leaves flaky undefined when the retry stays red", async () => {
    await withRoot(async (root, dir) => {
      const [check] = await runGates(
        runtimeWith(root, [runnerGate(dir, "SHIM_RETRY_RED=1")]),
        root,
      );
      expect(check!.ok).toBe(false);
      expect(check!.flaky).toBeUndefined();
    });
  });

  it("leaves flaky undefined when the sweep crashes without a JUnit report", async () => {
    await withRoot(async (root, dir) => {
      const [check] = await runGates(
        runtimeWith(root, [runnerGate(dir, "SHIM_CRASH=1")]),
        root,
      );
      expect(check!.ok).toBe(false);
      expect(check!.flaky).toBeUndefined();
    });
  });

  it("fails the gate loudly when the flake record is unreadable", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "gate-flaky-bad-"));
    try {
      fs.writeFileSync(
        path.join(root, "junit.xml"),
        '<testsuites><testsuite name="a" file="a.test.ts"><testcase name="w" file="a.test.ts"/></testsuite></testsuites>',
      );
      const [check] = await runGates(
        runtimeWith(root, [
          {
            id: "unit",
            command:
              'mkdir -p reports && cp junit.xml "$FACTORY_JUNIT_PATH" && printf "not json" > "$FACTORY_FLAKE_PATH"',
            serial: [],
            format: { junit: "reports/junit.xml" },
          },
        ]),
        root,
      );
      expect(check!.ok).toBe(false);
      expect((check!.details as { error?: string }).error).toContain(
        "flake record unreadable",
      );
      expect(check!.flaky).toBeUndefined();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
