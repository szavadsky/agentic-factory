import { describe, expect, it } from "bun:test";
import path from "node:path";
import { recordedConcernId } from "../../src/core/concerns.js";
import {
  runValidate,
  runValidateWithWarnings,
  withTmp,
  writeFile,
} from "../helpers/validate.js";

/** The fields inference reads from a record directory's started.yaml. */
const STARTED = (step: string, architect?: string): string =>
  `seq: 42\niteration: 1\nstep: ${step}\nround: 1\nactor: agent\n${architect === undefined ? "" : `architect: ${architect}\n`}`;

/** A goal tree whose records live outside it at `.records/demo`, named by the marker. */
function newLayoutGoal(
  root: string,
  record: string,
  step = "techlead",
  architect?: string,
): string {
  writeFile(
    root,
    "artifacts/demo/plan.md",
    "# Plan\n\n- alpha — Alpha works.\n",
  );
  writeFile(
    root,
    ".records/demo/goal.yaml",
    `goalDir: ${path.join(root, "artifacts/demo")}\n`,
  );
  writeFile(
    root,
    `.records/demo/${record}/started.yaml`,
    STARTED(step, architect),
  );
  return `.records/demo/${record}`;
}

const RETIRED =
  "status: done\nsummary: checked\nplanCheck:\n  verdict: progress\n  evidence: []\n  followUps:\n    - kind: amend\n      slug: retired\n      reason: retry the old slug\n";
const ALPHA =
  "status: done\nsummary: checked\nplanCheck:\n  verdict: progress\n  evidence: []\n  followUps:\n    - kind: amend\n      slug: alpha\n      reason: retry alpha\n";

function newLayoutPlanBullets(): void {
  it(
    "resolves plan bullets through a new-layout records marker",
    withTmp(async (root) => {
      const record = newLayoutGoal(root, "00012-i1-techlead-r1");
      const rejected = await runValidate(
        writeFile(root, `${record}/outcome.yaml`, RETIRED),
      );
      expect(rejected.code).toBe(1);
      expect(rejected.err).toContain(
        'follow-up slug "retired" has no "- retired —" bullet in the plan; merged and retired slugs are history',
      );

      const accepted = await runValidate(
        writeFile(root, `${record}/outcome.yaml`, ALPHA),
      );
      expect(accepted.code).toBe(0);
      expect(accepted.out).toContain(": valid");
    }),
  );
  it(
    "reads the step of an older plancheck record under its current name",
    withTmp(async (root) => {
      const record = newLayoutGoal(root, "00012-i1-plancheck-r1", "plancheck");
      const result = await runValidate(
        writeFile(root, `${record}/outcome.yaml`, ALPHA),
      );
      expect(result.code).toBe(0);
    }),
  );
}

function stepOutcomePath(): void {
  it(
    "validates an outcome under outcome/<step>.yaml against its record",
    withTmp(async (root) => {
      const record = newLayoutGoal(root, "00012-i1-techlead-r1");
      const rejected = await runValidate(
        writeFile(root, `${record}/outcome/techlead.yaml`, RETIRED),
      );
      expect(rejected.code).toBe(1);
      expect(rejected.err).toContain(
        'follow-up slug "retired" has no "- retired —" bullet in the plan',
      );

      const accepted = await runValidate(
        writeFile(root, `${record}/outcome/techlead.yaml`, ALPHA),
      );
      expect(accepted.code).toBe(0);
      expect(accepted.out).toContain(": valid");
    }),
  );
}

function outcomeDirectoryKind(): void {
  it(
    "validates infra.yaml under outcome/ as an outcome",
    withTmp(async (root) => {
      const record = newLayoutGoal(root, "00012-i1-techlead-r1");

      const outcome = await runValidate(
        writeFile(root, `${record}/outcome/infra.yaml`, ALPHA),
      );
      expect(outcome.code).toBe(0);
      expect(outcome.out).toContain(": valid");
    }),
  );

  it(
    "validates infra.yaml outside outcome/ as infra config",
    withTmp(async (root) => {
      const infra = await runValidate(
        writeFile(root, "artifacts/demo/infra.yaml", "gates: []\n"),
      );
      expect(infra.code).toBe(0);
      expect(infra.out).toContain(": valid");
    }),
  );
}

function newLayoutConcerns(): void {
  it(
    "resolves concerns through a new-layout records marker",
    withTmp(async (root) => {
      const concernText = "the retry window drops head names";
      const record = newLayoutGoal(root, "00042-i1-techlead-r1");
      writeFile(
        root,
        ".records/demo/00010-i1-alpha-implement-r1/started.yaml",
        STARTED("implement"),
      );
      writeFile(
        root,
        ".records/demo/00010-i1-alpha-implement-r1/outcome.yaml",
        `ending:\n  ending: integrate\nsummary: alpha shipped\nconcerns:\n  - kind: risk\n    text: ${concernText}\n`,
      );
      const ghost = await runValidate(
        writeFile(
          root,
          `${record}/outcome.yaml`,
          `${ALPHA}  concerns:\n    - id: c-ghost\n      action: resolve\n      reason: already answered\n`,
        ),
      );
      expect(ghost.code).toBe(1);
      expect(ghost.err).toContain(
        'concern id "c-ghost" is not in the brief\'s concern list',
      );

      const id = recordedConcernId({ kind: "risk", text: concernText });
      const accepted = await runValidate(
        writeFile(
          root,
          `${record}/outcome.yaml`,
          `${ALPHA}  concerns:\n    - id: ${id}\n      action: resolve\n      reason: the retry window is on the head\n`,
        ),
      );
      expect(accepted.code).toBe(0);
      expect(accepted.out).toContain(": valid");
    }),
  );
}

function newLayoutTaskResolvedConcern(): void {
  it(
    "reads goal tasks beside a new-layout records marker when resolving open concerns",
    withTmp(async (root) => {
      const concernText = "the retry window drops head names";
      const id = recordedConcernId({ kind: "risk", text: concernText });
      const record = newLayoutGoal(root, "00042-i1-techlead-r1");
      writeFile(
        root,
        ".records/demo/00010-i1-alpha-implement-r1/started.yaml",
        "seq: 10\niteration: 1\nslug: alpha\nstep: implement\nround: 1\nactor: agent\n",
      );
      writeFile(
        root,
        ".records/demo/00010-i1-alpha-implement-r1/outcome.yaml",
        `ending:\n  ending: integrate\nsummary: alpha shipped\nconcerns:\n  - kind: risk\n    text: ${concernText}\n`,
      );
      writeFile(
        root,
        ".records/demo/00015-i1-techlead-r1/started.yaml",
        "seq: 15\niteration: 1\nstep: techlead\nround: 1\nactor: agent\n",
      );
      writeFile(
        root,
        ".records/demo/00015-i1-techlead-r1/outcome.yaml",
        `${ALPHA}  concerns:\n    - id: ${id}\n      action: follow-up\n      slug: alpha\n      reason: tracked by alpha\n`,
      );
      writeFile(
        root,
        "artifacts/demo/tasks/beta.md",
        "---\nslug: beta\ntitle: Fix retry window\nkind: task\nflow: implement-review\ndeps: []\nbase: alpha\nscope: [src/a.ts]\nsource: M1 / beta\n---\nFix it.\n",
      );
      writeFile(
        root,
        ".records/demo/00020-i1-beta-merge-r1/started.yaml",
        "seq: 20\niteration: 1\nslug: beta\nstep: merge\nround: 1\nactor: script\n",
      );
      writeFile(
        root,
        ".records/demo/00020-i1-beta-merge-r1/end.yaml",
        "ok: true\nendedAt: 2026-01-02T03:04:06.000Z\n",
      );
      const alreadyResolved = await runValidate(
        writeFile(
          root,
          `${record}/outcome.yaml`,
          `${ALPHA}  concerns:\n    - id: ${id}\n      action: resolve\n      reason: answered\n`,
        ),
      );
      expect(alreadyResolved.code).toBe(1);
      expect(alreadyResolved.err).toContain(
        `concern id "${id}" is not in the brief's concern list`,
      );
    }),
  );
}

function newLayoutDeliveryStatus(): void {
  it(
    "validates the architect delivery status against goal intent via new-layout records marker",
    withTmp(async (root) => {
      const record = newLayoutGoal(root, "00012-i1-architect-r1", "architect");
      writeFile(
        root,
        "artifacts/demo/intent.md",
        "# Goal\n\n[[Alpha]] Works.\n",
      );
      writeFile(
        root,
        "artifacts/demo/delivery-status.md",
        "- Alpha — satisfied: src/alpha.ts\n",
      );
      writeFile(
        root,
        "artifacts/demo/delivery-status.md",
        "- Ghost — satisfied: src/ghost\n- Alpha — satisfied: src/alpha\n",
      );
      const unknown = await runValidate(
        writeFile(
          root,
          `${record}/outcome.yaml`,
          "status: done\nsummary: planned\ndecision: continue\n",
        ),
      );
      expect(unknown.code).toBe(1);
      expect(unknown.err).toContain('unknown intent slug "Ghost"');

      writeFile(
        root,
        "artifacts/demo/delivery-status.md",
        "- Alpha — satisfied: src/alpha\n",
      );
      const known = await runValidate(
        writeFile(
          root,
          `${record}/outcome.yaml`,
          "status: done\nsummary: planned\ndecision: continue\n",
        ),
      );
      expect(known.code).toBe(0);
      expect(known.out).toContain(": valid");

      // Unknown outcome fields drop with an advisory (outcome-extras);
      // delivery-status slug validation above remains strict.
      const historic = await runValidateWithWarnings(
        writeFile(
          root,
          `${record}/outcome.yaml`,
          "status: done\nsummary: planned\ndecision: continue\nintentStatus:\n  - slug: Ghost\n    status: works\n",
        ),
      );
      expect(historic.code).toBe(0);
      expect(historic.warn).toContain("intentStatus");

      writeFile(
        root,
        "artifacts/demo/plan.md",
        "# Plan\n\n## Architect register\n\n- epic `alpha` | architect `subarchitect` | plan `epics/alpha.md` | scope `alpha/**` | opened i1 | active\n",
      );
      writeFile(
        root,
        "artifacts/demo/tasks/ghost.work.md",
        "---\nslug: ghost.work\ntitle: Ghost work\nkind: development\nflow: implement-review\ndeps: []\nscope: [ghost.ts]\nepic: ghost\nsource: plan\n---\nWork.\n",
      );
      const unknownEpic = await runValidate(
        writeFile(
          root,
          `${record}/outcome.yaml`,
          "status: done\nsummary: planned\ndecision: continue\n",
        ),
      );
      expect(unknownEpic.code).toBe(1);
      expect(unknownEpic.err).toContain(
        'task "ghost.work" names unknown epic "ghost"',
      );
    }),
  );
}

function declaredOutcomePath(): void {
  it(
    "validates an outcome at the step-declared path against its record",
    withTmp(async (root) => {
      const record = newLayoutGoal(root, "00012-i1-techlead-r1");
      writeFile(
        root,
        `${record}/started.yaml`,
        `${STARTED("techlead")}outcomePath: verdicts/techlead.yaml\n`,
      );
      const rejected = await runValidate(
        writeFile(root, `${record}/verdicts/techlead.yaml`, RETIRED),
      );
      expect(rejected.code).toBe(1);
      expect(rejected.err).toContain(
        'follow-up slug "retired" has no "- retired —" bullet in the plan',
      );
      const accepted = await runValidate(
        writeFile(root, `${record}/verdicts/techlead.yaml`, ALPHA),
      );
      expect(accepted.code).toBe(0);
      expect(accepted.out).toContain(": valid");
    }),
  );
}

function deepDeclaredOutcomePath(): void {
  it(
    "validates a deep a/b/c declared outcome against its record",
    withTmp(async (root) => {
      const record = newLayoutGoal(root, "00012-i1-techlead-r1");
      writeFile(
        root,
        `${record}/started.yaml`,
        `${STARTED("techlead")}outcomePath: a/b/c/techlead.yaml\n`,
      );
      const rejected = await runValidate(
        writeFile(root, `${record}/a/b/c/techlead.yaml`, RETIRED),
      );
      expect(rejected.code).toBe(1);
      expect(rejected.err).toContain(
        'follow-up slug "retired" has no "- retired —" bullet in the plan',
      );
      const accepted = await runValidate(
        writeFile(root, `${record}/a/b/c/techlead.yaml`, ALPHA),
      );
      expect(accepted.code).toBe(0);
      expect(accepted.out).toContain(": valid");
    }),
  );
}

function unmappedRecords(): void {
  it(
    "skips plan bounds when a records dir names no goal",
    withTmp(async (root) => {
      const record = ".records/unmapped/00012-i1-techlead-r1";
      writeFile(root, `${record}/started.yaml`, STARTED("techlead"));
      const skipped = await runValidate(
        writeFile(root, `${record}/outcome.yaml`, RETIRED),
      );
      expect(skipped.code).toBe(0);
      expect(skipped.out).toContain(": valid");
    }),
  );
}

function newLayoutEpicDelivery(): void {
  it(
    "validates a subarchitect delivery status against its epic's file",
    withTmp(async (root) => {
      const record = newLayoutGoal(
        root,
        "00012-i1-alpha-subarchitect-r1",
        "subarchitect",
        "alpha",
      );
      writeFile(
        root,
        "artifacts/demo/plan.md",
        [
          "# Milestone 1",
          "",
          "## Architect register",
          "",
          "- epic `alpha` | architect `subarchitect` | plan `epics/alpha.md` | scope `src/alpha/**` | opened i1 | active",
          "",
        ].join("\n"),
      );
      writeFile(
        root,
        "artifacts/demo/intent.md",
        "# Goal\n\n[[Alpha]] Works.\n",
      );
      writeFile(
        root,
        "artifacts/demo/delivery-status.md",
        "- Alpha — in alpha: planned\n",
      );
      writeFile(
        root,
        "artifacts/demo/epics/alpha.md",
        "# Epic alpha\n\n- a1 — epic work.\n",
      );
      writeFile(
        root,
        "artifacts/demo/epics/alpha/delivery-status.md",
        "- Alpha — planned: `ghost`\n",
      );
      const rejected = await runValidate(
        writeFile(
          root,
          `${record}/outcome.yaml`,
          "status: done\nsummary: planned\ndecision: continue\n",
        ),
      );
      expect(rejected.code).toBe(1);
      expect(rejected.err).toContain(
        'epics/alpha/delivery-status.md:1: "Alpha" planned: `ghost` is no task bullet or milestone in epics/alpha.md',
      );

      writeFile(
        root,
        "artifacts/demo/epics/alpha/delivery-status.md",
        "- Alpha — planned: `a1`\n",
      );
      const accepted = await runValidate(
        writeFile(
          root,
          `${record}/outcome.yaml`,
          "status: done\nsummary: planned\ndecision: continue\n",
        ),
      );
      expect(accepted.code).toBe(0);
      expect(accepted.out).toContain(": valid");
    }),
  );

  for (const architect of [undefined, "main"]) {
    it(
      `reports a subarchitect record naming no epic (architect: ${architect ?? "absent"}) instead of skipping`,
      withTmp(async (root) => {
        const record = newLayoutGoal(
          root,
          "00013-i1-alpha-subarchitect-r1",
          "subarchitect",
          architect,
        );
        writeFile(root, "artifacts/demo/plan.md", "# Milestone 1\n");
        const outcome = writeFile(
          root,
          `${record}/outcome.yaml`,
          "status: done\nsummary: planned\ndecision: continue\n",
        );
        for (const args of [[], ["--step", "subarchitect"]]) {
          const result = await runValidate(outcome, args);
          expect(result.code).toBe(1);
          expect(result.err).toContain("to name the epic");
        }
      }),
    );
  }
}

describe("factory validate: new-layout records", () => {
  newLayoutPlanBullets();
  stepOutcomePath();
  outcomeDirectoryKind();
  declaredOutcomePath();
  deepDeclaredOutcomePath();

  newLayoutConcerns();

  newLayoutTaskResolvedConcern();

  newLayoutDeliveryStatus();

  newLayoutEpicDelivery();

  unmappedRecords();
});
