import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { containmentViolation } from "../../src/kernel/worktree.js";
import { cleanupFlowRepo } from "./s2-helpers.js";
import {
  REPO_EXPORT,
  concurrentIntentCheckout,
  startIntentTurn,
} from "./intent-source-helpers.js";

async function exemptsOpenIntentSourceEdit(): Promise<void> {
  const { repo, runtime, source, worktree, branch, snapshot } =
    await concurrentIntentCheckout();
  try {
    await startIntentTurn(runtime);
    fs.writeFileSync(source, REPO_EXPORT, "utf8");
    // The source entry is the intent turn's; another checkout path is not.
    expect(
      await containmentViolation(runtime, worktree, branch, snapshot),
    ).toBeUndefined();
    expect(
      (await runtime.store.listRecords()).filter(
        (r) => r.step === "containment",
      ),
    ).toHaveLength(0);
    fs.writeFileSync(
      path.join(runtime.paths.goalCheckout, "other.txt"),
      "task\n",
      "utf8",
    );
    expect(
      await containmentViolation(runtime, worktree, branch, snapshot),
    ).toBeUndefined();
    const incidents = (await runtime.store.listRecords()).filter(
      (r) => r.step === "containment",
    );
    expect(incidents).toHaveLength(1);
    expect(incidents[0]!.cause?.kind).toBe("outside-change");
    expect(incidents[0]!.cause?.detail).toContain(runtime.paths.goalCheckout);
    expect(incidents[0]!.cause?.detail).toContain("other.txt");
  } finally {
    cleanupFlowRepo(repo);
  }
}

async function exemptsIntentCommitBeforeRecord(): Promise<void> {
  const { repo, runtime, source, worktree, branch, snapshot } =
    await concurrentIntentCheckout();
  try {
    await startIntentTurn(runtime);
    fs.writeFileSync(source, REPO_EXPORT, "utf8");
    repo.git(["add", "INTENT.md"], { cwd: runtime.paths.goalCheckout });
    repo.git(["commit", "-m", "factory: s1 intent change"], {
      cwd: runtime.paths.goalCheckout,
    });
    // The record is still open, so the commit is not on its end yet.
    expect(
      await containmentViolation(runtime, worktree, branch, snapshot),
    ).toBeUndefined();
    expect(
      (await runtime.store.listRecords()).filter(
        (r) => r.step === "containment",
      ),
    ).toHaveLength(0);
  } finally {
    cleanupFlowRepo(repo);
  }
}

async function closedIntentStillBreachesSourceEdit(): Promise<void> {
  const { repo, runtime, source, worktree, branch, snapshot } =
    await concurrentIntentCheckout();
  try {
    const record = await startIntentTurn(runtime);
    await record.finish({ ok: true });
    fs.writeFileSync(source, REPO_EXPORT, "utf8");
    // The intent record is closed, so its declared path is no longer excused.
    expect(
      await containmentViolation(runtime, worktree, branch, snapshot),
    ).toBeUndefined();
    const incidents = (await runtime.store.listRecords()).filter(
      (r) => r.step === "containment",
    );
    expect(incidents).toHaveLength(1);
    expect(incidents[0]!.cause?.kind).toBe("outside-change");
    expect(incidents[0]!.cause?.detail).toContain(runtime.paths.goalCheckout);
    expect(incidents[0]!.cause?.detail).toContain("INTENT.md");
  } finally {
    cleanupFlowRepo(repo);
  }
}

async function stillBreachesTaskCheckoutEdit(): Promise<void> {
  const { repo, runtime, source, worktree, branch, snapshot } =
    await concurrentIntentCheckout();
  try {
    fs.writeFileSync(source, REPO_EXPORT, "utf8");
    expect(
      await containmentViolation(runtime, worktree, branch, snapshot),
    ).toBeUndefined();
    const incidents = (await runtime.store.listRecords()).filter(
      (r) => r.step === "containment",
    );
    expect(incidents).toHaveLength(1);
    expect(incidents[0]!.cause?.kind).toBe("outside-change");
    expect(incidents[0]!.cause?.detail).toContain(runtime.paths.goalCheckout);
    expect(incidents[0]!.cause?.detail).toContain("INTENT.md");
  } finally {
    cleanupFlowRepo(repo);
  }
}

describe("intent source steer", () => {
  it(
    "does not blame a task settle for an open intent turn's source edit",
    exemptsOpenIntentSourceEdit,
    60_000,
  );
  it(
    "does not blame a task settle for an intent commit whose record is still open",
    exemptsIntentCommitBeforeRecord,
    60_000,
  );
  it(
    "records an outside-change incident for a task's goal-checkout edit with no intent turn",
    stillBreachesTaskCheckoutEdit,
    60_000,
  );
  it(
    "stops exempting the source once its intent record closes",
    closedIntentStillBreachesSourceEdit,
    60_000,
  );
});
