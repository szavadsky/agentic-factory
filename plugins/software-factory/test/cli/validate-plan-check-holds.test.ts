import { describe, expect, it } from "bun:test";
import { planCheckFindings } from "../../src/cli/commands/validate-plan-check.js";
import { recordedConcernId } from "../../src/core/concerns.js";
import type { Outcome } from "../../src/kernel/types.js";
import { processConfig } from "../kernel/helpers.js";
import { taskFile, withTmp, writeFile } from "../helpers/validate.js";

const CONCERN = {
  kind: "risk",
  text: "auth leaks across layers",
} as const;
const ID = recordedConcernId(CONCERN);
const PRIOR = "00001-i1-alpha-implement-r1";
const CURRENT = "00002-i1-alpha-plancheck-r1";

const OUTCOME: Outcome = {
  status: "done",
  summary: "plan checked",
  concerns: [],
  forward: [],
  planCheck: {
    verdict: "architect",
    evidence: [],
    followUps: [],
    concerns: [{ id: ID, action: "resolve", reason: "checked" }],
  },
};

/** A goal beside a prior record raising CONCERN and a current checker record. */
function goal(root: string): string {
  const goalDir = `${root}/goal`;
  writeFile(
    root,
    "goal/plan.md",
    "# Plan\n\n## m1 — Shape\n\n- alpha — the first file\n",
  );
  writeFile(root, "goal/tasks/alpha.md", taskFile("alpha", []));
  writeFile(
    root,
    `goal/records/${PRIOR}/started.yaml`,
    "seq: 1\niteration: 1\nslug: alpha\nstep: implement\nround: 1\n",
  );
  writeFile(
    root,
    `goal/records/${PRIOR}/end.yaml`,
    [
      'endedAt: "2026-12-11T00:00:00.000Z"',
      "ok: true",
      "outcome:",
      "  ending:",
      "    ending: integrate",
      "  summary: x",
      "  concerns:",
      "    - kind: risk",
      "      calibration: architect",
      '      text: "auth leaks across layers"',
      "  forward: []",
      "",
    ].join("\n"),
  );
  writeFile(
    root,
    `goal/records/${CURRENT}/started.yaml`,
    "seq: 2\niteration: 1\nslug: alpha\nstep: plancheck\nround: 1\n",
  );
  return goalDir;
}

describe("planCheckFindings holds", () => {
  it(
    "rejects a hold-closed concern id, as the live brief excludes it",
    withTmp(async (root) => {
      const goalDir = goal(root);
      const abs = `${goalDir}/records/${CURRENT}/outcome.yaml`;
      expect(await planCheckFindings(abs, OUTCOME, processConfig())).toEqual(
        [],
      );
      writeFile(
        root,
        `goal/mailbox/holds/${ID}.yaml`,
        "slugs: [alpha]\ngoal: false\nclosed: already fixed\nclosedSeq: 1\n",
      );
      expect(await planCheckFindings(abs, OUTCOME, processConfig())).toEqual([
        `concern id "${ID}" is not in the brief's concern list; name an id from the brief's list`,
      ]);
    }),
  );
  it(
    "rejects followUps on a follow-up-review record",
    withTmp(async (root) => {
      const goalDir = goal(root);
      writeFile(
        root,
        `goal/records/${CURRENT}/started.yaml`,
        "seq: 2\niteration: 1\nslug: alpha\nstep: plancheck\nround: 1\nplanCheckOrigin: follow-up-review\nfollowUpReviewSlugs: [f-a]\n",
      );
      const abs = `${goalDir}/records/${CURRENT}/outcome.yaml`;
      const withFollowUp: Outcome = {
        ...OUTCOME,
        planCheck: {
          verdict: "progress",
          evidence: [],
          followUps: [
            {
              kind: "new",
              slug: "extra-gap",
              milestone: "m1",
              reason: "stays broken",
            },
          ],
          concerns: [],
          followUpReviews: [{ slug: "f-a", action: "keep", reason: "defect" }],
        },
      };
      expect(
        await planCheckFindings(abs, withFollowUp, processConfig()),
      ).toEqual([
        'follow-up review reports follow-up "extra-gap"; follow-up reviews report no followUps',
      ]);
    }),
  );
});
