/**
 * Dispositions for the scale fixture, applied to specs before records are
 * materialized: folds into open tasks (task `concerns:` cites), PM
 * stale-close holds with raising-seq watermarks, `debtClosed` entries on the
 * late architect records, and — for closed history only — merged-owner folds
 * (owner merged after the last raise, never a raiser) with hold fallback.
 * The funnel reads exactly these inputs, so "undisposed" counts are real.
 */

import type { Hold } from "../../src/kernel/mailbox/types.js";
import {
  fingerprintIndex,
  shuffled,
  type BuiltTask,
  type Spec,
} from "./scale-model.js";

/** Applies dispositions over ordered specs; mutates task files and outcomes. */
export function applyDispositions(
  rngs: { base: () => number; hist: () => number },
  specs: readonly Spec[],
  baseCount: number,
  built: readonly BuiltTask[],
  histArchitect: Spec | undefined,
): Hold[] {
  const holds: Hold[] = [];
  const taskConcerns = new Map<string, Set<string>>();
  const foldInto = (slug: string, key: string) => {
    const set = taskConcerns.get(slug) ?? new Set<string>();
    set.add(key);
    taskConcerns.set(slug, set);
  };
  const { byKey, debtFirstId } = fingerprintIndex(specs);
  const entries = [...byKey.entries()];
  const base = entries.filter(
    ([, info]) => Math.max(...info.seqs) <= baseCount,
  );
  const hist = entries.filter(([, info]) => Math.max(...info.seqs) > baseCount);
  const openOwners = built
    .filter(
      (b) =>
        b.group === "ready" || b.group === "pending" || b.group === "parked",
    )
    .map((b) => b.file.slug);

  const nonDebt = shuffled(
    rngs.base,
    base.filter(([, i]) => i.kind !== "debt"),
  );
  const foldCount = Math.floor(nonDebt.length * 0.52);
  const holdCount = Math.floor(nonDebt.length * 0.2);
  nonDebt.slice(0, foldCount).forEach(([key], i) => {
    foldInto(openOwners[i % openOwners.length]!, key);
  });
  for (const [key, info] of nonDebt.slice(foldCount, foldCount + holdCount)) {
    holds.push({
      steer: key,
      slugs: [],
      goal: true,
      closed: "stale after review",
      closedSeq: Math.max(...info.seqs),
    });
  }

  const debtInfos = base.filter(([, i]) => i.kind === "debt");
  const debtTexts = shuffled(rngs.base, [
    ...new Set(debtInfos.map(([, i]) => i.text)),
  ]);
  const debtByIdentity = new Map(debtInfos.map(([, i]) => [i.text, i]));
  const closeCount = Math.floor(debtTexts.length * 0.55);
  const foldDebtCount = Math.floor(debtTexts.length * 0.25);
  const closedEntries = debtTexts.slice(0, closeCount).flatMap((text) =>
    debtByIdentity.get(text)!.ingestIds.map((id) => ({
      id,
      reason: "closed by synthetic history",
    })),
  );
  debtTexts.slice(closeCount, closeCount + foldDebtCount).forEach((text, i) => {
    foldInto(openOwners[i % openOwners.length]!, debtFirstId.get(text)!);
  });
  const lateArchitects = specs
    .slice(0, baseCount)
    .filter((s) => s.step === "architect")
    .slice(-2);
  closedEntries.forEach((entry, i) => {
    const target = lateArchitects[i % lateArchitects.length]!;
    target.outcome!.debtClosed = [...(target.outcome!.debtClosed ?? []), entry];
  });

  if (histArchitect) {
    const mergeSeq: [string, number][] = [];
    specs.forEach((spec, i) => {
      if (
        (spec.step === "merge" || spec.step === "finish") &&
        spec.ok &&
        spec.slug?.startsWith("scale-hist")
      ) {
        mergeSeq.push([spec.slug, i + 1]);
      }
    });
    mergeSeq.sort((a, b) => a[1] - b[1]);
    shuffled(
      rngs.hist,
      hist.filter(([, i]) => i.kind !== "debt"),
    ).forEach(([key, info], i) => {
      const maxSeq = Math.max(...info.seqs);
      const owner =
        i % 2 === 0
          ? mergeSeq.find(
              ([slug, seq]) => seq > maxSeq && !info.slugs.includes(slug),
            )?.[0]
          : undefined;
      if (owner) foldInto(owner, key);
      else {
        holds.push({
          steer: key,
          slugs: [],
          goal: true,
          closed: "stale after review",
          closedSeq: maxSeq,
        });
      }
    });
    histArchitect.outcome!.debtClosed = hist
      .filter(([, i]) => i.kind === "debt")
      .flatMap(([, i]) =>
        i.ingestIds.map((id) => ({
          id,
          reason: "closed in synthetic history",
        })),
      );
  }

  const files = new Map(built.map((b) => [b.file.slug, b.file]));
  for (const [slug, keys] of taskConcerns) {
    const file = files.get(slug);
    if (file) file.concerns = [...keys].sort();
  }
  return holds;
}
