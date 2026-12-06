import { describe, expect, it } from "bun:test";
import path from "node:path";
import { statusGoal } from "../../src/cli/commands.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { testPriceSource } from "../helpers/price-source.js";
import { createTmpRepo } from "../helpers/tmp-repo.js";
import { deadOwner } from "./dead-owner.js";
import { recordStart, task } from "./helpers.js";

describe("FI-102 replay across status", () => {
  it("statusGoal reports live in-flight tasks as running and dead-owner orphans as ready", async () => {
    const repo = createTmpRepo();
    try {
      repo.writeFile(
        ".factory/repo.yaml",
        "baseBranch: main\nartifactRoot: .factory/artifacts\n",
      );
      const goalDir = path.join(repo.dir, ".factory/artifacts/demo");
      const store = createFolderStore(goalDir, undefined, {});
      await store.ensureLayout();
      await store.writeTask(task("dead-task"));
      await store.writeTask(task("live-task"));

      await store.startRecord(
        recordStart({
          slug: "dead-task",
          owner: deadOwner(),
        }),
      );
      await store.startRecord(recordStart({ slug: "live-task" }));

      const plain = await statusGoal(repo.dir, "demo", {
        json: true,
        priceSource: testPriceSource(repo.dir),
      });
      expect(plain.state.tasks["live-task"]?.status).toBe("running");
      expect(plain.state.tasks["dead-task"]?.status).toBe("ready");

      const parsed = JSON.parse(plain.statusJson!) as {
        tasks: { open: { slug: string; status: string }[] };
        distance: { pending: string[] };
      };
      expect(
        parsed.tasks.open.find((t) => t.slug === "live-task")?.status,
      ).toBe("running");
      expect(
        parsed.tasks.open.find((t) => t.slug === "dead-task")?.status,
      ).toBe("ready");
      expect(parsed.distance.pending).toEqual(["dead-task"]);
    } finally {
      repo.cleanup();
    }
  });
});
