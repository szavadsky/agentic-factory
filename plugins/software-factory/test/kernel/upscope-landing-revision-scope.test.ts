/**
 * Landing files the upscope remainder only for a raise in the task's live
 * brief revision: a raise recorded against a brief a later revision replaced
 * is stale at the same landing round, while a current-revision raise — and
 * any raise of a task that never revised — still files its remainder.
 */

import { afterEach, describe, expect, it } from "bun:test";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import {
  recordUpscopeRemainder,
  UPSCOPE_CONCERN_STEP,
} from "../../src/kernel/integrate/upscope-concern.js";
import type { KernelRuntime, StepRecord } from "../../src/kernel/types.js";
import { setupAgentRuntime } from "./agent-runtime-fixtures.js";
import { task } from "./helpers.js";
import { outcome } from "./test-env.js";

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) {
    removeTreeSync(dirs.pop()!);
  }
});

async function runtime(): Promise<KernelRuntime> {
  const { root, runtime: env } = await setupAgentRuntime(
    "factory-upscope-landing-",
  );
  dirs.push(root);
  return env;
}

/** One agent implement record ending `upscope` with `summary`, in `revision`. */
async function raise(
  runtime: KernelRuntime,
  slug: string,
  round: number,
  revision: number,
  summary: string,
): Promise<void> {
  await runtime.store.appendRecord(
    {
      iteration: 1,
      slug,
      step: "implement",
      round,
      actor: "agent",
      alias: "implementer",
      model: { id: "fake" },
      revision,
    },
    {
      ok: true,
      outcome: outcome({
        ending: { ending: "integrate", upscope: summary },
        summary,
      }),
    },
  );
}

/** The script park a revision bump follows, recorded under `revision`. */
async function park(
  runtime: KernelRuntime,
  slug: string,
  revision: number,
): Promise<void> {
  await runtime.store.appendRecord(
    {
      iteration: 1,
      slug,
      step: "park",
      round: 1,
      actor: "script",
      revision,
    },
    { ok: true, outcome: outcome({ summary: "parked" }) },
  );
}

/** Lands `revision` of solo at `round`; returns the remainder records filed. */
async function landRemainders(
  runtime: KernelRuntime,
  revision: number,
  round: number,
): Promise<StepRecord[]> {
  await recordUpscopeRemainder(runtime, task("solo", { revision }), 1, round);
  const records = await runtime.store.listRecords();
  return records.filter(
    (rec) => rec.slug === "solo" && rec.step === UPSCOPE_CONCERN_STEP,
  );
}

describe("upscope landing remainder revision scope", () => {
  it("files no remainder for a raise from a brief a later revision replaced, landing at the same round", async () => {
    const env = await runtime();
    await raise(env, "solo", 1, 0, "seam of the replaced brief");
    await park(env, "solo", 0);
    const remainders = await landRemainders(env, 1, 1);
    expect(remainders).toHaveLength(0);
  });

  it("still files a raise in the current revision at landing", async () => {
    const env = await runtime();
    await raise(env, "solo", 1, 0, "seam of the replaced brief");
    await park(env, "solo", 0);
    await raise(env, "solo", 1, 1, "seam of the current brief");
    const remainders = await landRemainders(env, 1, 1);
    expect(remainders).toHaveLength(1);
    expect(remainders[0]?.outcome?.concerns[0]?.text).toBe(
      "upscope remainder for solo: seam of the current brief",
    );
  });

  it("keeps filing for a task that never revised", async () => {
    const env = await runtime();
    await raise(env, "solo", 1, 0, "seam of the only brief");
    const remainders = await landRemainders(env, 0, 1);
    expect(remainders).toHaveLength(1);
    expect(remainders[0]?.outcome?.concerns[0]?.text).toBe(
      "upscope remainder for solo: seam of the only brief",
    );
  });

  it("keeps an earlier round's raise stale at a later landing round", async () => {
    const env = await runtime();
    await raise(env, "solo", 1, 0, "seam of the replaced brief");
    await park(env, "solo", 0);
    await raise(env, "solo", 1, 1, "seam of the current brief");
    const remainders = await landRemainders(env, 1, 2);
    expect(remainders).toHaveLength(0);
  });

  it("is not hidden by another task's park at an older revision", async () => {
    const env = await runtime();
    await raise(env, "solo", 1, 1, "seam of the current brief");
    await park(env, "other", 0);
    const remainders = await landRemainders(env, 1, 1);
    expect(remainders).toHaveLength(1);
  });
});
