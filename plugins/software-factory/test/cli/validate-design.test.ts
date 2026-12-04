import { describe, expect, it } from "bun:test";
import {
  runValidate,
  taskFile,
  withTmp,
  writeFile,
} from "../helpers/validate.js";

function registerFactoryValidateDesignSelectors(): void {
  const withDesign = (slug: string, selector: string) =>
    taskFile(slug, []).replace(
      "deps: []",
      `deps: []\ndesign: [${JSON.stringify(selector)}]`,
    );

  it(
    "accepts a task whose design selector resolves in the goal plan",
    withTmp(async (root) => {
      writeFile(root, "plan.md", "# Plan\n\n## Design\n\nThe chosen design.\n");
      const file = writeFile(
        root,
        "tasks/alpha.md",
        withDesign("alpha", "Design"),
      );
      const result = await runValidate(file);
      expect(result.code).toBe(0);
      expect(result.err).toBe("");
    }),
  );

  it(
    "rejects a task whose design selector names no heading",
    withTmp(async (root) => {
      writeFile(root, "plan.md", "# Plan\n\n## Design\n\nThe chosen design.\n");
      const file = writeFile(
        root,
        "tasks/alpha.md",
        withDesign("alpha", "Ghost"),
      );
      const result = await runValidate(file);
      expect(result.code).toBe(1);
      expect(result.err).toContain(
        'task "alpha" design selector "Ghost" names no heading in plan.md',
      );
    }),
  );

  it(
    "resolves an epic task's selector in its epic's plan",
    withTmp(async (root) => {
      writeFile(
        root,
        "epics/auth.md",
        "# Auth\n\n## Auth design\n\nEpic design.\n",
      );
      const file = writeFile(
        root,
        "tasks/auth.login.md",
        withDesign("auth.login", "Auth design").replace(
          "deps: []",
          "deps: []\nepic: auth",
        ),
      );
      const result = await runValidate(file);
      expect(result.code).toBe(0);
      expect(result.err).toBe("");
    }),
  );
}

describe("factory validate design selectors", () => {
  registerFactoryValidateDesignSelectors();
});
