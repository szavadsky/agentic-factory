import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeTmp } from "../helpers/tmp.js";
import {
  formatFailingChecks,
  gateSignatures,
  runGates,
} from "../../src/kernel/gates.js";
import { runtimeWith } from "./helpers.js";

/** A Biome SARIF log: format errors in two files, mirroring biome format output. */
const SARIF_TWO_FILES = JSON.stringify({
  version: "2.1.0",
  runs: [
    {
      tool: {
        driver: { name: "biome", rules: [{ id: "format" }] },
      },
      results: [
        {
          ruleId: "format",
          level: "error",
          message: {
            text: "Formatter would have printed the following content for src/a.ts",
          },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: "src/a.ts" },
                region: { startLine: 1 },
              },
            },
          ],
        },
        {
          ruleId: "format",
          level: "error",
          message: {
            text: "Formatter would have printed the following content for src/b.ts",
          },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: "src/b.ts" },
                region: { startLine: 1 },
              },
            },
          ],
        },
      ],
    },
  ],
});

// Real shell gates via runGates carry explicit budgets: a bare Windows spawn
// costs seconds idle and far more under gate load (see gate-findings.test.ts).
describe("a SARIF format gate", () => {
  it("names report files in the summary despite noisy console output", async () => {
    const root = makeTmp("gate-sarif-noisy-");
    try {
      fs.writeFileSync(path.join(root, "sarif.json"), SARIF_TWO_FILES);
      const pad =
        'i=0; while [ $i -lt 600 ]; do echo "noise line $i padding padding"; i=$((i+1)); done';
      // The declared report path reaches the command as FACTORY_SARIF_PATH.
      const gate = {
        id: "format",
        command: `${pad}; mkdir -p reports && cp sarif.json "$FACTORY_SARIF_PATH"; exit 1`,
        format: { sarif: "reports/sarif.json" },
      };
      const [run] = await runGates(runtimeWith(root, [gate]), root);
      expect(run!.ok).toBe(false);
      expect(
        run!.summary.startsWith(
          "2 failing: src/a.ts > format, src/b.ts > format",
        ),
      ).toBe(true);
      expect(run!.details).toMatchObject({
        findings: [
          {
            tool: "biome",
            file: "src/a.ts",
            rule: "format",
            severity: "error",
          },
          {
            tool: "biome",
            file: "src/b.ts",
            rule: "format",
            severity: "error",
          },
        ],
      });
      const formatted = String(formatFailingChecks([run!]));
      expect(formatted).toContain("src/a.ts");
      expect(formatted).toContain("src/b.ts");
      expect(fs.existsSync(path.join(root, "reports/sarif.json"))).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);

  it("records a start failure as infra, not a file finding", async () => {
    const root = makeTmp("gate-sarif-start-");
    try {
      const missing = {
        id: "lint-missing",
        command: 'echo "src/a.ts:1: cannot start"; exit 127',
        format: { sarif: "reports/sarif.json" },
      };
      const denied = {
        id: "lint-denied",
        command: 'echo "src/a.ts:1: cannot start"; exit 126',
        format: { sarif: "reports/sarif.json" },
      };
      const [missingRun, deniedRun] = await runGates(
        runtimeWith(root, [missing, denied]),
        root,
      );
      expect(missingRun!.ok).toBe(false);
      expect(missingRun!.summary).toBe("exit 127");
      expect(missingRun!.details).toMatchObject({
        kind: "infra",
        cause: expect.anything(),
      });
      expect(missingRun!.details).not.toHaveProperty("findings");
      expect([...gateSignatures(missingRun!)]).toEqual([]);
      expect(deniedRun!.ok).toBe(false);
      expect(deniedRun!.summary).toBe("exit 126");
      expect(deniedRun!.details).toMatchObject({
        kind: "infra",
        cause: expect.anything(),
      });
      expect(deniedRun!.details).not.toHaveProperty("findings");
      expect([...gateSignatures(deniedRun!)]).toEqual([]);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 180_000);
});
