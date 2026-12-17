import type { ServedUsage, Usage } from "../harness/types.js";
import {
  addUsage,
  reportsUsage,
  tokenTotal,
  zeroUsage,
} from "../harness/usage.js";
import type {
  ModelPrice,
  PriceTable,
  PricedServedUsage,
  PricedUsage,
  UsageRecord,
} from "./pricing-types.js";
export type { ModelPrice, PriceTable } from "./pricing-types.js";
import type { RunConfig } from "./types.js";
import cacheWritePolicy from "../../config/cache-write-policy.json";

/** A free-tier id: the provider's own marker, `-free` or `:free`. */
export function isFreeTierId(model: string): boolean {
  const lower = model.toLowerCase();
  return lower.endsWith("-free") || lower.endsWith(":free");
}

const ZERO_PRICE: ModelPrice = {
  input: 0,
  cachedInput: 0,
  output: 0,
  reasoning: 0,
};

/**
 * Effort levels the run aliases name: primaries, model fallbacks and the scout
 * pin. An alias-form fallback reuses another alias's ladder, whose levels this
 * sweep already collects. Pricing strips one of these off a recorded model id.
 */
export function aliasEffortLevels(
  run: Pick<RunConfig, "aliases" | "scouts">,
): string[] {
  const levels = new Set<string>();
  for (const alias of Object.values(run.aliases)) {
    if (alias.effort) levels.add(alias.effort);
    for (const fallback of alias.fallbacks ?? []) {
      if ("model" in fallback && fallback.effort) levels.add(fallback.effort);
    }
  }
  if (run.scouts?.effort) levels.add(run.scouts.effort);
  return [...levels];
}

/** The operator-declared price id for a harness id, if the config names one. */
function mappedPriceId(
  model: string,
  priceIds?: Record<string, string>,
): string | undefined {
  if (!priceIds) return undefined;
  const lower = model.toLowerCase();
  const key = Object.keys(priceIds).find((k) => k.toLowerCase() === lower);
  return key ? priceIds[key] : undefined;
}

/**
 * The id with its leading namespace segment removed: a harness may prefix the
 * provider it reached the model through, which the price source does not
 * carry. The rest still names the model exactly or by its model suffix.
 */
function withoutLeadingSegment(id: string): string | undefined {
  const slash = id.indexOf("/");
  return slash < 0 ? undefined : id.slice(slash + 1);
}

/**
 * The same id with a dash-separated point version dotted, matching the price source's spelling (e.g. widget-5-5 -> widget-5.5).
 */
function dottedPointVersion(id: string): string | undefined {
  const dotted = id.replace(/-(\d+)-(\d+)$/, "-$1.$2");
  return dotted === id ? undefined : dotted;
}

function withoutEffortSuffix(
  id: string,
  effortLevels: readonly string[],
): string | undefined {
  const dash = id.lastIndexOf("-");
  if (dash < 0) return undefined;
  const suffix = id.slice(dash + 1).toLowerCase();
  return effortLevels.some((level) => level.toLowerCase() === suffix)
    ? id.slice(0, dash)
    : undefined;
}

/**
 * One harness id as every price-source id it could name: itself, the same
 * with its leading provider segment removed, each with its alias-named effort suffix
 * removed, and each with its dash-separated point version dotted. Earlier
 * candidates win.
 */
function matchCandidates(
  model: string,
  effortLevels: readonly string[],
): string[] {
  const out: string[] = [];
  const push = (id: string | undefined): void => {
    if (id !== undefined && !out.includes(id)) out.push(id);
  };
  for (const base of [model, withoutLeadingSegment(model)]) {
    if (base === undefined) continue;
    for (const root of [base, withoutEffortSuffix(base, effortLevels)]) {
      if (root === undefined) continue;
      push(root);
      push(dottedPointVersion(root));
    }
  }
  return out;
}

interface PriceIndex {
  exact: Map<string, ModelPrice>;
  suffixes: Map<string, Array<{ id: string; price: ModelPrice }>>;
}

function indexPrices(table: PriceTable): PriceIndex {
  const exact = new Map<string, ModelPrice>();
  const suffixes = new Map<string, Array<{ id: string; price: ModelPrice }>>();
  for (const [id, price] of Object.entries(table)) {
    const lower = id.toLowerCase();
    if (!exact.has(lower)) exact.set(lower, price);
    const segment = lower.slice(lower.lastIndexOf("/") + 1);
    const group = suffixes.get(segment) ?? [];
    group.push({ id, price });
    suffixes.set(segment, group);
  }
  return { exact, suffixes };
}

/**
 * The model-suffix entry for a bare candidate: a harness id that names no
 * provider in the table still names its model, and a bare spelling is how the
 * table's model segment is reached. A qualified candidate never suffix-matches,
 * so a known vendor's qualified id stays its own row. Ties prefer a bare id
 * over a `:variant`, then sort lexicographically.
 */
function suffixPrice(
  candidates: string[],
  suffixes: PriceIndex["suffixes"],
): ModelPrice | undefined {
  for (const id of candidates) {
    const lower = id.toLowerCase();
    if (lower.includes("/")) continue;
    const group = suffixes.get(lower);
    if (!group) continue;
    const [first] = [...group].sort(
      (a, b) =>
        Number(a.id.includes(":")) - Number(b.id.includes(":")) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
    return first!.price;
  }
  return undefined;
}

/**
 * The table entry for one harness model id. A free-tier id is a known $0
 * returning `ZERO_PRICE` before mapping or table lookup. An explicit
 * `priceIds` entry wins over matching and is looked up exactly: the operator
 * named the row, so a stale mapping is unpriced rather than normalized onto
 * another model. Without a mapping: exact (case-insensitive), in candidate
 * order, then the model suffix, but only for a bare candidate. The candidates
 * drop a harness provider prefix and an alias-named effort suffix, so an id
 * the harness could not price still reaches its list row. `undefined` means
 * unpriced, never $0.
 */
export function matchPrice(
  table: PriceTable,
  model: string,
  priceIds?: Record<string, string>,
  effortLevels?: readonly string[],
): ModelPrice | undefined {
  if (!model) return undefined;
  if (isFreeTierId(model)) return ZERO_PRICE;
  const { exact, suffixes } = indexPrices(table);
  const mapped = mappedPriceId(model, priceIds);
  if (mapped !== undefined) return exact.get(mapped.toLowerCase());
  const candidates = matchCandidates(model, effortLevels ?? []);
  for (const id of candidates) {
    const hit = exact.get(id.toLowerCase());
    if (hit) return hit;
  }
  return suffixPrice(candidates, suffixes);
}

const PER_MTOK = 1_000_000;

const WRITE_PREMIUM_PROVIDERS = new Set(
  cacheWritePolicy.premiumProviders.map((id) => id.toLowerCase()),
);
const WRITE_PREMIUM_MARKERS = new Set(
  cacheWritePolicy.premiumModelMarkers.map((id) => id.toLowerCase()),
);

/** Whether a harness id or its explicit mapping matches the write-premium policy. */
function hasWritePremium(
  model: string,
  priceIds?: Record<string, string>,
): boolean {
  const id = (mappedPriceId(model, priceIds) ?? model).toLowerCase();
  const slash = id.indexOf("/");
  if (slash < 0) {
    return id.split("-").some((part) => WRITE_PREMIUM_MARKERS.has(part));
  }
  if (WRITE_PREMIUM_PROVIDERS.has(id.slice(0, slash))) return true;
  const segment = id.slice(id.lastIndexOf("/") + 1);
  return segment.split("-").some((part) => WRITE_PREMIUM_MARKERS.has(part));
}

/**
 * Table price for one usage in USD, ignoring any harness figure: the
 * harness id is matched against the table (`matchPrice`), and a free-tier id
 * prices at $0 here too — free has no paid list counterfactual. When
 * `cachedPrefix` is set and the harness did not split the cache (input only,
 * no cache counters), the input is priced at the cached rate: a resumed
 * turn's prefix is cached, and an unreported split on a resumed turn is that
 * prefix, not fresh input. Fresh turns and split caches always price input
 * at the full rate.
 *
 * Cache writes use the row's own write rates when present; otherwise a
 * model matching the configured write-premium policy
 * (`config/cache-write-policy.json`) carries a 1.25x input premium and every
 * other model the input rate.
 */
export function priceTableOnly(
  usage: Usage,
  model: string,
  table: PriceTable,
  opts: {
    cachedPrefix?: boolean;
    priceIds?: Record<string, string>;
    effortLevels?: readonly string[];
  } = {},
): number | undefined {
  if (tokenTotal(usage) === 0) return undefined;
  const price = matchPrice(table, model, opts.priceIds, opts.effortLevels);
  if (!price) return undefined;
  const cacheUnsplit =
    usage.in > 0 &&
    usage.cacheRead === 0 &&
    usage.cacheWrite5m === 0 &&
    usage.cacheWrite1h === 0;
  const inputRate =
    opts.cachedPrefix && cacheUnsplit ? price.cachedInput : price.input;
  const writeRate =
    price.cacheWrite5m ??
    (hasWritePremium(model, opts.priceIds) ? price.input * 1.25 : price.input);
  const write1hRate = price.cacheWrite1h ?? writeRate;
  return (
    (usage.in * inputRate +
      usage.cacheWrite5m * writeRate +
      usage.cacheWrite1h * write1hRate +
      usage.cacheRead * price.cachedInput +
      usage.out * price.output +
      usage.reasoningOut * price.reasoning) /
    PER_MTOK
  );
}

/**
 * Cost of one turn in USD: a non-zero harness figure wins, otherwise the
 * table price for the model. A harness `0` is unreported, because a harness
 * that cannot price its own turns reports 0; a free-tier id is a known $0
 * turn in both columns — the subscription paid nothing marginal.
 * `undefined` means unknown —
 * the model matches nothing, the harness was silent, or no usage was
 * reported at all — and never means $0.
 */
export function priceUsage(
  usage: Usage,
  model: string,
  table: PriceTable,
  opts: {
    cachedPrefix?: boolean;
    priceIds?: Record<string, string>;
    effortLevels?: readonly string[];
  } = {},
): number | undefined {
  const harness = usage.harnessCostUsd ?? usage.costUsd;
  if (harness !== undefined && harness !== 0) return harness;
  const list = priceTableOnly(usage, model, table, opts);
  if (list === undefined) return undefined;
  return list;
}

/**
 * A turn's usage split by the models that served it, each priced at its own
 * row: `usage` is the sum and `costKnown` is false when any served model has
 * neither a harness figure nor a table row. An unknown served model is
 * unpriced, never $0.
 */
export function pricedServed(
  served: readonly ServedUsage[],
  table: PriceTable,
  opts: {
    cachedPrefix?: boolean;
    priceIds?: Record<string, string>;
    effortLevels?: readonly string[];
  } = {},
): PricedUsage {
  let usage = zeroUsage();
  let costKnown = true;
  const entries: PricedServedUsage[] = [];
  for (const entry of served) {
    const priced = pricedUsage(entry.usage, entry.model.id, table, opts);
    usage = addUsage(usage, priced.usage);
    costKnown = costKnown && priced.costKnown;
    entries.push({
      model: entry.model,
      usage: priced.usage,
      costKnown: priced.costKnown,
    });
  }
  return { usage, costKnown, served: entries };
}

/**
 * A turn's usage with its costs attached: `costUsd` is the priced cost (a
 * non-zero harness figure wins, otherwise the table), `listCostUsd` is the
 * table-only list-price equivalent for subscriptions that under-report, and
 * `harnessCostUsd` preserves the harness figure when pricing filled the cost
 * from the table. Idempotent: repricing keeps the original harness figure and
 * recomputes both prices from the same tokens; a usage carrying only the list
 * column was priced from the table and stays list-sourced on reprice. A
 * crash-sealed record has no usage at all; nothing priced it, so it stays
 * unknown instead of becoming a false $0 from empty counters.
 */
export function pricedUsage(
  usage: Usage | undefined,
  model: string | undefined,
  table: PriceTable,
  opts: {
    cachedPrefix?: boolean;
    priceIds?: Record<string, string>;
    effortLevels?: readonly string[];
  } = {},
): PricedUsage {
  if (!usage) return { usage: zeroUsage(), costKnown: false };
  const stamped =
    tokenTotal(usage) === 0 && usage.tokensReported === undefined
      ? { ...usage, tokensReported: false }
      : usage;
  const harness =
    stamped.harnessCostUsd ??
    (stamped.listCostUsd === undefined ? stamped.costUsd : undefined);
  const costUsd = priceUsage(stamped, model ?? "", table, opts);
  const listCostUsd = priceTableOnly(stamped, model ?? "", table, opts);
  if (costUsd === undefined) {
    // Drop the harness's unpriced figure: a raw `0` must not sum into a total
    // as if it were a known zero. The original figure stays visible as
    // `harnessCostUsd`, and the list price stays when the table has the model.
    const unpriced: Usage = { ...stamped };
    delete unpriced.costUsd;
    if (harness !== undefined) unpriced.harnessCostUsd = harness;
    else delete unpriced.harnessCostUsd;
    if (listCostUsd !== undefined) unpriced.listCostUsd = listCostUsd;
    else delete unpriced.listCostUsd;
    return { usage: unpriced, costKnown: false };
  }
  const priced: Usage = { ...stamped, costUsd };
  if (harness !== undefined) priced.harnessCostUsd = harness;
  else delete priced.harnessCostUsd;
  if (listCostUsd !== undefined) priced.listCostUsd = listCostUsd;
  else delete priced.listCostUsd;
  return { usage: priced, costKnown: true };
}

/** The record's compaction priced as the hot cache read it was, when it reported tokens. */
function pricedCompact(
  rec: UsageRecord,
  table: PriceTable,
  priceIds?: Record<string, string>,
  effortLevels?: readonly string[],
): PricedUsage | undefined {
  if (!rec.compactUsage || !reportsUsage(rec.compactUsage)) return undefined;
  return pricedUsage(rec.compactUsage, rec.model?.id, table, {
    cachedPrefix: true,
    priceIds,
    effortLevels,
  });
}

/**
 * The spend of a record's session-end compaction: its priced usage and cost,
 * for every record whatever its actor. An abort-path `architect-compact`
 * script record carries it with no turn of its own, so consumers that count
 * only agent turns add this on top; an agent record already includes it
 * through `pricedRecord`. A compaction whose cost is unknown has cost 0: it
 * adds tokens, never a turn, so it cannot make a turn unpriced.
 */
export function compactSpend(
  rec: UsageRecord,
  table: PriceTable,
  priceIds?: Record<string, string>,
  effortLevels?: readonly string[],
): { usage: Usage; cost: number } | undefined {
  const compact = pricedCompact(rec, table, priceIds, effortLevels);
  return compact
    ? { usage: compact.usage, cost: compact.usage.costUsd ?? 0 }
    : undefined;
}

/**
 * One record's usage with cost attached. `served`, when present, is the turn's
 * complete per-model split: summing it replaces both `usage` and `attempts`,
 * because the same tokens appear in all three and only the split prices each
 * model at its own row. Otherwise `attempts` is the complete list of calls the
 * harness made, including the final call, while `usage` holds only the last
 * call of each harness turn: summing the attempts replaces `usage` rather than
 * adding to it, so the final call is counted once. An attempt list that reports
 * nothing falls back to the record's own counters, which is what a harness
 * without per-call usage leaves behind. The compaction is a separate call
 * outside every attempt, so it is always added on top.
 */
export function pricedRecord(
  rec: UsageRecord,
  table: PriceTable,
  priceIds?: Record<string, string>,
  effortLevels?: readonly string[],
): PricedUsage {
  const opts = { cachedPrefix: rec.cachedPrefix, priceIds, effortLevels };
  const reported = (rec.attempts ?? []).filter((attempt) =>
    reportsUsage(attempt.usage),
  );
  let priced: PricedUsage;
  if (rec.served && rec.served.length > 0) {
    priced = pricedServed(rec.served, table, opts);
  } else if (reported.length === 0) {
    priced = pricedUsage(rec.usage, rec.model?.id, table, opts);
  } else {
    let usage = zeroUsage();
    let costKnown = true;
    for (const attempt of reported) {
      const attemptPriced = pricedUsage(
        attempt.usage,
        attempt.model.id,
        table,
        opts,
      );
      usage = addUsage(usage, attemptPriced.usage);
      costKnown = costKnown && attemptPriced.costKnown;
    }
    priced = { usage, costKnown };
  }
  const attempts = rec.attempts ?? [];
  if (
    priced.usage.tokensReported === undefined &&
    tokenTotal(priced.usage) === 0 &&
    attempts.length > 0 &&
    attempts.every((attempt) => tokenTotal(attempt.usage) === 0)
  ) {
    priced = {
      ...priced,
      usage: { ...priced.usage, tokensReported: false },
    };
  }
  let { usage, costKnown } = priced;
  const compact = pricedCompact(rec, table, priceIds, effortLevels);
  if (compact) {
    usage = addUsage(usage, compact.usage);
    costKnown = costKnown && compact.costKnown;
    // The compaction ran on the session's own model, so its tokens join that
    // model's row; when the split does not carry that model they stay in the
    // aggregate only rather than inventing an unpriced row.
    const target = priced.served?.find(
      (entry) => entry.model.id === rec.model?.id,
    );
    if (target) {
      target.usage = addUsage(target.usage, compact.usage);
      target.costKnown = target.costKnown && compact.costKnown;
    }
  }
  return priced.served
    ? { usage, costKnown, served: priced.served }
    : { usage, costKnown };
}
