import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runGates } from "../../src/kernel/gates.js";
import type { KernelRuntime } from "../../src/kernel/types.js";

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
});
