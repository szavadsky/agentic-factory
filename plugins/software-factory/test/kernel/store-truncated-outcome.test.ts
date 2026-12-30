import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { makeTmp } from "../helpers/tmp.js";

describe("agent-written truncated outcome", () => {
  it("drops malformed debtClosed/steerAnswers/replies entries instead of crashing derive", async () => {
    const goalDir = makeTmp("factory-truncated-outcome-");
    try {
      const store = createFolderStore(goalDir, undefined, {});
      await store.ensureLayout();
      const turn = await store.startRecord({
        iteration: 1,
        slug: "task",
        step: "implement",
        round: 1,
        actor: "agent",
        alias: "implementer",
        model: { id: "fake" },
      });
      const dir = fs
        .readdirSync(path.join(goalDir, "records"), { withFileTypes: true })
        .find((e) => e.isDirectory());
      expect(dir).toBeDefined();
      // Agent mid-stream: entries missing keys, a bare string, and valid ones.
      fs.writeFileSync(
        path.join(goalDir, "records", dir!.name, "outcome.yaml"),
        [
          "ending:",
          "  ending: integrate",
          "summary: partial write",
          "concerns: []",
          "forward: []",
          "debtClosed:",
          "  - reason: id line not yet written",
          "  - just a string",
          "  - id: 00001-i1-x-implement-r1#1",
          "    reason: done",
          "steerAnswers:",
          "  - answer: steer line not yet written",
          "  - steer: s1",
          "    answer: done",
          "replies:",
          "  - reply: finding line not yet written",
          "  - finding: 1",
          "    reply: done",
          "",
        ].join("\n"),
      );
      const records = await store.listRecords();
      expect(records.length).toBe(1);
      const outcome = records[0]?.outcome;
      expect(outcome?.debtClosed).toEqual([
        { id: "00001-i1-x-implement-r1#1", reason: "done" },
      ]);
      expect(outcome?.steerAnswers).toEqual([{ steer: "s1", answer: "done" }]);
      expect(outcome?.replies).toEqual([{ finding: 1, reply: "done" }]);
      await turn.finish({ ok: true });
    } finally {
      removeTreeSync(goalDir);
    }
  });
});
