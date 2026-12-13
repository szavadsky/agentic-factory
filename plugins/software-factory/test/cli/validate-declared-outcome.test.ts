import { describe, expect, it } from "bun:test";
import path from "node:path";
import {
  STARTED,
  runValidate,
  withTmp,
  writeFile,
} from "../helpers/validate.js";

/** A goal tree whose records live outside it at `.records/demo`, named by the marker. */
function goal(root: string, record: string): string {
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
  writeFile(root, `.records/demo/${record}/started.yaml`, STARTED("plancheck"));
  return `.records/demo/${record}`;
}

const RETIRED =
  "status: done\nsummary: checked\nplanCheck:\n  verdict: progress\n  evidence: []\n  followUps:\n    - kind: amend\n      slug: retired\n      reason: retry the old slug\n";
const ALPHA =
  "status: done\nsummary: checked\nplanCheck:\n  verdict: progress\n  evidence: []\n  followUps:\n    - kind: amend\n      slug: alpha\n      reason: retry alpha\n";

describe("factory validate: declared outcomePath", () => {
  it(
    "validates a declared infra.yaml at the record root as an outcome",
    withTmp(async (root) => {
      const record = goal(root, "00012-i1-plancheck-r1");
      writeFile(
        root,
        `${record}/started.yaml`,
        `${STARTED("plancheck")}outcomePath: infra.yaml\n`,
      );
      const rejected = await runValidate(
        writeFile(root, `${record}/infra.yaml`, RETIRED),
      );
      expect(rejected.code).toBe(1);
      expect(rejected.err).toContain(
        'follow-up slug "retired" has no "- retired —" bullet in the plan',
      );
      const accepted = await runValidate(
        writeFile(root, `${record}/infra.yaml`, ALPHA),
      );
      expect(accepted.code).toBe(0);
      expect(accepted.out).toContain(": valid");
    }),
  );

  it(
    "validates an undeclared notes/infra.yaml as infra config",
    withTmp(async (root) => {
      const record = goal(root, "00012-i1-plancheck-r1");
      writeFile(
        root,
        `${record}/started.yaml`,
        `${STARTED("plancheck")}outcomePath: infra.yaml\n`,
      );
      const infra = await runValidate(
        writeFile(root, `${record}/notes/infra.yaml`, "gates: []\n"),
      );
      expect(infra.code).toBe(0);
      expect(infra.out).toContain(": valid");
    }),
  );
});
