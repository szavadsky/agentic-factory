import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { servedTotal, servedUsage } from "../../src/harness/omp/usage.js";
import { pricedRecord, type PriceTable } from "../../src/kernel/pricing.js";
import { makeTmp } from "../helpers/tmp.js";

const TABLE: PriceTable = {
  "vendor/main-model": {
    input: 8,
    cachedInput: 0.4,
    output: 40,
    reasoning: 40,
  },
  "vendor/helper-paid": {
    input: 0.07,
    cachedInput: 0.002,
    output: 0.35,
    reasoning: 0.35,
  },
};

describe("pricing auxiliary model_usage entries", () => {
  it("prices a main assistant call and a free auxiliary magic-edit share correctly", () => {
    const tmp = makeTmp("omp-aux-price-");
    try {
      const parent = path.join(tmp, "session.jsonl");
      fs.writeFileSync(
        parent,
        [
          JSON.stringify({
            type: "message",
            message: {
              role: "assistant",
              provider: "main-host",
              model: "main-model",
              timestamp: 2_000,
              usage: {
                input: 100_000,
                output: 1_100,
                cacheRead: 500_000,
                cacheWrite: 0,
                reasoningTokens: 100,
                cost: { total: 0.704 },
              },
            },
          }),
          JSON.stringify({
            type: "model_usage",
            purpose: "magic-edit",
            provider: "aux-host",
            model: "helper-free",
            timestamp: new Date(3_000).toISOString(),
            usage: {
              input: 400_000,
              output: 2_500,
              cacheRead: 600_000,
              cacheWrite: 0,
              reasoningTokens: 500,
              cost: { total: 0 },
            },
          }),
        ].join("\n") + "\n",
      );
      const served = servedUsage(parent, 1_000)!;
      expect(served.map((entry) => entry.model.id)).toEqual([
        "main-host/main-model",
        "aux-host/helper-free",
      ]);
      expect(servedUsage(parent, 1_000, { requireAuxiliary: true })).toEqual(
        served,
      );
      const priced = pricedRecord(
        {
          model: { id: "main-host/main-model" },
          usage: servedTotal(served),
          served,
        },
        TABLE,
      );
      expect(priced.usage.costUsd).toBeCloseTo(0.704, 10);
      expect(priced.usage.harnessCostUsd).toBeCloseTo(0.704, 10);
      expect(priced.usage.listCostUsd).toBeCloseTo(1.044, 10);
      expect(priced.served?.[1]?.usage.costUsd).toBe(0);
      expect(priced.served?.[1]?.usage.listCostUsd).toBe(0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("requires an auxiliary entry before splitting a non-alias transcript", () => {
    const tmp = makeTmp("omp-aux-price-");
    try {
      const parent = path.join(tmp, "session.jsonl");
      fs.writeFileSync(
        parent,
        JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            provider: "main-host",
            model: "main-model",
            timestamp: 2_000,
            usage: { input: 10, output: 5, cost: { total: 0.01 } },
          },
        }) + "\n",
      );
      expect(servedUsage(parent, 1_000)).toEqual([
        {
          model: { id: "main-host/main-model" },
          usage: {
            in: 10,
            cacheRead: 0,
            cacheWrite5m: 0,
            cacheWrite1h: 0,
            out: 5,
            reasoningOut: 0,
            costUsd: 0.01,
          },
        },
      ]);
      expect(
        servedUsage(parent, 1_000, { requireAuxiliary: true }),
      ).toBeUndefined();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
