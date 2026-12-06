import { parseIntentSlugs, resolveGoalIntent } from "./intent-slugs.js";
import {
  milestoneAfterFindings,
  milestoneLimitFindings,
  planBullets,
  planMilestones,
} from "./plan-file.js";
import { parseArchitectRegister, type RegisterContext } from "./register.js";
import type { DeliveryRow } from "./delivery-status-types.js";
import type { ArtifactStore, Outcome } from "./types.js";

export type { DeliveryRow } from "./delivery-status-types.js";

/** Goal-relative path of the architect-owned delivery status, beside `plan.md`. */
export const DELIVERY_STATUS_REL = "delivery-status.md";

/**
 * Goal-relative path of one epic's delivery status, beside `epics/<epic>.md`.
 * The directory keeps it out of `epics/*.md`, the plan ownership view.
 */
export function epicDeliveryStatusRel(epic: string): string {
  return `epics/${epic}/delivery-status.md`;
}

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

/** The slugs a row's `planned:` may name: task bullets and milestone sections. */
function plannedSlugs(planMd: string): Set<string> {
  return new Set([
    ...planBullets(planMd).keys(),
    ...planMilestones(planMd).keys(),
  ]);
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
  rel: string,
  planName: string,
): string[] {
  const where = `${rel}:${row.line}`;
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
        `${where}: "${row.slug}" planned: \`${ref}\` is no task bullet or milestone in ${planName}`,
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
 * `rel` names the file in findings: the goal file by default, an epic's own
 * file when an epic turn checks its moved rows.
 */
export function deliveryFindings(
  rows: readonly DeliveryRow[],
  intentSlugs: readonly string[] | undefined,
  planSlugs: ReadonlySet<string>,
  decision: Outcome["decision"],
  ctxOnlySlugs: ReadonlySet<string> = new Set(),
  rel: string = DELIVERY_STATUS_REL,
  planName: string = "plan.md",
): string[] {
  const findings: string[] = [];
  const deliverables = intentSlugs && new Set(intentSlugs);
  const seen = new Set<string>();
  for (const row of rows) {
    const where = `${rel}:${row.line}`;
    findings.push(...rowFindings(row, planSlugs, decision, rel, planName));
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
        findings.push(`${rel}: no row for intent slug "${slug}"`);
      }
    }
  }
  return findings;
}

/** Whether a row carries a full-row part, not only a saga summary. */
function hasFullParts(row: DeliveryRow): boolean {
  return (
    row.satisfied !== undefined ||
    row.planned.length > 0 ||
    row.tbd !== undefined
  );
}

/** Every epic's own delivery status on disk, by epic name. */
async function epicStatusRows(
  store: ArtifactStore,
): Promise<Map<string, DeliveryRow[]>> {
  const rows = new Map<string, DeliveryRow[]>();
  for (const name of await store.listDir("epics")) {
    if (!/^[a-z0-9-]+$/.test(name)) continue;
    const md = await store.readFile(epicDeliveryStatusRel(name));
    if (md !== null) rows.set(name, parseDeliveryStatus(md));
  }
  return rows;
}

/**
 * The goal file's saga rules: a moved slug keeps only its summary row, a
 * summary row names a registered epic, and goal `done` needs that epic's own
 * file to carry the slug. The epic writes the row on its next consult.
 */
function sagaDeliveryFindings(
  rows: readonly DeliveryRow[],
  knownEpics: ReadonlySet<string>,
  epicRows: ReadonlyMap<string, readonly DeliveryRow[]>,
  decision: Outcome["decision"],
): string[] {
  const findings: string[] = [];
  for (const row of rows) {
    const where = `${DELIVERY_STATUS_REL}:${row.line}`;
    const full = hasFullParts(row);
    if (row.epic !== undefined) {
      if (!knownEpics.has(row.epic)) {
        findings.push(
          `${where}: "${row.slug}" names unknown epic "${row.epic}"; the register has no such epic`,
        );
      } else if (
        decision === "done" &&
        !(epicRows.get(row.epic) ?? []).some(
          (epicRow) => epicRow.slug === row.slug,
        )
      ) {
        findings.push(
          `${where}: "${row.slug}" is in epic "${row.epic}", whose ${epicDeliveryStatusRel(row.epic)} has no row for it`,
        );
      }
      if (full) {
        findings.push(
          `${where}: "${row.slug}" is in epic "${row.epic}"; a moved slug keeps only the summary row`,
        );
      }
      continue;
    }
    if (!full) continue;
    const owner = [...epicRows].find(([, rowsOfEpic]) =>
      rowsOfEpic.some((epicRow) => epicRow.slug === row.slug),
    )?.[0];
    if (owner !== undefined) {
      findings.push(
        `${where}: "${row.slug}" moved to epic "${owner}"; keep a summary row "- ${row.slug} — in ${owner}: <status>"`,
      );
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

/** Milestone body checks shared across goal and epic plan validation. */
function planMilestoneFindings(
  planMd: string,
  planName: string,
  outcome: Outcome,
): string[] {
  return [
    ...awaitsFindings(planMd, outcome),
    ...milestoneLimitFindings(planMd, planName),
    ...milestoneAfterFindings(planMd, planName),
  ];
}

export async function architectDeliveryFindings(
  store: ArtifactStore,
  outcome: Outcome,
  opts: {
    checkout?: string;
    depth?: 1 | 2;
    tasks?: RegisterContext["tasks"];
  } = {},
): Promise<string[]> {
  const planMd = (await store.readFile("plan.md")) ?? "";
  const milestones = planMilestoneFindings(planMd, "plan.md", outcome);
  const decision = outcome.decision;
  const planSlugs = plannedSlugs(planMd);
  const md = await store.readFile(DELIVERY_STATUS_REL);
  const rows = md === null ? [] : parseDeliveryStatus(md);
  const register = parseArchitectRegister(planMd, {
    depth: 2,
    tasks: opts.tasks ?? [],
    exists: () => true,
  });
  const registerFindings = opts.depth === 1 ? [] : register.findings;
  const saga = sagaDeliveryFindings(
    rows,
    new Set(register.epics.map((row) => row.epic)),
    await epicStatusRows(store),
    decision,
  );
  const resolved = await resolveGoalIntent(store, { checkout: opts.checkout });
  if (resolved.kind === "absent") {
    return [
      ...registerFindings,
      ...deliveryFindings(rows, undefined, planSlugs, decision),
      ...milestones,
      ...saga,
    ];
  }
  if (resolved.kind === "missing-source") {
    const rowChecks = deliveryFindings(rows, undefined, planSlugs, decision);
    return [
      `referenced intent file "${resolved.ref}" could not be resolved (${resolved.reason})`,
      ...registerFindings,
      ...rowChecks,
      ...milestones,
      ...saga,
    ];
  }
  const slugs = parseIntentSlugs(resolved.text);
  const deliverables = slugs.filter((item) => !item.ctxOnly).map((i) => i.slug);
  if (md === null) {
    return deliverables.length === 0
      ? [...registerFindings, ...milestones, ...saga]
      : [
          `${DELIVERY_STATUS_REL} is missing: write it beside plan.md with one row per deliverable intent slug`,
          ...registerFindings,
          ...milestones,
          ...saga,
        ];
  }
  return [
    ...registerFindings,
    ...deliveryFindings(
      rows,
      deliverables,
      planSlugs,
      decision,
      new Set(slugs.filter((item) => item.ctxOnly).map((item) => item.slug)),
    ),
    ...milestones,
    ...saga,
  ];
}

/**
 * One epic turn's delivery-status findings, run on what the turn wrote: the
 * epic owns the rows the goal file moves to it, and its `planned` refs resolve
 * against its own plan. The goal plan is not its concern. No moved slug means
 * the epic needs no file yet.
 */
export async function epicDeliveryFindings(
  store: ArtifactStore,
  epic: string,
  outcome: Outcome,
): Promise<string[]> {
  const epicPlanRel = `epics/${epic}.md`;
  const topMd = await store.readFile(DELIVERY_STATUS_REL);
  const moved = (topMd === null ? [] : parseDeliveryStatus(topMd))
    .filter((row) => row.epic === epic)
    .map((row) => row.slug);
  const rel = epicDeliveryStatusRel(epic);
  const md = await store.readFile(rel);
  const planMd = (await store.readFile(epicPlanRel)) ?? "";
  const milestones = planMilestoneFindings(planMd, epicPlanRel, outcome);
  if (md === null) {
    return moved.length === 0
      ? milestones
      : [
          `${rel} is missing: write it beside epics/${epic}.md with one row per moved intent slug`,
          ...milestones,
        ];
  }
  const planSlugs = plannedSlugs(planMd);
  return [
    ...deliveryFindings(
      parseDeliveryStatus(md),
      moved,
      planSlugs,
      outcome.decision,
      new Set(),
      rel,
      epicPlanRel,
    ),
    ...milestones,
  ];
}
