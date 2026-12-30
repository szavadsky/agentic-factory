import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { loadConfigs } from "../../src/kernel/config.js";
import { makeTmp } from "../helpers/tmp.js";

/** Run one check over a repo whose only file is the given repo-layer YAML. */
function withRepo(yaml: string, run: (root: string) => void): void {
  const root = makeTmp("factory-park-routes-");
  fs.mkdirSync(path.join(root, ".factory"), { recursive: true });
  fs.writeFileSync(path.join(root, ".factory/repo.yaml"), yaml);
  try {
    run(root);
  } finally {
    removeTreeSync(root);
  }
}

describe("repo park routes", () => {
  it("reads per-cause park defaults from the repo layer", () => {
    withRepo(
      [
        "parkRoutes:",
        "  gates:",
        "    action: amend",
        "    reason: fix the named gate on the kept branch",
        "    exception: the gate is already red on base or the repo config",
        "  review-rejected: { action: leave, reason: a rejected premise is the architect's, exception: the rejection names concrete findings }",
        "",
      ].join("\n"),
      (root) => {
        const routes = loadConfigs(root).repo.parkRoutes;
        expect(routes?.gates).toEqual({
          action: "amend",
          reason: "fix the named gate on the kept branch",
          exception: "the gate is already red on base or the repo config",
        });
        expect(routes?.["review-rejected"]?.action).toBe("leave");
      },
    );
  });

  it("reads no park routes from a repo that declares none", () => {
    withRepo("baseBranch: main\n", (root) => {
      expect(loadConfigs(root).repo.parkRoutes).toBeUndefined();
    });
  });
});
