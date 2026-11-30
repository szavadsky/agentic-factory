import { parseIntentSlugs, resolveGoalIntent } from "./intent-slugs.js";
import { planBullets } from "./plan-file.js";
import type { DeliveryRow } from "./delivery-status-types.js";
import type { ArtifactStore, Outcome } from "./types.js";

export type { DeliveryRow } from "./delivery-status-types.js";

/** Goal-relative path of the architect-owned delivery status, beside `plan.md`. */
export const DELIVERY_STATUS_REL = "delivery-status.md";

const ROW = /^-\s+(\S+)\s+—\s*(.*)$/u;
const SAGA_PART = /^in\s+(\S+?):\s*(.*)$/u;

/** Folds one ` · `-separated part of a row into it. */
function applyPart(row: DeliveryRow, text: string): void {
  const saga = SAGA_PART.exec(text);
  if (saga) {
    row.epic = saga[1]!;
    row.epicStatus = saga[2]!.trim();
  } else if (text.startsWith("satisfied:")) {
    row.satisfied = text.slice("satisfied:".length).trim();
  } else if (text.startsWith("planned:")) {
    for (const ref of text.matchAll(/`([^`]+)`/g)) row.planned.push(ref[1]!);
  } else if (text.startsWith("tbd:")) {
    row.tbd = text.slice("tbd:".length).trim();
  }
}

/**
 * The rows of a delivery status: `- <Slug> — satisfied: … · planned: \`slug\`…
 * · tbd: …` or the saga summary `- <Slug> — in <epic>: <status>`. Lines that
 * are not slug bullets (headings, prose) carry no row.
 */
export function parseDeliveryStatus(md: string): DeliveryRow[] {
  const rows: DeliveryRow[] = [];
  for (const [index, line] of md.split(/\r?\n/).entries()) {
    const match = ROW.exec(line);
    if (!match) continue;
    const row: DeliveryRow = { slug: match[1]!, line: index + 1, planned: [] };
    for (const part of match[2]!.split(" · ")) applyPart(row, part.trim());
    rows.push(row);
  }
  return rows;
}

/** What a `done` decision still finds open in one row, if anything. */
function openDeliveryWork(row: DeliveryRow): string | undefined {
  if (row.tbd !== undefined) return "tbd";
  if (row.planned.length > 0) return "planned";
  if (
    row.epicStatus !== undefined &&
    /\b(planned|tbd)\b/i.test(row.epicStatus)
  ) {
    return `${row.epicStatus} in ${row.epic}`;
  }
  return undefined;
}

/** The findings for one row that names a deliverable. */
function rowFindings(
  row: DeliveryRow,
  planSlugs: ReadonlySet<string>,
  decision: Outcome["decision"],
): string[] {
  const where = `${DELIVERY_STATUS_REL}:${row.line}`;
  const findings: string[] = [];
  const named =
    row.satisfied !== undefined ||
    row.planned.length > 0 ||
    row.tbd !== undefined ||
    row.epic !== undefined;
  if (!named) {
    findings.push(
      `${where}: row "${row.slug}" names no part; use satisfied:, planned: or tbd:`,
    );
  }
  for (const ref of row.planned) {
    if (!planSlugs.has(ref)) {
      findings.push(
        `${where}: "${row.slug}" planned: \`${ref}\` is no task bullet in plan.md`,
      );
    }
  }
  const open = decision === "done" ? openDeliveryWork(row) : undefined;
  if (open) {
    findings.push(`${where}: decision done while "${row.slug}" is ${open}`);
  }
  return findings;
}

/**
 * The delivery status against the deliverable slugs and the plan task slugs in
 * scope; `ctxOnlySlugs` are context, never rows. `done` additionally fails on
 * any row still planned or tbd; an open milestone is the caller's concern.
 * `intentSlugs` undefined means no intent resolves: every row's own parts are
 * still checked, and no row is unknown against a vocabulary that is absent.
 */
export function deliveryFindings(
  rows: readonly DeliveryRow[],
  intentSlugs: readonly string[] | undefined,
  planSlugs: ReadonlySet<string>,
  decision: Outcome["decision"],
  ctxOnlySlugs: ReadonlySet<string> = new Set(),
): string[] {
  const findings: string[] = [];
  const deliverables = intentSlugs && new Set(intentSlugs);
  const seen = new Set<string>();
  for (const row of rows) {
    const where = `${DELIVERY_STATUS_REL}:${row.line}`;
    findings.push(...rowFindings(row, planSlugs, decision));
    if (seen.has(row.slug)) {
      findings.push(`${where}: duplicate row for slug "${row.slug}"`);
    } else if (deliverables) {
      if (ctxOnlySlugs.has(row.slug)) {
        findings.push(
          `${where}: "${row.slug}" is [[ctxOnly:${row.slug}]] context, not a deliverable; remove the row`,
        );
      } else if (!deliverables.has(row.slug)) {
        findings.push(`${where}: unknown intent slug "${row.slug}"`);
      }
    }
    seen.add(row.slug);
  }
  if (deliverables) {
    for (const slug of deliverables) {
      if (!seen.has(slug)) {
        findings.push(
          `${DELIVERY_STATUS_REL}: no row for intent slug "${slug}"`,
        );
      }
    }
  }
  return findings;
}

/** Plan bullets whose milestone is a deferred placeholder (`awaits: <spike>`). */
function awaitingMilestones(planMd: string): string[] {
  return planMd
    .split(/\r?\n/)
    .filter((line) => /\bawaits:/u.test(line))
    .map((line) => line.trim());
}

/** `awaits:` milestones block `done` whatever the intent names. */
function awaitsFindings(planMd: string, outcome: Outcome): string[] {
  if (outcome.decision !== "done") return [];
  return awaitingMilestones(planMd).map(
    (line) => `decision done while a milestone still awaits: ${line}`,
  );
}

/**
 * The architect turn's delivery-status findings, run on what the turn wrote:
 * the file is architect-authored, so it is checked after a turn, never before.
 * With no intent no slug is unknown, yet every row's own parts and the `done`
 * gate are still checked; an intent with no deliverable slug needs no file, yet
 * any rows it has are checked. `checkDone` is false for a turn that does not
 * own the goal-level file.
 */
export async function architectDeliveryFindings(
  store: ArtifactStore,
  outcome: Outcome,
  opts: { checkout?: string; checkDone: boolean },
): Promise<string[]> {
  const planMd = (await store.readFile("plan.md")) ?? "";
  const awaits = opts.checkDone ? awaitsFindings(planMd, outcome) : [];
  const decision = opts.checkDone ? outcome.decision : undefined;
  const planSlugs = new Set(planBullets(planMd).keys());
  const md = await store.readFile(DELIVERY_STATUS_REL);
  const rows = md === null ? [] : parseDeliveryStatus(md);
  const resolved = await resolveGoalIntent(store, { checkout: opts.checkout });
  if (resolved.kind === "absent") {
    return [
      ...deliveryFindings(rows, undefined, planSlugs, decision),
      ...awaits,
    ];
  }
  if (resolved.kind === "missing-source") {
    const rowChecks = deliveryFindings(rows, undefined, planSlugs, decision);
    // The intent-status check already reports this when a status is given.
    return outcome.intentStatus && outcome.intentStatus.length > 0
      ? [...rowChecks, ...awaits]
      : [
          `referenced intent file "${resolved.ref}" could not be resolved (${resolved.reason})`,
          ...rowChecks,
          ...awaits,
        ];
  }
  const slugs = parseIntentSlugs(resolved.text);
  const deliverables = slugs.filter((item) => !item.ctxOnly).map((i) => i.slug);
  if (md === null) {
    return deliverables.length === 0
      ? awaits
      : [
          `${DELIVERY_STATUS_REL} is missing: write it beside plan.md with one row per deliverable intent slug`,
          ...awaits,
        ];
  }
  return [
    ...deliveryFindings(
      rows,
      deliverables,
      planSlugs,
      decision,
      new Set(slugs.filter((item) => item.ctxOnly).map((item) => item.slug)),
    ),
    ...awaits,
  ];
}
