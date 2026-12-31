import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { validateFile } from "../../src/cli/commands.js";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { acceptDelivery } from "../../src/kernel/acceptance/delivery.js";
import { ACCEPTANCE_FILE } from "../../src/kernel/acceptance/facts.js";
import {
  launchFolderPath,
  launchIdentityFor,
} from "../../src/kernel/agent/launch-folder.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { openDebts } from "../../src/kernel/derive/debt.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { parseOutcomeDetailed } from "../../src/kernel/outcome.js";
import {
  kernelStepOutcomeSchema,
  OUTCOME_SCHEMAS,
  outcomeSchemaFor,
} from "../../src/kernel/outcome-schemas.js";
import { writeFile } from "../helpers/validate.js";
import { setupAgentRuntime } from "./agent-runtime-fixtures.js";

const NOTE = "invocation schema: $.concerns[0].dismiss: unexpected field";
const MARKED_DEBT = {
  kind: "debt",
  text: "retry path has no test",
  dismiss: "immaterial",
};

/** Runs one architect-target turn that delivers `delivered` with its mark. */
async function markedTurn(
  delivered: Record<string, unknown>,
  spec: Partial<Parameters<typeof runAgentTurn>[1]> = {},
) {
  const { root, fake, runtime } = await setupAgentRuntime("factory-dismiss-");
  const planPath = writeFile(runtime.paths.goalDir, "plan.md", "# Plan\n");
  fake.script(
    (req, ctx) => {
      ctx.writeOutcome(delivered);
      return fakeTurnResult(req);
    },
    { fallback: true },
  );
  const { record } = await runAgentTurn(runtime, {
    target: resolveTurn(runtime, "architect", "architect"),
    cwd: root,
    meta: { iteration: 1, step: "architect", round: 1 },
    vars: {
      turn: "boundary",
      iteration: "1",
      intent_path: "/g/intent.md",
      plan_path: planPath,
      checkout: root,
      pack_path: "/g/pack.md",
      digest_path: "",
      steers_index: "none",
    },
    expectation: "architect",
    outcomeSchema: kernelStepOutcomeSchema("architect"),
    ...spec,
  });
  return { root, fake, runtime, record };
}

describe("a concern's dismiss mark is the reviewer's alone", () => {
  it("accepts another role's mark, raises the concern as debt and notes the mark", async () => {
    const { root, fake, runtime, record } = await markedTurn({
      status: "done",
      summary: "planned",
      decision: "done",
      concerns: [MARKED_DEBT],
    });

    expect(fake.calls).toHaveLength(1);
    expect(record.repairFindings).toBeUndefined();
    expect(record.advisories).toEqual([NOTE]);
    const records = await runtime.store.listRecords();
    expect(records[0]?.outcome?.concerns[0]?.dismiss).toBeUndefined();
    expect(openDebts(records).map((debt) => debt.text)).toEqual([
      MARKED_DEBT.text,
    ]);

    // The folder self-check, on the outcome as the agent wrote it.
    const identity = launchIdentityFor(runtime, { step: "architect" });
    const facts = path.join(
      launchFolderPath(root, identity),
      "steps",
      "architect",
      ACCEPTANCE_FILE,
    );
    const delivered = writeFile(
      root,
      "delivered.yaml",
      JSON.stringify({
        status: "done",
        summary: "planned",
        decision: "done",
        concerns: [MARKED_DEBT],
      }),
    );
    const checked = await validateFile(delivered, { acceptance: facts });
    expect(checked.findings).toEqual([]);
    expect(checked.advisories).toEqual([`${delivered}: ${NOTE}`]);

    const standalone = writeFile(
      root,
      "standalone/outcome.yaml",
      JSON.stringify({
        ending: { ending: "integrate" },
        summary: "implemented",
        changeSummary: "add retry",
        concerns: [MARKED_DEBT],
      }),
    );
    const byStep = await validateFile(standalone, {
      repo: root,
      step: "implement",
    });
    expect(byStep.findings).toEqual([]);
    expect(byStep.advisories).toEqual([`${standalone}: ${NOTE}`]);
    expect(fs.readFileSync(standalone, "utf8")).toContain("immaterial");
  });

  it("keeps a review turn's mark, with no note and no debt", async () => {
    const { runtime, record } = await markedTurn(
      {
        ending: { ending: "integrate" },
        summary: "approved",
        verdict: "approve",
        concerns: [MARKED_DEBT],
      },
      {
        meta: { iteration: 1, slug: "a", step: "review", round: 1 },
        expectation: "review",
        outcomeSchema: outcomeSchemaFor("review"),
      },
    );

    expect(record.repairFindings).toBeUndefined();
    expect(record.advisories).toBeUndefined();
    const records = await runtime.store.listRecords();
    expect(records[0]?.outcome?.concerns[0]?.dismiss).toBe("immaterial");
    expect(openDebts(records)).toEqual([]);
  });

  it("drops an unknown extra field with the same advisory in kernel and folder validate", async () => {
    const payload = {
      status: "done",
      summary: "planned",
      decision: "done",
      extraField: "ignored",
    };
    const { root, fake, runtime, record } = await markedTurn(payload);
    expect(fake.calls).toHaveLength(1);
    expect(record.repairFindings).toBeUndefined();
    expect(record.outcome).not.toHaveProperty("extraField");
    expect(record.advisories).toEqual([
      "invocation schema: $.extraField: unexpected field",
    ]);

    const identity = launchIdentityFor(runtime, { step: "architect" });
    const facts = path.join(
      launchFolderPath(root, identity),
      "steps",
      "architect",
      ACCEPTANCE_FILE,
    );
    const delivered = writeFile(
      root,
      "delivered.yaml",
      JSON.stringify(payload),
    );
    const verdict = await acceptDelivery(
      facts,
      fs.readFileSync(delivered, "utf8"),
    );
    expect(verdict.findings).toEqual([]);
    expect(verdict.advisories).toEqual(record.advisories ?? []);
    const checked = await validateFile(delivered, { acceptance: facts });
    expect(checked.findings).toEqual([]);
    expect(checked.advisories).toEqual([
      `${delivered}: invocation schema: $.extraField: unexpected field`,
    ]);
  });

  it("notes unknown keys in nested non-strict objects and step-independent validate", async () => {
    const payload = {
      status: "done",
      summary: "planned",
      decision: "done",
      concerns: [{ kind: "debt", text: "nested extra", bogus: 1 }],
    };
    const { root, fake, runtime, record } = await markedTurn(payload);
    expect(fake.calls).toHaveLength(1);
    expect(record.repairFindings).toBeUndefined();
    expect(record.outcome?.concerns[0]).not.toHaveProperty("bogus");
    expect(record.advisories).toEqual([
      "invocation schema: $.concerns[0].bogus: unexpected field",
    ]);

    const identity = launchIdentityFor(runtime, { step: "architect" });
    const facts = path.join(
      launchFolderPath(root, identity),
      "steps",
      "architect",
      ACCEPTANCE_FILE,
    );
    const delivered = writeFile(
      root,
      "delivered-nested.yaml",
      JSON.stringify(payload),
    );
    const verdict = await acceptDelivery(
      facts,
      fs.readFileSync(delivered, "utf8"),
    );
    expect(verdict.findings).toEqual([]);
    expect(verdict.advisories).toEqual(record.advisories ?? []);

    const standalone = writeFile(
      root,
      "standalone-extra/outcome.yaml",
      JSON.stringify({
        status: "done",
        summary: "ok",
        extraTop: 1,
        concerns: [{ kind: "debt", text: "t", bogus: 2 }],
        qa: { verdict: "accept", findings: [], bogus: 3 },
      }),
    );
    const independent = await validateFile(standalone);
    expect(independent.findings).toEqual([]);
    expect(independent.stepIndependent).toBe(true);
    expect(independent.advisories).toEqual([
      `${standalone}: invocation schema: $.extraTop: unexpected field`,
      `${standalone}: invocation schema: $.concerns[0].bogus: unexpected field`,
      `${standalone}: invocation schema: $.qa: unexpected field`,
    ]);
  });

  it("drops unknown keys across nested non-strict objects and the default outcomeSchema", () => {
    const qaNested = parseOutcomeDetailed(
      '{"ending":{"ending":"integrate"},"summary":"qa","qa":{"verdict":"accept","findings":[],"bogus":1},"concerns":[{"kind":"debt","text":"t","bogus":2}]}',
      OUTCOME_SCHEMAS.qa,
    );
    expect(
      (qaNested.outcome as { qa?: Record<string, unknown> }).qa,
    ).not.toHaveProperty("bogus");
    expect(qaNested.outcome.concerns[0]).not.toHaveProperty("bogus");
    expect(qaNested.advisories).toEqual([
      "invocation schema: $.qa.bogus: unexpected field",
      "invocation schema: $.concerns[0].bogus: unexpected field",
    ]);

    const tolerant = parseOutcomeDetailed(
      '{"status":"done","summary":"ok","extraTop":1,"concerns":[{"kind":"debt","text":"t","bogus":1,"dismiss":"immaterial"}],"replies":[{"finding":1,"reply":"r","bogus":2}],"steerAnswers":[{"steer":"s","answer":"a","bogus":3}],"debtClosed":[{"id":"d","reason":"r","bogus":4}],"steerRoutes":[{"steer":"s","route":"task","bogus":5}],"planCheck":{"verdict":"progress","bogus":6},"planReview":{"bogus":7,"technical":[{"planLine":"p","finding":"f","bogus":8}]},"qa":{"verdict":"accept","findings":[],"bogus":9}}',
    );
    expect(tolerant.outcome).not.toHaveProperty("extraTop");
    expect(tolerant.outcome.concerns[0]?.dismiss).toBe("immaterial");
    expect(tolerant.advisories).toEqual(
      [
        "$.extraTop",
        "$.concerns[0].bogus",
        "$.replies[0].bogus",
        "$.steerAnswers[0].bogus",
        "$.debtClosed[0].bogus",
        "$.steerRoutes[0].bogus",
        "$.planCheck.bogus",
        "$.planReview.bogus",
        "$.planReview.technical[0].bogus",
        "$.qa",
      ].map((p) => `invocation schema: ${p}: unexpected field`),
    );

    expect(() =>
      parseOutcomeDetailed(
        '{"ending":{"ending":"integrate"},"summary":"qa","qa":{"verdict":"nope","bogus":1}}',
        OUTCOME_SCHEMAS.qa,
      ),
    ).toThrow(/qa\.verdict/);
  });
});
