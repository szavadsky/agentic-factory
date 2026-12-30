/** Browser-side fetch hooks, hash routing and local query filtering. */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { QueryError, filterItems } from "../search.js";
import { useRefreshTick } from "./refresh.js";

export interface ApiState<T> {
  data: T | null;
  error: string | null;
  loading: boolean;
  reload: () => void;
}

async function readPayload(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text === "") return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new Error(`response was not JSON (HTTP ${response.status})`);
  }
}

function errorMessageFor(payload: unknown, status: number): string {
  if (
    payload !== null &&
    typeof payload === "object" &&
    typeof (payload as { message?: unknown }).message === "string"
  ) {
    return (payload as { message: string }).message;
  }
  return `HTTP ${status}`;
}

async function fetchJsonPayload<T>(url: string): Promise<T> {
  const response = await fetch(url, { credentials: "same-origin" });
  const payload = await readPayload(response);
  if (!response.ok) {
    throw new Error(errorMessageFor(payload, response.status));
  }
  return payload as T;
}

async function fetchInto<T>(
  url: string,
  isCancelled: () => boolean,
  setData: (value: T) => void,
  setError: (value: string | null) => void,
): Promise<void> {
  try {
    const payload = await fetchJsonPayload<T>(url);
    if (!isCancelled()) {
      setData(payload);
      setError(null);
    }
  } catch (err) {
    if (!isCancelled()) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }
}

/** Starts one fetch generation (and optional poll interval) for a URL, returning cleanup. */
export function startApiEffect<T>(
  url: string,
  initial: boolean,
  pollMs: number | undefined,
  callbacks: {
    setData: (value: T) => void;
    setError: (value: string | null) => void;
    setLoading: (value: boolean) => void;
  },
): () => void {
  let cancelled = false;
  const run = async (markLoading: boolean) => {
    if (markLoading) callbacks.setLoading(true);
    await fetchInto<T>(
      url,
      () => cancelled,
      callbacks.setData,
      callbacks.setError,
    );
    if (!cancelled) callbacks.setLoading(false);
  };
  void run(initial);
  const timer =
    pollMs !== undefined && pollMs > 0
      ? setInterval(() => void run(false), pollMs)
      : undefined;
  return () => {
    cancelled = true;
    if (timer !== undefined) clearInterval(timer);
  };
}

/** Fetches a dashboard API URL, optionally polling it for live updates. */
export function useApi<T>(
  url: string | null,
  opts?: { pollMs?: number },
): ApiState<T> {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(url !== null);
  const [nonce, setNonce] = useState(0);
  const lastUrlRef = useRef<string | null>(null);
  const refreshTick = useRefreshTick();
  const pollMs = opts?.pollMs;

  useEffect(() => {
    void nonce;
    void refreshTick;
    if (url === null) {
      lastUrlRef.current = null;
      setLoading(false);
      return;
    }
    const isUrlChange = lastUrlRef.current !== url;
    lastUrlRef.current = url;
    return startApiEffect<T>(url, isUrlChange, pollMs, {
      setData,
      setError,
      setLoading,
    });
  }, [url, pollMs, nonce, refreshTick]);

  const reload = useCallback(() => setNonce((value) => value + 1), []);
  return { data, error, loading, reload };
}

/** Positions the browser back/forward friendly hash route. */
export function useHashRoute(): {
  path: string;
  navigate: (to: string) => void;
} {
  const [path, setPath] = useState(
    () => window.location.hash.replace(/^#/, "") || "/",
  );
  useEffect(() => {
    const onChange = () => {
      setPath(window.location.hash.replace(/^#/, "") || "/");
    };
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
  }, []);
  const navigate = useCallback((to: string) => {
    window.location.hash = to;
  }, []);
  return { path, navigate };
}

/** Splits a route path into pathname and decoded segments. */
export function routeSegments(path: string): string[] {
  const clean = path.split("?")[0] ?? "/";
  return clean
    .split("/")
    .filter((part) => part !== "")
    .map((part) => {
      try {
        return decodeURIComponent(part);
      } catch {
        return part;
      }
    });
}

/** Filters a local list with the shared search grammar and exposes syntax errors. */
export function useLocalFilter<T>(
  items: readonly T[] | undefined,
  query: string,
): { items: T[]; error?: string } {
  return useMemo(() => {
    try {
      return { items: filterItems(items ?? [], query) };
    } catch (err) {
      const message =
        err instanceof QueryError || err instanceof Error
          ? err.message
          : String(err);
      return { items: [], error: message };
    }
  }, [items, query]);
}

/** Delays a rapidly changing value (search boxes) before fetching. */
export function useDebounced<T>(value: T, delayMs: number): T {
  const [delayed, setDelayed] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDelayed(value), delayMs);
    return () => clearTimeout(timer);
  }, [value, delayMs]);
  return delayed;
}

/** Builds an API URL with an optional query string parameter. */
export function apiUrl(path: string, query?: string): string {
  const trimmed = query?.trim() ?? "";
  return trimmed === "" ? path : `${path}?q=${encodeURIComponent(trimmed)}`;
}
