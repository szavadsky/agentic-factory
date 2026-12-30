import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import path from "node:path";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { schemaCheck } from "../../src/schema-check.js";
import { makeTmp, writeTmpFile } from "../helpers/tmp.js";

const PACKAGE_ROOT = path.join(import.meta.dir, "..", "..");

const ARCHIVED_TASK = `---
slug: demo.archived
title: Archived task
kind: development
flow: implement-review
deps: []
design:
  - "Design#L1-L5"
---

done when: archived work landed
`;

const LIVE_TASK = `---
slug: demo.live
title: Live task
kind: development
flow: implement-review
deps: []
design:
  - "MissingHeading"
---

done when: live work lands
`;

let root: string;

const write = (rel: string, content: string): void =>
  writeTmpFile(root, rel, content);
const factory = (rel: string): string => path.join(root, ".factory", rel);

beforeEach(() => {
  root = makeTmp("schema-validation-archive-");
  write(".factory/repo.yaml", "baseBranch: main\n");
  write(".factory/run.yaml", "aliases: {}\n");
});

afterEach(() => {
  removeTreeSync(root);
});

async function run(): Promise<{
  code: number;
  out: string[];
  err: string[];
}> {
  return await schemaCheck({
    packageRoot: PACKAGE_ROOT,
    artifactRoot: root,
    treeRoot: undefined,
    runConfig: undefined,
  });
}

describe("schema validation of archived task originals", () => {
  it.skipIf(process.platform === "win32")(
    "suppresses design-selector findings for <goal>/archive/tasks without archive/plan.md",
    async () => {
      write(
        ".factory/artifacts/demo/archive/tasks/demo.archived.md",
        ARCHIVED_TASK,
      );
      const result = await run();
      expect(result.err).toEqual([]);
      expect(result.code).toBe(0);
      // Five valid items: package process.yaml and harness profiles, repo.yaml, run.yaml, archived task.
      expect(result.out.join("\n")).toContain(
        "5 schema-enforced file(s) valid",
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "still yields a finding for a malformed archived task",
    async () => {
      write(
        ".factory/artifacts/demo/archive/tasks/demo.broken.md",
        "---\nslug: wrong.slug\ntitle: Broken\n---\n\nbody\n",
      );
      const result = await run();
      expect(result.code).toBe(1);
      expect(result.err.join("\n")).toContain(
        factory("artifacts/demo/archive/tasks/demo.broken.md"),
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "still yields a finding for a live task with a dangling selector",
    async () => {
      write(
        ".factory/artifacts/demo/plan.md",
        "# Plan\n\n## Design\n\nText.\n",
      );
      write(
        ".factory/artifacts/demo/archive/tasks/demo.archived.md",
        ARCHIVED_TASK,
      );
      write(".factory/artifacts/demo/tasks/demo.live.md", LIVE_TASK);
      const result = await run();
      expect(result.code).toBe(1);
      expect(result.err).toEqual([
        `${factory("artifacts/demo/tasks")}: task "demo.live" design selector "MissingHeading" names no heading in plan.md`,
      ]);
    },
  );

  it.skipIf(process.platform === "win32")(
    "yields no dep finding for an archived task depending on a live task, but fails a live task with a dangling dep",
    async () => {
      write(
        ".factory/artifacts/demo/archive/tasks/demo.archived.md",
        ARCHIVED_TASK.replace("deps: []", "deps: [demo.live]")
          .replace('  - "Design#L1-L5"\n', "")
          .replace("design:\n", ""),
      );
      expect((await run()).err).toEqual([]);
      write(
        ".factory/artifacts/demo/tasks/demo.live.md",
        LIVE_TASK.replace("deps: []", "deps: [demo.gone]")
          .replace('  - "MissingHeading"\n', "")
          .replace("design:\n", ""),
      );
      const result = await run();
      expect(result.code).toBe(1);
      expect(result.err.join("\n")).toContain("demo.gone");
      expect(result.err.join("\n")).not.toContain("archive/tasks");
    },
  );
});
