/** The price source's cache and fetcher shapes. */

import type { PriceTable } from "./pricing.js";

export interface PriceCache {
  fetchedAt: string;
  prices: PriceTable;
}

/** Returns the parsed model-list payload; tests inject a fake, never network. */
export type ModelListFetcher = (signal?: AbortSignal) => Promise<unknown>;

/** Where the price table comes from; both fields default to the shared cache. */
export interface PriceSource {
  cachePath?: string;
  fetchModels?: ModelListFetcher;
  /** Fetch deadline; defaults to OPENROUTER_FETCH_TIMEOUT_MS. */
  fetchTimeoutMs?: number;
  /** Base back-off after a failed fetch; defaults to PRICE_FETCH_BACKOFF_MS. */
  fetchBackoffMs?: number;
}
