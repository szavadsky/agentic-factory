import { describe, expect, it } from "bun:test";
import path from "node:path";
import {
  runValidate,
  STARTED,
  taskFile,
  taskText,
  writeSnapshot,
  withTmp,
  writeFile,
} from "../helpers/validate.js";

const PLAN =
  "# Plan\n\n## m1-shape — Plan shape\n\n- done: alpha exists.\n\n- alpha — the first file\n";

function stallPmRecord(root: string, actionYaml: string): () => string {
  const pmRecord = ".records/demo/00043-i1-alpha-pm-r1";
  writeFile(
    root,
    `${pmRecord}/started.yaml`,
    "seq: 43\niteration: 1\nslug: alpha\nstep: pm\nround: 1\nactor: agent\n",
  );
  return () =>
    writeFile(
      root,
      `${pmRecord}/outcome.yaml`,
      `status: done\nsummary: routed\nstallRoutes:\n  - slug: alpha\n${actionYaml}`,
    );
}

const LEAVE = "    action: leave\n    reason: needs the architect\n";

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

describe("validate: PM decision rules", () => {
  it(
    "rejects an amend once the amend budget is spent",
    withTmp(async (root) => {
      goalWithTask(root);
      const stallRecord = ".records/demo/00010-i1-alpha-stall-routes-r1";
      writeFile(
        root,
        `${stallRecord}/started.yaml`,
        "seq: 10\niteration: 1\nslug: alpha\nstep: stall-routes\nround: 1\nactor: script\n",
      );
      writeFile(
        root,
        `${stallRecord}/end.yaml`,
        [
          "ok: true",
          "endedAt: 2026-01-02T03:04:05.000Z",
          "outcome:",
          "  status: done",
          "  summary: routed",
          "  concerns: []",
          "  forward: []",
          "  stallRoutes:",
          "    - slug: alpha",
          "      action: amend",
          "      reason: clarified brief",
        ].join("\n") + "\n",
      );
      const pmRecord = ".records/demo/00043-i1-alpha-pm-r1";
      writeFile(
        root,
        `${pmRecord}/started.yaml`,
        "seq: 43\niteration: 1\nslug: alpha\nstep: pm\nround: 1\nactor: agent\n",
      );
      const spent = await runValidate(
        writeFile(
          root,
          `${pmRecord}/outcome.yaml`,
          "status: done\nsummary: routed\nstallRoutes:\n  - slug: alpha\n    action: amend\n    reason: clarified brief\n",
        ),
      );
      expect(spent.code).toBe(1);
      expect(spent.err).toContain("[pm/amend-budget]");
      expect(spent.err).toContain("already spent 1 of 1");
    }),
  );
  it(
    "accepts the first amend",
    withTmp(async (root) => {
      goalWithTask(root);
      const pmRecord = ".records/demo/00043-i1-alpha-pm-r1";
      writeFile(
        root,
        `${pmRecord}/started.yaml`,
        "seq: 43\niteration: 1\nslug: alpha\nstep: pm\nround: 1\nactor: agent\n",
      );
      const fresh = await runValidate(
        writeFile(
          root,
          `${pmRecord}/outcome.yaml`,
          "status: done\nsummary: routed\nstallRoutes:\n  - slug: alpha\n    action: amend\n    reason: clarified brief\n",
        ),
      );
      expect(fresh.code).toBe(0);
      expect(fresh.out).toContain(": valid");
    }),
  );
  it(
    "rejects an unchanged amend from the turn snapshot",
    withTmp(async (root) => {
      goalWithTask(root);
      const alpha = taskText("alpha", 1, "alpha exists");
      writeFile(root, "artifacts/demo/tasks/alpha.md", alpha);
      writeSnapshot(root, 43, { alpha });
      const route = stallPmRecord(
        root,
        "    action: amend\n    reason: clarified brief\n",
      );
      const spent = await runValidate(route());
      expect(spent.code).toBe(1);
      expect(spent.err).toContain("[pm/amend-changes]");
    }),
  );
  it(
    "rejects an amend that does not bump revision",
    withTmp(async (root) => {
      goalWithTask(root);
      writeSnapshot(root, 43, {
        alpha: taskText("alpha", 1, "old done when"),
      });
      writeFile(
        root,
        "artifacts/demo/tasks/alpha.md",
        taskText("alpha", 1, "new done when"),
      );
      const route = stallPmRecord(
        root,
        "    action: amend\n    reason: clarified brief\n",
      );
      const spent = await runValidate(route());
      expect(spent.code).toBe(1);
      expect(spent.err).toContain("[pm/amend-edits]");
      expect(spent.err).toContain("from 1 to 2, not 1");
    }),
  );
  it(
    "accepts an amend that changes the file and bumps revision",
    withTmp(async (root) => {
      goalWithTask(root);
      writeSnapshot(root, 43, {
        alpha: taskText("alpha", 1, "old done when"),
      });
      writeFile(
        root,
        "artifacts/demo/tasks/alpha.md",
        taskText("alpha", 2, "new done when"),
      );
      const route = stallPmRecord(
        root,
        "    action: amend\n    reason: clarified brief\n",
      );
      const fresh = await runValidate(route());
      expect(fresh.code).toBe(0);
      expect(fresh.out).toContain(": valid");
    }),
  );
  it(
    "rejects a leave that edits the routed file",
    withTmp(async (root) => {
      goalWithTask(root);
      writeSnapshot(root, 43, {
        alpha: taskText("alpha", 1, "old done when"),
      });
      writeFile(
        root,
        "artifacts/demo/tasks/alpha.md",
        taskText("alpha", 1, "new done when"),
      );
      const route = stallPmRecord(
        root,
        "    action: leave\n    reason: needs the architect\n",
      );
      const spent = await runValidate(route());
      expect(spent.code).toBe(1);
      expect(spent.err).toContain("[pm/amend-edits]");
      expect(spent.err).toContain("never edits");
    }),
  );
  it(
    "accepts a leave when snapshot-listed tasks carry this stall's source and an unrouted base",
    withTmp(async (root) => {
      goalWithTask(root);
      const alpha = taskText("alpha", 1, "alpha exists");
      const merged = taskText(
        "gate-setup-cost-reconcile",
        1,
        "reconciles the kept work",
        'base: gate-setup-cost\nsource: "stall: 1"',
      );
      writeFile(root, "artifacts/demo/tasks/alpha.md", alpha);
      writeFile(
        root,
        "artifacts/demo/tasks/gate-setup-cost-reconcile.md",
        merged,
      );
      writeSnapshot(root, 43, { alpha, "gate-setup-cost-reconcile": merged });
      const route = stallPmRecord(root, LEAVE);
      const fresh = await runValidate(route());
      expect(fresh.code).toBe(0);
      expect(fresh.out).toContain(": valid");
    }),
  );
  it(
    "rejects a genuinely new unrouted task continuing a base outside the stall, then accepts after a later snapshot omits it",
    withTmp(async (root) => {
      goalWithTask(root);
      const alpha = taskText("alpha", 1, "alpha exists");
      const beta = taskText("beta", 1, "beta exists");
      writeFile(root, "artifacts/demo/tasks/alpha.md", alpha);
      writeFile(root, "artifacts/demo/tasks/beta.md", beta);
      writeSnapshot(root, 43, { alpha, beta });
      writeFile(
        root,
        "artifacts/demo/tasks/gamma.md",
        taskText("gamma", 1, "gamma exists", 'base: beta\nsource: "stall: 1"'),
      );
      const route = stallPmRecord(root, LEAVE);
      const spent = await runValidate(route());
      expect(spent.code).toBe(1);
      expect(spent.err).toContain("[pm/new-task-claim]");
      expect(spent.err).toContain(
        'new task "gamma" continues "beta", which is not in this stall',
      );
      writeSnapshot(root, 50, { alpha, beta });
      const fresh = await runValidate(route());
      expect(fresh.code).toBe(0);
      expect(fresh.out).toContain(": valid");
    }),
  );
});

function planCheckDecision(
  root: string,
  followUpsYaml: string,
  route: string,
): () => string {
  const record = ".records/demo/00011-i1-plancheck-r1";
  writeFile(
    root,
    `${record}/started.yaml`,
    "seq: 11\niteration: 1\nslug: alpha\nstep: plancheck\nround: 1\nactor: agent\n",
  );
  writeFile(
    root,
    `${record}/end.yaml`,
    [
      "ok: true",
      "endedAt: 2026-01-02T03:04:05.000Z",
      "outcome:",
      "  status: done",
      "  summary: checked",
      "  concerns: []",
      "  forward: []",
      "  planCheck:",
      "    verdict: progress",
      "    followUps:",
      followUpsYaml.trimEnd(),
    ].join("\n") + "\n",
  );
  const pmRecord = ".records/demo/00043-i1-alpha-pm-r1";
  writeFile(
    root,
    `${pmRecord}/started.yaml`,
    "seq: 43\niteration: 1\nslug: alpha\nstep: pm\nround: 1\nactor: agent\n",
  );
  return () =>
    writeFile(
      root,
      `${pmRecord}/outcome.yaml`,
      `status: done\nsummary: routed\nplanCheckRoutes:\n  - slug: alpha\n    action: ${route}\n    reason: routed\n`,
    );
}

describe("validate: plan-check decision rules", () => {
  it(
    "rejects a replace follow-up continued with no new task",
    withTmp(async (root) => {
      goalWithTask(root);
      const route = planCheckDecision(
        root,
        "      - kind: replace\n        slug: alpha\n        milestone: m1-shape\n        reason: rewrite alpha\n",
        "continue",
      );
      const spent = await runValidate(route());
      expect(spent.code).toBe(1);
      expect(spent.err).toContain("[pm/replace-one]");
    }),
  );
  it(
    "rejects a split follow-up written as one task",
    withTmp(async (root) => {
      goalWithTask(root);
      writeFile(
        root,
        "artifacts/demo/tasks/gamma.md",
        taskText(
          "gamma",
          1,
          "gamma exists",
          'base: alpha\nsource: "plan-check: 1"',
        ),
      );
      const route = planCheckDecision(
        root,
        "      - kind: split\n        slug: alpha\n        milestone: m1-shape\n        reason: split alpha\n",
        "continue",
      );
      const spent = await runValidate(route());
      expect(spent.code).toBe(1);
      expect(spent.err).toContain("[pm/split-many]");
      expect(spent.err).toContain("split into 1 task");
    }),
  );
  it(
    "accepts a missing-dep continue that writes the dead dep",
    withTmp(async (root) => {
      goalWithTask(root);
      writeFile(
        root,
        "artifacts/demo/tasks/alpha.md",
        taskFile("alpha", ["ghost"]),
      );
      writeFile(
        root,
        "artifacts/demo/tasks/ghost.md",
        taskText("ghost", 1, "ghost exists", 'source: "plan-check: 1"'),
      );
      const route = planCheckDecision(
        root,
        "      - kind: missing-dep\n        slug: alpha\n        dep: ghost\n        milestone: m1-shape\n        reason: ghost is gone\n",
        "continue",
      );
      const fresh = await runValidate(route());
      expect(fresh.code).toBe(0);
      expect(fresh.out).toContain(": valid");
    }),
  );
  it(
    "credits only the created dep when the slug still lists it",
    withTmp(async (root) => {
      goalWithTask(root);
      writeFile(
        root,
        "artifacts/demo/tasks/alpha.md",
        taskFile("alpha", ["ghost"]),
      );
      writeFile(
        root,
        "artifacts/demo/tasks/ghost.md",
        taskText("ghost", 1, "ghost exists", 'source: "plan-check: 1"'),
      );
      const route = planCheckDecision(
        root,
        "      - kind: missing-dep\n        slug: alpha\n        dep: ghost\n        milestone: m1-shape\n        reason: ghost is gone\n",
        "continue",
      );
      const fresh = await runValidate(route());
      expect(fresh.code).toBe(0);
      expect(fresh.out).toContain(": valid");
    }),
  );
  it(
    "rejects a missing-dep continue whose created dep carries no provenance",
    withTmp(async (root) => {
      goalWithTask(root);
      writeFile(
        root,
        "artifacts/demo/tasks/alpha.md",
        taskFile("alpha", ["ghost"]),
      );
      writeFile(
        root,
        "artifacts/demo/tasks/ghost.md",
        taskText("ghost", 1, "ghost exists"),
      );
      const route = planCheckDecision(
        root,
        "      - kind: missing-dep\n        slug: alpha\n        dep: ghost\n        milestone: m1-shape\n        reason: ghost is gone\n",
        "continue",
      );
      const spent = await runValidate(route());
      expect(spent.code).toBe(1);
      expect(spent.err).toContain("[pm/replace-one]");
    }),
  );
  it(
    "accepts a missing-dep continue that dropped the dead dep",
    withTmp(async (root) => {
      goalWithTask(root);
      writeFile(root, "artifacts/demo/tasks/alpha.md", taskFile("alpha", []));
      const route = planCheckDecision(
        root,
        "      - kind: missing-dep\n        slug: alpha\n        dep: ghost\n        milestone: m1-shape\n        reason: ghost is gone\n",
        "continue",
      );
      const fresh = await runValidate(route());
      expect(fresh.code).toBe(0);
      expect(fresh.out).toContain(": valid");
    }),
  );
  it(
    "accepts a missing-dep continue the snapshot proves dropped the dep",
    withTmp(async (root) => {
      goalWithTask(root);
      writeFile(root, "artifacts/demo/tasks/alpha.md", taskFile("alpha", []));
      writeSnapshot(root, 43, { alpha: taskFile("alpha", ["ghost"]) });
      const route = planCheckDecision(
        root,
        "      - kind: missing-dep\n        slug: alpha\n        dep: ghost\n        milestone: m1-shape\n        reason: ghost is gone\n",
        "continue",
      );
      const fresh = await runValidate(route());
      expect(fresh.code).toBe(0);
      expect(fresh.out).toContain(": valid");
    }),
  );
  it(
    "rejects a missing-dep continue the snapshot never listed the dep for",
    withTmp(async (root) => {
      goalWithTask(root);
      writeSnapshot(root, 43, { alpha: taskFile("alpha", []) });
      const route = planCheckDecision(
        root,
        "      - kind: missing-dep\n        slug: alpha\n        dep: ghost\n        milestone: m1-shape\n        reason: ghost is gone\n",
        "continue",
      );
      const spent = await runValidate(route());
      expect(spent.code).toBe(1);
      expect(spent.err).toContain("[pm/replace-one]");
    }),
  );
});
