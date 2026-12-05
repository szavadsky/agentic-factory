import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { renderInfraSection } from "../../src/kernel/infra.js";
import { script } from "./helpers.js";
import { fastGates } from "../../src/kernel/slow-fast.js";
import {
  gateTiersText,
  INFRA_FILE,
  InfraError,
  packGates,
  readInfra,
  resolveGates,
} from "../../src/kernel/infra.js";

const dirs: string[] = [];

function goalWith(infraYaml: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "infra-tier-"));
  dirs.push(dir);
  fs.writeFileSync(path.join(dir, INFRA_FILE), infraYaml, "utf8");
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0))
    fs.rmSync(dir, { recursive: true, force: true });
});

const gatesWith = (field: string): string =>
  [
    "gates:",
    `  - { name: unit, command: "bun test", ${field}: fast, status: green }`,
    `  - { name: e2e, command: "bun e2e", ${field}: slow, status: green }`,
    "",
  ].join("\n");

describe("discovered gate tiers", () => {
  it("keeps the tier so task checks run only the fast gate", () => {
    const gates = resolveGates(goalWith(gatesWith("tier")), []);
    expect(gates.map((gate) => [gate.id, gate.tier])).toEqual([
      ["unit", "fast"],
      ["e2e", "slow"],
    ]);
    expect(fastGates(gates).map((gate) => gate.id)).toEqual(["unit"]);
  });

  it("reads a legacy speed infra.yaml as the same tiers", () => {
    const goalDir = goalWith(gatesWith("speed"));
    expect(readInfra(goalDir)?.gates.map((gate) => gate.tier)).toEqual([
      "fast",
      "slow",
    ]);
    expect(fastGates(resolveGates(goalDir, [])).map((g) => g.id)).toEqual([
      "unit",
    ]);
    expect(packGates(goalDir, []).map((gate) => gate.tier)).toEqual([
      "fast",
      "slow",
    ]);
  });

  it("rejects an invalid legacy speed and a gate holding both fields", () => {
    expect(() =>
      readInfra(
        goalWith(
          "gates:\n  - { name: u, command: x, speed: medium, status: green }\n",
        ),
      ),
    ).toThrow(InfraError);
    expect(() =>
      readInfra(
        goalWith(
          "gates:\n  - { name: u, command: x, tier: fast, speed: slow, status: green }\n",
        ),
      ),
    ).toThrow(InfraError);
  });

  it("lists the schema's tiers for the prompt", () => {
    expect(gateTiersText()).toBe("fast | slow");
  });
});

describe("pack gate evidence", () => {
  const configured = [
    { id: "unit", command: "bun test" },
    { id: "e2e", command: "bun e2e", tier: "slow" as const },
    { id: "lint", command: "bun lint" },
  ];
  const check = (name: string, gateWallMs?: number) => ({
    name,
    ok: true,
    summary: "pass",
    output: "",
    fingerprint: "fp",
    ...(gateWallMs !== undefined ? { details: { gateWallMs } } : {}),
  });

  it("shows tier, source and last recorded wall; an unrun gate is not recorded", () => {
    const records = [
      script(1, { step: "baseline", checks: [check("unit", 9_000)] }),
      script(2, {
        step: "merge-checks",
        checks: [check("unit", 12_340), check("e2e", 61_000)],
      }),
    ];
    const gates = packGates(goalWith("gates: []\n"), configured, records);
    expect(gates.map((g) => [g.id, g.tier, g.source, g.wallMs])).toEqual([
      ["unit", "fast", "configured", 12_340],
      ["e2e", "slow", "configured", 61_000],
      ["lint", "fast", "configured", undefined],
    ]);
    expect(renderInfraSection([], gates).split("\n")).toEqual([
      "## Infra",
      "- setup: none",
      "- gate unit: bun test — fast",
      "  - source: configured, wall: 12.3s",
      "- gate e2e: bun e2e — slow",
      "  - source: configured, wall: 61.0s",
      "- gate lint: bun lint — fast",
      "  - source: configured, wall: not recorded",
    ]);
  });

  it("marks discovered gates and ignores a check run without its own wall", () => {
    const records = [script(1, { step: "checks", checks: [check("unit")] })];
    const gates = packGates(goalWith(gatesWith("tier")), [], records);
    expect(gates.map((g) => [g.id, g.tier, g.source, g.wallMs])).toEqual([
      ["unit", "fast", "discovered", undefined],
      ["e2e", "slow", "discovered", undefined],
    ]);
  });
});
