import { describe, expect, it } from "bun:test";
import { recordedConcernId } from "../../src/core/concerns.js";
import {
  priorTaskChange,
  runValidate,
  STARTED,
  TASK_STARTED,
  withTmp,
  writeFile,
} from "../helpers/validate.js";

/** A park that ends an earlier revision. */
function priorPark(
  root: string,
  dir: string,
  seq: number,
  revision: number,
): void {
  const record = `artifacts/demo/records/${dir}`;
  writeFile(
    root,
    `${record}/started.yaml`,
    `seq: ${seq}\niteration: 1\nstep: park\nround: 1\nactor: script\nslug: alpha\nrevision: ${revision}\n`,
  );
  writeFile(
    root,
    `${record}/end.yaml`,
    "endedAt: 2024-01-01T00:00:00.000Z\nok: true\n",
  );
}

function factoryValidateQAOutcomesPart1() {
  it(
    "accepts an accept verdict and one finding per change request",
    withTmp(async (root) => {
      writeFile(
        root,
        "artifacts/demo/records/00001-i1-alpha-qa-r1/started.yaml",
        TASK_STARTED("qa", 1),
      );
      const accepted = writeFile(
        root,
        "artifacts/demo/records/00001-i1-alpha-qa-r1/outcome.yaml",
        "ending:\n  ending: integrate\nsummary: accepted\nqa:\n  verdict: accept\n",
      );
      expect((await runValidate(accepted)).code).toBe(0);

      const changed = writeFile(
        root,
        "artifacts/demo/records/00001-i1-alpha-qa-r1/outcome.yaml",
        'ending:\n  ending: integrate\nsummary: needs work\nqa:\n  verdict: changes\n  findings: ["task.txt:1 needs v2"]\n',
      );
      expect((await runValidate(changed)).code).toBe(0);
    }),
  );

  it(
    "refuses a change verdict with no finding",
    withTmp(async (root) => {
      writeFile(
        root,
        "artifacts/demo/records/00001-i1-alpha-qa-r1/started.yaml",
        TASK_STARTED("qa", 1),
      );
      const file = writeFile(
        root,
        "artifacts/demo/records/00001-i1-alpha-qa-r1/outcome.yaml",
        "ending:\n  ending: integrate\nsummary: needs work\nqa:\n  verdict: changes\n",
      );
      const result = await runValidate(file);
      expect(result.code).toBe(1);
      expect(result.err).toContain("needs at least one finding");
    }),
  );
}

function factoryValidateQAOutcomesPart2() {
  it(
    "counts QA's own launches, not the shared round, for the last acceptance call",
    withTmp(async (root) => {
      writeFile(
        root,
        "artifacts/demo/records/00001-i1-alpha-qa-r1/started.yaml",
        TASK_STARTED("qa", 3),
      );
      const file = writeFile(
        root,
        "artifacts/demo/records/00001-i1-alpha-qa-r1/outcome.yaml",
        'ending:\n  ending: integrate\nsummary: needs work\nqa:\n  verdict: changes\n  findings: ["task.txt:1 needs v2"]\n',
      );
      const first = await runValidate(file);
      expect(first.code).toBe(0);
      expect(first.out).toContain(": valid");

      priorTaskChange(
        root,
        "artifacts/demo/records/00002-i1-alpha-qa-r1",
        "qa",
        2,
      );
      priorTaskChange(
        root,
        "artifacts/demo/records/00003-i1-alpha-qa-r2",
        "qa",
        3,
      );
      writeFile(
        root,
        "artifacts/demo/records/00001-i1-alpha-qa-r1/started.yaml",
        TASK_STARTED("qa", 1),
      );
      const spent = await runValidate(file);
      expect(spent.code).toBe(1);
      expect(spent.err).toContain("last acceptance call");
    }),
  );

  it(
    "refuses a QA outcome with no qa report",
    withTmp(async (root) => {
      writeFile(
        root,
        "artifacts/demo/records/00001-i1-alpha-qa-r1/started.yaml",
        TASK_STARTED("qa", 1),
      );
      const file = writeFile(
        root,
        "artifacts/demo/records/00001-i1-alpha-qa-r1/outcome.yaml",
        "ending:\n  ending: integrate\nsummary: no verdict\n",
      );
      const result = await runValidate(file);
      expect(result.code).toBe(1);
      expect(result.err).toContain("qa verdict is required");
    }),
  );
}

function factoryValidateQAOutcomesPart3() {
  it(
    "ignores same-step launches after the record's sequence",
    withTmp(async (root) => {
      writeFile(
        root,
        "artifacts/demo/records/00001-i1-alpha-qa-r1/started.yaml",
        TASK_STARTED("qa", 1),
      );
      const file = writeFile(
        root,
        "artifacts/demo/records/00001-i1-alpha-qa-r1/outcome.yaml",
        'ending:\n  ending: integrate\nsummary: needs work\nqa:\n  verdict: changes\n  findings: ["task.txt:1 needs v2"]\n',
      );
      priorTaskChange(
        root,
        "artifacts/demo/records/00043-i1-alpha-qa-r2",
        "qa",
        43,
      );
      priorTaskChange(
        root,
        "artifacts/demo/records/00044-i1-alpha-qa-r3",
        "qa",
        44,
      );
      const result = await runValidate(file);
      expect(result.code).toBe(0);
      expect(result.out).toContain(": valid");
    }),
  );

  it(
    "ignores launches from before the record's revision",
    withTmp(async (root) => {
      writeFile(
        root,
        "artifacts/demo/records/00001-i1-alpha-qa-r1/started.yaml",
        TASK_STARTED("qa", 1, 1),
      );
      const file = writeFile(
        root,
        "artifacts/demo/records/00001-i1-alpha-qa-r1/outcome.yaml",
        'ending:\n  ending: integrate\nsummary: needs work\nqa:\n  verdict: changes\n  findings: ["task.txt:1 needs v2"]\n',
      );
      priorTaskChange(
        root,
        "artifacts/demo/records/00002-i1-alpha-qa-r1",
        "qa",
        2,
        0,
      );
      priorTaskChange(
        root,
        "artifacts/demo/records/00003-i1-alpha-qa-r2",
        "qa",
        3,
        0,
      );
      priorPark(root, "00004-i1-alpha-park-r1", 4, 0);
      const result = await runValidate(file);
      expect(result.code).toBe(0);
      expect(result.out).toContain(": valid");
    }),
  );
}

function registerFactoryValidatePart17(): void {
  it(
    "bounds a plan-check follow-up by the plan's bullets",
    withTmp(async (root) => {
      writeFile(root, "plan.md", "# Plan\n\n- alpha — Alpha works.\n");
      const record = "records/00012-i1-plancheck-r1";
      writeFile(root, `${record}/started.yaml`, STARTED("plancheck"));
      const outside = writeFile(
        root,
        `${record}/outcome.yaml`,
        "status: done\nsummary: checked\nplanCheck:\n  verdict: progress\n  evidence: []\n  followUps:\n    - kind: amend\n      slug: alpha\n      reason: retry alpha\n    - kind: amend\n      slug: retired\n      reason: retry the old slug\n",
      );
      const rejected = await runValidate(outside);
      expect(rejected.code).toBe(1);
      expect(rejected.err).toContain(
        'follow-up slug "retired" has no "- retired —" bullet in the plan; merged and retired slugs are history',
      );
      expect(rejected.err).not.toContain('follow-up slug "alpha"');

      const inside = writeFile(
        root,
        `${record}/outcome.yaml`,
        "status: done\nsummary: checked\nplanCheck:\n  verdict: progress\n  evidence: []\n  followUps:\n    - kind: amend\n      slug: alpha\n      reason: retry alpha\n",
      );
      const accepted = await runValidate(inside);
      expect(accepted.code).toBe(0);
      expect(accepted.out).toContain(": valid");

      // A follow-up the epic plan names is inside the plan set.
      writeFile(
        root,
        "plan.md",
        "# Plan\n\n## Architect register\n\n- epic `auth` | architect `subarchitect` | plan `epics/auth.md` | scope `src/auth/**` | opened i1 | active\n",
      );
      writeFile(
        root,
        "epics/auth.md",
        "# Epic auth\n\n- auth.login — Add login.\n",
      );
      const epic = writeFile(
        root,
        `${record}/outcome.yaml`,
        "status: done\nsummary: checked\nplanCheck:\n  verdict: progress\n  evidence: []\n  followUps:\n    - kind: amend\n      slug: auth.login\n      reason: retry the turn\n",
      );
      const epicRes = await runValidate(epic);
      expect(epicRes.code).toBe(0);
      expect(epicRes.out).toContain(": valid");
    }),
  );
}

function registerFactoryValidatePart18(): void {
  it(
    "rejects retired steps from old records as unknown",
    withTmp(async (root) => {
      const record = "records/00010-alpha-merge-attempt-r1";
      writeFile(root, `${record}/started.yaml`, STARTED("merge-attempt"));
      const file = writeFile(
        root,
        `${record}/outcome.yaml`,
        "status: done\nsummary: attempted\n",
      );
      const res = await runValidate(file);
      expect(res.code).toBe(1);
      expect(res.err).toContain(
        'step "merge-attempt" is not configured in the repo\'s flows',
      );

      const debtRecord = "records/00011-i1-debt-r1";
      writeFile(root, `${debtRecord}/started.yaml`, STARTED("debt"));
      const debtFile = writeFile(
        root,
        `${debtRecord}/outcome.yaml`,
        "status: done\nsummary: debt logged\n",
      );
      const debtRes = await runValidate(debtFile);
      expect(debtRes.code).toBe(1);
      expect(debtRes.err).toContain(
        'step "debt" is not configured in the repo\'s flows',
      );
    }),
  );
}

function registerFactoryValidatePart19(): void {
  it(
    "fails loud on prototype-named steps",
    withTmp(async (root) => {
      const record = "records/00012-i1-constructor-r1";
      writeFile(root, `${record}/started.yaml`, STARTED("constructor"));
      const file = writeFile(
        root,
        `${record}/outcome.yaml`,
        "status: done\nsummary: constructor test\n",
      );
      const res = await runValidate(file);
      expect(res.code).toBe(1);
      expect(res.err).toContain(
        'step "constructor" is not configured in the repo\'s flows',
      );

      const standalone = writeFile(
        root,
        "scratch/outcome.yaml",
        "status: done\nsummary: toString test\n",
      );
      const explicit = await runValidate(standalone, ["--step", "toString"]);
      expect(explicit.code).toBe(1);
      expect(explicit.err).toContain(
        'step "toString" is not configured in the repo\'s flows',
      );
    }),
  );
}

function registerFactoryValidatePart20(): void {
  it(
    "resolves a plan-check concern id against the record tree",
    withTmp(async (root) => {
      const concernText = "the retry window drops head names";
      writeFile(
        root,
        "records/00010-i1-alpha-implement-r1/started.yaml",
        STARTED("implement"),
      );
      writeFile(
        root,
        "records/00010-i1-alpha-implement-r1/outcome.yaml",
        `ending:\n  ending: integrate\nsummary: alpha shipped\nconcerns:\n  - kind: risk\n    text: ${concernText}\n`,
      );
      writeFile(root, "plan.md", "# Plan\n\n- beta — Beta works.\n");
      const record = "records/00042-i1-plancheck-r1";
      writeFile(root, `${record}/started.yaml`, STARTED("plancheck"));
      const id = recordedConcernId({ kind: "risk", text: concernText });
      const accepted = writeFile(
        root,
        `${record}/outcome.yaml`,
        `status: done\nsummary: checked\nplanCheck:\n  verdict: progress\n  evidence: []\n  followUps:\n    - kind: amend\n      slug: beta\n      reason: retry beta\n  concerns:\n    - id: ${id}\n      action: resolve\n      reason: the retry window is on the head\n`,
      );
      const ok = await runValidate(accepted);
      expect(ok.code).toBe(0);
      expect(ok.out).toContain(": valid");

      const ghost = writeFile(
        root,
        `${record}/outcome.yaml`,
        "status: done\nsummary: checked\nplanCheck:\n  verdict: progress\n  evidence: []\n  followUps:\n    - kind: amend\n      slug: beta\n      reason: retry beta\n  concerns:\n    - id: c-ghost\n      action: resolve\n      reason: already answered\n",
      );
      const bad = await runValidate(ghost);
      expect(bad.code).toBe(1);
      expect(bad.err).toContain(
        'concern id "c-ghost" is not in the brief\'s concern list',
      );
    }),
  );
}

/** A process override whose architecture flow names a custom step. */
const CUSTOM_ARCHITECTURE_FLOW =
  "architecture:\n  flows:\n" +
  "    - when: [initial]\n" +
  "      steps:\n" +
  "        - id: architect\n" +
  "        - id: assess\n" +
  "          prompt: codereview\n" +
  "          alias: architect\n" +
  "        - id: planreview\n" +
  "        - id: pm\n";

function registerFactoryValidatePart21(): void {
  it(
    "applies an architecture-flow step's expectation from the configured flows",
    withTmp(async (root) => {
      // The shipped architecture flow names codereview; its record resolves
      // from those flows instead of failing as an unknown step.
      const codereview = "records/00042-i3-codereview-r1";
      writeFile(root, `${codereview}/started.yaml`, STARTED("codereview"));
      const shipped = writeFile(
        root,
        `${codereview}/outcome.yaml`,
        "status: done\nsummary: reviewed the merged code\n",
      );
      const shippedRes = await runValidate(shipped);
      expect(shippedRes.code).toBe(0);
      expect(shippedRes.out).toContain(": valid");

      // A custom step resolves from a non-default architecture flow.
      writeFile(root, ".factory/process.yaml", CUSTOM_ARCHITECTURE_FLOW);
      const assess = "records/00043-i3-assess-r1";
      writeFile(root, `${assess}/started.yaml`, STARTED("assess"));
      const custom = writeFile(
        root,
        `${assess}/outcome.yaml`,
        "status: done\nsummary: assessed the previous run\n",
      );
      const customRes = await runValidate(custom);
      expect(customRes.code).toBe(0);
      expect(customRes.out).toContain(": valid");

      // A step in no configured source still fails loud.
      const unknown = "records/00044-i3-reveiw-r1";
      writeFile(root, `${unknown}/started.yaml`, STARTED("reveiw"));
      const unknownFile = writeFile(
        root,
        `${unknown}/outcome.yaml`,
        "status: done\nsummary: typo\n",
      );
      const unknownRes = await runValidate(unknownFile);
      expect(unknownRes.code).toBe(1);
      expect(unknownRes.err).toContain(
        'step "reveiw" is not configured in the repo\'s flows',
      );
    }),
  );
}

const PACK_PREPARING_FLOW =
  "architecture:\n  flows:\n" +
  "    - when: [initial]\n" +
  "      steps:\n" +
  "        - id: assess\n" +
  "          prompt: codereview\n" +
  "          alias: architect\n" +
  "          preparesPack: true\n" +
  "        - id: architect\n" +
  "        - id: planreview\n" +
  "        - id: pm\n";

function registerPreparesPackValidation(): void {
  it(
    "validates a preparesPack step's outcome with the pack-preparer schema",
    withTmp(async (root) => {
      writeFile(root, ".factory/process.yaml", PACK_PREPARING_FLOW);
      const record = "records/00045-i3-assess-r1";
      writeFile(root, `${record}/started.yaml`, STARTED("assess"));
      const outcomePath = `${record}/outcome.yaml`;

      const accepted = writeFile(
        root,
        outcomePath,
        "status: done\nsummary: prepared\npackSections: [tasks, debts]\n",
      );
      const acceptedRes = await runValidate(accepted);
      expect(acceptedRes.err).toBe("");
      expect(acceptedRes.code).toBe(0);

      const retiredField = writeFile(
        root,
        outcomePath,
        "status: done\nsummary: prepared\npackFullSections: [tasks]\n",
      );
      const retiredRes = await runValidate(retiredField);
      expect(retiredRes.err).toBe("");
      expect(retiredRes.code).toBe(0);

      const unknownSection = writeFile(
        root,
        outcomePath,
        "status: done\nsummary: prepared\npackSections: [nonsense]\n",
      );
      const rejected = await runValidate(unknownSection);
      expect(rejected.code).toBe(1);
      expect(rejected.err).toContain("packSections");
    }),
  );
}

describe("factory validate", () => {
  registerPreparesPackValidation();

  registerFactoryValidatePart17();

  registerFactoryValidatePart18();

  registerFactoryValidatePart19();

  registerFactoryValidatePart20();

  registerFactoryValidatePart21();
});

describe("factory validate: QA outcomes", () => {
  factoryValidateQAOutcomesPart1();

  factoryValidateQAOutcomesPart2();

  factoryValidateQAOutcomesPart3();
});
