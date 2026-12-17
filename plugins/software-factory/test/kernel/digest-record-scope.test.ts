import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness } from "../../src/harness/fake/index.js";
import { writeLaunchDigest } from "../../src/kernel/digest.js";
import { writePriceCache } from "../../src/kernel/openrouter.js";
import type { PriceTable } from "../../src/kernel/pricing.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { usage } from "../helpers/usage.js";
import { digestCostRows, runtimeFor } from "./digest-fixtures.js";

const TEST_TIMEOUT_MS = 120_000;

const PRICES: PriceTable = {
  "paid/one": { input: 4, cachedInput: 0.2, output: 20, reasoning: 20 },
  "paid/two": { input: 1, cachedInput: 0.1, output: 5, reasoning: 5 },
};

/** Mixed prior iterations with a retry, compactions, an unpriced turn and out-of-cut records. */
async function seedMixedLaunch(runtime: KernelRuntime): Promise<void> {
  await runtime.store.ensureLayout();
  await runtime.store.appendRecord(
    {
      iteration: 1,
      slug: "a",
      step: "implement",
      round: 1,
      actor: "agent",
      alias: "implementer",
      model: { id: "paid/one" },
    },
    {
      // The full attempts list replaces both usage and the top-level last call.
      usage: usage({ in: 7 }),
      transcript: "/sessions/previous/implement.jsonl",
      attempts: [
        {
          model: { id: "paid/one" },
          stop: { kind: "infra", cause: "quota" },
          usage: usage({ in: 1_000_000 }),
        },
        {
          model: { id: "paid/two" },
          stop: { kind: "done" },
          usage: usage({ in: 500_000, out: 100_000 }),
        },
      ],
    },
  );
  await runtime.store.appendRecord(
    {
      iteration: 2,
      step: "architect",
      round: 1,
      actor: "agent",
      alias: "architect",
      model: { id: "paid/one" },
    },
    {
      usage: usage({ in: 250_000 }),
      compactUsage: usage({ cacheRead: 8_000, out: 400 }),
    },
  );
  await runtime.store.appendRecord(
    {
      iteration: 2,
      step: "architect-compact",
      round: 1,
      actor: "script",
    },
    {
      model: { id: "paid/one" },
      compactUsage: usage({ cacheRead: 8_000, out: 400 }),
    },
  );
  await runtime.store.appendRecord(
    {
      iteration: 2,
      slug: "a",
      step: "review",
      round: 1,
      actor: "agent",
      alias: "reviewer",
      model: { id: "mystery/model" },
    },
    // A harness zero on an unknown model is unreported spend, not $0.
    { usage: usage({ in: 10, costUsd: 0 }) },
  );
  await runtime.store.appendRecord(
    { iteration: 3, step: "checks", round: 1, actor: "script" },
    { transcript: "/sessions/previous/checks.jsonl" },
  );
  await runtime.store.startRecord({
    iteration: 2,
    slug: "b",
    step: "implement",
    round: 1,
    actor: "agent",
    alias: "implementer-pending",
    model: { id: "paid/one" },
  });
  await runtime.store.appendRecord(
    {
      iteration: 4,
      slug: "a",
      step: "implement",
      round: 1,
      actor: "agent",
      alias: "current-alias",
      model: { id: "paid/one" },
    },
    {
      usage: usage({ in: 1_000_000 }),
      transcript: "/sessions/current/implement.jsonl",
    },
  );
  await runtime.store.startRecord({
    iteration: 4,
    slug: "a",
    step: "review",
    round: 1,
    actor: "agent",
    alias: "current-pending",
    model: { id: "paid/one" },
  });
}

describe("digest record scope", () => {
  it(
    "uses one ended prior-iteration cut for counts, rows, transcripts and totals",
    async () => {
      const root = makeTmp("factory-digest-scope-");
      const fake = new FakeHarness({ id: "fake" });
      const runtime = runtimeFor(fake, root);
      writePriceCache(path.join(root, "price-cache.json"), PRICES);
      try {
        await seedMixedLaunch(runtime);
        const records = await runtime.store.listRecords();
        fake.scriptResult({});

        const rel = await writeLaunchDigest(runtime, 4, records);
        expect(rel).toBe("iterations/4/digest.md");
        const digest = fs.readFileSync(
          path.join(runtime.store.goalDir, rel!),
          "utf8",
        );

        expect(digest).toContain("launch: previous-launch-before-4");
        expect(digest).toContain("records: 5");
        expect(digest).toContain("scope: ended records before iteration 4");
        expect(digest).toContain(
          "| architect | - | 0 | 0 | 8000 | 400 | $0.0096 |",
        );
        expect(digest).toContain(
          "| architect | architect | 1 | 250000 | 8000 | 400 | $1.0096 |",
        );
        expect(digest).toContain(
          "| implementer | implementer | 1 | 1500000 | 0 | 100000 | $5.0000 |",
        );
        expect(digest).toContain(
          "| reviewer | reviewer | 1 | 10 | 0 | 0 | unknown (1 unpriced turn) |",
        );
        expect(digest).toContain("- turns: 3");
        expect(digest).toContain(
          "- input: 1750010; cached: 16000; output: 100800",
        );
        expect(digest).toContain("- cost: $6.0192 (partial; 1 unpriced turn)");
        expect(digestCostRows(digest)).toHaveLength(4);

        expect(digest).toContain("/sessions/previous/implement.jsonl");
        expect(digest).toContain("/sessions/previous/checks.jsonl");
        expect(digest).not.toContain("/sessions/current/implement.jsonl");
        expect(digest).not.toContain("current-alias");
        expect(digest).not.toContain("implementer-pending");
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );

  it(
    "writes no digest when only unended or current-iteration records exist",
    async () => {
      const root = makeTmp("factory-digest-scope-");
      const runtime = runtimeFor(new FakeHarness({ id: "fake" }), root);
      try {
        await runtime.store.ensureLayout();
        await runtime.store.startRecord({
          iteration: 1,
          step: "architect",
          round: 1,
          actor: "agent",
          alias: "architect",
        });
        expect(
          await writeLaunchDigest(
            runtime,
            2,
            await runtime.store.listRecords(),
          ),
        ).toBeNull();
        await runtime.store.appendRecord(
          {
            iteration: 2,
            step: "implement",
            round: 1,
            actor: "agent",
            alias: "implementer",
          },
          { usage: usage({ in: 100 }) },
        );
        expect(
          await writeLaunchDigest(
            runtime,
            2,
            await runtime.store.listRecords(),
          ),
        ).toBeNull();
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
    TEST_TIMEOUT_MS,
  );
});
