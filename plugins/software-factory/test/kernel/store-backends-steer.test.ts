import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import { steerGoal } from "../../src/cli/commands.js";
import { createArtifactStore } from "../../src/kernel/store-backend.js";
import type { ArtifactBackend } from "../../src/kernel/types.js";
import {
  BACKENDS,
  bareFiles,
  makeBackendGoal,
  removeGoal,
  tempGoalPaths,
  tracked,
} from "./backend-helpers.js";

async function publishSteer(backend: ArtifactBackend): Promise<void> {
  const goal = await makeBackendGoal(backend);
  try {
    const created = await steerGoal(goal.repo.dir, "demo", {
      text: "prefer small diffs\n",
      source: "test",
    });
    expect(fs.existsSync(created)).toBe(true);
    const store = createArtifactStore(tempGoalPaths(goal.repo), {});
    const inbox = await store.mailbox.files("inbox");
    expect(inbox).toHaveLength(1);
    expect(await store.mailbox.read("inbox", inbox[0]!)).toBe(
      "prefer small diffs\n",
    );
    const persisted =
      backend === "git-repo"
        ? bareFiles(goal.bare!)
        : backend === "same-repo"
          ? tracked(goal.repo)
          : [];
    if (backend !== "folder") {
      expect(
        persisted.some((file) => file.endsWith(`mailbox/inbox/${inbox[0]}`)),
      ).toBe(true);
    }
  } finally {
    removeGoal(goal);
  }
}

describe("KERNEL0 scenario over every artifact backend", () => {
  describe("steer", () => {
    for (const backend of BACKENDS) {
      it(
        `publishes a steer into the ${backend} store`,
        () => publishSteer(backend),
        60_000,
      );
    }
  });
});
