import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { createArtifactStore } from "../../src/kernel/store-backend.js";
import {
  makeBackendGoal,
  removeGoal,
  tempGoalPaths,
  tracked,
} from "./backend-helpers.js";

describe("artifact store atomic-write tmp siblings", () => {
  it("ignores atomic-write tmp siblings in GitArtifactWriter even with a legacy .gitignore", async () => {
    const goal = await makeBackendGoal("same-repo");
    try {
      const storeRoot = path.join(goal.repo.dir, ".factory/artifacts");
      const tmpSiblingRel =
        "demo/.gate-identity-ledger.json.tmp.1091558.1797889882416.3313017a0e9d";
      const lookalikeRel = "demo/notes.tmp.md";

      // Freshly prepared ignore hides atomic-write tmp siblings from git status.
      fs.writeFileSync(
        path.join(storeRoot, tmpSiblingRel),
        "partial\n",
        "utf8",
      );
      fs.writeFileSync(path.join(storeRoot, lookalikeRel), "keep me\n", "utf8");
      const freshStatus = goal.repo.git([
        "status",
        "--porcelain",
        "--untracked-files=all",
      ]).stdout;
      expect(freshStatus).not.toContain(tmpSiblingRel);
      expect(freshStatus).toContain(lookalikeRel);

      // Simulate an existing checkout whose .gitignore only lists "*.tmp".
      fs.writeFileSync(path.join(storeRoot, ".gitignore"), "*.tmp\n", "utf8");
      const legacyStatus = goal.repo.git([
        "status",
        "--porcelain",
        "--untracked-files=all",
      ]).stdout;
      expect(legacyStatus).toContain(tmpSiblingRel);

      const store = createArtifactStore(tempGoalPaths(goal.repo), {});
      await store.writeFile("notes.txt", "same-repo\n");
      const files = tracked(goal.repo);
      expect(files).toContain(".factory/artifacts/demo/notes.txt");
      expect(files).toContain(`.factory/artifacts/${lookalikeRel}`);
      expect(files).not.toContain(`.factory/artifacts/${tmpSiblingRel}`);
    } finally {
      removeGoal(goal);
    }
  }, 60_000);
});
