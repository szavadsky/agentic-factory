/**
 * Recording and plan-checker decision settlement for rejected PM task edits.
 */

import { errorMessage } from "../../core/text.js";
import { formatStop, infraCause, makeCause } from "../cause.js";
import type { TurnTarget } from "../flow-context.js";
import { scriptMeta } from "../record.js";
import type {
  KernelRuntime,
  Outcome,
  PmItemDecision,
  State,
  StepRecord,
  TaskFile,
} from "../types.js";
import {
  decidedPmItems,
  formatRejectedPmItems,
  partitionItemRejections,
  restoreRejectedItems,
} from "./item-reject.js";
import type {
  DeriveItemStepResult,
  PendingItemReject,
} from "./item-reject-types.js";
import { restoreTasks } from "./reconcile.js";
import { scopeEpic } from "./scope.js";
import type { PmRung, PmScope, PmTurnSetup } from "./types.js";

/** Script step recording the resolution or checker decision for rejected PM items. */
export const PM_ITEM_DECISION_STEP = "pm-item-decision";

/** Records a per-item PM rejection with `pmItems` marked open. */
export async function recordItemRejection(
  runtime: KernelRuntime,
  opts: {
    iteration: number;
    round: number;
    items: readonly PmItemDecision[];
    restoredFiles: readonly string[];
    scope?: PmScope;
  },
): Promise<string[]> {
  const detail = [
    ...opts.items.flatMap((item) => item.findings),
    ...(opts.restoredFiles.length > 0
      ? [`restored: ${opts.restoredFiles.join(", ")}`]
      : []),
  ];
  const epic = scopeEpic(opts.scope ?? { kind: "goal" });
  await runtime.store.appendRecord(
    scriptMeta(opts.iteration, "pm-validate", {
      round: opts.round,
      ...(epic ? { architect: epic } : {}),
    }),
    {
      ok: false,
      cause: makeCause("invalid-outcome", detail.join("; ")),
      pmItems: [...opts.items],
    },
  );
  return detail;
}

/** Records resolution or checker decision entries on `pm-item-decision`. */
export async function recordItemDecisions(
  runtime: KernelRuntime,
  opts: {
    iteration: number;
    round: number;
    items: readonly PmItemDecision[];
    ok: boolean;
    summary: string;
    scope?: PmScope;
  },
): Promise<void> {
  const epic = scopeEpic(opts.scope ?? { kind: "goal" });
  await runtime.store.appendRecord(
    scriptMeta(opts.iteration, PM_ITEM_DECISION_STEP, {
      round: opts.round,
      ...(epic ? { architect: epic } : {}),
    }),
    {
      ok: opts.ok,
      cause: makeCause("note", opts.summary),
      pmItems: [...opts.items],
    },
  );
}

/**
 * Hands rejected PM items (after the PM's one answer) to the plan checker and
 * records its decision. If the checker cannot run (throws, infra stop, no
 * outcome, non-done status, or missing `planCheck`), records `checker-unavailable`
 * so the items remain open for the next PM turn.
 */
export async function decideRejectedItems(
  runtime: KernelRuntime,
  opts: {
    iteration: number;
    round: number;
    state: State;
    items: readonly PmItemDecision[];
    scope?: PmScope;
  },
): Promise<PmItemDecision[]> {
  if (opts.items.length === 0) return [];
  const epic = scopeEpic(opts.scope ?? { kind: "goal" });
  try {
    const { planChecksSinceConsult, runPlanCheck } = await import(
      "../plan-check.js"
    );
    const records = await runtime.store.listRecords();
    const checkRound = planChecksSinceConsult(records, epic).length + 1;
    const turn = await runPlanCheck(runtime, {
      iteration: opts.iteration,
      round: checkRound,
      state: opts.state,
      ...(epic ? { epic } : {}),
      rejectedItems: opts.items,
      origin: "item-reject",
    });
    if (turn.infra || turn.verdict === "not run") {
      const reason = turn.infra
        ? infraCause(turn.infra)
        : (turn.reason ?? turn.outcome?.summary ?? "plan checker did not run");
      return await recordUnavailable(runtime, opts, reason);
    }
    const planCheck =
      turn.outcome?.status === "done" ? turn.outcome.planCheck : undefined;
    if (!planCheck) {
      const reason =
        turn.outcome?.summary || "plan checker returned no valid decision";
      return await recordUnavailable(runtime, opts, reason);
    }
    const decided: PmItemDecision[] = opts.items.map((item) => {
      const evidence = planCheck.evidence.find((e) => e.item === item.slug);
      const followUp = planCheck.followUps.find((f) => f.slug === item.slug);
      const reason =
        evidence?.evidence ?? followUp?.reason ?? turn.outcome!.summary;
      return {
        ...item,
        status: "decided",
        verdict: planCheck.verdict,
        reason,
      };
    });
    await recordItemDecisions(runtime, {
      iteration: opts.iteration,
      round: opts.round,
      items: decided,
      ok: true,
      summary: `plan checker decided ${decided.map((i) => `${i.slug}=${i.verdict}`).join(", ")}`,
      scope: opts.scope,
    });
    return decided;
  } catch (err) {
    return await recordUnavailable(runtime, opts, errorMessage(err));
  }
}

async function recordUnavailable(
  runtime: KernelRuntime,
  opts: {
    iteration: number;
    round: number;
    items: readonly PmItemDecision[];
    scope?: PmScope;
  },
  reason: string,
): Promise<PmItemDecision[]> {
  const unavailable: PmItemDecision[] = opts.items.map((item) => ({
    ...item,
    status: "checker-unavailable",
    reason,
  }));
  await recordItemDecisions(runtime, {
    iteration: opts.iteration,
    round: opts.round,
    items: unavailable,
    ok: false,
    summary: `plan checker unavailable (${reason}); item(s) remain open for the next PM turn: ${unavailable.map((i) => i.slug).join(", ")}`,
    scope: opts.scope,
  });
  return unavailable;
}

/**
 * Settles the PM's one answer turn against `pending`: items the PM fixed are
 * recorded `resolved`; items still unfixed (or newly rejected on the answer
 * turn) go to the plan checker with `pmAnswer`.
 */
export async function settleItemAnswer(
  runtime: KernelRuntime,
  opts: {
    iteration: number;
    round: number;
    state: State;
    pending: PendingItemReject;
    texts: ReadonlyMap<string, string>;
    pmAnswer: string;
    stillInvalid?: readonly PmItemDecision[];
    scope?: PmScope;
  },
): Promise<void> {
  const invalidBySlug = new Map(
    (opts.stillInvalid ?? []).map((item) => [item.slug, item]),
  );
  const resolved: PmItemDecision[] = [];
  const toDecide = new Map<string, PmItemDecision>();
  for (const item of opts.pending.items) {
    const again = invalidBySlug.get(item.slug);
    if (again) {
      toDecide.set(item.slug, { ...again, pmAnswer: opts.pmAnswer });
      continue;
    }
    const after = opts.texts.get(item.slug);
    const reverted = opts.pending.revertedTexts.get(item.slug);
    if (after !== undefined && after !== reverted) {
      resolved.push({ ...item, status: "resolved", pmAnswer: opts.pmAnswer });
    } else {
      toDecide.set(item.slug, { ...item, pmAnswer: opts.pmAnswer });
    }
  }
  for (const item of opts.stillInvalid ?? []) {
    if (!toDecide.has(item.slug)) {
      toDecide.set(item.slug, { ...item, pmAnswer: opts.pmAnswer });
    }
  }
  if (resolved.length > 0) {
    await recordItemDecisions(runtime, {
      iteration: opts.iteration,
      round: opts.round,
      items: resolved,
      ok: true,
      summary: `PM resolved rejected item(s): ${resolved.map((i) => i.slug).join(", ")}`,
      scope: opts.scope,
    });
  }
  if (toDecide.size > 0) {
    await decideRejectedItems(runtime, {
      iteration: opts.iteration,
      round: opts.round,
      state: opts.state,
      items: [...toDecide.values()].sort((a, b) =>
        a.slug.localeCompare(b.slug),
      ),
      scope: opts.scope,
    });
  }
}

function priorOpenPending(
  priorOpen: readonly PmItemDecision[],
  taskSnapshot: ReadonlyMap<string, string>,
): PendingItemReject {
  return {
    items: [...priorOpen],
    dependentKeys: new Set<string>(),
    revertedTexts: new Map(
      priorOpen.map((item) => [item.slug, taskSnapshot.get(item.slug)]),
    ),
  };
}

/**
 * Handles the clean branch of one derive rung: settles any pending item answer
 * or carried-over items through the answer path.
 */
export async function settleCleanItems(
  runtime: KernelRuntime,
  input: {
    iteration: number;
    round: number;
    state: State;
    setup: PmTurnSetup;
    pendingReject: PendingItemReject | undefined;
    priorOpen: readonly PmItemDecision[];
    texts: ReadonlyMap<string, string>;
    pmAnswer: string;
  },
): Promise<void> {
  if (input.pendingReject) {
    await settleItemAnswer(runtime, {
      iteration: input.iteration,
      round: input.round,
      state: input.state,
      pending: input.pendingReject,
      texts: input.texts,
      pmAnswer: input.pmAnswer,
      scope: input.setup.scope,
    });
  } else if (input.priorOpen.length > 0) {
    await settleItemAnswer(runtime, {
      iteration: input.iteration,
      round: input.round,
      state: input.state,
      pending: priorOpenPending(input.priorOpen, input.setup.taskSnapshot),
      texts: input.texts,
      pmAnswer: input.pmAnswer,
      scope: input.setup.scope,
    });
  }
}

/** Computes the baseline keys and repair prompt for one derive rung. */
export function deriveItemRungContext(
  setup: PmTurnSetup,
  round: number,
  pendingReject: PendingItemReject | undefined,
  priorOpen: readonly PmItemDecision[],
): { baselineKeys: ReadonlySet<string>; repair: string | undefined } {
  const baselineKeys = pendingReject
    ? new Set([...setup.baselineKeys, ...pendingReject.dependentKeys])
    : setup.baselineKeys;
  const repair = pendingReject
    ? formatRejectedPmItems(pendingReject.items, true)
    : round === 1 && priorOpen.length > 0
      ? formatRejectedPmItems(priorOpen, false)
      : undefined;
  return { baselineKeys, repair };
}

/**
 * Handles per-item rejection for one derive rung when valid edits stand beside
 * invalid item(s), or when settling the PM's single answer turn.
 */
export async function settleDeriveItemOutcome(
  runtime: KernelRuntime,
  input: {
    iteration: number;
    round: number;
    state: State;
    setup: PmTurnSetup;
    target: TurnTarget;
    outcome: Outcome | undefined;
    record: StepRecord;
    introduced: readonly string[];
    findingSlugs: ReadonlyMap<string, string[]>;
    texts: ReadonlyMap<string, string>;
    tasks: readonly TaskFile[];
    pendingReject: PendingItemReject | undefined;
    priorOpen: readonly PmItemDecision[];
    rungs: PmRung[];
  },
): Promise<DeriveItemStepResult> {
  const { outcome, introduced, pendingReject, priorOpen, setup } = input;
  if (outcome?.status === "done" && introduced.length > 0) {
    const partition = partitionItemRejections({
      introduced,
      findingSlugs: input.findingSlugs,
      taskSnapshot: setup.taskSnapshot,
      texts: input.texts,
      tasks: input.tasks,
    });
    const decided = decidedPmItems(
      (await runtime.store.listRecords()).filter(
        (r) => r.architect === scopeEpic(input.setup.scope),
      ),
    );
    const carried = [
      ...priorOpen,
      ...decided.filter((item) => {
        const current = partition.findingsBySlug.get(item.slug);
        return (
          current !== undefined &&
          current.every((finding) => item.findings.includes(finding))
        );
      }),
    ];
    const carriedSlugs = new Set(carried.map((item) => item.slug));
    // Carried-over missing bullets (open or checker-decided) keep firing
    // missingBulletFindings on the next turn's round 1; settle them with the
    // checker instead of exhausting the retry ladder. Decided items are
    // re-sent by name.
    const retryOfCarried =
      pendingReject === undefined &&
      input.round === 1 &&
      partition.kept.size === 0 &&
      carriedSlugs.size > 0 &&
      partition.rejectedSlugs.every((slug) => carriedSlugs.has(slug));
    if (
      partition.unattributable.length === 0 &&
      partition.rejectedSlugs.length > 0 &&
      (partition.kept.size > 0 || pendingReject !== undefined || retryOfCarried)
    ) {
      const restoredFiles = await restoreRejectedItems(
        runtime,
        setup.taskSnapshot,
        partition.kept,
      );
      const items: PmItemDecision[] = partition.rejectedSlugs.map((slug) => ({
        slug,
        findings: partition.findingsBySlug.get(slug) ?? [],
        status: "open",
      }));
      const detail = await recordItemRejection(runtime, {
        iteration: input.iteration,
        round: input.round,
        items,
        restoredFiles,
        scope: setup.scope,
      });
      input.rungs.push({
        round: input.round,
        alias: input.target.alias,
        model: input.target.model.id,
        failure: detail.join("; "),
      });
      if (!pendingReject && !retryOfCarried) {
        const revertedTexts = new Map(
          partition.rejectedSlugs.map((slug) => [
            slug,
            setup.taskSnapshot.get(slug),
          ]),
        );
        return {
          kind: "retry",
          pending: {
            items,
            dependentKeys: partition.dependentKeys,
            revertedTexts,
          },
          failure: detail,
        };
      }
      await settleItemAnswer(runtime, {
        iteration: input.iteration,
        round: input.round,
        state: input.state,
        pending:
          pendingReject ??
          priorOpenPending(
            carried.filter((item) =>
              partition.rejectedSlugs.includes(item.slug),
            ),
            setup.taskSnapshot,
          ),
        texts: input.texts,
        pmAnswer: outcome.summary,
        stillInvalid: items,
        scope: setup.scope,
      });
      return { kind: "accept", outcome };
    }
  }
  if (pendingReject && input.record.stop?.kind !== "infra") {
    const pmAnswer = outcome?.summary || formatStop(input.record.stop);
    await restoreTasks(runtime, setup.taskSnapshot);
    await settleItemAnswer(runtime, {
      iteration: input.iteration,
      round: input.round,
      state: input.state,
      pending: pendingReject,
      texts: await runtime.store.tasks.texts(),
      pmAnswer,
      scope: setup.scope,
    });
    return {
      kind: "accept",
      outcome: outcome ?? {
        status: "done",
        summary: pmAnswer,
        concerns: [],
        forward: [],
      },
    };
  }
  return { kind: "not-handled" };
}
