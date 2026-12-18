import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { hostOs } from "../../src/core/os/index.js";
import { isCleanupUnresolved } from "../../src/kernel/gate-evidence.js";
import { runGates } from "../../src/kernel/gates.js";
import { rerunGateSubset } from "../../src/kernel/infra-verdict.js";
import { makeTmp, removeTree } from "../helpers/tmp.js";
import { makeRuntime } from "./flaky-quarantine-setup.js";

describe("flaky-quarantine: unresolved cleanup is not a flip", () => {
  it("a passing re-run with unresolved cleanup records no gate-flake and no flip", async () => {
    const root = makeTmp("factory-flaky-unresolved-cleanup-");
    const goalDir = path.join(root, "goal");
    const recordsDir = path.join(root, "records");
    try {
      // One inline shell-builtin command: a `bash gate.sh` script adds a
      // shell, a bash and an external `cat` spawn per run, and under Windows
      // gate load those spawns timed this file out at 120 s.
      const runtime = makeRuntime(root, goalDir, recordsDir, [
        {
          id: "tests",
          command:
            'c=0; if [ -f .count ]; then read c < .count; fi; c=$((c + 1)); echo "$c" > .count; ' +
            'if [ $((c % 2)) -eq 1 ]; then echo "FAIL case-x"; exit 1; fi; echo ok',
        },
      ]);
      await runtime.store.ensureLayout();
      const gateDir = path.join(root, "gate");
      fs.mkdirSync(gateDir, { recursive: true });
      const flakes = async () =>
        (await runtime.store.listRecords()).filter(
          (r) => r.step === "gate-flake",
        );
      const debts = async () =>
        (await runtime.store.listRecords()).filter((r) => r.step === "debt");

      // Run 1 red, re-run green but cleanup is unresolved: not a flip.
      const red = await runGates(runtime, gateDir);
      expect(red).toHaveLength(1);
      expect(red[0]!.ok).toBe(false);
      const processesSpy = spyOn(hostOs(), "processes").mockReturnValue(
        undefined,
      );
      try {
        const rerun = await rerunGateSubset(
          runtime,
          gateDir,
          "tree-1",
          red,
          new Set(["tests"]),
          { meta: { iteration: 1, slug: "task-a", round: 1 } },
        );
        expect(rerun[0]!.ok).toBe(true);
        const fresh = rerun[0];
        if (fresh === undefined) throw new Error("no rerun check");
        expect(isCleanupUnresolved(fresh)).toBe(true);
      } finally {
        processesSpy.mockRestore();
      }
      expect(await flakes()).toHaveLength(0);
      expect(await debts()).toHaveLength(0);

      // Run 3 red, settled re-run green: this one counts as the first flip.
      const redAgain = await runGates(runtime, gateDir);
      expect(redAgain[0]!.ok).toBe(false);
      const flipped = await rerunGateSubset(
        runtime,
        gateDir,
        "tree-2",
        redAgain,
        new Set(["tests"]),
        { meta: { iteration: 1, slug: "task-b", round: 1 } },
      );
      expect(flipped[0]!.ok).toBe(true);
      expect(await flakes()).toHaveLength(1);
      expect(await debts()).toHaveLength(0);
    } finally {
      // Retry like the file-end remover: a gate child may still hold the
      // tree briefly on Windows, and a raw rmSync here would throw out of
      // the finally and cascade into the afterAll temp cleanup.
      removeTree(root);
    }
  }, 300_000);
});
