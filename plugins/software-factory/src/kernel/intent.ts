import fs from "node:fs";
import path from "node:path";
import { git } from "../core/git/exec.js";
import { porcelainStatus } from "../core/git/status.js";
import { isOutageFault } from "../harness/fallback.js";
import { artifactSummary } from "./agent/prepared-context.js";
import { type AgentTurnResult, runAgentTurn } from "./agent.js";
import type { IntentChange } from "./context-pack.js";
import { boundaryTarget } from "./flow-context.js";
import { INTENT_FILE, readFile, settleIntent } from "./intent-settle.js";
import type { IntentTurn } from "./intent-settle-types.js";
import {
  checkoutSourceFile,
  linkedIntentSlugs,
  parseIntentSlugs,
  sourceReferenceTokens,
  unannotatedSections,
} from "./intent-slugs.js";
import type { IntentSourceFile } from "./intent-slugs-types.js";
import type { Steer } from "./mailbox.js";
import {
  classifyTurn,
  type OutageStop,
  outageStopOf,
  runWithOutageRetry,
} from "./outage-retry.js";
import { KERNEL_TURN_STEPS } from "./outcome.js";
import { kernelStepOutcomeSchema } from "./outcome-schemas.js";
import { INTENT_EDIT_RULE } from "./pm/rules.js";
import { recordDirName } from "./store.js";
import type { KernelRuntime, SteerRoute, StepRecord } from "./types.js";

/** The intent agent's record step; a steer id names a carried steer's record. */
const INTENT_STEP = "intent";

/**
 * The front's triage note: a bigger goal's intent carries no slug annotation,
 * so the architect has no per-slug delivery status to validate against it.
 */
const SLUG_TRIAGE_NOTE =
  "the goal intent carries no [[Slug]] annotations; add them in place";

/** The triage note for an intent: a partly annotated one names the sections to annotate. */
function triageNoteFor(intent: string): string {
  if (parseIntentSlugs(intent).length === 0) return SLUG_TRIAGE_NOTE;
  const named = unannotatedSections(intent)
    .map((heading) => `"${heading}"`)
    .join(", ");
  return `the goal intent has sections without a [[Slug]] annotation: ${named}; annotate each in place and keep the existing annotations`;
}

function intentPath(runtime: KernelRuntime): string {
  return path.join(runtime.store.goalDir, INTENT_FILE);
}

/** The tracked checkout file a backticked token names, or undefined. */
async function trackedSource(
  checkout: string,
  token: string,
): Promise<IntentSourceFile | undefined> {
  const found = checkoutSourceFile(checkout, token);
  if (found === undefined) return undefined;
  const listed = await git(
    checkout,
    ["ls-files", "--error-unmatch", "--", found.rel],
    { allowFail: true },
  );
  return listed.code === 0 ? found : undefined;
}

/**
 * The repo file a pointer note names as the intent's source of truth, or
 * undefined when the note is the intent itself. A note that carries a slug
 * annotation is the intent itself: a passing file mention never redirects
 * the turn. Otherwise only a backticked, tracked, checkout-relative path on
 * a line that calls it the source counts: a plain mention of another repo
 * file never redirects the intent turn.
 */
async function intentSource(
  runtime: KernelRuntime,
  note: string,
): Promise<IntentSourceFile | undefined> {
  if (parseIntentSlugs(note).length > 0) return undefined;
  const checkout = path.resolve(runtime.paths.goalCheckout);
  for (const token of sourceReferenceTokens(note)) {
    const source = await trackedSource(checkout, token);
    if (source !== undefined) return source;
  }
  return undefined;
}

function latestIntentRecord(
  records: readonly StepRecord[],
  steerId: string,
): StepRecord | undefined {
  return records
    .filter(
      (record) =>
        record.actor === "agent" &&
        record.step === INTENT_STEP &&
        record.slug === steerId &&
        record.endedAt,
    )
    .sort((a, b) => a.seq - b.seq)
    .at(-1);
}

/** What one intent-agent turn carries: a routed steer, or the front's triage note. */
interface IntentTurnRequest {
  /** The steer id; absent on a triage turn, which is neither a task nor a steer. */
  slug?: string;
  /** The routed steer; absent on a triage turn. */
  steer?: Steer;
  /** The triage note for the intent text; absent when carrying a steer. */
  triageNote?: (intent: string) => string;
}

/**
 * One intent turn with the configured intent agent: it preserves the owner's
 * wording, consolidates superseded text and adds no interpretation. When the
 * goal note carries no slug annotation and points at a tracked repo file as
 * the intent's source of truth, the turn edits that file and consolidates it
 * on the goal branch; the note stays untouched. A triage turn adds slug
 * annotations in place instead of carrying a steer, and runs on an intent with
 * no annotation or with an unannotated slice beside annotated siblings. A
 * turn that delivers `done` must have changed the intent; the reminder asks
 * it again, and a still-unchanged outcome fails.
 */
async function runIntentTurn(
  runtime: KernelRuntime,
  iteration: number,
  request: IntentTurnRequest,
): Promise<AgentTurnResult | undefined> {
  const annotate = request.triageNote !== undefined;
  const notePath = intentPath(runtime);
  const noteBefore = annotate
    ? readFile(notePath)
    : fs.readFileSync(notePath, "utf8");
  // A goal with no intent page has nothing to annotate.
  if (noteBefore === null) return undefined;
  const source = await intentSource(runtime, noteBefore);
  const file = source?.abs ?? notePath;
  const before = fs.readFileSync(file, "utf8");
  const linked =
    source !== undefined
      ? linkedIntentSlugs(
          file,
          path.resolve(runtime.paths.goalCheckout),
          before,
        )
      : undefined;
  const linkedFiles = (linked?.files ?? []).map((f) => ({
    abs: f.abs,
    rel: f.rel,
    before: fs.readFileSync(f.abs, "utf8"),
  }));
  // A fully annotated intent needs no triage turn.
  const own = parseIntentSlugs(before).length;
  if (
    annotate &&
    ((own > 0 && unannotatedSections(before).length === 0) ||
      (linked?.slugs.length ?? 0) > own)
  )
    return undefined;
  const dirtyBefore = (await porcelainStatus(runtime.paths.goalCheckout)).map(
    (entry) => entry.path,
  );
  const turn: IntentTurn = {
    iteration,
    ...(request.slug ? { slug: request.slug } : {}),
    notePath,
    noteBefore,
    file,
    rel: source?.rel ?? INTENT_FILE,
    before,
    ...(source ? { repoRel: source.rel } : {}),
    linkedFiles,
    dirtyBefore,
    label: request.slug ?? "front triage",
    ...(annotate ? { annotate } : {}),
  };
  return await runWithOutageRetry(runtime, () =>
    runAgentTurn(runtime, {
      target: boundaryTarget(runtime, INTENT_STEP),
      cwd: runtime.paths.goalCheckout,
      meta: {
        iteration,
        ...(request.slug ? { slug: request.slug } : {}),
        step: INTENT_STEP,
        round: 1,
        // The source path is declared before the turn so a task settling beside
        // it reads the edit and its commit as the intent turn's, not its own.
        ...(source && linked
          ? {
              checkoutWrites: [source.rel, ...linked.files.map((f) => f.rel)],
            }
          : {}),
      },
      vars: {
        iteration: String(iteration),
        intent_path: file,
        steer_path: request.steer
          ? runtime.store.pathOf({ area: "goal", rel: request.steer.relPath })
          : "",
        steer_summary: request.steer
          ? artifactSummary(
              `${request.steer.id}${request.steer.urgent ? " [urgent]" : ""}: ${request.steer.text}`,
            )
          : "none",
        intent_edit_rules: INTENT_EDIT_RULE.text,
        triage_note: request.triageNote?.(before) ?? "",
      },
      appendMessages: [
        runtime.prompts
          .render(annotate ? "intent-annotate" : "intent-carry")
          .trim(),
      ],
      expectation: KERNEL_TURN_STEPS.intent,
      outcomeSchema: kernelStepOutcomeSchema("intent"),
      checks: [{ kind: "intent", turn }],
      settle: async (_record, outcome) => settleIntent(runtime, turn, outcome),
    }),
  );
}

/**
 * The front's slug triage: a bigger goal whose intent carries no `[[Slug]]`
 * annotation, or a heading section with prose beside an annotated sibling,
 * gets one intent turn that adds them in place; a partial intent's note names
 * those headings.
 * Returns undefined when the intent is absent or fully annotated; otherwise
 * the turn's stop when it did not deliver, so the front phase reports it instead of letting
 * the architect read an intent it cannot key a status by.
 */
export async function triageIntentSlugs(
  runtime: KernelRuntime,
  iteration: number,
): Promise<
  | {
      cause: string;
      blocked: boolean;
      stopCause?: string;
      stopDetails?: string;
    }
  | undefined
> {
  const result = await runIntentTurn(runtime, iteration, {
    triageNote: triageNoteFor,
  });
  if (result === undefined || result.outcome?.status === "done")
    return undefined;
  const outcome = result.outcome;
  const classified = classifyTurn(result);
  if (classified.kind === "outage") {
    return {
      cause: `slug triage stopped on infrastructure: ${classified.details ? `${classified.cause}: ${classified.details}` : classified.cause}`,
      blocked: false,
      stopCause: classified.cause,
      ...(classified.details !== undefined
        ? { stopDetails: classified.details }
        : {}),
    };
  }
  return {
    cause: outcome
      ? `slug triage ended ${outcome.status}: ${outcome.summary}`
      : "slug triage produced no outcome",
    blocked: outcome?.status === "blocked",
    ...(result.record.stop?.kind === "infra"
      ? {
          stopCause: result.record.stop.cause,
          ...(result.record.stop.details !== undefined
            ? { stopDetails: result.record.stop.details }
            : {}),
        }
      : {}),
  };
}

/**
 * Runs the intent agent for every pending steer the PM routed to it, once per
 * steer: the steer PM calls this when it commits the route, and a boundary
 * calls it only for a route no record answers yet, so a crash between the two
 * is repaired without a second edit.
 *
 * A steer whose latest record delivered an outcome is left alone. A record
 * that ended in an outage stop or a cancelled turn carries no outcome, so
 * its turn is retried; the first outage stop is returned so the caller
 * reports infrastructure instead of treating the steer as carried.
 */
export async function carryIntentSteers(
  runtime: KernelRuntime,
  opts: {
    iteration: number;
    steers: readonly Steer[];
    routes: Map<string, { route: SteerRoute }>;
    records: readonly StepRecord[];
  },
): Promise<OutageStop | undefined> {
  for (const steer of opts.steers) {
    if (opts.routes.get(steer.id)?.route !== INTENT_STEP) continue;
    const latest = latestIntentRecord(opts.records, steer.id);
    // One attempt per steer: an attempt that delivered an outcome is reported
    // to the architect, never retried blindly. An outage stop or a cancelled
    // turn carries no outcome, so that steer's turn is retried.
    if (latest?.outcome !== undefined) continue;
    const retry =
      latest === undefined ||
      (latest.stop?.kind === "infra" &&
        isOutageFault(latest.stop.cause, latest.stop.details)) ||
      latest.stop?.kind === "cancelled";
    if (!retry) continue;
    const result = await runIntentTurn(runtime, opts.iteration, {
      slug: steer.id,
      steer,
    });
    if (result !== undefined && classifyTurn(result).kind === "outage")
      return outageStopOf(classifyTurn(result));
  }
  return undefined;
}

function intentFailureText(record: StepRecord): string {
  if (record.outcome)
    return `${record.outcome.status}: ${record.outcome.summary}`;
  if (record.stop)
    return "cause" in record.stop
      ? `${record.stop.kind}: ${record.stop.cause}`
      : record.stop.kind;
  return "no outcome recorded";
}

/**
 * What the architect's pack shows for the pending steers the intent agent
 * carried: the diff its record holds, or why it carried nothing. The record
 * outlives the turn, so a later consult shows the same change while the steer
 * still waits for its answer.
 */
export function intentChanges(opts: {
  records: readonly StepRecord[];
  steers: readonly Steer[];
  routes: Map<string, { route: SteerRoute }>;
}): IntentChange[] {
  const changes: IntentChange[] = [];
  for (const steer of [...opts.steers].sort((a, b) =>
    a.id.localeCompare(b.id),
  )) {
    if (opts.routes.get(steer.id)?.route !== INTENT_STEP) continue;
    const record = latestIntentRecord(opts.records, steer.id);
    if (!record) continue;
    const base = {
      steer: steer.id,
      relPath: steer.relPath,
      record: recordDirName(record.seq, record),
    };
    changes.push(
      record.diff !== undefined
        ? { ...base, diff: record.diff }
        : { ...base, failure: intentFailureText(record) },
    );
  }
  return changes;
}
