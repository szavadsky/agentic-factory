import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { writeYamlAtomic } from "../../src/core/records/io.js";
import { derive } from "../../src/kernel/derive.js";
import { createFolderStore, recordPath } from "../../src/kernel/store.js";
import { makeTmp } from "../helpers/tmp.js";
import { task } from "./helpers.js";
import { start } from "./store-fixtures.js";

let goalDir: string;

describe("record outcome paths", () => {
  beforeEach(() => {
    goalDir = makeTmp("factory-store-outcome-");
  });
  afterEach(() => {
    removeTreeSync(goalDir);
  });

  it("keeps one outcome file per step and honors a declared path", async () => {
    const store = createFolderStore(goalDir, undefined, {});
    const outcome = (summary: string) => ({
      ending: { ending: "integrate" as const },
      summary,
      concerns: [],
      forward: [],
    });
    const first = await store.startRecord({ ...start(), step: "review" });
    const second = await store.startRecord({ ...start(), step: "review-2" });
    const declared = await store.startRecord({
      ...start(),
      step: "qa",
      outcomePath: "verdicts/qa.yaml",
    });
    await first.finish({ stop: { kind: "done" }, outcome: outcome("one") });
    await second.finish({ stop: { kind: "done" }, outcome: outcome("two") });
    await declared.finish({
      stop: { kind: "done" },
      outcome: outcome("three"),
    });

    expect(first.outcomePath).toBe(
      path.join(first.dir, "outcome", "review.yaml"),
    );
    expect(second.outcomePath).toBe(
      path.join(second.dir, "outcome", "review-2.yaml"),
    );
    expect(declared.outcomePath).toBe(
      path.join(declared.dir, "verdicts", "qa.yaml"),
    );
    expect(fs.existsSync(declared.outcomePath)).toBe(true);
    const records = await store.listRecords();
    expect(records.map((r) => r.outcome?.summary)).toEqual([
      "one",
      "two",
      "three",
    ]);
    for (const turn of [first, second, declared]) {
      expect(fs.statSync(turn.outcomePath).mode & 0o777).toBe(0o444);
    }
  });

  it("reads a legacy outcome.yaml record and resolves it through the store", async () => {
    const store = createFolderStore(goalDir, undefined, {});
    const turn = await store.startRecord(start());
    // Legacy fixture: older runs wrote a root outcome.yaml with a top-level
    // status field instead of a per-step outcome/<step>.yaml with an ending.
    const legacy = {
      status: "done" as const,
      summary: "legacy",
      concerns: [],
      forward: [],
    };
    await writeYamlAtomic(path.join(turn.dir, "outcome.yaml"), legacy);

    const [record] = await store.listRecords();
    expect(record!.outcome).toEqual({ ...legacy, remarkables: [] });
    expect(store.records.file(record!, "outcome.yaml")).toBe(
      path.join(turn.dir, "outcome.yaml"),
    );
  });

  it("reads an old plancheck record and derives its dropped follow-up finished", async () => {
    const store = createFolderStore(goalDir, undefined, {});
    const dir = path.join(goalDir, "records", "00003-i1-plancheck-r1");
    fs.mkdirSync(path.join(dir, "outcome"), { recursive: true });
    await writeYamlAtomic(path.join(dir, "started.yaml"), {
      seq: 3,
      iteration: 1,
      step: "plancheck",
      round: 1,
      actor: "agent",
      alias: "plan-checker",
      prompt: "plan-checker",
      planCheckOrigin: "follow-up-review",
      followUpReviewSlugs: ["dropped"],
      startedAt: "2026-12-31T09:00:00Z",
    });
    await writeYamlAtomic(path.join(dir, "outcome", "plancheck.yaml"), {
      status: "done",
      summary: "plan checked",
      concerns: [],
      forward: [],
      planCheck: {
        verdict: "progress",
        evidence: [],
        followUps: [],
        concerns: [],
        followUpReviews: [
          {
            slug: "dropped",
            action: "drop",
            reason: "nothing breaks without it",
          },
        ],
      },
    });
    await writeYamlAtomic(path.join(dir, "end.yaml"), {
      ok: true,
      stop: { kind: "done" },
      endedAt: "2026-12-31T09:05:00Z",
    });

    const records = await store.listRecords();
    expect(records.map((record) => record.step)).toEqual(["techlead"]);
    expect(recordPath(records[0]!)).toBe("records/00003-i1-plancheck-r1");
    expect(records[0]?.outcome?.summary).toBe("plan checked");
    const state = derive([task("dropped", { source: "concern: 1" })], records);
    expect(state.tasks.dropped?.status).toBe("finished");
    expect(state.tasks.dropped?.cause?.detail).toBe(
      "dropped by tech lead: nothing breaks without it",
    );
  });

  it("prefers outcome/<step>.yaml over a stale legacy outcome.yaml", async () => {
    const store = createFolderStore(goalDir, undefined, {});
    const turn = await store.startRecord({ ...start(), step: "review" });
    // Legacy stale fixture: simulate a leftover root outcome.yaml from an older
    // run so the per-step outcome/<step>.yaml must take precedence over it.
    const stale = {
      status: "done" as const,
      summary: "stale legacy",
      concerns: [],
      forward: [],
    };
    await writeYamlAtomic(path.join(turn.dir, "outcome.yaml"), stale);
    await turn.finish({
      stop: { kind: "done" },
      outcome: {
        ending: { ending: "integrate" },
        summary: "current step outcome",
        concerns: [],
        forward: [],
      },
    });

    const [record] = await store.listRecords();
    expect(record!.outcome?.summary).toBe("current step outcome");
    expect(store.records.file(record!, "outcome.yaml")).toBe(
      path.join(turn.dir, "outcome", "review.yaml"),
    );
  });

  it("seals a deep declared outcome path on close", async () => {
    const store = createFolderStore(goalDir, undefined, {});
    const turn = await store.startRecord({
      ...start(),
      step: "qa",
      outcomePath: "a/b/c/qa.yaml",
    });
    const declared = path.join(turn.dir, "a", "b", "c", "qa.yaml");
    expect(turn.outcomePath).toBe(declared);
    // The default outcome path must not exist: a seal reading it would leave
    // the declared file writable and this test red.
    expect(fs.existsSync(path.join(turn.dir, "outcome", "qa.yaml"))).toBe(
      false,
    );
    await writeYamlAtomic(declared, {
      ending: { ending: "integrate" },
      summary: "deep",
      concerns: [],
      forward: [],
    });
    fs.chmodSync(declared, 0o644);
    await store.records.close(path.basename(turn.dir), {
      stop: { kind: "done" },
      ok: true,
    });
    expect(fs.statSync(declared).mode & 0o777).toBe(0o444);
  });
});
