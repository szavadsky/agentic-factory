import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { ConfigError, loadConfigs } from "../../src/kernel/config.js";
import { makeTmp } from "../helpers/tmp.js";

function tmpRepo(): string {
  return makeTmp("factory-config-cache-");
}

function writeRun(root: string, text: string): void {
  fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
  fs.writeFileSync(path.join(root, ".factory/run.yaml"), text);
}

describe("config yaml cache", () => {
  it("re-reads a file whose text changed after a cached load", () => {
    const root = tmpRepo();
    writeRun(root, "limits: { iterations: 1 }\n");
    expect(loadConfigs(root).run.limits.iterations).toBe(1);
    writeRun(root, "limits: { iterations: 7 }\n");
    expect(loadConfigs(root).run.limits.iterations).toBe(7);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("keeps loads distinct when two repos share yaml text", () => {
    const first = tmpRepo();
    const second = tmpRepo();
    for (const root of [first, second])
      writeRun(root, "limits: { iterations: 2 }\n");
    const a = loadConfigs(first);
    const b = loadConfigs(second);
    expect(a.run.limits.iterations).toBe(2);
    expect(b.run.limits.iterations).toBe(2);
    expect(a.run).not.toBe(b.run);
    expect(a.process).not.toBe(b.process);
    expect(a.process.flows).not.toBe(b.process.flows);
    b.run.limits.iterations = 9;
    expect(loadConfigs(first).run.limits.iterations).toBe(2);
    for (const root of [first, second])
      fs.rmSync(root, { recursive: true, force: true });
  });

  it("does not share a z.unknown leaf between loads", () => {
    const root = tmpRepo();
    writeRun(
      root,
      [
        "harnesses:",
        "  fake:",
        "    binary: echo",
        "    compaction: { enabled: false, reason: t }",
        "    options:",
        "      nested: { a: 1 }",
        "",
      ].join("\n"),
    );
    const first = loadConfigs(root);
    const nested = first.run.harnesses?.fake?.options?.nested as
      | { a: number }
      | undefined;
    expect(nested?.a).toBe(1);
    if (nested !== undefined) nested.a = 2;
    const second = loadConfigs(root);
    expect(second.run.harnesses?.fake?.options?.nested).toEqual({ a: 1 });
    expect(second.run.harnesses?.fake?.options?.nested).not.toBe(nested);
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("reports a yaml error every load instead of a stale value", () => {
    const root = tmpRepo();
    writeRun(root, "limits: [unclosed\n");
    expect(() => loadConfigs(root)).toThrow(ConfigError);
    expect(() => loadConfigs(root)).toThrow(ConfigError);
    writeRun(root, "limits: { iterations: 3 }\n");
    expect(loadConfigs(root).run.limits.iterations).toBe(3);
    fs.rmSync(root, { recursive: true, force: true });
  });
});
