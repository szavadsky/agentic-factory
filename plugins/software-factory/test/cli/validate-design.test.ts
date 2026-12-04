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

  const terminalRecord = (
    root: string,
    slug: string,
    step: string,
    seq: number,
    base = "records",
  ): void => {
    const dir = `${base}/${String(seq).padStart(5, "0")}-i1-${slug}-${step}-r1`;
    writeFile(
      root,
      `${dir}/started.yaml`,
      `seq: ${seq}\niteration: 1\nslug: ${slug}\nstep: ${step}\nround: 1\nactor: script\n`,
    );
    writeFile(
      root,
      `${dir}/end.yaml`,
      "ok: true\nendedAt: 2026-01-02T03:04:05.000Z\n",
    );
  };

  const statusJson = (terminal: {
    merged?: string[];
    finished?: string[];
    cancelled?: string[];
  }): string =>
    JSON.stringify({
      goal: "goal",
      tasks: {
        open: [],
        merged: (terminal.merged ?? []).map((slug) => ({ slug })),
        finished: (terminal.finished ?? []).map((slug) => ({ slug })),
        parked: [],
        superseded: [],
        cancelled: (terminal.cancelled ?? []).map((slug) => ({ slug })),
      },
    });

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

  it(
    "ignores a renamed heading cited only by a merged task",
    withTmp(async (root) => {
      writeFile(root, "plan.md", "# Plan\n\n## Design\n\nThe chosen design.\n");
      const file = writeFile(
        root,
        "tasks/alpha.md",
        withDesign("alpha", "Ghost"),
      );
      terminalRecord(root, "alpha", "merge", 1);
      const result = await runValidate(file);
      expect(result.code).toBe(0);
      expect(result.err).toBe("");
    }),
  );

  it(
    "ignores a renamed heading cited by a cancelled task",
    withTmp(async (root) => {
      writeFile(root, "plan.md", "# Plan\n\n## Design\n\nThe chosen design.\n");
      const file = writeFile(
        root,
        "tasks/alpha.md",
        withDesign("alpha", "Ghost"),
      );
      terminalRecord(root, "alpha", "cancel", 1);
      const result = await runValidate(file);
      expect(result.code).toBe(0);
      expect(result.err).toBe("");
    }),
  );

  it(
    "skips a merged task in the split layout via the status snapshot",
    withTmp(async (root) => {
      writeFile(
        root,
        "artifacts/goal/plan.md",
        "# Plan\n\n## Design\n\nThe chosen design.\n",
      );
      const file = writeFile(
        root,
        "artifacts/goal/tasks/alpha.md",
        withDesign("alpha", "Ghost"),
      );
      writeFile(
        root,
        "artifacts/goal/status.json",
        statusJson({ merged: ["alpha"] }),
      );
      terminalRecord(root, "alpha", "merge", 1, "records/goal");
      const result = await runValidate(file);
      expect(result.code).toBe(0);
      expect(result.err).toBe("");
    }),
  );

  it(
    "ignores a renamed heading cited by a finished task",
    withTmp(async (root) => {
      writeFile(root, "plan.md", "# Plan\n\n## Design\n\nThe chosen design.\n");
      const file = writeFile(
        root,
        "tasks/alpha.md",
        withDesign("alpha", "Ghost"),
      );
      terminalRecord(root, "alpha", "finish", 1);
      const result = await runValidate(file);
      expect(result.code).toBe(0);
      expect(result.err).toBe("");
    }),
  );

  it(
    "ignores a renamed heading cited by a spike settled through merge",
    withTmp(async (root) => {
      writeFile(root, "plan.md", "# Plan\n\n## Design\n\nThe chosen design.\n");
      const file = writeFile(
        root,
        "tasks/alpha.md",
        withDesign("alpha", "Ghost").replace("kind: task", "kind: spike"),
      );
      terminalRecord(root, "alpha", "merge", 1);
      const result = await runValidate(file);
      expect(result.code).toBe(0);
      expect(result.err).toBe("");
    }),
  );

  it(
    "still reports an open task's broken selector beside a merged one",
    withTmp(async (root) => {
      writeFile(root, "plan.md", "# Plan\n\n## Design\n\nThe chosen design.\n");
      writeFile(root, "tasks/alpha.md", withDesign("alpha", "Ghost"));
      const file = writeFile(
        root,
        "tasks/beta.md",
        withDesign("beta", "Ghost"),
      );
      terminalRecord(root, "alpha", "merge", 1);
      const result = await runValidate(file);
      expect(result.code).toBe(1);
      expect(result.err).toContain(
        'task "beta" design selector "Ghost" names no heading in plan.md',
      );
      expect(result.err).not.toContain('task "alpha"');
    }),
  );
}

describe("factory validate design selectors", () => {
  registerFactoryValidateDesignSelectors();
});
