import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import path from "node:path";
import { outputKindOwnershipProblems } from "../../scripts/check-output-kind-ownership.js";
import { removeTreeSync } from "../../src/core/fs-retry.js";
import { makeTmp, writeTmpFile } from "../helpers/tmp.js";

let root: string;

beforeEach(() => {
  root = makeTmp("factory-output-kind-ownership-");
});

afterEach(() => {
  removeTreeSync(root);
});

describe("output-kind-ownership", () => {
  it("accepts task-leg code that asks OutputKind methods and helpers", () => {
    writeTmpFile(
      root,
      "src/kernel/derive-task-sample.ts",
      [
        'import { reviewOutput } from "./output-kind.js";',
        "export function routes(rec: { outcome?: never }): boolean {",
        '  return reviewOutput.verdictOf(rec.outcome) === "approve";',
        "}",
      ].join("\n"),
    );
    writeTmpFile(
      root,
      "src/kernel/architect-flow.ts",
      "export const legacyStatus = (outcome: { status?: string }) => outcome.status;\n",
    );

    expect(outputKindOwnershipProblems(root)).toEqual([]);
  });

  it("reports raw decision-field reads and destructuring in task-leg files", () => {
    writeTmpFile(
      root,
      "src/kernel/derive-task-sample.ts",
      [
        "export function routes(outcome: { status?: string; verdict?: string }): unknown {",
        "  const { status } = outcome;",
        "  return outcome?.verdict ?? status;",
        "}",
      ].join("\n"),
    );
    writeTmpFile(
      root,
      "src/kernel/flow-sample.ts",
      "export const qa = (rec: { outcome?: { qa?: unknown } }) => rec.outcome?.qa;\n",
    );

    const problems = outputKindOwnershipProblems(root);
    expect(problems).toEqual([
      "output-kind ownership: src/kernel/derive-task-sample.ts: raw outcome.status destructured at line 2; use an OutputKind",
      "output-kind ownership: src/kernel/derive-task-sample.ts: raw outcome.verdict read at line 3; use an OutputKind",
      "output-kind ownership: src/kernel/flow-sample.ts: raw outcome.qa read at line 1; use an OutputKind",
    ]);
  });

  it("reports alias reads and parameter destructuring in task-leg files", () => {
    writeTmpFile(
      root,
      "src/kernel/derive/sample.ts",
      [
        "export function aliased(rec: { outcome?: { verdict?: string } }): unknown {",
        "  const o = rec.outcome;",
        "  return o?.verdict;",
        "}",
        "export function parameter({ outcome: { status } }: { outcome?: { status?: string } }): unknown {",
        "  return status;",
        "}",
        "export function parameterAlias({ outcome: o }: { outcome?: { qa?: unknown } }): unknown {",
        "  return o?.qa;",
        "}",
        "export function typed({ status }: Outcome): unknown {",
        "  return status;",
        "}",
      ].join("\n"),
    );

    const problems = outputKindOwnershipProblems(root);
    expect(problems).toEqual([
      "output-kind ownership: src/kernel/derive/sample.ts: raw outcome.verdict read at line 3; use an OutputKind",
      "output-kind ownership: src/kernel/derive/sample.ts: raw outcome.status destructured at line 5; use an OutputKind",
      "output-kind ownership: src/kernel/derive/sample.ts: raw outcome.qa read at line 9; use an OutputKind",
      "output-kind ownership: src/kernel/derive/sample.ts: raw outcome.status destructured at line 11; use an OutputKind",
    ]);
  });

  it("scans steward and derive task-leg files", () => {
    writeTmpFile(
      root,
      "src/kernel/steward/sample.ts",
      "export const statusOf = (outcome: { status?: string }) => outcome.status;\n",
    );
    writeTmpFile(
      root,
      "src/kernel/derive-task.ts",
      "export const statusOf = (outcome: { status?: string }) => outcome.status;\n",
    );
    writeTmpFile(
      root,
      "src/kernel/derive/sample.ts",
      "export const statusOf = (outcome: { status?: string }) => outcome.status;\n",
    );

    expect(outputKindOwnershipProblems(root)).toEqual([
      "output-kind ownership: src/kernel/derive-task.ts: raw outcome.status read at line 1; use an OutputKind",
      "output-kind ownership: src/kernel/derive/sample.ts: raw outcome.status read at line 1; use an OutputKind",
      "output-kind ownership: src/kernel/steward/sample.ts: raw outcome.status read at line 1; use an OutputKind",
    ]);
  });

  it("passes on this package", () => {
    expect(
      outputKindOwnershipProblems(path.resolve(import.meta.dir, "../..")),
    ).toEqual([]);
  });
});
