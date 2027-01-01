import { describe, expect, it } from "bun:test";
import {
  type ContextPackInput,
  renderContextData,
  renderContextPack,
} from "../../src/kernel/context-pack.js";
import { recordDirName } from "../../src/kernel/store/record-identity.js";
import { testRuntimeComparison } from "../../src/kernel/test-runtimes.js";
import { sectionPackInput } from "./context-pack-fixtures.js";
import { script } from "./helpers.js";

describe("tester-joined runtime pointers", () => {
  it("names the tester record holding part of current's full list", () => {
    const perTest = (prefix: string, count: number, offset: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, i) => [
          `test/${prefix}-${i}.test.ts > case ${i}`,
          10 + i + offset,
        ]),
      );
    const gateCheck = (runtimes: Record<string, number>) => ({
      name: "tests",
      ok: true,
      summary: "pass",
      output: "",
      fingerprint: "fp",
      details: { testRuntimes: runtimes },
    });
    const records = [
      script(1, {
        iteration: 0,
        step: "baseline",
        base: "abc1234567890",
        checks: [gateCheck(perTest("mod", 25, 0))],
      }),
      script(2, {
        iteration: 1,
        step: "baseline",
        checks: [gateCheck(perTest("mod", 25, 5))],
      }),
      script(3, {
        iteration: 1,
        step: "tester",
        checks: [gateCheck(perTest("tester-only", 5, 0))],
      }),
    ];
    const input: ContextPackInput = {
      ...sectionPackInput(),
      testRuntimes: testRuntimeComparison(records),
    };
    const headRecord = recordDirName(2, records[1]!);
    const testerRecord = recordDirName(3, records[2]!);
    const pack = renderContextPack(input);
    expect(pack).toContain("total ");
    expect(pack).toContain(
      "- full: /goal/iterations/2/context-data.json (#testRuntimes)",
    );
    const data = JSON.parse(renderContextData(input));
    expect(data.testRuntimes.current).toMatchObject({
      record: headRecord,
      joinedRecord: testerRecord,
      testCount: 30,
    });
  });

  it("keeps the tester run as current when it is the only run after the goal-start baseline", () => {
    const perTest = (prefix: string, count: number, offset: number) =>
      Object.fromEntries(
        Array.from({ length: count }, (_, i) => [
          `test/${prefix}-${i}.test.ts > case ${i}`,
          10 + i + offset,
        ]),
      );
    const gateCheck = (runtimes: Record<string, number>) => ({
      name: "tests",
      ok: true,
      summary: "pass",
      output: "",
      fingerprint: "fp",
      details: { testRuntimes: runtimes },
    });
    const records = [
      script(1, {
        iteration: 0,
        step: "baseline",
        base: "abc1234567890",
        checks: [gateCheck(perTest("mod", 25, 0))],
      }),
      script(2, {
        iteration: 1,
        step: "tester",
        checks: [gateCheck(perTest("tester-only", 5, 0))],
      }),
    ];
    const input: ContextPackInput = {
      ...sectionPackInput(),
      testRuntimes: testRuntimeComparison(records),
    };
    const testerRecord = recordDirName(2, records[1]!);
    const pack = renderContextPack(input);
    expect(pack).toContain("total ");
    expect(pack).toContain("(#testRuntimes)");
    const data = JSON.parse(renderContextData(input));
    expect(data.testRuntimes.current.record).toBe(testerRecord);
    expect(data.testRuntimes.current.joinedRecord).toBeUndefined();
  });
});
