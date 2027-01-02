import { describe, expect, it } from "bun:test";
import {
  iterationSubscriptionUse,
  launchBoundCause,
} from "../../src/kernel/launch-bounds.js";
import type { AliasConfig, KernelRuntime } from "../../src/kernel/types.js";
import { attempt } from "../helpers/usage.js";
import { rec } from "../kernel/helpers.js";

describe("CLI launch subscription accounting", () => {
  function subscriptionRuntime(
    aliases: Record<string, AliasConfig>,
    subscriptionUse: number,
  ): KernelRuntime {
    const runtime = {
      limits: { subscriptionUse },
      configs: { run: { aliases } },
    };
    return runtime as unknown as KernelRuntime;
  }

  // Two fallback aliases reach `shared`, so the ladder names its harness and
  // model twice and only the first copy carries the pool.
  const repeated: Record<string, AliasConfig> = {
    implementer: {
      harness: "fake",
      model: "impl",
      fallbacks: [{ alias: "impl-a" }, { alias: "impl-b" }],
    },
    "impl-a": {
      harness: "fake",
      model: "impl-a",
      fallbacks: [{ alias: "shared" }],
    },
    "impl-b": {
      harness: "fake",
      model: "impl-b",
      fallbacks: [{ alias: "shared" }],
    },
    shared: { harness: "fake", model: "shared", subscription: "pool" },
  };

  it("counts two fallback aliases reaching one alias as at base", async () => {
    const records = [
      rec(1, {
        alias: "implementer",
        attempts: [
          attempt("shared", { kind: "done" }),
          attempt("impl-a", { kind: "done" }),
          attempt("shared", { kind: "done" }),
        ],
      }),
    ];
    const tripped = await launchBoundCause({
      runtime: subscriptionRuntime(repeated, 2),
      records,
    });
    expect(tripped?.detail).toContain(
      "launch subscription-use limit 2 reached (used 2)",
    );
    const slack = await launchBoundCause({
      runtime: subscriptionRuntime(repeated, 3),
      records,
    });
    expect(slack).toBeUndefined();
  });

  it("keeps the first leg's pool when the ladder repeats a harness and model", async () => {
    const shadowed: Record<string, AliasConfig> = {
      implementer: {
        harness: "fake",
        model: "impl",
        fallbacks: [{ model: "shared" }, { alias: "pooled" }],
      },
      pooled: { harness: "fake", model: "shared", subscription: "pool" },
    };
    const records = [
      rec(1, {
        alias: "implementer",
        attempts: [attempt("shared", { kind: "done" })],
      }),
    ];
    const result = await launchBoundCause({
      runtime: subscriptionRuntime(shadowed, 1),
      records,
    });
    expect(result).toBeUndefined();
  });

  it("counts a record whose alias the config no longer has as none", async () => {
    const aliases: Record<string, AliasConfig> = {
      implementer: { harness: "fake", model: "impl", subscription: "pool" },
    };
    const stale = [rec(1, { alias: "retired" })];
    const unrouted = await launchBoundCause({
      runtime: subscriptionRuntime(aliases, 1),
      records: stale,
    });
    expect(unrouted).toBeUndefined();
    const live = [rec(1, { alias: "implementer", model: { id: "impl" } })];
    const tripped = await launchBoundCause({
      runtime: subscriptionRuntime(aliases, 1),
      records: live,
    });
    expect(tripped?.detail).toContain("limit 1 reached (used 1)");
  });

  it("counts one iteration's subscription calls with the launch ladder accounting", () => {
    const records = [
      rec(1, {
        iteration: 1,
        alias: "implementer",
        attempts: [
          attempt("shared", { kind: "done" }),
          attempt("impl-a", { kind: "done" }),
          attempt("shared", { kind: "done" }),
        ],
      }),
      rec(2, {
        iteration: 1,
        alias: "implementer",
        endedAt: undefined,
        attempts: [attempt("shared", { kind: "done" })],
      }),
      rec(3, {
        iteration: 2,
        alias: "implementer",
        attempts: [attempt("shared", { kind: "done" })],
      }),
    ];
    expect(iterationSubscriptionUse(records, 1, repeated)).toBe(2);
    expect(iterationSubscriptionUse(records, 2, repeated)).toBe(1);
    expect(iterationSubscriptionUse(records, 3, repeated)).toBe(0);
  });
});
