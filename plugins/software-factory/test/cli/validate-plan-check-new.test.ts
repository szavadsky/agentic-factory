import { describe, expect, it } from "bun:test";
import path from "node:path";
import {
  runValidate,
  STARTED,
  taskFile,
  withTmp,
  writeFile,
} from "../helpers/validate.js";

const PLAN =
  "# Plan\n\n## m1-shape — Plan shape\n\n- done: alpha exists.\n\n- alpha — the first file\n";

const newOutcome = (slug: string): string =>
  `status: done\nsummary: checked\nplanCheck:\n  verdict: progress\n  evidence: []\n  followUps:\n    - kind: new\n      slug: ${slug}\n      milestone: m1-shape\n      reason: a gap inside the milestone\n`;

function goalWithTask(root: string): string {
  writeFile(root, "artifacts/demo/plan.md", PLAN);
  writeFile(root, "artifacts/demo/tasks/alpha.md", taskFile("alpha", []));
  writeFile(
    root,
    ".records/demo/goal.yaml",
    `goalDir: ${path.join(root, "artifacts/demo")}\n`,
  );
  const record = ".records/demo/00012-i1-plancheck-r1";
  writeFile(root, `${record}/started.yaml`, STARTED("plancheck"));
  return record;
}

describe("validate: new follow-up slug", () => {
  it(
    "rejects a slug a task already uses and accepts a fresh one",
    withTmp(async (root) => {
      const record = goalWithTask(root);
      const spent = await runValidate(
        writeFile(root, `${record}/outcome.yaml`, newOutcome("alpha")),
      );
      expect(spent.code).toBe(1);
      expect(spent.err).toContain(
        'new follow-up slug "alpha" is already a task',
      );

      const fresh = await runValidate(
        writeFile(root, `${record}/outcome.yaml`, newOutcome("gamma")),
      );
      expect(fresh.code).toBe(0);
      expect(fresh.out).toContain(": valid");
    }),
  );
  it(
    "rejects a slug a cancelled task spent and accepts a fresh one",
    withTmp(async (root) => {
      const record = goalWithTask(root);
      writeFile(
        root,
        ".records/demo/00001-i1-old-cancel-r1/started.yaml",
        "seq: 1\niteration: 1\nslug: old\nstep: cancel\nround: 1\nactor: script\n",
      );
      writeFile(
        root,
        ".records/demo/00001-i1-old-cancel-r1/end.yaml",
        "ok: true\nendedAt: 2026-01-02T03:04:05.000Z\n",
      );
      const spent = await runValidate(
        writeFile(root, `${record}/outcome.yaml`, newOutcome("old")),
      );
      expect(spent.code).toBe(1);
      expect(spent.err).toContain('new follow-up slug "old" is already a task');

      const fresh = await runValidate(
        writeFile(root, `${record}/outcome.yaml`, newOutcome("gamma")),
      );
      expect(fresh.code).toBe(0);
      expect(fresh.out).toContain(": valid");
    }),
  );
});
