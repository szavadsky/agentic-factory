import fs from "node:fs";
import path from "node:path";
import type { CTRFReport } from "ctrf";
import { convertJUnitToCTRFReport } from "junit-to-ctrf";
import { removeTreeSync } from "../fs-retry.js";
import { makeLaunchScratchDir } from "../launch-scratch.js";
import { hostOs } from "../os/index.js";
import { GateReportError, parseReport } from "./findings.js";
import { normalizeFindingFile } from "./paths.js";

/**
 * Converts one JUnit document into a validated CTRF report with `junit-to-ctrf`,
 * so every JUnit producer reaches the same CTRF model as a native CTRF report.
 */
export async function junitToCtrf(
  check: string,
  xml: string,
  cwd?: string,
): Promise<CTRFReport> {
  const dir = makeLaunchScratchDir("factory-junit-", hostOs());
  const file = path.join(dir, "report.xml");
  try {
    return await parseReport(xml, "JUnit report unreadable", async (text) => {
      fs.writeFileSync(file, text, "utf8");
      const report = await convertJUnitToCTRFReport(file, {
        toolName: check,
        // junit-to-ctrf defaults to process.cwd(); the gate root decides which
        // part of a file path is relative, so move the identity here.
        testIdResolver: (test) =>
          JSON.stringify([
            normalizeFindingFile(test.filePath, cwd),
            (test.suite ?? []).map((part) => normalizeFindingFile(part, cwd)),
            test.name,
            test.variant ?? "",
          ]),
      });
      if (!report)
        throw new GateReportError("empty JUnit report: no test cases");
      return report;
    });
  } finally {
    removeTreeSync(dir);
  }
}
