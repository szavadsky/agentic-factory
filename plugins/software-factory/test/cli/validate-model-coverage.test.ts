import { describe, expect, it } from "bun:test";
import path from "node:path";
import { dispatch } from "../../src/cli/dispatch.js";
import { writePriceCache } from "../../src/kernel/openrouter.js";
import { makeTmp } from "../helpers/tmp.js";
import { validRunConfig, withTmp, writeFile } from "../helpers/validate.js";

const FAKE_TABLE = {
  "fakevendor/fake-model": {
    input: 1,
    cachedInput: 0.1,
    output: 2,
    reasoning: 2,
  },
};

async function validate(
  args: string[],
  deps: Parameters<typeof dispatch>[1],
): Promise<{ code: number; out: string; err: string; warn: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const warn: string[] = [];
  const orig = { log: console.log, error: console.error, warn: console.warn };
  console.log = (...a: unknown[]) => void out.push(a.map(String).join(" "));
  console.error = (...a: unknown[]) => void err.push(a.map(String).join(" "));
  console.warn = (...a: unknown[]) => void warn.push(a.map(String).join(" "));
  try {
    const code = await dispatch(["validate", ...args], deps);
    return {
      code,
      out: out.join("\n"),
      err: err.join("\n"),
      warn: warn.join("\n"),
    };
  } finally {
    Object.assign(console, orig);
  }
}

function runWithModel(model: string): string {
  return validRunConfig().replace(/model: \S+ \}/g, `model: ${model} }`);
}

function cachedSource(): { cachePath: string } {
  const cachePath = path.join(makeTmp("factory-coverage-"), "prices.json");
  writePriceCache(cachePath, FAKE_TABLE);
  return { cachePath };
}

function coldSource(fetchModels: () => Promise<unknown>): {
  cachePath: string;
  fetchModels: () => Promise<unknown>;
} {
  return {
    cachePath: path.join(makeTmp("factory-coverage-"), "prices.json"),
    fetchModels,
  };
}

describe("validate run-config model price coverage", () => {
  it(
    "fails a bare unresolvable id",
    withTmp(async (root) => {
      const file = writeFile(root, "run.yaml", runWithModel("bare-unpriced"));
      const result = await validate([file], { priceSource: cachedSource() });
      expect(result.code).toBe(1);
      expect(result.err).toContain(
        'model "bare-unpriced" has no price table entry',
      );
    }),
  );

  it(
    "passes a priced id, and a fallback tier is checked too",
    withTmp(async (root) => {
      const priced = writeFile(root, "run.yaml", runWithModel("fake-model"));
      const ok = await validate([priced], { priceSource: cachedSource() });
      expect(ok.code).toBe(0);

      const withFallback = writeFile(
        root,
        "fb/run.yaml",
        runWithModel("fake-model").replace(
          "architect: { harness: omp, model: fake-model }",
          "architect: { harness: omp, model: fake-model, fallbacks: [{ model: ghost-model }] }",
        ),
      );
      const bad = await validate([withFallback], {
        priceSource: cachedSource(),
      });
      expect(bad.code).toBe(1);
      expect(bad.err).toContain("fallbacks[0].model");
    }),
  );

  it(
    "checks the scouts model too",
    withTmp(async (root) => {
      const withScouts = (model: string): string =>
        `${runWithModel("fake-model").trimEnd()}\nscouts: { model: ${model} }\n`;
      const bad = writeFile(root, "bad/run.yaml", withScouts("bare-unpriced"));
      const failed = await validate([bad], { priceSource: cachedSource() });
      expect(failed.code).toBe(1);
      expect(failed.err).toContain("scouts.model");
      expect(failed.err).toContain('model "bare-unpriced"');

      const good = writeFile(root, "good/run.yaml", withScouts("fake-model"));
      const passed = await validate([good], { priceSource: cachedSource() });
      expect(passed.code).toBe(0);
    }),
  );

  it(
    "fetches once on an empty cache and uses the fetched table",
    withTmp(async (root) => {
      const file = writeFile(root, "run.yaml", runWithModel("fake-model"));
      let fetches = 0;
      const result = await validate([file], {
        priceSource: coldSource(async () => {
          fetches += 1;
          return {
            data: [
              {
                id: "fakevendor/fake-model",
                pricing: { prompt: "0.000001", completion: "0.000002" },
              },
            ],
          };
        }),
      });
      expect(result.code).toBe(0);
      expect(fetches).toBe(1);
    }),
  );

  it(
    "fails with price table unavailable when the cold fetch fails",
    withTmp(async (root) => {
      const file = writeFile(root, "run.yaml", runWithModel("fake-model"));
      const result = await validate([file], {
        priceSource: coldSource(async () => {
          throw new Error("fake network down");
        }),
      });
      expect(result.code).toBe(1);
      expect(result.err).toContain("price table unavailable");
    }),
  );

  it(
    "--offline downgrades the cold-cache failure to a warning and never fetches",
    withTmp(async (root) => {
      const file = writeFile(root, "run.yaml", runWithModel("fake-model"));
      let fetches = 0;
      const result = await validate(["--offline", file], {
        priceSource: coldSource(async () => {
          fetches += 1;
          throw new Error("fake network down");
        }),
      });
      expect(result.code).toBe(0);
      expect(fetches).toBe(0);
      expect(result.warn).toContain("model price coverage check skipped");
      expect(result.warn).toContain("--offline");
    }),
  );

  it(
    "--offline still checks against a populated cache",
    withTmp(async (root) => {
      const file = writeFile(root, "run.yaml", runWithModel("bare-unpriced"));
      const result = await validate(["--offline", file], {
        priceSource: cachedSource(),
      });
      expect(result.code).toBe(1);
      expect(result.err).toContain("bare-unpriced");
    }),
  );
});
