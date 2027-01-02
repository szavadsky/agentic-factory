import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeFinding } from "../../src/core/checks/findings.js";
import type { CheckResult } from "../../src/core/checks/types.js";
import {
  legacyRecordedConcernId,
  recordedConcernId,
} from "../../src/core/concerns.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { concernIdentitiesForRecord } from "../../src/kernel/concern-dispositions.js";
import {
  gateConcernIdentity,
  readTesterRoutedFingerprints,
  withTesterRoutedFingerprints,
} from "../../src/kernel/concern-identities.js";
import { GATE_LEDGER_FILE } from "../../src/kernel/gate-identity-ledger-types.js";
import {
  commitGateLedgerRoutes,
  evaluateTesterChecks,
  readGateLedger,
} from "../../src/kernel/gate-identity-ledger.js";
import { filterSeparateHoldConcerns } from "../../src/kernel/gate-identity-ledger-queries.js";
import { writeGateLedger } from "../../src/kernel/gate-identity-ledger-store.js";
import { UNIDENTIFIED_GATE_FAILURE } from "../../src/kernel/gate-predicates.js";
import { scriptMeta } from "../../src/kernel/record.js";
import type { RecordedConcern, StepRecord } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { cleanup, type E2EGoal, makeGoal, recordsOf } from "./e2e-helpers.js";
import { makeRuntime as makeStoreRuntime } from "./flaky-quarantine-setup.js";
import { script } from "./helpers.js";
import { makeRuntime } from "./s2-helpers.js";
import { outcome as recordOutcome } from "./test-env.js";
import {
  gatesYaml,
  harnessHolding,
  inbox,
  launchWith,
  runYaml,
  until,
} from "./tester-helpers.js";

const e2eConcern = {
  kind: "risk" as const,
  text: "slow gate e2e is red",
  evidence: "e2e",
};
const ownerConcern = {
  kind: "risk" as const,
  text: "existing open owner",
  evidence: "e2e",
};
const ownerRecord = script(0, {
  slug: undefined,
  step: "architect",
  ok: true,
  outcome: recordOutcome({ summary: "owner", concerns: [ownerConcern] }),
});
const ownerId = recordedConcernId(ownerConcern);
const fc = (fingerprint: string) => gateConcernIdentity("e2e", fingerprint);

function checkResult(
  gate: string,
  findings: ReturnType<typeof makeFinding>[],
): CheckResult {
  return {
    name: gate,
    ok: false,
    summary: "failed",
    output: "",
    fingerprint: `check-${gate}`,
    details: { findingSource: "report", findings },
  };
}

function reportCheck(
  gate: string,
  cases: ReadonlyArray<{ id: string; rule: string }>,
): CheckResult {
  return checkResult(
    gate,
    cases.map((item) =>
      makeFinding(
        {
          check: gate,
          tool: "junit",
          severity: "error",
          rule: item.rule,
          message: "boom",
        },
        item.id,
      ),
    ),
  );
}

const unstructuredCheck = (gate: string, message: string) =>
  checkResult(gate, [
    makeFinding({
      check: gate,
      tool: "custom",
      severity: "error",
      message,
    }),
  ]);

function fingerprintsOf(check: CheckResult): string[] {
  const details = check.details as {
    findings: Array<{ fingerprint: string }>;
  };
  return details.findings.map((item) => item.fingerprint);
}

function entry(
  gate: string,
  fingerprint: string,
  state: "open" | "resolved",
  owner: string,
  unstructured = false,
) {
  return {
    gate,
    fingerprint,
    state,
    owner: { kind: "concern" as const, id: owner },
    ...(unstructured ? { unstructured: true } : {}),
    firstSeenAt: "2026-01-01T00:00:00.000Z",
    lastSeenAt: "2026-01-01T00:00:00.000Z",
    routeCount: 1,
    seenCount: 1,
  };
}

const seed = (
  store: Parameters<typeof writeGateLedger>[0],
  ...entries: Array<ReturnType<typeof entry>>
) => writeGateLedger(store, { version: 1, entries });

async function tempStore(prefix: string) {
  const root = makeTmp(prefix);
  const goalDir = path.join(root, "goal");
  const recordsDir = path.join(root, "records");
  const runtime = makeStoreRuntime(root, goalDir, recordsDir);
  await runtime.store.ensureLayout();
  return { root, goalDir, recordsDir, runtime };
}

const testerRecord = (
  seq: number,
  check: CheckResult,
  concern: RecordedConcern,
) =>
  script(seq, {
    slug: undefined,
    step: "tester",
    ok: false,
    checks: [check],
    outcome: recordOutcome({ summary: "red", concerns: [concern] }),
  });

const junitCases = (cases: readonly string[]) =>
  `<testsuites><testsuite name="s" tests="${cases.length}" failures="${cases.length}">${cases
    .map(
      (name) =>
        `<testcase classname="c" name="${name}"><failure message="bad">x</failure></testcase>`,
    )
    .join("")}</testsuite></testsuites>`;

function usableTester(r: StepRecord): boolean {
  const check = r.checks?.[0];
  const details = check?.details as
    | { findings?: readonly unknown[] }
    | undefined;
  const findings = details?.findings;
  return (
    r.step === "tester" &&
    r.actor === "script" &&
    r.endedAt !== undefined &&
    !r.skipped &&
    check !== undefined &&
    readTesterRoutedFingerprints(check) !== undefined &&
    Array.isArray(findings) &&
    findings.length > 0
  );
}

const finishedTesters = async (goal: E2EGoal) =>
  recordsOf(goal).then((records) => records.filter(usableTester));

async function launchTesterNth(
  goal: E2EGoal,
  nth: number,
  reset: () => void,
  expectFile: () => boolean = () => true,
) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await launchWith(
        goal,
        harnessHolding(async () => {
          await until(async () => (await finishedTesters(goal)).length === nth);
          // The steer posts after the record settles; hold the launch open
          // until its file lands so reads after return are safe.
          await until(expectFile);
        }),
      );
    } catch {
      // A tester killed by load ends its launch infra; retry below decides.
    }
    if ((await finishedTesters(goal)).length >= nth && expectFile()) return;
    reset();
  }
  throw new Error(`tester ${nth} never routed findings`);
}

describe("frozen tester routed identities", () => {
  it("keeps separate holds and gate-wide aliases on each selected identity", async () => {
    const { root, runtime } = await tempStore("factory-frozen-holds-");
    try {
      const check = reportCheck("e2e", [
        { id: "case-a", rule: "case-a" },
        { id: "case-b", rule: "case-b" },
        { id: "case-c", rule: "case-c" },
      ]);
      const fps = fingerprintsOf(check);
      const [fpA, fpB, fpC] = [fps[0]!, fps[1]!, fps[2]!];
      const frozen = withTesterRoutedFingerprints(check, [fpA, fpB]);
      expect(readTesterRoutedFingerprints(check)).toBeUndefined();
      expect(readTesterRoutedFingerprints(frozen)).toEqual([fpA, fpB]);
      const concern = { ...e2eConcern, id: "00001#1" };
      const record = testerRecord(1, frozen, concern);
      const ids = concernIdentitiesForRecord(record, concern);
      expect(ids).toEqual([fc(fpA), fc(fpB)]);
      const ctx = { records: [ownerRecord, record], tasks: [], holds: [] };
      await seed(
        runtime.store,
        entry("e2e", fpA, "open", ownerId),
        entry("e2e", fpB, "resolved", ownerId),
        entry("e2e", fpC, "open", ownerId),
      );
      expect(await filterSeparateHoldConcerns(runtime.store, ids, ctx)).toEqual(
        [fc(fpA)],
      );
      await seed(
        runtime.store,
        entry("e2e", fpA, "resolved", ownerId),
        entry("e2e", fpB, "resolved", ownerId),
        entry("e2e", fpC, "open", ownerId),
      );
      const aliases = [
        ...ids,
        recordedConcernId(concern),
        legacyRecordedConcernId(concern),
        concern.id,
      ];
      expect(
        await filterSeparateHoldConcerns(runtime.store, aliases, ctx),
      ).toEqual([]);
    } finally {
      removeTreeSync(root);
    }
  });

  it("freezes and replays the unidentified sentinel consistently", async () => {
    const { root, goalDir, recordsDir, runtime } = await tempStore(
      "factory-frozen-sentinel-",
    );
    try {
      await runtime.store.appendRecord(scriptMeta(0, "architect"), {
        ok: true,
        outcome: recordOutcome({ summary: "owner", concerns: [ownerConcern] }),
      });
      const check = unstructuredCheck("e2e", "noise 3");
      await seed(
        runtime.store,
        entry("e2e", "fp-noise-1", "open", ownerId, true),
        entry("e2e", "fp-noise-2", "open", ownerId, true),
      );
      const routed = await evaluateTesterChecks(runtime.store, [check], {
        iteration: 0,
        seq: 2,
      });
      expect(routed.get("e2e")?.map((item) => item.fingerprint)).toEqual([
        UNIDENTIFIED_GATE_FAILURE,
      ]);
      const frozen = withTesterRoutedFingerprints(
        check,
        (routed.get("e2e") ?? []).map((item) => item.fingerprint),
      );
      expect(readTesterRoutedFingerprints(check)).toBeUndefined();
      const appended = await runtime.store.appendRecord(
        scriptMeta(0, "tester"),
        {
          ok: false,
          checks: [frozen],
          outcome: recordOutcome({
            summary: "red",
            concerns: [e2eConcern],
          }),
        },
      );
      const reloaded = makeStoreRuntime(root, goalDir, recordsDir);
      await reloaded.store.ensureLayout();
      const records = await reloaded.store.listRecords();
      const record = records.find((item) => item.seq === appended.seq)!;
      expect(readTesterRoutedFingerprints(record.checks![0]!)).toEqual([
        UNIDENTIFIED_GATE_FAILURE,
      ]);
      const storedConcern = record.outcome!.concerns[0]!;
      const gateIdentity = fc(UNIDENTIFIED_GATE_FAILURE);
      expect(concernIdentitiesForRecord(record, storedConcern)).toEqual([
        gateIdentity,
      ]);
      await commitGateLedgerRoutes(
        runtime.store,
        [
          {
            identities: routed.get("e2e") ?? [],
            owner: { kind: "concern", id: gateIdentity },
          },
        ],
        { seq: record.seq, iteration: 0 },
      );
      const ctx = { records, tasks: [], holds: [] };
      expect(
        await filterSeparateHoldConcerns(runtime.store, [gateIdentity], ctx),
      ).toEqual([gateIdentity]);
      const replay = await evaluateTesterChecks(runtime.store, [check], {
        iteration: 0,
        seq: record.seq + 1,
      });
      expect(replay.size).toBe(0);
      await seed(
        runtime.store,
        entry("e2e", UNIDENTIFIED_GATE_FAILURE, "resolved", gateIdentity),
      );
      expect(
        await filterSeparateHoldConcerns(runtime.store, [gateIdentity], ctx),
      ).toEqual([]);
    } finally {
      removeTreeSync(root);
    }
  });

  it("keeps skipped and incomplete reds held while replaying legacy rows", async () => {
    const { root, runtime } = await tempStore("factory-frozen-guards-");
    try {
      const check = reportCheck("e2e", [
        { id: "case-a", rule: "case-a" },
        { id: "case-b", rule: "case-b" },
      ]);
      const [fpA, fpB] = fingerprintsOf(check) as [string, string];
      const legacyConcern = { ...e2eConcern, id: "legacy#1" };
      const legacyRecord = testerRecord(1, check, legacyConcern);
      const legacyIds = concernIdentitiesForRecord(legacyRecord, legacyConcern);
      expect(legacyIds).toEqual([fc(fpA), fc(fpB)]);
      await seed(
        runtime.store,
        entry("e2e", fpA, "resolved", ownerId),
        entry("e2e", fpB, "open", ownerId),
      );
      const kept = await filterSeparateHoldConcerns(
        runtime.store,
        [
          ...legacyIds,
          recordedConcernId(e2eConcern),
          legacyRecordedConcernId(e2eConcern),
          legacyConcern.id,
        ],
        { records: [ownerRecord, legacyRecord], tasks: [], holds: [] },
      );
      expect(kept).toEqual([
        fc(fpB),
        recordedConcernId(e2eConcern),
        legacyRecordedConcernId(e2eConcern),
        legacyConcern.id,
      ]);
      const brokenCheck: CheckResult = {
        ...check,
        details: {
          ...(check.details as Record<string, unknown>),
          testerRoutedFingerprints: ["case-a", 3],
        },
      };
      const brokenRecord = testerRecord(2, brokenCheck, e2eConcern);
      expect(concernIdentitiesForRecord(brokenRecord, e2eConcern)).toEqual(
        legacyIds,
      );
      const incomplete: CheckResult = {
        name: "e2e",
        ok: false,
        summary: "exit 1",
        output: "error: partial",
        fingerprint: "fp-incomplete",
        details: { roots: ["/run"] },
      };
      const frozenIncomplete = withTesterRoutedFingerprints(incomplete, []);
      const incompleteConcern = { ...e2eConcern, id: "incomplete#1" };
      const incompleteRecord = testerRecord(
        3,
        frozenIncomplete,
        incompleteConcern,
      );
      const gateIdentity = fc(UNIDENTIFIED_GATE_FAILURE);
      expect(
        concernIdentitiesForRecord(incompleteRecord, incompleteConcern),
      ).toEqual([gateIdentity]);
      await seed(
        runtime.store,
        entry("e2e", UNIDENTIFIED_GATE_FAILURE, "resolved", ownerId),
      );
      expect(
        await filterSeparateHoldConcerns(runtime.store, [gateIdentity], {
          records: [ownerRecord, incompleteRecord],
          tasks: [],
          holds: [],
        }),
      ).toEqual([gateIdentity]);
      const skippedCheck: CheckResult = { ...check, skipped: true };
      const skippedConcern = { ...e2eConcern, id: "skipped#1" };
      const skippedRecord = testerRecord(4, skippedCheck, skippedConcern);
      const skippedId = recordedConcernId(e2eConcern);
      expect(concernIdentitiesForRecord(skippedRecord, skippedConcern)).toEqual(
        [skippedId],
      );
      expect(
        await filterSeparateHoldConcerns(runtime.store, [skippedId], {
          records: [ownerRecord, skippedRecord],
          tasks: [],
          holds: [],
        }),
      ).toEqual([skippedId]);
    } finally {
      removeTreeSync(root);
    }
  });

  it.skipIf(process.platform === "win32")(
    "freezes only the fresh identity when a sibling failure is already owned",
    async () => {
      const dir = makeTmp("factory-tester-routed-");
      fs.writeFileSync(path.join(dir, "run0.xml"), junitCases(["case-a"]));
      fs.writeFileSync(
        path.join(dir, "run1.xml"),
        junitCases(["case-a", "case-b"]),
      );
      const counter = path.join(dir, "n");
      const command = `n=$(cat ${counter} 2>/dev/null || echo 0); echo $((n+1)) > ${counter}; mkdir -p $(dirname $FACTORY_JUNIT_PATH); cp ${dir}/run$n.xml $FACTORY_JUNIT_PATH; exit 1`;
      const goal = makeGoal({
        runYaml: runYaml("steer"),
        repoYaml: gatesYaml(
          `{ id: e2e, tier: slow, describe: e2e, command: "${command}", format: { junit: "reports/junit.xml" } }`,
        ),
      });
      try {
        const resetFor = (n: number) => () => {
          if (n === 1) {
            removeTreeSync(counter);
            removeTreeSync(path.join(goal.goalDir, GATE_LEDGER_FILE));
          } else fs.writeFileSync(counter, "1");
        };
        await launchTesterNth(
          goal,
          1,
          resetFor(1),
          () => inbox(goal).length >= 1,
        );
        expect(inbox(goal)[0]).toBeDefined();
        const firstFile = inbox(goal)[0]!;
        const firstText = fs.readFileSync(
          path.join(goal.goalDir, "mailbox/inbox", firstFile),
          "utf8",
        );
        await launchTesterNth(goal, 2, resetFor(2), () =>
          inbox(goal).some((file) => file !== firstFile),
        );
        const [first, second] = await finishedTesters(goal);
        const firstFindings = fingerprintsOf(first!.checks![0]!);
        const secondFindings = fingerprintsOf(second!.checks![0]!);
        expect(firstFindings).toHaveLength(1);
        expect(secondFindings).toHaveLength(2);
        const fpA = firstFindings[0]!;
        const fpB = secondFindings.find((fp) => fp !== fpA)!;
        expect(readTesterRoutedFingerprints(first!.checks![0]!)).toEqual([fpA]);
        expect(readTesterRoutedFingerprints(second!.checks![0]!)).toEqual([
          fpB,
        ]);
        expect(
          concernIdentitiesForRecord(first!, first!.outcome!.concerns[0]!),
        ).toEqual([fc(fpA)]);
        expect(
          concernIdentitiesForRecord(second!, second!.outcome!.concerns[0]!),
        ).toEqual([fc(fpB)]);
        const secondFile = inbox(goal).find((file) => file !== firstFile);
        const texts = [
          firstText,
          secondFile
            ? fs.readFileSync(
                path.join(goal.goalDir, "mailbox/inbox", secondFile),
                "utf8",
              )
            : "",
        ];
        expect(secondFile).toBeDefined();
        expect(texts[1]).toMatch(/1 failing: .*case-b/);
        expect(texts[1]).toContain(fpB);
        expect(texts[1]).not.toContain(fpA);
        expect(texts[1]).not.toContain("case-a");
        const ledger = await readGateLedger(
          (
            await makeRuntime(
              goal.repo,
              "demo",
              {},
              { prepareIntegrationCheckout: false },
            )
          ).store,
        );
        const entries = ledger.entries.filter((item) => item.gate === "e2e");
        const owners = new Map(
          entries.map((item) => [item.fingerprint, item.owner?.id]),
        );
        expect(owners.get(fpA)).toBe(fc(fpA));
        expect(owners.get(fpB)).toBe(fc(fpB));
      } finally {
        removeTreeSync(dir);
        cleanup(goal);
      }
    },
  );
});
