/** Shared gates, waits and gated-turn scripts for the PM flight tests. */

import fs from "node:fs";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  type FakeTurnHandler,
  type FakeHarness,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { CONCERN_TEXT, recordRisk } from "./concern-fixtures.js";
import { task } from "./helpers.js";
import { whenTurn, writeTask } from "./s2-helpers.js";
import { outcome } from "./test-env.js";

export interface Gate {
  promise: Promise<void>;
  release: () => void;
}

export function makeGate(): Gate {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

/** Polls until `ready` holds or the budget runs out; returns whether it did. */
export async function waitUntil(
  ready: () => boolean,
  budgetMs = 45_000,
): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (ready()) return true;
    await sleep(10);
  }
  return ready();
}

export async function waitUntilAsync(
  ready: () => Promise<boolean>,
  budgetMs = 45_000,
): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (await ready()) return true;
    await sleep(25);
  }
  return ready();
}

/** The fast-path concern the gated PM turn judges: an anchor risk a pending dependent names. */
export async function raiseBlockingConcern(
  runtime: KernelRuntime,
): Promise<void> {
  await writeTask(runtime, task("blocked", { deps: ["anchor"] }));
  await recordRisk(runtime, "anchor", CONCERN_TEXT);
}

export function scriptGatedPm(
  harness: FakeHarness,
  gate: Gate,
  effect: () => Promise<void> | void,
): { count: number } {
  const calls = { count: 0 };
  harness.script(
    async (req, ctx) => {
      calls.count += 1;
      await gate.promise;
      await effect();
      ctx.writeOutcome(outcome({ summary: "forwarded the concern" }));
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }) },
  );
  return calls;
}

export function gatedImplement(
  gates: ReadonlyMap<string, Gate>,
  active: Set<string>,
  calls: string[],
): FakeTurnHandler {
  return async (req, ctx) => {
    const slug = path.basename(req.cwd!);
    calls.push(slug);
    active.add(slug);
    const gate = gates.get(slug);
    if (gate) await gate.promise;
    fs.writeFileSync(path.join(req.cwd!, `${slug}.txt`), `${slug}\n`, "utf8");
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: `${slug} implemented`,
        changeSummary: `add ${slug}.txt`,
      }),
    );
    return fakeTurnResult(req);
  };
}
