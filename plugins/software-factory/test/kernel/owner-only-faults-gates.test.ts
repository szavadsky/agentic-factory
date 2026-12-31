import { describe, expect, it, spyOn } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { runGates } from "../../src/kernel/gates.js";
import {
  markInfraGates,
  recoverDiskFullChecks,
} from "../../src/kernel/infra-gates.js";
import { ownerOnlyFault } from "../../src/kernel/owner-only-faults.js";
import { GIB, MIB, statfsBytes } from "../helpers/statfs.js";
import { cleanupFlowRepo, makeRuntime, setupFlowRepo } from "./s2-helpers.js";
import { isInfraCheck } from "../../src/kernel/gate-predicates.js";

describe("disk-full recovery with verified healthy headroom", () => {
  it("lets a failing gate that mentions ENOSPC proceed as red when headroom is healthy", async () => {
    const { repo, goal } = setupFlowRepo({
      gates: [
        {
          id: "unit",
          command:
            "sh -c 'echo \"Error: ENOSPC: no space left on device\" >&2; exit 1'",
        },
      ],
    });
    const statfsSpy = spyOn(fs, "statfsSync").mockImplementation((() =>
      statfsBytes(10 * GIB)) as unknown as typeof fs.statfsSync);
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const checks = await runGates(runtime, repo.dir);
      markInfraGates(checks);
      expect(isInfraCheck(checks[0]!)).toBe(true);
      const recovered = await recoverDiskFullChecks(
        runtime,
        repo.dir,
        checks,
        (targets) => runGates(runtime, repo.dir, { only: targets }),
      );
      expect(recovered.ownerOnly).toBeUndefined();
      expect(ownerOnlyFault(runtime)).toBeUndefined();
      expect(isInfraCheck(recovered.checks[0]!)).toBe(false);
      expect(recovered.checks[0]!.ok).toBe(false);
    } finally {
      statfsSpy.mockRestore();
      cleanupFlowRepo(repo);
    }
  });

  it("keeps disk-full gates stamped infra when cleanup recovers space on the final attempt", async () => {
    const { repo, goal } = setupFlowRepo({
      gates: [{ id: "unit", command: "true" }],
    });
    let statfsSpy: ReturnType<typeof spyOn> | undefined;
    try {
      const runtime = await makeRuntime(repo, goal, {
        fake: new FakeHarness({ id: "fake" }),
      });
      const scratchDir = path.join(
        runtime.paths.worktreeRoot,
        ".factory-runtime",
        "scratch",
        path.basename(runtime.paths.goalDir),
        "recreated-launch",
      );
      runtime.configs.repo.gates[0]!.command =
        `sh -c 'mkdir -p "${scratchDir}"; echo "Error: ENOSPC: no space left on device" >&2; exit 1'`;
      statfsSpy = spyOn(fs, "statfsSync").mockImplementation((() =>
        fs.existsSync(scratchDir)
          ? statfsBytes(10 * MIB)
          : statfsBytes(10 * GIB)) as unknown as typeof fs.statfsSync);

      const checks = await runGates(runtime, repo.dir);
      markInfraGates(checks);
      expect(isInfraCheck(checks[0]!)).toBe(true);
      let reruns = 0;
      const recovered = await recoverDiskFullChecks(
        runtime,
        repo.dir,
        checks,
        (targets) => {
          reruns += 1;
          return runGates(runtime, repo.dir, { only: targets });
        },
      );

      expect(reruns).toBe(2);
      expect(recovered.ownerOnly).toBeUndefined();
      expect(ownerOnlyFault(runtime)).toBeUndefined();
      expect(isInfraCheck(recovered.checks[0]!)).toBe(true);
      const details = recovered.checks[0]!.details as {
        kind?: string;
        reason?: string;
      };
      expect(details.kind).toBe("infra");
      expect(details.reason).toBe("disk-full");
      expect(fs.existsSync(scratchDir)).toBe(false);
    } finally {
      statfsSpy?.mockRestore();
      cleanupFlowRepo(repo);
    }
  });
});
