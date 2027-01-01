import fs from "node:fs";
import path from "node:path";
import { dispatch } from "../../src/cli/dispatch.js";
import { hostOs } from "../../src/core/os/index.js";
import { stampScratchOwner } from "../../src/core/scratch-owner.js";
import { BOUNDARY_STEPS } from "../../src/kernel/types.js";
import { captureConsole } from "./console-capture.js";
import { disposeTree, tmpBase } from "./tmp.js";

export function taskFile(slug: string, deps: string[]): string {
  return `---\nslug: ${slug}\ntitle: ${slug}\nkind: task\nflow: implement-review\ndeps: [${deps.join(", ")}]\nscope:\n  - "src/**"\n---\n\nDone when: ${slug} works\n`;
}

export function writeFile(root: string, rel: string, content: string): string {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
  return abs;
}

/** The fields inference reads from a record directory's started.yaml. */
export const STARTED = (step: string, round = 1, revision?: number): string =>
  `seq: 42\niteration: 1\nstep: ${step}\nround: ${round}\nactor: agent\n${revision === undefined ? "" : `revision: ${revision}\n`}`;

/** A task step's started.yaml: the slug is what makes its outcome an ending. */
export const TASK_STARTED = (
  step: string,
  round = 1,
  revision?: number,
): string => `${STARTED(step, round, revision)}slug: alpha\n`;

/**
 * An earlier ended launch of the same step, recorded as a change request — or
 * as a QA finding for a `qa` step. `recordDir` is relative to the repo root.
 * When `slug` is provided it scopes the prior launch to its task.
 */
export function priorChange(
  root: string,
  recordDir: string,
  step: string,
  seq: number,
  revision?: number,
  slug?: string,
): void {
  writeFile(
    root,
    `${recordDir}/started.yaml`,
    `seq: ${seq}\niteration: 1\nstep: ${step}\nround: 1\nactor: agent\n${slug === undefined ? "" : `slug: ${slug}\n`}${revision === undefined ? "" : `revision: ${revision}\n`}`,
  );
  writeFile(
    root,
    `${recordDir}/end.yaml`,
    `endedAt: 2024-01-01T00:00:00.000Z\nlaunchKind: ${step === "qa" ? "qa-finding" : "change-request"}\n`,
  );
}

/** `priorChange` for the task `TASK_STARTED` names. */
export function priorTaskChange(
  root: string,
  recordDir: string,
  step: string,
  seq: number,
  revision?: number,
): void {
  priorChange(root, recordDir, step, seq, revision, "alpha");
}

/**
 * The minimal run config that satisfies `process.yaml`'s defaults: every
 * boundary alias, reviewer and flow alias, no subscription pool needed. The
 * fixture names `process.execPath`, an executable that exists on every
 * host, so pre-flight does not depend on an installed dispatcher (CI runners have
 * none).
 */
export function validRunConfig(): string {
  const names = new Set<string>([
    ...BOUNDARY_STEPS,
    "plan-reviewer",
    "pack-preparer",
    "pre-architect-review",
    "plan-checker",
    "implementer",
    "implementer-b",
    "researcher",
    "reviewer",
    "codereviewer",
    "qa",
    "steward",
    "assess",
  ]);
  const lines = [...names].map(
    (name) => `  ${name}: { harness: worker, model: ${name}-model }`,
  );
  return `harnesses:\n  worker: { acpx: { agent: worker, compact: true }, binary: ${JSON.stringify(process.execPath)}, compaction: { enabled: true } }\naliases:\n${lines.join("\n")}\n`;
}

export async function runValidate(
  file: string | undefined,
  extraArgs: string[] = [],
): Promise<{
  code: number;
  out: string;
  err: string;
}> {
  const capture = captureConsole(["log", "error"]);
  try {
    // Offline keeps run-file checks off the price table and the network.
    const args = ["validate", "--offline", ...extraArgs];
    if (file !== undefined) {
      args.push(file);
    }
    const code = await dispatch(args);
    return {
      code,
      out: capture.text("log"),
      err: capture.text("error"),
    };
  } finally {
    capture.release();
  }
}

export async function runValidateWithWarnings(file: string): Promise<{
  code: number;
  out: string;
  err: string;
  warn: string;
}> {
  const capture = captureConsole(["warn"]);
  try {
    const result = await runValidate(file);
    return {
      ...result,
      warn: capture.text("warn"),
    };
  } finally {
    capture.release();
  }
}

export function withTmp(
  fn: (root: string) => Promise<void>,
): () => Promise<void> {
  return async () => {
    const root = fs.mkdtempSync(path.join(tmpBase(), "factory-validate-"));
    stampScratchOwner(root, hostOs());
    // Stop `.git` discovery at the temp base so a stray `.git` in TMPDIR's
    // ancestors (such as `/tmp/.git`) never turns standalone fixtures into repos.
    const parent = path.dirname(root);
    const priorCeiling = process.env.GIT_CEILING_DIRECTORIES;
    const ceilings = priorCeiling
      ? priorCeiling.split(path.delimiter).filter(Boolean)
      : [];
    if (!ceilings.includes(parent)) ceilings.push(parent);
    process.env.GIT_CEILING_DIRECTORIES = ceilings.join(path.delimiter);
    const priorPriceCache = process.env.FACTORY_PRICE_CACHE;
    process.env.FACTORY_PRICE_CACHE = path.join(root, "openrouter-models.json");
    try {
      await fn(root);
    } finally {
      if (priorCeiling === undefined) {
        delete process.env.GIT_CEILING_DIRECTORIES;
      } else {
        process.env.GIT_CEILING_DIRECTORIES = priorCeiling;
      }
      if (priorPriceCache === undefined) {
        delete process.env.FACTORY_PRICE_CACHE;
      } else {
        process.env.FACTORY_PRICE_CACHE = priorPriceCache;
      }
      disposeTree(root);
    }
  };
}

/** A task file with an explicit revision and done-when, for PM decision fixtures. */
export function taskText(
  slug: string,
  revision: number,
  doneWhen: string,
  extra = "",
): string {
  return (
    [
      "---",
      `slug: ${slug}`,
      `title: ${slug}`,
      "kind: task",
      "flow: implement-review",
      `revision: ${revision}`,
      "deps: []",
      "scope:",
      '  - "src/**"',
      ...(extra ? [extra] : []),
      "---",
      "",
      `Done when: ${doneWhen}`,
    ].join("\n") + "\n"
  );
}

/** The turn-start snapshot a PM outcome is judged against, by record seq. */
export function writeSnapshot(
  root: string,
  seq: number,
  texts: Record<string, string>,
): void {
  writeFile(
    root,
    `.records/demo/pm-snapshots/${seq}.json`,
    JSON.stringify(texts, null, 2) + "\n",
  );
}
