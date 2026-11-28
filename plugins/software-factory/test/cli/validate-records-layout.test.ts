import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { dispatch } from "../../src/cli/dispatch.js";
import { recordedConcernId } from "../../src/core/concerns.js";

/** The fields inference reads from a record directory's started.yaml. */
const STARTED = (step: string): string =>
  `seq: 42\niteration: 1\nstep: ${step}\nround: 1\nactor: agent\n`;

function writeFile(root: string, rel: string, content: string): string {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, "utf8");
  return abs;
}

async function runValidate(file: string): Promise<{
  code: number;
  out: string;
  err: string;
}> {
  const logs: string[] = [];
  const errors: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  };
  console.error = (...args: unknown[]) => {
    errors.push(args.map(String).join(" "));
  };
  try {
    const code = await dispatch(["validate", file]);
    return { code, out: logs.join("\n"), err: errors.join("\n") };
  } finally {
    console.log = origLog;
    console.error = origErr;
  }
}

function withTmp(fn: (root: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "factory-validate-"));
    try {
      await fn(root);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  };
}

/** A goal tree whose records live outside it at `.records/demo`, named by the marker. */
function newLayoutGoal(
  root: string,
  record: string,
  step = "plancheck",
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
  writeFile(root, `.records/demo/${record}/started.yaml`, STARTED(step));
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
      const record = newLayoutGoal(root, "00012-i1-plancheck-r1");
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
}

function newLayoutConcerns(): void {
  it(
    "resolves concerns through a new-layout records marker",
    withTmp(async (root) => {
      const concernText = "the retry window drops head names";
      const record = newLayoutGoal(root, "00042-i1-plancheck-r1");
      writeFile(
        root,
        ".records/demo/00010-i1-alpha-implement-r1/started.yaml",
        STARTED("implement"),
      );
      writeFile(
        root,
        ".records/demo/00010-i1-alpha-implement-r1/outcome.yaml",
        `status: done\nsummary: alpha shipped\nconcerns:\n  - kind: risk\n    calibration: architect\n    text: ${concernText}\n`,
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
        'concern id "c-ghost" is not an open concern',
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
      const record = newLayoutGoal(root, "00042-i1-plancheck-r1");
      writeFile(
        root,
        ".records/demo/00010-i1-alpha-implement-r1/started.yaml",
        "seq: 10\niteration: 1\nslug: alpha\nstep: implement\nround: 1\nactor: agent\n",
      );
      writeFile(
        root,
        ".records/demo/00010-i1-alpha-implement-r1/outcome.yaml",
        `status: done\nsummary: alpha shipped\nconcerns:\n  - kind: risk\n    calibration: architect\n    text: ${concernText}\n`,
      );
      writeFile(
        root,
        ".records/demo/00015-i1-plancheck-r1/started.yaml",
        "seq: 15\niteration: 1\nstep: plancheck\nround: 1\nactor: agent\n",
      );
      writeFile(
        root,
        ".records/demo/00015-i1-plancheck-r1/outcome.yaml",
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
        `concern id "${id}" is not an open concern`,
      );
    }),
  );
}

function newLayoutIntentStatus(): void {
  it(
    "validates architect intentStatus against goal intent via new-layout records marker",
    withTmp(async (root) => {
      const record = newLayoutGoal(root, "00012-i1-architect-r1", "architect");
      writeFile(
        root,
        "artifacts/demo/intent.md",
        "# Goal\n\n[[Alpha]] Works.\n",
      );
      const unknown = await runValidate(
        writeFile(
          root,
          `${record}/outcome.yaml`,
          "status: done\nsummary: planned\ndecision: continue\nintentStatus:\n  - slug: Ghost\n    status: not-built\n",
        ),
      );
      expect(unknown.code).toBe(1);
      expect(unknown.err).toContain('unknown intent slug "Ghost"');

      const known = await runValidate(
        writeFile(
          root,
          `${record}/outcome.yaml`,
          "status: done\nsummary: planned\ndecision: continue\nintentStatus:\n  - slug: Alpha\n    status: works\n",
        ),
      );
      expect(known.code).toBe(0);
      expect(known.out).toContain(": valid");
    }),
  );
}

function unmappedRecords(): void {
  it(
    "skips plan bounds when a records dir names no goal",
    withTmp(async (root) => {
      const record = ".records/unmapped/00012-i1-plancheck-r1";
      writeFile(root, `${record}/started.yaml`, STARTED("plancheck"));
      const skipped = await runValidate(
        writeFile(root, `${record}/outcome.yaml`, RETIRED),
      );
      expect(skipped.code).toBe(0);
      expect(skipped.out).toContain(": valid");
    }),
  );
}

describe("factory validate: new-layout records", () => {
  newLayoutPlanBullets();

  newLayoutConcerns();

  newLayoutTaskResolvedConcern();

  newLayoutIntentStatus();

  unmappedRecords();
});
