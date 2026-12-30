import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { recordedConcernId } from "../../src/core/concerns.js";
import { removeFileSync } from "../../src/core/fs-retry.js";
import { FOLD_VALIDITY_ASK } from "../../src/kernel/pm/concern-fold.js";
import {
  runValidate,
  taskText,
  withTmp,
  writeFile,
  writeSnapshot,
} from "../helpers/validate.js";

const PLAN =
  "# Plan\n\n## m1-shape — Plan shape\n\n- done: alpha exists.\n\n- alpha — the first file\n";

const FOLD_TEXT = "the retry window drops head names";
const FOLD_ID = recordedConcernId({ kind: "risk", text: FOLD_TEXT });

function endedRecord(
  root: string,
  dir: string,
  started: string,
  outcomeYaml: string,
): void {
  writeFile(root, `${dir}/started.yaml`, started);
  writeFile(
    root,
    `${dir}/end.yaml`,
    `ok: true\nendedAt: 2026-01-02T03:04:05.000Z\noutcome:\n${outcomeYaml}`,
  );
}

/** The seq-5 implement record raising the folded concern. */
function concernRecord(root: string): void {
  endedRecord(
    root,
    ".records/demo/00005-i1-alpha-implement-r1",
    "seq: 5\niteration: 1\nslug: alpha\nstep: implement\nround: 1\nactor: agent\n",
    "  ending:\n    ending: integrate\n  summary: shipped with a risk\n  concerns:\n    - kind: risk\n      text: the retry window drops head names\n  forward: []\n",
  );
}

/** An agent record for gamma: the task has started. Seq defaults to 6. */
function gammaStartedRecord(root: string, seq = 6): void {
  endedRecord(
    root,
    `.records/demo/${String(seq).padStart(5, "0")}-i1-gamma-implement-r1`,
    `seq: ${seq}\niteration: 1\nslug: gamma\nstep: implement\nround: 1\nactor: agent\n`,
    "  ending:\n    ending: integrate\n  summary: gamma shipped\n  concerns: []\n  forward: []\n",
  );
}

function gammaText(
  opts: {
    fold?: boolean;
    withText?: boolean;
    withAsk?: boolean;
    edited?: boolean;
    bogus?: boolean;
  } = {},
): string {
  const extra = opts.bogus
    ? `concerns:\n  - risk:boguskey`
    : opts.fold
      ? `concerns:\n  - ${FOLD_ID}`
      : "";
  const body = opts.edited ? "gamma now does extra work" : "gamma exists";
  const tail =
    opts.fold || opts.bogus
      ? `\n\nFolded.${opts.withText === false ? "" : ` ${FOLD_TEXT}.`}${
          opts.withAsk === false ? "" : ` ${FOLD_VALIDITY_ASK}.`
        }`
      : "";
  return taskText("gamma", 1, `${body}${tail}`, extra);
}

/** Goal with alpha (snapshot-identical), an unfolded gamma and the open concern. */
function foldGoal(root: string): void {
  writeFile(root, "artifacts/demo/plan.md", PLAN);
  writeFile(
    root,
    "artifacts/demo/tasks/alpha.md",
    taskText("alpha", 1, "alpha exists"),
  );
  writeFile(root, "artifacts/demo/tasks/gamma.md", gammaText());
  writeFile(
    root,
    ".records/demo/goal.yaml",
    `goalDir: ${path.join(root, "artifacts/demo")}\n`,
  );
  concernRecord(root);
  writeSnapshot(root, 43, {
    alpha: taskText("alpha", 1, "alpha exists"),
    gamma: gammaText(),
  });
}

/** Every file under `sub`, by relative path and content. */
function treeTexts(root: string, sub: string): Map<string, string> {
  const base = path.join(root, sub);
  const out = new Map<string, string>();
  const walk = (dir: string): void => {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.set(path.relative(base, full), fs.readFileSync(full, "utf8"));
    }
  };
  walk(base);
  return out;
}

function pmProposal(root: string, outcome: string): string {
  const record = ".records/demo/00043-i1-alpha-pm-r1";
  writeFile(
    root,
    `${record}/started.yaml`,
    "seq: 43\niteration: 1\nslug: alpha\nstep: pm\nround: 1\nactor: agent\n",
  );
  return writeFile(root, `${record}/outcome.yaml`, outcome);
}

const CONCERN_ONLY = "status: done\nsummary: folded the concern\n";

const MIXED_LEAVE =
  "status: done\nsummary: left alpha and folded\nstallRoutes:\n  - slug: alpha\n    action: leave\n    reason: needs the architect\n";

describe("validate: PM fold preview", () => {
  it(
    "judges a valid concern-only fold even without routes",
    withTmp(async (root) => {
      foldGoal(root);
      writeFile(
        root,
        "artifacts/demo/tasks/gamma.md",
        gammaText({ fold: true }),
      );
      const res = await runValidate(pmProposal(root, CONCERN_ONLY));
      expect(res.code).toBe(0);
      expect(res.out).toContain(": valid");
    }),
  );
  it(
    "rejects a concern-only fold missing the concern text or the validity ask",
    withTmp(async (root) => {
      foldGoal(root);
      writeFile(
        root,
        "artifacts/demo/tasks/gamma.md",
        gammaText({ fold: true, withText: false }),
      );
      const noText = await runValidate(pmProposal(root, CONCERN_ONLY));
      expect(noText.code).toBe(1);
      expect(noText.err).toContain("[pm/fold-brief]");
      expect(noText.err).toContain("carries no concern text");

      writeFile(
        root,
        "artifacts/demo/tasks/gamma.md",
        gammaText({ fold: true, withAsk: false }),
      );
      const noAsk = await runValidate(pmProposal(root, CONCERN_ONLY));
      expect(noAsk.code).toBe(1);
      expect(noAsk.err).toContain("[pm/fold-brief]");
      expect(noAsk.err).toContain("validity ask");
    }),
  );
  it(
    "rejects a concern-only fold into a started task",
    withTmp(async (root) => {
      foldGoal(root);
      gammaStartedRecord(root);
      writeFile(
        root,
        "artifacts/demo/tasks/gamma.md",
        gammaText({ fold: true }),
      );
      const res = await runValidate(pmProposal(root, CONCERN_ONLY));
      expect(res.code).toBe(1);
      expect(res.err).toContain("[pm/fold-pending]");
      expect(res.err).toContain("has started");
    }),
  );
  it(
    "rejects a fold into a task still running at the turn",
    withTmp(async (root) => {
      foldGoal(root);
      writeFile(
        root,
        ".records/demo/00006-i1-gamma-implement-r1/started.yaml",
        "seq: 6\niteration: 1\nslug: gamma\nstep: implement\nround: 1\nactor: agent\n",
      );
      writeFile(
        root,
        "artifacts/demo/tasks/gamma.md",
        gammaText({ fold: true }),
      );
      const res = await runValidate(pmProposal(root, CONCERN_ONLY));
      expect(res.code).toBe(1);
      expect(res.err).toContain("[pm/fold-pending]");
      expect(res.err).toContain("has started");
    }),
  );
  it(
    "rejects an unamended edit in a concern-only turn",
    withTmp(async (root) => {
      foldGoal(root);
      writeFile(
        root,
        "artifacts/demo/tasks/gamma.md",
        gammaText({ edited: true }),
      );
      const res = await runValidate(pmProposal(root, CONCERN_ONLY));
      expect(res.code).toBe(1);
      expect(res.err).toContain("[pm/amend-edits]");
      expect(res.err).toContain("a concerns turn edits a task only to fold");
    }),
  );
  it(
    "rejects a fold edited beyond the fold",
    withTmp(async (root) => {
      foldGoal(root);
      writeFile(
        root,
        "artifacts/demo/tasks/gamma.md",
        gammaText({ fold: true, edited: true }),
      );
      const res = await runValidate(pmProposal(root, CONCERN_ONLY));
      expect(res.code).toBe(1);
      expect(res.err).toContain("[pm/fold-only]");
    }),
  );
  it(
    "rejects a fold citing a key that is neither an open concern nor a debt id",
    withTmp(async (root) => {
      foldGoal(root);
      writeFile(
        root,
        "artifacts/demo/tasks/gamma.md",
        gammaText({ bogus: true }),
      );
      const res = await runValidate(pmProposal(root, CONCERN_ONLY));
      expect(res.code).toBe(1);
      expect(res.err).toContain("[pm/concern-key]");
      expect(res.err).toContain("neither an open concern nor a debt id");
    }),
  );
  it(
    "credits a valid fold beside a mixed leave route",
    withTmp(async (root) => {
      foldGoal(root);
      writeFile(
        root,
        "artifacts/demo/tasks/gamma.md",
        gammaText({ fold: true }),
      );
      const res = await runValidate(pmProposal(root, MIXED_LEAVE));
      expect(res.code).toBe(0);
      expect(res.out).toContain(": valid");
    }),
  );
  it(
    "ignores a follow-up task created by a later turn of the same iteration",
    withTmp(async (root) => {
      foldGoal(root);
      const laterText = "a later risk surfaces after this turn";
      const laterId = recordedConcernId({ kind: "risk", text: laterText });
      endedRecord(
        root,
        ".records/demo/00049-i1-alpha-implement-r2",
        "seq: 49\niteration: 1\nslug: alpha\nstep: implement\nround: 2\nactor: agent\n",
        `  ending:\n    ending: integrate\n  summary: shipped with a later risk\n  concerns:\n    - kind: risk\n      text: ${laterText}\n  forward: []\n`,
      );
      writeSnapshot(root, 50, {
        alpha: taskText("alpha", 1, "alpha exists"),
        gamma: gammaText(),
      });
      writeFile(
        root,
        "artifacts/demo/tasks/delta.md",
        taskText(
          "delta",
          1,
          `delta follows up on the later concern. ${laterText}. ${FOLD_VALIDITY_ASK}.`,
          `milestone: m1-shape\nsource: "concern: 1"\nconcerns:\n  - ${laterId}`,
        ),
      );
      const res = await runValidate(pmProposal(root, CONCERN_ONLY));
      expect(res.code).toBe(0);
      expect(res.out).toContain(": valid");
    }),
  );
  it(
    "rejects a mixed leave whose fold misses the concern text",
    withTmp(async (root) => {
      foldGoal(root);
      writeFile(
        root,
        "artifacts/demo/tasks/gamma.md",
        gammaText({ fold: true, withText: false }),
      );
      const res = await runValidate(pmProposal(root, MIXED_LEAVE));
      expect(res.code).toBe(1);
      expect(res.err).toContain("[pm/fold-brief]");
    }),
  );
  it(
    "passes corrected edits without preview side effects",
    withTmp(async (root) => {
      foldGoal(root);
      writeFile(
        root,
        "artifacts/demo/tasks/gamma.md",
        gammaText({ fold: true, withText: false }),
      );
      const bad = await runValidate(pmProposal(root, CONCERN_ONLY));
      expect(bad.code).toBe(1);

      const gammaPath = path.join(root, "artifacts/demo/tasks/gamma.md");
      const snapshotPath = path.join(
        root,
        ".records/demo/pm-snapshots/43.json",
      );
      const tasksDir = path.join(root, "artifacts/demo/tasks");
      const corrected = gammaText({ fold: true });
      fs.writeFileSync(gammaPath, corrected, "utf8");
      const snapshotBefore = fs.readFileSync(snapshotPath, "utf8");
      const listingBefore = fs.readdirSync(tasksDir).sort();

      const file = pmProposal(root, CONCERN_ONLY);
      const recordsBefore = treeTexts(root, ".records/demo");
      const good = await runValidate(file);
      expect(good.code).toBe(0);
      expect(good.out).toContain(": valid");
      expect(fs.readFileSync(gammaPath, "utf8")).toBe(corrected);
      expect(fs.readFileSync(snapshotPath, "utf8")).toBe(snapshotBefore);
      expect(fs.readdirSync(tasksDir).sort()).toEqual(listingBefore);
      expect(treeTexts(root, ".records/demo")).toEqual(recordsBefore);
    }),
  );
  it(
    "judges the turn as of its records, not later ones",
    withTmp(async (root) => {
      foldGoal(root);
      writeFile(
        root,
        "artifacts/demo/tasks/gamma.md",
        gammaText({ fold: true }),
      );
      const before = await runValidate(pmProposal(root, CONCERN_ONLY));
      expect(before.code).toBe(0);

      gammaStartedRecord(root, 44);
      const after = await runValidate(pmProposal(root, CONCERN_ONLY));
      expect(after.code).toBe(0);
      expect(after.out).toContain(": valid");
    }),
  );
  it(
    "does not judge a routeless proposal with no turn snapshot",
    withTmp(async (root) => {
      foldGoal(root);
      removeFileSync(path.join(root, ".records/demo/pm-snapshots/43.json"));
      writeFile(
        root,
        "artifacts/demo/tasks/gamma.md",
        gammaText({ fold: true, edited: true }),
      );
      const res = await runValidate(pmProposal(root, CONCERN_ONLY));
      expect(res.code).toBe(0);
      expect(res.out).toContain(": valid");
    }),
  );
});
