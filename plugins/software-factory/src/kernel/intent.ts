import fs from "node:fs";
import path from "node:path";
import { commitAll } from "../core/git/commit.js";
import { git } from "../core/git/exec.js";
import { porcelainStatus } from "../core/git/status.js";
import { isOutageCause } from "../harness/fallback.js";
import { type AgentTurnResult, runAgentTurn } from "./agent.js";
import type { IntentChange } from "./context-pack.js";
import { boundaryTarget } from "./flow-context.js";
import { unifiedDiff } from "./intent-diff.js";
import {
  checkoutSourceFile,
  linkedIntentSlugs,
  intentProse,
  parseIntentSlugs,
  repoRel,
  sourceReferenceTokens,
  unannotatedSections,
} from "./intent-slugs.js";
import type { IntentSourceFile } from "./intent-slugs-types.js";
import { recordIntentRevert } from "./intent-revert.js";
import { formatSteerTurn, type Steer } from "./mailbox.js";
import { INTENT_EDIT_RULE, intentRuleFinding } from "./pm/rules.js";
import {
  classifyTurn,
  outageStopOf,
  runWithOutageRetry,
  type OutageStop,
} from "./outage-retry.js";
import { KERNEL_TURN_STEPS } from "./outcome.js";
import { kernelStepOutcomeSchema } from "./outcome-schemas.js";
import { recordDirName } from "./store.js";
import type {
  KernelRuntime,
  RecordEnd,
  StepRecord,
  SteerRoute,
} from "./types.js";

/** The intent agent's record step; a steer id names a carried steer's record. */
const INTENT_STEP = "intent";

const INTENT_FILE = "intent.md";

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
 * undefined when the note is the intent itself. Only a backticked, tracked,
 * checkout-relative path on a line that calls it the source counts: a plain
 * mention of another repo file never redirects the intent turn.
 */
async function intentSource(
  runtime: KernelRuntime,
  note: string,
): Promise<IntentSourceFile | undefined> {
  const checkout = path.resolve(runtime.paths.goalCheckout);
  for (const token of sourceReferenceTokens(note)) {
    const source = await trackedSource(checkout, token);
    if (source !== undefined) return source;
  }
  return undefined;
}

function readFile(abs: string): string | null {
  try {
    return fs.readFileSync(abs, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Whether the central intent file or any linked file changed during the turn. */
function intentChanged(turn: IntentTurn): boolean {
  return (
    readFile(turn.file) !== turn.before ||
    turn.linkedFiles.some((f) => readFile(f.abs) !== f.before)
  );
}

/** Checkout entries besides the edited file and the goal note. */
async function foreignChanges(
  runtime: KernelRuntime,
  turn: IntentTurn,
): Promise<string[]> {
  const entries = await porcelainStatus(runtime.paths.goalCheckout);
  const kept = new Set<string>(turn.dirtyBefore);
  if (turn.repoRel !== undefined) kept.add(turn.repoRel);
  for (const linked of turn.linkedFiles) kept.add(linked.rel);
  const noteRel = repoRel(runtime.paths.goalCheckout, turn.notePath);
  if (noteRel !== undefined) kept.add(noteRel);
  return entries.map((entry) => entry.path).filter((rel) => !kept.has(rel));
}

/** Puts a tracked path back to HEAD and removes the turn's untracked files. */
async function revertForeignChanges(
  runtime: KernelRuntime,
  rels: readonly string[],
): Promise<void> {
  if (rels.length === 0) return;
  const checkout = runtime.paths.goalCheckout;
  const entries = (await porcelainStatus(checkout)).filter((entry) =>
    rels.includes(entry.path),
  );
  const tracked = entries
    .filter((entry) => !entry.code.startsWith("??"))
    .map((entry) => entry.from ?? entry.path);
  if (tracked.length > 0)
    await git(checkout, ["checkout", "HEAD", "--", ...tracked]);
  for (const entry of entries) {
    if (!entry.code.startsWith("??")) continue;
    fs.rmSync(path.join(checkout, entry.path), { force: true });
  }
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

interface IntentTurn {
  /** The kernel iteration the turn runs in. */
  iteration: number;
  /** The steer id; absent on a triage turn, which is neither a task nor a steer. */
  slug?: string;
  /** The goal's pointer note; never edited when it names a repo source. */
  notePath: string;
  noteBefore: string;
  /** The file the turn edits: the note itself, or the repo file it names. */
  file: string;
  /** Repo-relative name of `file` in the diff header. */
  rel: string;
  before: string;
  /** The edited file's checkout-relative path; absent when it is the note. */
  repoRel?: string;
  /** Intent files linked from the central file, with their pre-turn text. */
  linkedFiles: readonly { abs: string; rel: string; before: string }[];
  /** Checkout paths already dirty before the turn; never blamed on it. */
  dirtyBefore: readonly string[];
  /** What the commit message names: the steer id, or the front's triage. */
  label: string;
  /** An annotation turn: triage found the intent has unannotated sections. */
  annotate?: boolean;
}

/** The repo-relative paths a turn may edit: the edited file and any linked intent files. */
function editableRels(turn: IntentTurn): string {
  return [turn.rel, ...turn.linkedFiles.map((f) => f.rel)].join(", ");
}

/** Restores the edited, note and linked files and any foreign edit, and records the revert. */
async function restoreIntentTurn(
  runtime: KernelRuntime,
  turn: IntentTurn,
  outcome: { status: string } | undefined,
  after: string | null,
  noteChanged: boolean,
  foreign: string[],
): Promise<RecordEnd> {
  const restored: string[] = [];
  if (after !== turn.before) {
    fs.writeFileSync(turn.file, turn.before, "utf8");
    restored.push(turn.rel);
  }
  if (noteChanged) {
    fs.writeFileSync(turn.notePath, turn.noteBefore, "utf8");
    restored.push(INTENT_FILE);
  }
  for (const f of turn.linkedFiles) {
    if (readFile(f.abs) !== f.before) {
      fs.writeFileSync(f.abs, f.before, "utf8");
      restored.push(f.rel);
    }
  }
  await revertForeignChanges(runtime, foreign);
  restored.push(...foreign);
  const rels = [...new Set(restored)].sort();
  if (rels.length === 0) return {};
  const reason =
    foreign.length > 0
      ? `the intent turn may edit only ${editableRels(turn)}`
      : noteChanged
        ? "the goal note is a pointer; leave it untouched"
        : `only a delivered outcome keeps its edit (status ${outcome?.status ?? "none"})`;
  await recordIntentRevert(runtime.store, {
    iteration: turn.iteration,
    slug: turn.slug,
    restored: rels,
    reason,
  });
  return {};
}

/** Computes the diffs and changed paths of a carried intent edit. */
function carriedIntentChanges(
  turn: IntentTurn,
  after: string | null,
): { diff: string; changedPaths: string[] } {
  const diffs: string[] = [];
  const changedPaths: string[] = [];
  if (after !== null && after !== turn.before) {
    diffs.push(unifiedDiff(turn.before, after, turn.rel));
    if (turn.repoRel !== undefined) changedPaths.push(turn.repoRel);
  }
  for (const f of turn.linkedFiles) {
    const cur = readFile(f.abs);
    if (cur !== f.before) {
      diffs.push(unifiedDiff(f.before, cur ?? "", f.rel));
      changedPaths.push(f.rel);
    }
  }
  return { diff: diffs.join("\n"), changedPaths };
}

/**
 * The clause that lands the pre-turn intent. A delivered outcome (and only
 * one) keeps the edit, records its diff and commits a repo source on the goal
 * branch; every other end restores both files and any foreign edit, so a
 * half-applied amendment never reaches the architect as fact.
 */
async function settleIntent(
  runtime: KernelRuntime,
  turn: IntentTurn,
  outcome: { status: string } | undefined,
): Promise<RecordEnd> {
  const after = readFile(turn.file);
  const noteChanged =
    turn.repoRel !== undefined && readFile(turn.notePath) !== turn.noteBefore;
  const foreign = await foreignChanges(runtime, turn);
  const carried =
    outcome?.status === "done" &&
    after !== null &&
    intentChanged(turn) &&
    !noteChanged &&
    foreign.length === 0;
  if (!carried) {
    return restoreIntentTurn(
      runtime,
      turn,
      outcome,
      after,
      noteChanged,
      foreign,
    );
  }
  const { diff, changedPaths } = carriedIntentChanges(turn, after);
  if (turn.repoRel === undefined) return { diff };
  const commit = await commitAll(
    runtime.repo,
    runtime.paths.goalCheckout,
    `factory: ${turn.label} intent change`,
    { paths: changedPaths },
  );
  return commit === null ? { diff } : { diff, commit };
}

/**
 * A triage edit adds slugs in place: at least one annotation, every earlier
 * annotation kept, no slice left unannotated, and not a word changed. The prose comparison is the deterministic form of "no
 * interpretation": the intent's words, headings and requirements survive.
 */
function annotationFindings(turn: IntentTurn, after: string): string[] {
  const linkedCurrents: { rel: string; before: string; cur: string }[] = [];
  for (const f of turn.linkedFiles) {
    const cur = readFile(f.abs);
    if (cur === null) {
      return [
        `the intent file ${f.rel} is missing; restore it and add the slug annotations`,
      ];
    }
    linkedCurrents.push({ rel: f.rel, before: f.before, cur });
  }
  const totalSlugs =
    parseIntentSlugs(after).length +
    linkedCurrents.reduce((sum, f) => sum + parseIntentSlugs(f.cur).length, 0);
  if (totalSlugs === 0) {
    return [
      `the intent ${turn.rel} still has no [[Slug]] annotation; mark each separately analyzable slice`,
    ];
  }
  if (intentProse(after) !== intentProse(turn.before)) {
    return [
      `the intent ${turn.rel} changed beyond its slug annotations; add annotations in place and keep every word`,
    ];
  }
  const kept = new Set(parseIntentSlugs(after).map((item) => item.slug));
  const dropped = parseIntentSlugs(turn.before)
    .map((item) => item.slug)
    .filter((slug) => !kept.has(slug));
  if (dropped.length > 0) {
    return [
      `the intent ${turn.rel} lost the existing annotation(s) ${dropped.map((slug) => `[[${slug}]]`).join(", ")}; keep every existing annotation`,
    ];
  }
  const missing = unannotatedSections(after);
  if (missing.length > 0) {
    return [
      `the intent ${turn.rel} still has sections without a [[Slug]] annotation: ${missing.map((heading) => `"${heading}"`).join(", ")}; annotate each in place`,
    ];
  }
  const missingLinkedRels: string[] = [];
  const missingHeadings: string[] = [];
  for (const f of linkedCurrents) {
    if (intentProse(f.cur) !== intentProse(f.before)) {
      return [
        `the intent ${f.rel} changed beyond its slug annotations; add annotations in place and keep every word`,
      ];
    }
    const linkedKept = new Set(
      parseIntentSlugs(f.cur).map((item) => item.slug),
    );
    const linkedDropped = parseIntentSlugs(f.before)
      .map((item) => item.slug)
      .filter((slug) => !linkedKept.has(slug));
    if (linkedDropped.length > 0) {
      return [
        `the intent ${f.rel} lost the existing annotation(s) ${linkedDropped.map((slug) => `[[${slug}]]`).join(", ")}; keep every existing annotation`,
      ];
    }
    const linkedMissing = unannotatedSections(f.cur);
    if (linkedMissing.length > 0) {
      missingLinkedRels.push(f.rel);
      missingHeadings.push(...linkedMissing);
    }
  }
  if (missingHeadings.length > 0) {
    return [
      `the intent ${missingLinkedRels.join(", ")} still has sections without a [[Slug]] annotation: ${missingHeadings.map((heading) => `"${heading}"`).join(", ")}; annotate each in place`,
    ];
  }
  return [];
}

/** Findings for a delivered intent edit that is missing, unchanged or foreign. */
async function intentFindings(
  runtime: KernelRuntime,
  turn: IntentTurn,
  outcome: { status: string },
): Promise<string[]> {
  if (outcome.status !== "done") return [];
  const after = readFile(turn.file);
  if (after === null)
    return [
      turn.annotate
        ? `the intent file ${turn.rel} is missing; restore it and add the slug annotations`
        : `the intent file ${turn.rel} is missing; restore it and carry the steer`,
    ];
  if (!intentChanged(turn))
    return [
      turn.annotate
        ? `the intent ${turn.rel} is unchanged; add a [[Slug]] annotation to each separately analyzable slice`
        : `the intent ${turn.rel} is unchanged; carry the steer's words into it`,
    ];
  if (turn.annotate) {
    const findings = annotationFindings(turn, after);
    if (findings.length > 0) return findings;
  }
  if (
    turn.repoRel !== undefined &&
    readFile(turn.notePath) !== turn.noteBefore
  ) {
    // The repair ask starts from the note the owner wrote, not the agent's
    // stray edit; the source edit is left for the retry to keep or redo.
    fs.writeFileSync(turn.notePath, turn.noteBefore, "utf8");
    return [
      intentRuleFinding(
        "the goal note is a pointer; leave it untouched and edit the repo file it names",
      ),
    ];
  }
  const foreign = await foreignChanges(runtime, turn);
  return foreign.length === 0
    ? []
    : [
        intentRuleFinding(
          `the intent turn changed ${foreign.join(", ")}; edit only ${editableRels(turn)}`,
        ),
      ];
}

/** What one intent-agent turn carries: a routed steer, or the front's triage note. */
interface IntentTurnRequest {
  /** The steer id; absent on a triage turn, which is neither a task nor a steer. */
  slug?: string;
  /** The prompt's `steer`: the formatted steer, or `none` on a triage turn. */
  steer: string;
  /** The triage note for the intent text; absent when carrying a steer. */
  triageNote?: (intent: string) => string;
}

/**
 * One intent turn with the configured intent agent: it preserves the owner's
 * wording, consolidates superseded text and adds no interpretation. When the
 * goal note points at a tracked repo file as the intent's source of truth, the
 * turn edits that file and consolidates it on the goal branch; the note stays
 * untouched. A triage turn adds slug annotations in place instead of carrying
 * a steer, and runs on an intent with no annotation or with an unannotated
 * slice beside annotated siblings. A turn that delivers `done` must have changed the intent; the reminder asks it again, and a still-
 * unchanged outcome fails.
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
        steer: request.steer,
        annotate: annotate ? "true" : "false",
        intent_edit_rules: INTENT_EDIT_RULE.text,
        triage_note: request.triageNote?.(before) ?? "",
      },
      expectation: KERNEL_TURN_STEPS.intent,
      outcomeSchema: kernelStepOutcomeSchema("intent"),
      validate: (outcome) => intentFindings(runtime, turn, outcome),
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
  { cause: string; blocked: boolean; stopCause?: string } | undefined
> {
  const result = await runIntentTurn(runtime, iteration, {
    steer: "none",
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
    };
  }
  return {
    cause: outcome
      ? `slug triage ended ${outcome.status}: ${outcome.summary}`
      : "slug triage produced no outcome",
    blocked: outcome?.status === "blocked",
    ...(result.record.stop?.kind === "infra"
      ? { stopCause: result.record.stop.cause }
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
 * that ended in an outage stop carries no outcome, so its turn is retried;
 * the first outage stop is returned so the caller reports infrastructure
 * instead of treating the steer as carried.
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
    // to the architect, never retried blindly. An outage stop carries no
    // outcome, so that steer's turn is retried.
    if (latest?.outcome !== undefined) continue;
    if (
      latest !== undefined &&
      !(latest.stop?.kind === "infra" && isOutageCause(latest.stop.cause))
    )
      continue;
    const result = await runIntentTurn(runtime, opts.iteration, {
      slug: steer.id,
      steer: formatSteerTurn([steer]),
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
