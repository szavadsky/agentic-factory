import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeTmp } from "../helpers/tmp.js";
import {
  loadPriceTable,
  parseOpenRouterModels,
  PRICE_CACHE_TTL_MS,
  readCachedPriceTable,
  readPriceCache,
  writePriceCache,
} from "../../src/kernel/openrouter.js";
import { priceUsage } from "../../src/kernel/pricing.js";

function payload(models: Array<Record<string, unknown>>): unknown {
  return { data: models };
}

function tmpCache(): string {
  const dir = makeTmp("factory-or-prices-");
  return path.join(dir, "openrouter-models.json");
}

const MINI = {
  id: "vendor/mini-flash",
  pricing: {
    prompt: "0.0000000507",
    completion: "0.0000002028",
    input_cache_read: "0.000000001014",
  },
};

describe("OpenRouter model-list parsing", () => {
  it("converts per-token strings to per-Mtok rates with cache fallbacks", () => {
    const table = parseOpenRouterModels(
      payload([
        MINI,
        {
          id: "paid/no-cache-rates",
          pricing: { prompt: "0.000004", completion: "0.00002" },
        },
        { id: "unpriced/no-prompt", pricing: { completion: "0.00002" } },
        {
          id: "unpriced/bad-number",
          pricing: { prompt: "n/a", completion: "0" },
        },
        { id: "unpriced/negative", pricing: { prompt: "-1", completion: "0" } },
        { pricing: { prompt: "1", completion: "1" } },
      ]),
    );
    const mini = table["vendor/mini-flash"]!;
    expect(mini.input).toBeCloseTo(0.0507, 10);
    expect(mini.cachedInput).toBeCloseTo(0.001014, 10);
    expect(mini.output).toBeCloseTo(0.2028, 10);
    // No reasoning rate: the completion rate covers reasoning tokens.
    expect(mini.reasoning).toBeCloseTo(0.2028, 10);
    expect(table["paid/no-cache-rates"]).toEqual({
      input: 4,
      // No cache-read rate: no discount is assumed.
      cachedInput: 4,
      output: 20,
      reasoning: 20,
    });
    expect(table["unpriced/no-prompt"]).toBeUndefined();
    expect(table["unpriced/bad-number"]).toBeUndefined();
    expect(table["unpriced/negative"]).toBeUndefined();
    expect(Object.keys(table)).toHaveLength(2);
  });

  it("parses cache-write rates when the API exposes them", () => {
    const table = parseOpenRouterModels(
      payload([
        {
          id: "vendor/write-model",
          pricing: {
            prompt: "0.000004",
            completion: "0.00002",
            input_cache_read: "0.0000002",
            input_cache_write: "0.000005",
            input_cache_write_1h: "0.000008",
          },
        },
        {
          id: "paid/no-write-rates",
          pricing: { prompt: "0.000004", completion: "0.00002" },
        },
      ]),
    );
    const writeModel = table["vendor/write-model"]!;
    expect(writeModel.input).toBeCloseTo(4, 10);
    expect(writeModel.cachedInput).toBeCloseTo(0.2, 10);
    expect(writeModel.output).toBeCloseTo(20, 10);
    expect(writeModel.cacheWrite5m).toBeCloseTo(5, 10);
    expect(writeModel.cacheWrite1h).toBeCloseTo(8, 10);
    expect(table["paid/no-write-rates"]).toEqual({
      input: 4,
      cachedInput: 4,
      output: 20,
      reasoning: 20,
    });
  });

  it("rejects shapeless payloads without throwing", () => {
    expect(parseOpenRouterModels(null)).toEqual({});
    expect(parseOpenRouterModels({})).toEqual({});
    expect(parseOpenRouterModels({ data: "models" })).toEqual({});
  });
});

describe("price cache loading", () => {
  registerPriceCacheLoadingPart1();
  registerPriceCacheLoadingPart2();
  registerPriceCacheLoadingPart3();
  registerPriceCacheLoadingPart4();
  registerPriceCacheLoadingPart5();
});

function registerPriceCacheLoadingPart1(): void {
  it("prices a model absent from config through a fake fetcher", async () => {
    const cachePath = tmpCache();
    try {
      const table = await loadPriceTable({
        cachePath,
        fetchModels: async () => payload([MINI]),
      });
      // The harness id carries a provider the price source never lists;
      // the run config maps it to this table's price id.
      const cost = priceUsage(
        {
          in: 1_000_000,
          cacheRead: 0,
          cacheWrite5m: 0,
          cacheWrite1h: 0,
          out: 0,
          reasoningOut: 0,
        },
        "local-host/mini-flash",
        table,
        { priceIds: { "local-host/mini-flash": "vendor/mini-flash" } },
      );
      expect(cost).toBeCloseTo(0.0507, 10);
      // The fetch landed in the cache with its fetch date.
      const cached = readPriceCache(cachePath)!;
      expect(Date.parse(cached.fetchedAt)).toBeLessThanOrEqual(Date.now());
      expect(cached.prices["vendor/mini-flash"]?.input).toBeCloseTo(0.0507, 10);
    } finally {
      fs.rmSync(path.dirname(cachePath), { recursive: true, force: true });
    }
  });
}

function registerPriceCacheLoadingPart2(): void {
  it("serves a fresh cache with no network", async () => {
    const cachePath = tmpCache();
    try {
      writePriceCache(cachePath, {
        "vendor/mini-flash": {
          input: 0.0507,
          cachedInput: 0.001,
          output: 0.2028,
          reasoning: 0.2028,
        },
      });
      const table = await loadPriceTable({
        cachePath,
        fetchModels: async () => {
          throw new Error("network disabled");
        },
      });
      expect(table["vendor/mini-flash"]?.input).toBeCloseTo(0.0507, 10);
    } finally {
      fs.rmSync(path.dirname(cachePath), { recursive: true, force: true });
    }
  });
}

function registerPriceCacheLoadingPart3(): void {
  it("refreshes a stale cache and falls back to it without network", async () => {
    const staleAt = new Date(Date.now() - PRICE_CACHE_TTL_MS - 1000);
    const fresh = {
      input: 0.06,
      // The refresh carries no cache-read rate: no discount is assumed.
      cachedInput: 0.06,
      output: 0.21,
      reasoning: 0.21,
    };
    const stale = {
      input: 0.0507,
      cachedInput: 0.001,
      output: 0.2028,
      reasoning: 0.2028,
    };
    const refreshedPath = tmpCache();
    const offlinePath = tmpCache();
    try {
      writePriceCache(
        refreshedPath,
        { "vendor/mini-flash": stale },
        staleAt.toISOString(),
      );
      const table = await loadPriceTable({
        cachePath: refreshedPath,
        fetchModels: async () =>
          payload([
            {
              id: "vendor/mini-flash",
              pricing: { prompt: "0.00000006", completion: "0.00000021" },
            },
          ]),
      });
      expect(table["vendor/mini-flash"]).toEqual(fresh);
      expect(
        Date.parse(readPriceCache(refreshedPath)!.fetchedAt),
      ).toBeGreaterThan(Date.parse(staleAt.toISOString()));

      // No network: the last cache is used, stale or not.
      writePriceCache(
        offlinePath,
        { "vendor/mini-flash": stale },
        staleAt.toISOString(),
      );
      const offline = await loadPriceTable({
        cachePath: offlinePath,
        fetchModels: async () => {
          throw new Error("network disabled");
        },
      });
      expect(offline["vendor/mini-flash"]).toEqual(stale);
    } finally {
      for (const cachePath of [refreshedPath, offlinePath]) {
        fs.rmSync(path.dirname(cachePath), { recursive: true, force: true });
      }
    }
  });
}

function registerPriceCacheLoadingPart4(): void {
  it("leaves turns unpriced with no cache and no network", async () => {
    const cachePath = tmpCache();
    try {
      const table = await loadPriceTable({
        cachePath,
        fetchModels: async () => {
          throw new Error("network disabled");
        },
      });
      expect(table).toEqual({});
      expect(fs.existsSync(cachePath)).toBe(false);
    } finally {
      fs.rmSync(path.dirname(cachePath), { recursive: true, force: true });
    }
  });

  it("treats a corrupt cache as missing", async () => {
    const cachePath = tmpCache();
    try {
      fs.mkdirSync(path.dirname(cachePath), { recursive: true });
      fs.writeFileSync(cachePath, "{not json", "utf8");
      const offline = await loadPriceTable({
        cachePath,
        fetchBackoffMs: 5,
        fetchModels: async () => {
          throw new Error("network disabled");
        },
      });
      expect(offline).toEqual({});
      // The failure backs off; once the window passes the next load fetches.
      await new Promise((resolve) => setTimeout(resolve, 10));
      const fetched = await loadPriceTable({
        cachePath,
        fetchBackoffMs: 5,
        fetchModels: async () => payload([MINI]),
      });
      expect(fetched["vendor/mini-flash"]?.input).toBeCloseTo(0.0507, 10);
    } finally {
      fs.rmSync(path.dirname(cachePath), { recursive: true, force: true });
    }
  });
}

function registerPriceCacheLoadingPart5(): void {
  it("bounds a hanging fetch by its deadline and backs off", async () => {
    const cachePath = tmpCache();
    try {
      let calls = 0;
      const started = Date.now();
      const offline = await loadPriceTable({
        cachePath,
        fetchTimeoutMs: 20,
        fetchBackoffMs: 60_000,
        fetchModels: () => {
          calls += 1;
          return new Promise(() => {});
        },
      });
      expect(offline).toEqual({});
      expect(calls).toBe(1);
      expect(Date.now() - started).toBeLessThan(1000);

      // Inside the back-off window a load does not reach the network at all.
      const backedOff = await loadPriceTable({
        cachePath,
        fetchTimeoutMs: 20,
        fetchBackoffMs: 60_000,
        fetchModels: async () => {
          calls += 1;
          return payload([MINI]);
        },
      });
      expect(backedOff).toEqual({});
      expect(calls).toBe(1);
    } finally {
      fs.rmSync(path.dirname(cachePath), { recursive: true, force: true });
    }
  });

  it("retries after the back-off window and serves the fetched table", async () => {
    const cachePath = tmpCache();
    try {
      let calls = 0;
      const failed = await loadPriceTable({
        cachePath,
        fetchBackoffMs: 20,
        fetchModels: async () => {
          calls += 1;
          throw new Error("network disabled");
        },
      });
      expect(failed).toEqual({});
      expect(calls).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 40));
      const fetched = await loadPriceTable({
        cachePath,
        fetchBackoffMs: 20,
        fetchModels: async () => {
          calls += 1;
          return payload([MINI]);
        },
      });
      expect(fetched["vendor/mini-flash"]?.input).toBeCloseTo(0.0507, 10);
      expect(calls).toBe(2);
    } finally {
      fs.rmSync(path.dirname(cachePath), { recursive: true, force: true });
    }
  });

  it("reads the cached table without fetching", () => {
    const cachePath = tmpCache();
    try {
      writePriceCache(cachePath, {
        "vendor/mini-flash": {
          input: 0.0507,
          cachedInput: 0.001,
          output: 0.2028,
          reasoning: 0.2028,
        },
      });
      let calls = 0;
      const table = readCachedPriceTable({
        cachePath,
        fetchModels: async () => {
          calls += 1;
          return payload([MINI]);
        },
      });
      expect(table["vendor/mini-flash"]?.input).toBeCloseTo(0.0507, 10);
      expect(calls).toBe(0);
    } finally {
      fs.rmSync(path.dirname(cachePath), { recursive: true, force: true });
    }
  });
}
