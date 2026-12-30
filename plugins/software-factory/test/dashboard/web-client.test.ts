import { describe, expect, it } from "bun:test";
import { startApiEffect } from "../../src/dashboard/web/client.js";

type DeferredResponse = {
  promise: Promise<Response>;
  resolve: (response: Response) => void;
  reject: (reason: unknown) => void;
};

function makeDeferred(): DeferredResponse {
  let resolve!: (response: Response) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<Response>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeApiState() {
  const state = {
    data: null as { goal: string } | null,
    error: null as string | null,
    loading: false,
  };
  return {
    state,
    callbacks: {
      setData: (value: { goal: string }) => {
        state.data = value;
      },
      setError: (value: string | null) => {
        state.error = value;
      },
      setLoading: (value: boolean) => {
        state.loading = value;
      },
    },
  };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

describe("dashboard API fetch effect", () => {
  it("settles loading when refresh interrupts an initial fetch and ignores late responses", async () => {
    const originalFetch = globalThis.fetch;
    const pending: DeferredResponse[] = [];
    globalThis.fetch = (async () => {
      const deferred = makeDeferred();
      pending.push(deferred);
      return deferred.promise;
    }) as unknown as typeof fetch;

    try {
      const failing = makeApiState();
      const cancelFirst = startApiEffect<{ goal: string }>(
        "/api/overview",
        true,
        undefined,
        failing.callbacks,
      );
      expect(pending).toHaveLength(1);
      expect(failing.state.loading).toBe(true);

      // Simulate Refresh while the initial request for the same URL is still pending.
      cancelFirst();
      const cancelSecond = startApiEffect<{ goal: string }>(
        "/api/overview",
        false,
        undefined,
        failing.callbacks,
      );
      expect(pending).toHaveLength(2);
      expect(failing.state.loading).toBe(true);

      pending[1]!.resolve(
        new Response(JSON.stringify({ message: "overview failed" }), {
          status: 500,
          headers: { "content-type": "application/json" },
        }),
      );
      await flush();
      expect(failing.state).toEqual({
        data: null,
        error: "overview failed",
        loading: false,
      });

      // A late response from the cancelled initial request must not overwrite state.
      pending[0]!.resolve(
        new Response(JSON.stringify({ goal: "stale-goal" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      await flush();
      expect(failing.state).toEqual({
        data: null,
        error: "overview failed",
        loading: false,
      });
      cancelSecond();

      // Also verify the replacement settles loading on success and stays loading while pending.
      const succeeding = makeApiState();
      const cancelThird = startApiEffect<{ goal: string }>(
        "/api/overview",
        true,
        undefined,
        succeeding.callbacks,
      );
      cancelThird();
      const cancelFourth = startApiEffect<{ goal: string }>(
        "/api/overview",
        false,
        undefined,
        succeeding.callbacks,
      );
      expect(pending).toHaveLength(4);

      pending[2]!.reject(new Error("late failure"));
      await flush();
      expect(succeeding.state).toEqual({
        data: null,
        error: null,
        loading: true,
      });

      pending[3]!.resolve(
        new Response(JSON.stringify({ goal: "fresh-goal" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
      await flush();
      expect(succeeding.state).toEqual({
        data: { goal: "fresh-goal" },
        error: null,
        loading: false,
      });
      cancelFourth();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
