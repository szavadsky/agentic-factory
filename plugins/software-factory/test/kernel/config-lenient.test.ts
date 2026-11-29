import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { parseLayer, parseLayerLenient } from "../../src/kernel/config/load.js";
import type { Finding } from "../../src/kernel/findings.js";

/** A strict layer with a nested strict object, like the run config's limits. */
const schema = z
  .object({
    name: z.string().default("default"),
    limits: z.object({ iterations: z.number().default(1) }).strict(),
  })
  .strict();

describe("parseLayerLenient", () => {
  it("strips root and nested unknown keys, keeping values and defaults", () => {
    const findings: Finding[] = [];
    const parsed = parseLayerLenient(
      schema,
      {
        name: "live",
        retiredRoot: true,
        limits: { iterations: 3, concurrency: { overall: 1 } },
      },
      "run.yaml",
      findings,
    );
    expect(parsed).toEqual({ name: "live", limits: { iterations: 3 } });
    expect(findings).toEqual([]);
  });

  it("does not modify the input", () => {
    const data = { limits: { concurrency: 1 } };
    parseLayerLenient(schema, data, "run.yaml", []);
    expect(data).toEqual({ limits: { concurrency: 1 } });
  });

  it("still reports genuine type errors", () => {
    const findings: Finding[] = [];
    const parsed = parseLayerLenient(
      schema,
      { limits: { iterations: "many" } },
      "run.yaml",
      findings,
    );
    expect(parsed).toBeUndefined();
    expect(findings).toHaveLength(1);
    expect(findings[0]?.key).toBe("limits.iterations");
  });

  it("strips unknown keys and reports the type errors that remain", () => {
    const findings: Finding[] = [];
    const parsed = parseLayerLenient(
      schema,
      { retiredRoot: true, limits: { iterations: "many" } },
      "run.yaml",
      findings,
    );
    expect(parsed).toBeUndefined();
    expect(findings.map((finding) => finding.key)).toEqual([
      "limits.iterations",
    ]);
  });

  it("keeps the strict parse rejecting unknown keys", () => {
    const findings: Finding[] = [];
    const parsed = parseLayer(
      schema,
      { limits: { iterations: 1, concurrency: 1 } },
      "run.yaml",
      findings,
    );
    expect(parsed).toBeUndefined();
    expect(findings).toHaveLength(1);
  });
});
