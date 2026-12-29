import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { readMachineCapacity } from "../../src/core/lease-resources.js";
import {
  configFilePaths,
  loadConfigs,
  repoTarget,
} from "../../src/kernel/config.js";
import { nonModelFindings } from "../../src/kernel/preflight/non-model.js";
import { resourceMinimumFindings } from "../../src/kernel/preflight/resource-findings.js";
import { makeConfigs, makeSnapshot } from "../helpers/resource-fixtures.js";
import { makeTmp } from "../helpers/tmp.js";

describe("gate resource minimum warnings", () => {
  it("reports gate minimums above current availability as warnings", async () => {
    const repoFile = "/repo/.factory/repo.yaml";
    const snapshot = makeSnapshot({
      totalCores: 8,
      totalMemoryMb: 16_384,
      freeCores: 4,
      freeMemoryMb: 8_192,
      freeCpuPercent: 50,
    });
    const reserved = { cores: 2, memoryMb: 4_096, cpuPercent: 20 };
    const configs = makeConfigs([
      {
        id: "fits",
        command: "true",
        minimum: { cores: 2, memoryMb: 4_096, cpuPercent: 30 },
      },
      {
        id: "busy",
        command: "true",
        minimum: { cores: 4, memoryMb: 6_144, cpuPercent: 40 },
      },
      {
        id: "impossible",
        command: "true",
        minimum: { cores: 10, memoryMb: 32_768 },
      },
    ]);

    const findings = await resourceMinimumFindings(configs, repoFile, {
      snapshot,
      reserved,
    });
    expect(
      findings
        .filter((finding) => finding.scope === "warning")
        .map((finding) => finding.key)
        .sort(),
    ).toEqual([
      "gates.busy.minimum.cores",
      "gates.busy.minimum.cpuPercent",
      "gates.busy.minimum.memoryMb",
    ]);
    expect(
      findings
        .filter((finding) => finding.scope === undefined)
        .map((finding) => finding.key)
        .sort(),
    ).toEqual([
      "gates.impossible.minimum.cores",
      "gates.impossible.minimum.memoryMb",
    ]);
  });

  it("reports gate minimums this machine can never meet in pre-flight", async () => {
    const repoFile = "/repo/.factory/repo.yaml";
    const capacity = { totalCores: 4, totalMemoryMb: 8_192 };
    const configs = makeConfigs([
      {
        id: "ok",
        command: "true",
        minimum: { cores: 4, memoryMb: 8_192, cpuPercent: 100 },
      },
      {
        id: "too-big",
        command: "true",
        minimum: { cores: 8, memoryMb: 16_384 },
      },
    ]);

    const findings = await resourceMinimumFindings(configs, repoFile, {
      capacity,
    });
    expect(findings).toHaveLength(2);
    expect(findings.map((f) => f.key)).toEqual([
      "gates.too-big.minimum.cores",
      "gates.too-big.minimum.memoryMb",
    ]);
    expect(findings.every((f) => f.scope === undefined)).toBe(true);

    // Non-model pre-flight integrates the check against the real host capacity.
    const host = readMachineCapacity();
    const root = makeTmp("preflight-min-");
    fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
    fs.writeFileSync(
      path.join(root, ".factory", "repo.yaml"),
      [
        "baseBranch: main",
        "gates:",
        "  - id: huge",
        '    command: "true"',
        "    minimum:",
        `      cores: ${host.totalCores + 1}`,
        `      memoryMb: ${host.totalMemoryMb + 1_024}`,
        "",
      ].join("\n"),
      "utf8",
    );
    const target = repoTarget(root);
    const files = configFilePaths(target);
    const hostConfigs = loadConfigs(target);
    const result = await nonModelFindings({ configs: hostConfigs, files });
    const resourceFindings = result.findings.filter((f) =>
      f.key.startsWith("gates.huge.minimum."),
    );
    expect(resourceFindings).toHaveLength(2);
    expect(resourceFindings.every((f) => f.scope === undefined)).toBe(true);
  });
});
