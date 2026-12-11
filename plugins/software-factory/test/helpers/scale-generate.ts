/**
 * Base scale generation: 340 tasks in mixed states, ~2700 recorded concerns
 * (~1000 distinct texts, ~40% re-raises: same text, other evidence, other
 * raising task; the remainder are exact repeats on the raiser's review
 * record), forward lines, plan-check and architect records over ten
 * iterations — plus, on request, an appended block of closed history.
 * Dispositions are applied by scale-dispose.ts; the store materialization
 * and views live in scale-fixture.ts.
 */

import { makeCause } from "../../src/kernel/cause.js";
import { derive } from "../../src/kernel/derive.js";
import type { Hold } from "../../src/kernel/mailbox/types.js";
import type { State, StepRecord, TaskFile } from "../../src/kernel/types.js";
import { task as fixtureTask } from "../kernel/helpers.js";
import { applyDispositions } from "./scale-dispose.js";
import {
  SCALE_EPICS,
  agentOutcome,
  fakeHash,
  makeConcernText,
  makeEvidence,
  makeForwardText,
  pick,
  scaleRng,
  shuffled,
  toStepRecord,
  type BuiltTask,
  type Calibration,
  type ConcernKind,
  type ConcernText,
  type Group,
  type Slot,
  type Spec,
} from "./scale-model.js";

export interface ConcernStats {
  recorded: number;
  distinct: number;
  reRaises: number;
  exactRepeats: number;
  textLengths: number[];
  evidenceLengths: number[];
  historyConcerns: number;
}

export interface GeneratedScale {
  specs: Spec[];
  records: StepRecord[];
  state: State;
  tasks: TaskFile[];
  baseBuilt: BuiltTask[];
  holds: Hold[];
  stats: ConcernStats;
}

const PARK_KINDS = [
  "gates",
  "conflict",
  "no-progress",
  "blocked",
  "infra",
] as const;

function buildTasks(opts: {
  prefix: string;
  groups: readonly Group[];
  withDeps: boolean;
  source: string;
}): BuiltTask[] {
  const built: BuiltTask[] = [];
  opts.groups.forEach((group, i) => {
    const slug = `${opts.prefix}-${String(i + 1).padStart(3, "0")}`;
    const deps = !opts.withDeps
      ? []
      : group === "ready"
        ? [`${opts.prefix}-001`]
        : group === "pending"
          ? [`${opts.prefix}-${String(221 + (i % 45)).padStart(3, "0")}`]
          : [];
    built.push({
      group,
      file: fixtureTask(slug, {
        title: `${group} task ${i + 1}: synthetic customer-scale work`,
        kind: group === "finished" ? "spike" : "development",
        flow: group === "finished" ? "spike" : "implement-review",
        deps,
        milestone: `m${1 + (i % 5)}`,
        source: opts.source,
        body: `Deliver synthetic work ${i + 1}.\nDone when: the fixture renders every view.`,
        ...(i % 5 === 4 ? {} : { epic: SCALE_EPICS[i % SCALE_EPICS.length]! }),
      }),
    });
  });
  return built;
}

function taskSpecs(built: readonly BuiltTask[]): {
  specs: Spec[];
  slots: Map<string, Record<Slot, Spec>>;
} {
  const specs: Spec[] = [];
  const slots = new Map<string, Record<Slot, Spec>>();
  let parkN = 0;
  for (const [index, { file, group }] of built.entries()) {
    if (group === "ready" || group === "pending") continue;
    if (group === "cancelled") {
      specs.push({
        iteration: 1,
        slug: file.slug,
        step: "cancel",
        round: 1,
        actor: "script",
        ok: true,
        cause: makeCause("note", "cancelled by the synthetic plan"),
      });
      continue;
    }
    const implement: Spec = {
      iteration: 1,
      slug: file.slug,
      step: "implement",
      round: 1,
      actor: "agent",
      alias: "implementer",
      outcome: agentOutcome(`${file.slug} implemented`),
    };
    const review: Spec = {
      iteration: 1,
      slug: file.slug,
      step: "review",
      round: 1,
      actor: "agent",
      alias: "reviewer",
      outcome: { ...agentOutcome(`${file.slug} reviewed`), verdict: "approve" },
    };
    slots.set(file.slug, { implement, review });
    const landing: Spec = {
      iteration: 1,
      slug: file.slug,
      round: 1,
      actor: "script",
      ok: true,
      step:
        group === "merged" ? "merge" : group === "finished" ? "finish" : "park",
      ...(group === "parked"
        ? {
            cause: makeCause(
              PARK_KINDS[parkN++ % PARK_KINDS.length]!,
              `${file.slug} parked by a synthetic outcome`,
            ),
          }
        : {
            commit: fakeHash((group === "merged" ? index : 1000 + index) + 1),
          }),
    };
    specs.push(implement, review, landing);
  }
  return { specs, slots };
}

function buildConcerns(
  rng: () => number,
  slots: ReadonlyMap<string, Record<Slot, Spec>>,
  opts: {
    count: number;
    distinct: number;
    reRaiseShare: number;
    prefix: string;
  },
): {
  texts: ConcernText[];
  recorded: number;
  reRaises: number;
  exactRepeats: number;
} {
  const pool = [...slots.keys()];
  if (pool.length < 2) {
    throw new Error("buildConcerns needs at least two task slots");
  }
  const texts: ConcernText[] = [];
  for (let idx = 0; idx < opts.distinct; idx++) {
    const kindRoll = rng();
    const kind: ConcernKind =
      kindRoll < 0.25
        ? "debt"
        : kindRoll < 0.55
          ? "risk"
          : kindRoll < 0.85
            ? "uncertainty"
            : "choice";
    const calRoll = rng();
    const calibration: Calibration =
      calRoll < (kind === "debt" ? 0.1 : 0.25)
        ? "fyi"
        : calRoll < 0.65
          ? "architect"
          : "owner";
    texts.push({
      idx,
      kind,
      calibration,
      text: makeConcernText(rng, idx, kind, opts.prefix),
      ...(rng() < 0.95 ? { evidence: makeEvidence(rng, idx, 0) } : {}),
    });
  }
  const add = (
    text: ConcernText,
    slug: string,
    slot: Slot,
    evidence?: string,
  ) => {
    slots.get(slug)![slot].outcome!.concerns.push({
      kind: text.kind,
      calibration: text.calibration,
      text: text.text,
      ...(evidence !== undefined ? { evidence } : {}),
    });
  };
  const firstPos = new Map<number, number>();
  for (const text of texts) {
    // Records follow pool order, so the designated first raiser must be the
    // first-seen raiser there too: re-raises only come from later positions.
    const pos = Math.floor(rng() * (pool.length - 1));
    firstPos.set(text.idx, pos);
    add(text, pool[pos]!, "implement", text.evidence);
  }
  const reRaises = Math.round(opts.count * opts.reRaiseShare);
  const exact = opts.count - opts.distinct - reRaises;
  for (const idx of shuffled(
    rng,
    texts.map((t) => t.idx),
  ).slice(0, exact)) {
    add(texts[idx]!, pool[firstPos.get(idx)!]!, "review", texts[idx]!.evidence);
  }
  for (let n = 0; n < reRaises; n++) {
    const text = pick(rng, texts);
    const slug = pick(rng, pool.slice(firstPos.get(text.idx)! + 1));
    add(
      text,
      slug,
      rng() < 0.5 ? "implement" : "review",
      makeEvidence(rng, text.idx, n + 1),
    );
  }
  return { texts, recorded: opts.count, reRaises, exactRepeats: exact };
}

/** Generates base scale data, plus appended closed history when asked. */
export function generateScaleData(
  doubleHistory: boolean,
  distinctConcerns = 1000,
): GeneratedScale {
  const rng = scaleRng(0x51ca1e);
  const groups: Group[] = [
    ...Array<Group>(130).fill("merged"),
    ...Array<Group>(25).fill("finished"),
    ...Array<Group>(45).fill("parked"),
    ...Array<Group>(20).fill("cancelled"),
    ...Array<Group>(45).fill("ready"),
    ...Array<Group>(75).fill("pending"),
  ];
  const built = buildTasks({
    prefix: "scale-task",
    groups,
    withDeps: true,
    source: "scale-fixture plan",
  });
  const { specs: poolSpecs, slots } = taskSpecs(built);
  const baseConcerns = buildConcerns(rng, slots, {
    count: 2700,
    distinct: distinctConcerns,
    reRaiseShare: 0.4,
    prefix: "scale concern",
  });
  const forwardTexts = Array.from({ length: 200 }, (_, i) =>
    makeForwardText(rng, i),
  );
  let cursor = 0;
  for (const spec of poolSpecs) {
    if (spec.outcome && cursor < 180 && rng() < 0.4) {
      for (
        let k = 0, n = 1 + Math.floor(rng() * 2);
        k < n && cursor < forwardTexts.length;
        k++
      ) {
        spec.outcome.forward.push(forwardTexts[cursor++]!);
      }
    }
  }

  const ordered: Spec[] = [];
  const chunkSize = Math.ceil(poolSpecs.length / 10);
  let followN = 0;
  for (let iter = 1; iter <= 10; iter++) {
    for (const spec of poolSpecs.slice(
      (iter - 1) * chunkSize,
      iter * chunkSize,
    )) {
      spec.iteration = iter;
      ordered.push(spec);
    }
    for (let k = 0; k < 2; k++) {
      ordered.push({
        iteration: iter,
        step: "plancheck",
        round: k + 1,
        actor: "agent",
        alias: "plan-checker",
        outcome: {
          ...agentOutcome(`iteration ${iter} plan check`),
          planCheck: {
            verdict: k === 0 ? "progress" : "architect",
            evidence: [
              {
                item: pick(rng, [...slots.keys()]),
                status: "below-standard",
                evidence: "synthetic evidence item",
              },
            ],
            followUps: [
              {
                kind: "new",
                slug: `scale-followup-${followN++}`,
                milestone: "m1",
                reason: "synthetic follow-up",
              },
            ],
            concerns: [],
          },
        },
      });
    }
    ordered.push({
      iteration: iter,
      step: "architect",
      round: 1,
      actor: "agent",
      alias: "architect",
      architect: "main",
      outcome: agentOutcome(`iteration ${iter} architect review`),
    });
  }
  const baseCount = ordered.length;

  let histArchitect: Spec | undefined;
  let historyConcerns = 0;
  const allBuilt = [...built];
  if (doubleHistory) {
    const histGroups: Group[] = [
      ...Array<Group>(150).fill("merged"),
      ...Array<Group>(40).fill("finished"),
      ...Array<Group>(30).fill("cancelled"),
    ];
    const histBuilt = buildTasks({
      prefix: "scale-hist",
      groups: histGroups,
      withDeps: false,
      source: "scale-fixture history",
    });
    const { specs: histSpecs, slots: histSlots } = taskSpecs(histBuilt);
    const histData = buildConcerns(scaleRng(0x51ca1f), histSlots, {
      count: 800,
      distinct: 300,
      reRaiseShare: 0.4,
      prefix: "closed-history concern",
    });
    historyConcerns = histData.recorded;
    histSpecs.forEach((spec, i) => {
      spec.iteration = 1 + Math.floor((i * 9) / histSpecs.length);
    });
    histArchitect = {
      iteration: 10,
      step: "architect",
      round: 2,
      actor: "agent",
      alias: "architect",
      architect: "main",
      outcome: {
        ...agentOutcome("closed-history debt closure"),
        debtClosed: [],
      },
    };
    ordered.push(...histSpecs, histArchitect);
    allBuilt.push(...histBuilt);
  }

  const holds = applyDispositions(
    { base: scaleRng(0x51ca20), hist: scaleRng(0x51ca21) },
    ordered,
    baseCount,
    allBuilt,
    histArchitect,
  );
  const records = ordered.map((spec, i) => toStepRecord(spec, i + 1));
  const tasks = allBuilt.map((b) => b.file);
  return {
    specs: ordered,
    records,
    state: derive(tasks, records),
    tasks,
    baseBuilt: built,
    holds,
    stats: {
      recorded: baseConcerns.recorded,
      distinct: baseConcerns.texts.length,
      reRaises: baseConcerns.reRaises,
      exactRepeats: baseConcerns.exactRepeats,
      textLengths: baseConcerns.texts.map((t) => t.text.length),
      evidenceLengths: baseConcerns.texts.flatMap((t) =>
        t.evidence ? [t.evidence.length] : [],
      ),
      historyConcerns,
    },
  };
}

export function bulletLine(file: TaskFile): string[] {
  return [
    `- ${file.slug} — ${file.title}; done when the synthetic boundary renders.`,
    `  scope: slice for ${file.milestone ?? "goal"} in the scale fixture`,
  ];
}

export function buildPlanText(
  built: readonly { file: TaskFile; group: Group }[],
): string {
  const lines = [
    "# Scale fixture goal",
    "",
    "Intent: synthetic customer-scale state for view-size measurement.",
    "",
  ];
  for (let m = 1; m <= 5; m++) {
    lines.push(`## m${m} — Milestone ${m}`, "");
    for (const { file, group } of built) {
      if (file.milestone === `m${m}` && group !== "cancelled")
        lines.push(...bulletLine(file));
    }
    lines.push("");
  }
  lines.push("## cancellations", "");
  for (const { file, group } of built) {
    if (group === "cancelled")
      lines.push(`cancelled: ${file.slug} — superseded by synthetic history`);
  }
  return `${lines.join("\n")}\n`;
}
