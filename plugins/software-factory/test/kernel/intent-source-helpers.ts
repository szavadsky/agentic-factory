import { expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runDispatch } from "../../src/kernel/dispatch.js";
import { postSteer } from "../../src/kernel/mailbox.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import type { TmpRepo } from "../helpers/tmp-repo.js";
import { task } from "./helpers.js";
import { whenTurn, writeTask } from "./s2-helpers.js";
import {
  approver,
  editPlan,
  implementer,
  routeIntent,
  writePlan,
} from "./steer-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

export const REPO_BEFORE =
  "# Repo intent\n\nThe factory carries every intent bullet.\nDrop the export requirement.\n";
export const REPO_EXPORT =
  "# Repo intent\n\nThe factory carries every intent bullet.\nExport is in scope.\n";
/** The delta goal's shape: a note that names the repo file as its source. */
export const POINTER =
  "# Goal\n\nBuild the factory fully as specified in `INTENT.md` (repo root).\n";
/** The repo intent as a central index that links the files carrying it. */
export const LINKED_INTENT = "# Repo intent\n\n- [Core](intent/core.md)\n";

export function intentPath(runtime: KernelRuntime): string {
  return path.join(runtime.store.goalDir, "intent.md");
}

export function readIntent(runtime: KernelRuntime): string {
  return fs.readFileSync(intentPath(runtime), "utf8");
}

/** The repo intent file the pointer note names, in the goal checkout. */
export function repoIntentPath(runtime: KernelRuntime): string {
  return path.join(runtime.paths.goalCheckout, "INTENT.md");
}

export function packAt(
  runtime: KernelRuntime,
  packPath: string | undefined,
): string {
  return fs.readFileSync(path.join(runtime.store.goalDir, packPath!), "utf8");
}

export function packDataAt(
  runtime: KernelRuntime,
  packPath: string | undefined,
): string {
  return fs.readFileSync(
    path.join(
      runtime.store.goalDir,
      path.dirname(packPath!),
      "context-data.json",
    ),
    "utf8",
  );
}

/**
 * The architect turn that edits the plan, answers the steer, and the no-op
 * planner turn after it.
 */
export function scriptArchitect(
  harness: FakeHarness,
  runtime: KernelRuntime,
  opts: { summary: string; answer: string },
): void {
  harness.script((req, ctx) => {
    expect(promptWithFolder(req)).toContain("- s1 (mailbox/inbox/s1.md)");
    editPlan(runtime);
    ctx.writeOutcome(
      outcome({
        summary: opts.summary,
        decision: "continue",
        steerAnswers: [{ steer: "s1", answer: opts.answer }],
      }),
    );
    return fakeTurnResult(req);
  });
  harness.script((req, ctx) => {
    ctx.writeOutcome(outcome({ summary: "tasks unchanged" }));
    return fakeTurnResult(req);
  });
}

/**
 * Drives one iteration to its boundary with a pending intent-routed steer and a
 * caller-provided intent note: alpha merges, the held beta never starts, and
 * the plan check falls through to the boundary.
 */
export async function dispatchPointerSteer(
  harness: FakeHarness,
  runtime: KernelRuntime,
  note: string = POINTER,
) {
  writePlan(runtime);
  await writeTask(runtime, task("alpha", { scope: ["alpha.txt"] }));
  await writeTask(runtime, task("beta", { scope: ["beta.txt"] }));
  fs.writeFileSync(intentPath(runtime), note, "utf8");
  harness.script(
    implementer("alpha.txt", async () => {
      await postSteer(runtime.store, "s1", "Amend intent: export is in scope.");
    }),
    { when: whenTurn({ slug: "alpha", step: "implement" }) },
  );
  harness.script(routeIntent(runtime), { when: whenTurn({ step: "pm" }) });
  harness.script(approver("alpha is correct"), {
    when: whenTurn({ slug: "alpha", step: "review" }),
  });
  return runDispatch(runtime, { iteration: 1 });
}

/** The one intent turn's record, or undefined when the turn never landed. */
export async function intentRecord(runtime: KernelRuntime) {
  return (await runtime.store.listRecords()).find(
    (record) =>
      record.step === "intent" && record.slug === "s1" && record.endedAt,
  );
}

/** A checkout with no uncommitted edit survives the next reset. */
export function expectCleanCheckout(
  runtime: KernelRuntime,
  repo: TmpRepo,
): void {
  const status = repo.git(["status", "--porcelain"], {
    cwd: runtime.paths.goalCheckout,
  });
  expect(status.stdout).toBe("");
}

/** The repo file is edited and committed on the goal branch; the note is not. */
export async function expectRepoIntentCarried(
  runtime: KernelRuntime,
  repo: TmpRepo,
  source: string,
): Promise<void> {
  expect(readIntent(runtime)).toBe(POINTER);
  expect(fs.readFileSync(source, "utf8")).toBe(REPO_EXPORT);
  expectCleanCheckout(runtime, repo);
  const record = await intentRecord(runtime);
  expect(record?.diff).toContain("--- INTENT.md");
  expect(record?.diff).toContain("+Export is in scope.");
  expect(record?.commit).toBeDefined();
  expect(record?.checkoutWrites).toEqual(["INTENT.md"]);
  const ancestor = repo.git(
    ["merge-base", "--is-ancestor", record!.commit!, "HEAD"],
    { cwd: runtime.paths.goalCheckout, allowFail: true },
  );
  expect(ancestor.code).toBe(0);
  expect(
    (await runtime.store.listRecords()).some(
      (entry) => entry.step === "containment",
    ),
  ).toBe(false);
}
