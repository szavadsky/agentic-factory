import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelPrice, PriceTable } from "./pricing.js";
import type {
  ModelListFetcher,
  PriceCache,
  PriceSource,
} from "./openrouter-types.js";
import { writeTextSync } from "../core/atomic-write.js";
export type { PriceSource } from "./openrouter-types.js";

/** Public OpenRouter model list; `pricing` rates are USD-per-token strings. */
const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";

/** Price cache lifetime; a stale cache is refreshed, never trusted blindly. */
export const PRICE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/** Fetch deadline: a stuck network must not stall a turn's settle. */
const OPENROUTER_FETCH_TIMEOUT_MS = 5_000;

/** Base back-off after a failed fetch; it doubles per consecutive failure. */
const PRICE_FETCH_BACKOFF_MS = 60_000;

/** The back-off ceiling: an offline source is probed at most this often. */
const PRICE_FETCH_BACKOFF_MAX_MS = 15 * 60 * 1000;

/** Override for tests and operators; otherwise the shared local cache. */
function defaultPriceCachePath(): string {
  const override = process.env.FACTORY_PRICE_CACHE?.trim();
  if (override) return override;
  return path.join(os.homedir(), ".cache", "factory", "openrouter-models.json");
}

/** The newest table this process loaded or fetched, by cache path. */
const lastPriceTables = new Map<string, PriceTable>();

/** Consecutive fetch failures per cache path, and when to try again. */
interface FetchFailure {
  failures: number;
  retryAt: number;
}

const fetchFailures = new Map<string, FetchFailure>();

const PER_MTOK = 1_000_000;

function perMtok(value: unknown): number | undefined {
  if (typeof value !== "string" && typeof value !== "number") return undefined;
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n < 0) return undefined;
  return n * PER_MTOK;
}

function parsePriceEntry(
  entry: unknown,
): { id: string; price: ModelPrice } | undefined {
  if (typeof entry !== "object" || entry === null) return undefined;
  const { id, pricing } = entry as {
    id?: unknown;
    pricing?: Record<string, unknown> | null;
  };
  if (typeof id !== "string" || !id) return undefined;
  if (typeof pricing !== "object" || pricing === null) return undefined;
  const input = perMtok(pricing.prompt);
  const output = perMtok(pricing.completion);
  if (input === undefined || output === undefined) return undefined;
  const cacheWrite5m =
    perMtok(pricing.input_cache_write) ?? perMtok(pricing.input_cache_write_5m);
  const cacheWrite1h = perMtok(pricing.input_cache_write_1h);
  return {
    id,
    price: {
      input,
      cachedInput: perMtok(pricing.input_cache_read) ?? input,
      output,
      reasoning: perMtok(pricing.internal_reasoning) ?? output,
      ...(cacheWrite5m !== undefined ? { cacheWrite5m } : {}),
      ...(cacheWrite1h !== undefined ? { cacheWrite1h } : {}),
    },
  };
}

/**
 * The model list as USD per Mtok, keyed by OpenRouter id. Entries without a
 * prompt and completion rate are skipped: unpriced, never $0. Cache reads
 * without their own rate fall back to the prompt rate (no discount assumed);
 * reasoning without its own rate falls back to the completion rate.
 * Cache-write rates are parsed when present and omitted otherwise.
 */
export function parseOpenRouterModels(payload: unknown): PriceTable {
  const data = (payload as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return {};
  const table: PriceTable = {};
  for (const entry of data) {
    const parsed = parsePriceEntry(entry);
    if (parsed) table[parsed.id] = parsed.price;
  }
  return table;
}

function isModelPrice(value: unknown): value is ModelPrice {
  if (typeof value !== "object" || value === null) return false;
  const price = value as Record<string, unknown>;
  return (
    typeof price.input === "number" &&
    Number.isFinite(price.input) &&
    price.input >= 0 &&
    typeof price.cachedInput === "number" &&
    Number.isFinite(price.cachedInput) &&
    price.cachedInput >= 0 &&
    typeof price.output === "number" &&
    Number.isFinite(price.output) &&
    price.output >= 0 &&
    typeof price.reasoning === "number" &&
    Number.isFinite(price.reasoning) &&
    price.reasoning >= 0 &&
    (price.cacheWrite5m === undefined ||
      (typeof price.cacheWrite5m === "number" &&
        Number.isFinite(price.cacheWrite5m) &&
        price.cacheWrite5m >= 0)) &&
    (price.cacheWrite1h === undefined ||
      (typeof price.cacheWrite1h === "number" &&
        Number.isFinite(price.cacheWrite1h) &&
        price.cacheWrite1h >= 0))
  );
}

/** The last cache, or undefined when missing, corrupt or shapeless. */
export function readPriceCache(cachePath: string): PriceCache | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(cachePath, "utf8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const { fetchedAt, prices } = parsed as {
    fetchedAt?: unknown;
    prices?: unknown;
  };
  if (typeof fetchedAt !== "string") return undefined;
  if (typeof prices !== "object" || prices === null) return undefined;
  const table: PriceTable = {};
  for (const [id, price] of Object.entries(prices)) {
    if (isModelPrice(price)) table[id] = price;
  }
  return { fetchedAt, prices: table };
}

/** Writes the cache atomically; concurrent launches land one valid file. */
export function writePriceCache(
  cachePath: string,
  prices: PriceTable,
  fetchedAt: string = new Date().toISOString(),
): void {
  writeTextSync(cachePath, JSON.stringify({ fetchedAt, prices }));
}

function isFresh(fetchedAt: string): boolean {
  const at = Date.parse(fetchedAt);
  return Number.isFinite(at) && Date.now() - at < PRICE_CACHE_TTL_MS;
}

/**
 * The price table status reads: the on-disk cache, else the last table this
 * process loaded. Never fetches, so an offline source cannot stall a write.
 * With `diskOnly`, only the on-disk cache is returned, so offline reads
 * cannot be poisoned by an earlier online load in the same process.
 */
export function readCachedPriceTable(
  source: PriceSource = {},
  diskOnly = false,
): PriceTable {
  const cachePath = source.cachePath ?? defaultPriceCachePath();
  const cached = readPriceCache(cachePath);
  if (diskOnly) return cached?.prices ?? {};
  return cached?.prices ?? lastPriceTables.get(cachePath) ?? {};
}

function positiveDuration(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

/** Exponential back-off from `baseMs`, capped at the module ceiling. */
function backoffDelay(failures: number, baseMs: number): number {
  const ceiling = Math.max(baseMs, PRICE_FETCH_BACKOFF_MAX_MS);
  return Math.min(baseMs * 2 ** Math.min(failures - 1, 16), ceiling);
}

async function fetchOpenRouterModels(signal?: AbortSignal): Promise<unknown> {
  const res = await fetch(OPENROUTER_MODELS_URL, { signal });
  if (!res.ok) {
    throw new Error(`OpenRouter models list failed: HTTP ${res.status}`);
  }
  return res.json();
}

/** One fetch attempt, bounded by the source's deadline. */
async function fetchWithinDeadline(
  fetchModels: ModelListFetcher | undefined,
  timeoutMs: number,
): Promise<unknown> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(
        new Error(`OpenRouter price fetch timed out after ${timeoutMs}ms`),
      );
    }, timeoutMs);
  });
  try {
    const payload = (fetchModels ?? fetchOpenRouterModels)(controller.signal);
    return await Promise.race([payload, expired]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * The OpenRouter price table: a fresh cache wins, a stale cache is refreshed,
 * and the last cache covers a network failure. No cache and no network means
 * no prices — turns stay unpriced, never $0. Persisting the cache is
 * best-effort: a fetched table is returned even when the disk write fails.
 * A failed fetch backs off exponentially, so an offline source costs one
 * deadline per window instead of one per turn.
 */
export async function loadPriceTable(
  source: PriceSource = {},
): Promise<PriceTable> {
  const cachePath = source.cachePath ?? defaultPriceCachePath();
  const cached = readPriceCache(cachePath);
  if (cached && isFresh(cached.fetchedAt)) {
    lastPriceTables.set(cachePath, cached.prices);
    return cached.prices;
  }
  const failure = fetchFailures.get(cachePath);
  if (failure && Date.now() < failure.retryAt) {
    return cached?.prices ?? lastPriceTables.get(cachePath) ?? {};
  }
  try {
    const table = parseOpenRouterModels(
      await fetchWithinDeadline(
        source.fetchModels,
        positiveDuration(source.fetchTimeoutMs, OPENROUTER_FETCH_TIMEOUT_MS),
      ),
    );
    fetchFailures.delete(cachePath);
    lastPriceTables.set(cachePath, table);
    try {
      writePriceCache(cachePath, table);
    } catch {
      // The table is correct in memory; the next load retries the disk.
    }
    return table;
  } catch {
    const previous = fetchFailures.get(cachePath);
    const failures = (previous?.failures ?? 0) + 1;
    const backoffMs = positiveDuration(
      source.fetchBackoffMs,
      PRICE_FETCH_BACKOFF_MS,
    );
    fetchFailures.set(cachePath, {
      failures,
      retryAt: Date.now() + backoffDelay(failures, backoffMs),
    });
    return cached?.prices ?? lastPriceTables.get(cachePath) ?? {};
  }
}
