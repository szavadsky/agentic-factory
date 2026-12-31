/**
 * Price coverage of a run config's routed models: a model id the price table
 * cannot resolve would run unpriced, so validation refuses it up front.
 */

import { loadPriceTable, readCachedPriceTable } from "./openrouter.js";
import { aliasEffortLevels, matchPrice, type PriceTable } from "./pricing.js";
import type {
  ModelCoverage,
  ModelCoverageOptions,
} from "./model-coverage-types.js";
import type { RunConfig } from "./types.js";

/** `key: message` findings for every routed model the table cannot price. */
function unpricedModelFindings(
  run: Pick<RunConfig, "aliases" | "harnesses" | "priceIds">,
  table: PriceTable,
): string[] {
  const findings: string[] = [];
  const check = (key: string, model: string, harness: string): void => {
    // Pre-flight resolves a harness's own model name; its price follows then.
    const aliases = run.harnesses?.[harness]?.acpx?.aliases;
    if (aliases && model.startsWith(aliases.prefix)) return;
    if (
      matchPrice(table, model, run.priceIds, aliasEffortLevels(run)) !==
      undefined
    )
      return;
    findings.push(
      `${key}: model "${model}" has no price table entry; use a priced id or map it in priceIds`,
    );
  };
  for (const [name, alias] of Object.entries(run.aliases)) {
    check(`aliases.${name}.model`, alias.model, alias.harness);
    (alias.fallbacks ?? []).forEach((fallback, index) => {
      if ("model" in fallback) {
        check(
          `aliases.${name}.fallbacks[${index}].model`,
          fallback.model,
          fallback.harness ?? alias.harness,
        );
      }
    });
  }
  return findings;
}

/**
 * Checks the run config's models against the price table. The cache is read
 * first; an empty cache fetches once. A failed fetch is a finding, never a
 * pass; offline never fetches and downgrades the empty-cache case to a warning.
 */
export async function modelCoverage(
  run: Pick<RunConfig, "aliases" | "harnesses" | "priceIds">,
  opts: ModelCoverageOptions = {},
): Promise<ModelCoverage> {
  let table = readCachedPriceTable(opts.priceSource, opts.offline);
  if (Object.keys(table).length === 0) {
    if (opts.offline) {
      return {
        findings: [],
        warnings: [
          "model price coverage check skipped: price table not cached and --offline given",
        ],
      };
    }
    table = await loadPriceTable(opts.priceSource);
    if (Object.keys(table).length === 0) {
      return {
        findings: [
          "model price coverage: price table unavailable (empty cache and the fetch failed); rerun online or pass --offline to skip",
        ],
        warnings: [],
      };
    }
  }
  return { findings: unpricedModelFindings(run, table), warnings: [] };
}
