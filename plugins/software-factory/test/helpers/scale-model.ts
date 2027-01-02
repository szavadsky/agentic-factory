/**
 * Shared shapes, the seeded PRNG and length-sampled concern/evidence text for
 * the scale fixture, plus the folder-store record layout. Generation lives in
 * scale-generate.ts; store and view materialization in scale-fixture.ts.
 */

import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { recordedConcernId } from "../../src/core/concerns.js";
import { recordDirName } from "../../src/kernel/store/record-identity.js";
import type {
  ArtifactStore,
  Cause,
  Outcome,
  RecordedConcern,
  StepRecord,
} from "../../src/kernel/types.js";

export type ConcernKind = "debt" | "risk" | "uncertainty" | "choice";
export type Group =
  "merged" | "finished" | "parked" | "cancelled" | "ready" | "pending";
export type Slot = "implement" | "review";

export interface DraftOutcome {
  status?: "done";
  ending?: { ending: "integrate" };
  summary: string;
  concerns: Omit<RecordedConcern, "id">[];
  forward: string[];
  debtClosed?: { id: string; reason: string }[];
  planCheck?: NonNullable<Outcome["planCheck"]>;
  verdict?: "approve";
}

export interface Spec {
  iteration: number;
  slug?: string;
  step: string;
  round: number;
  actor: "agent" | "script";
  alias?: string;
  architect?: string;
  ok?: boolean;
  cause?: Cause;
  commit?: string;
  outcome?: DraftOutcome;
}

export interface BuiltTask {
  file: import("../../src/kernel/types.js").TaskFile;
  group: Group;
}

export interface ConcernText {
  idx: number;
  kind: ConcernKind;
  text: string;
  evidence?: string;
}

export const SCALE_EPICS = ["alpha", "beta", "gamma", "delta"] as const;
const BASE_START = Date.UTC(2026, 0, 1);

export function scaleRng(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function gaussian(rng: () => number): number {
  let u = 0;
  let v = 0;
  while (u === 0) u = rng();
  while (v === 0) v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * 6.28318530718 * v);
}

function sampledLength(
  rng: () => number,
  median: number,
  sigma: number,
  min: number,
  max: number,
): number {
  const len = Math.round(median * Math.exp(sigma * gaussian(rng)));
  return Math.min(max, Math.max(min, len));
}

export function shuffled<T>(rng: () => number, items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

export function pick<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

const SUBJECTS = [
  "the retry path",
  "gate ordering",
  "record retention",
  "the merge queue",
  "steer routing",
  "plan derivation",
  "pack rendering",
  "hold expiry",
  "debt ownership",
  "the dispatch ladder",
  "worktree cleanup",
  "outcome ingest",
  "summary metrics",
  "epic draining",
  "task ownership",
  "the consult gate",
  "baseline reuse",
  "launch bounds",
];
const VERBS = [
  "can stall when",
  "loses track of",
  "double-counts",
  "hides",
  "never settles",
  "reopens after",
  "drops silently",
  "reports",
  "sorts before",
  "reads stale",
  "skips",
  "overlaps",
];
const OBJECTS = [
  "the boundary turn arrives late",
  "a park lands twice",
  "history doubles",
  "the owner merges first",
  "evidence names another record",
  "the plan bullet moves",
  "a hold closes early",
  "the register grows",
  "the tech lead answers twice",
  "a steer answer is lost",
  "the summary backfills",
  "an epic drains early",
];
const FILES = [
  "src/kernel/boundary-stage.ts",
  "src/kernel/context-pack/misc.ts",
  "src/kernel/derive/debt.ts",
  "src/kernel/pm/prompts.ts",
  "src/kernel/plan-check.ts",
  "src/kernel/status.ts",
  "src/kernel/summary/write.ts",
  "src/kernel/concern-dispositions.ts",
];

/** Clauses repeat until the sampled target length is reached, then cut at it. */
function sampledClauses(
  head: string,
  target: number,
  separator: string,
  clause: () => string,
): string {
  let body = "";
  while (head.length + body.length < target) {
    body += body ? separator + clause() : clause();
  }
  return `${`${head}${body}`.slice(0, target - 1)}.`;
}

export function makeConcernText(
  rng: () => number,
  idx: number,
  kind: ConcernKind,
  prefix: string,
): string {
  return sampledClauses(
    `${prefix} ${idx} (${kind}): `,
    sampledLength(rng, 355, 0.42, 90, 1100),
    "; ",
    () => `${pick(rng, SUBJECTS)} ${pick(rng, VERBS)} ${pick(rng, OBJECTS)}`,
  );
}

export function makeEvidence(
  rng: () => number,
  idx: number,
  variant: number,
): string {
  const file = FILES[(idx + variant * 3) % FILES.length]!;
  const line = 17 + ((idx * 7 + variant * 131) % 900);
  return sampledClauses(
    `${file}:${line}${variant ? ` variant ${variant}` : ""} `,
    sampledLength(rng, 121, 0.55, 30, 650),
    "; ",
    () => `${pick(rng, SUBJECTS)} ${pick(rng, OBJECTS)}`,
  );
}

export function makeForwardText(rng: () => number, idx: number): string {
  return `forward note ${idx}: ${pick(rng, SUBJECTS)} ${pick(rng, VERBS)} ${pick(rng, OBJECTS)}`;
}

export function agentOutcome(summary: string): DraftOutcome {
  return { status: "done", summary, concerns: [], forward: [] };
}

export function taskOutcome(summary: string): DraftOutcome {
  return {
    ending: { ending: "integrate" },
    summary,
    concerns: [],
    forward: [],
  };
}

export function architectSpec(
  iteration: number,
  round: number,
  summary: string,
): Spec {
  return {
    iteration,
    round,
    step: "architect",
    actor: "agent",
    alias: "architect",
    architect: "main",
    outcome: agentOutcome(summary),
  };
}

export function fakeHash(n: number): string {
  return n.toString(16).padStart(40, "0");
}

function timestamp(seq: number, offsetSec: number): string {
  return new Date(BASE_START + (seq * 90 + offsetSec) * 1000).toISOString();
}

function specMeta(spec: Spec, seq: number) {
  return {
    seq,
    iteration: spec.iteration,
    ...(spec.slug ? { slug: spec.slug } : {}),
    step: spec.step,
    round: spec.round,
    actor: spec.actor,
    ...(spec.alias ? { alias: spec.alias } : {}),
    ...(spec.actor === "agent" ? { model: { id: "scale-fixture-model" } } : {}),
    ...(spec.architect ? { architect: spec.architect } : {}),
    startedAt: timestamp(seq, 0),
  };
}

export function toStepRecord(spec: Spec, seq: number): StepRecord {
  const recordId = recordDirName(seq, spec);
  return {
    ...specMeta(spec, seq),
    endedAt: timestamp(seq, 30),
    ...(spec.ok !== undefined ? { ok: spec.ok } : {}),
    ...(spec.cause ? { cause: spec.cause } : {}),
    ...(spec.commit ? { commit: spec.commit } : {}),
    ...(spec.outcome
      ? {
          outcome: {
            ...spec.outcome,
            concerns: spec.outcome.concerns.map((concern, i) => ({
              ...concern,
              id: `${recordId}#${i + 1}`,
            })),
          },
        }
      : {}),
  } as StepRecord;
}

/** Writes record directories in the folder-store layout (see scale-fixture.ts). */
export async function writeRecordFiles(
  store: ArtifactStore,
  specs: readonly Spec[],
): Promise<void> {
  const write = async (spec: Spec, seq: number): Promise<void> => {
    const dir = path.join(store.recordsDir, recordDirName(seq, spec));
    await fs.promises.mkdir(dir, { recursive: true });
    await fs.promises.writeFile(
      path.join(dir, "started.yaml"),
      yaml.stringify(specMeta(spec, seq)),
    );
    if (spec.outcome && spec.actor === "agent") {
      const outcomeDir = path.join(dir, "outcome");
      await fs.promises.mkdir(outcomeDir, { recursive: true });
      await fs.promises.writeFile(
        path.join(outcomeDir, `${spec.step}.yaml`),
        yaml.stringify(spec.outcome),
      );
    }
    await fs.promises.writeFile(
      path.join(dir, "end.yaml"),
      yaml.stringify({
        endedAt: timestamp(seq, 30),
        ...(spec.ok !== undefined ? { ok: spec.ok } : {}),
        ...(spec.cause ? { cause: spec.cause } : {}),
        ...(spec.commit ? { commit: spec.commit } : {}),
      }),
    );
  };
  for (let i = 0; i < specs.length; i += 48) {
    await Promise.all(
      specs.slice(i, i + 48).map((spec, j) => write(spec, i + j + 1)),
    );
  }
}

export interface FingerprintInfo {
  kind: ConcernKind;
  text: string;
  seqs: number[];
  slugs: (string | undefined)[];
  ingestIds: string[];
}

/** Every fingerprint and debt text over ordered specs, with raise facts. */
export function fingerprintIndex(specs: readonly Spec[]): {
  byKey: Map<string, FingerprintInfo>;
  debtFirstId: Map<string, string>;
} {
  const byKey = new Map<string, FingerprintInfo>();
  const debtFirstId = new Map<string, string>();
  specs.forEach((spec, i) => {
    const seq = i + 1;
    for (const [pos, concern] of (spec.outcome?.concerns ?? []).entries()) {
      const key = recordedConcernId(concern);
      const ingestId = `${recordDirName(seq, spec)}#${pos + 1}`;
      const info = byKey.get(key) ?? {
        kind: concern.kind as ConcernKind,
        text: concern.text,
        seqs: [],
        slugs: [],
        ingestIds: [],
      };
      info.seqs.push(seq);
      info.ingestIds.push(ingestId);
      info.slugs.push(spec.slug);
      byKey.set(key, info);
      if (concern.kind === "debt" && !debtFirstId.has(concern.text)) {
        debtFirstId.set(concern.text, ingestId);
      }
    }
  });
  return { byKey, debtFirstId };
}
