import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CTRFReport } from "ctrf";
import { convertJUnitToCTRFReport } from "junit-to-ctrf";
import { GateReportError, parseReport } from "./findings.js";

/**
 * Converts one JUnit document into a validated CTRF report with `junit-to-ctrf`,
 * so every JUnit producer reaches the same CTRF model as a native CTRF report.
 */
export async function junitToCtrf(
  check: string,
  xml: string,
): Promise<CTRFReport> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-junit-"));
  const file = path.join(dir, "report.xml");
  try {
    return await parseReport(xml, "JUnit report unreadable", async (text) => {
      fs.writeFileSync(file, text, "utf8");
      const report = await convertJUnitToCTRFReport(file, { toolName: check });
      if (!report)
        throw new GateReportError("empty JUnit report: no test cases");
      return report;
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
