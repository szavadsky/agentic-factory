import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  GATE_SEMAPHORE_TIER,
  TURN_SEMAPHORE_TIER,
} from "../../src/core/semaphores-types.js";
import { ConfigError, loadLeaseConfigs } from "../../src/kernel/config.js";
import { gateLeaseRequest } from "../../src/kernel/gate-lease-request.js";
import { configuredSemaphoreLease } from "../../src/kernel/semaphore-leases.js";

const tempDirs: string[] = [];

function makeRepo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lease-tier-config-"));
  tempDirs.push(dir);
  fs.mkdirSync(path.join(dir, ".factory"), { recursive: true });
  return dir;
}

function writeLayer(repoDir: string, layer: string, content: string): void {
  fs.writeFileSync(path.join(repoDir, ".factory", layer), content, "utf8");
}

const VALID_LAYERS = {
  "repo.yaml": [
    "baseBranch: main",
    "semaphores:",
    "  - name: gate-default",
    "    max: 1",
    "  - name: gate-explicit",
    "    max: 2",
    "    tier: 2",
    "gates:",
    "  - id: probe",
    "    command: 'true'",
    "    semaphores: [gate-default, gate-explicit, process-default, run-default]",
    "",
  ].join("\n"),
  "process.yaml": [
    "semaphores:",
    "  - name: process-default",
    "    max: 3",
    "  - name: process-explicit",
    "    max: 4",
    "    tier: 3",
    "",
  ].join("\n"),
  "run.yaml": [
    "semaphores:",
    "  - name: run-default",
    "    max: 5",
    "  - name: run-explicit",
    "    max: 6",
    "    tier: 4",
    "",
  ].join("\n"),
} as const;

afterEach(() => {
  while (tempDirs.length > 0) {
    removeTreeSync(tempDirs.pop()!);
  }
});

describe("semaphore tier config", () => {
  it("defaults tiers by what takes the semaphore and honors explicit tiers", () => {
    const repoDir = makeRepo();
    for (const [layer, content] of Object.entries(VALID_LAYERS)) {
      writeLayer(repoDir, layer, content);
    }
    const configs = loadLeaseConfigs(repoDir);
    const gate = new Map(
      (gateLeaseRequest(configs, repoDir, "probe")?.semaphores ?? []).map(
        (semaphore) => [semaphore.name, semaphore.tier],
      ),
    );
    expect(gate.get("gate-default")).toBe(GATE_SEMAPHORE_TIER);
    expect(gate.get("gate-explicit")).toBe(2);
    expect(gate.get("process-default")).toBe(GATE_SEMAPHORE_TIER);
    expect(gate.get("run-default")).toBe(GATE_SEMAPHORE_TIER);
    expect(
      configuredSemaphoreLease(
        "gate-default",
        configs,
        repoDir,
        TURN_SEMAPHORE_TIER,
      )?.tier,
    ).toBe(TURN_SEMAPHORE_TIER);
    expect(
      configuredSemaphoreLease(
        "gate-explicit",
        configs,
        repoDir,
        TURN_SEMAPHORE_TIER,
      )?.tier,
    ).toBe(2);
    expect(
      configuredSemaphoreLease(
        "process-default",
        configs,
        repoDir,
        TURN_SEMAPHORE_TIER,
      )?.tier,
    ).toBe(TURN_SEMAPHORE_TIER);
    expect(
      configuredSemaphoreLease(
        "process-explicit",
        configs,
        repoDir,
        TURN_SEMAPHORE_TIER,
      )?.tier,
    ).toBe(3);
    expect(
      configuredSemaphoreLease(
        "run-default",
        configs,
        repoDir,
        TURN_SEMAPHORE_TIER,
      )?.tier,
    ).toBe(TURN_SEMAPHORE_TIER);
    expect(
      configuredSemaphoreLease(
        "run-explicit",
        configs,
        repoDir,
        TURN_SEMAPHORE_TIER,
      )?.tier,
    ).toBe(4);
  });

  it("rejects a negative tier in each config layer", () => {
    const repoDir = makeRepo();
    for (const [layer, content] of Object.entries(VALID_LAYERS)) {
      writeLayer(repoDir, layer, content);
    }
    expect(() => loadLeaseConfigs(repoDir)).not.toThrow();
    for (const layer of Object.keys(VALID_LAYERS)) {
      const original = VALID_LAYERS[layer as keyof typeof VALID_LAYERS];
      writeLayer(
        repoDir,
        layer,
        original.replace(/( {4}max: \d+)/, "$1\n    tier: -1"),
      );
      expect(() => loadLeaseConfigs(repoDir)).toThrow(ConfigError);
      writeLayer(repoDir, layer, original);
    }
  });
});
