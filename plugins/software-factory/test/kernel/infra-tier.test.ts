import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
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
