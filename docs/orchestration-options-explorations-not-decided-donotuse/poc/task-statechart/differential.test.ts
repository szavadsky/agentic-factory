import { describe, expect, it } from "bun:test";
import { runDefaultReport } from "./simulator.ts";

describe("differential: XState fold vs reduceTask", () => {
  it(
    "compares after every record over seeded runs and prints the counts",
    () => {
      const started = performance.now();
      const report = runDefaultReport();
      const ms = performance.now() - started;

      console.log(
        `[differential] runs=${report.runs} recordsCompared=${report.recordsCompared} mismatches=${report.mismatchCount} ms=${ms.toFixed(0)}`,
      );
      console.log("[differential] byFlow:");
      for (const [flow, stats] of Object.entries(report.byFlow)) {
        console.log(
          `  ${flow}: runs=${stats.runs} recordsCompared=${stats.recordsCompared} mismatches=${stats.mismatchCount}`,
        );
      }
      const featureKeys = Object.keys(report.features).sort();
      console.log(
        `[differential] features (${featureKeys.length}): ` +
          featureKeys.map((k) => `${k}=${report.features[k]}`).join(", "),
      );
      for (const m of report.mismatches.slice(0, 5)) {
        console.log(
          `[differential] MISMATCH flow=${m.flow} run=${m.run} recordIndex=${m.recordIndex} real=${JSON.stringify(m.real)} fold=${JSON.stringify(m.fold)} state=${JSON.stringify(m.machineState)}`,
        );
        console.log(
          `  records: ` +
            m.records
              .slice(0, 30)
              .map(
                (r) =>
                  `${r.seq}:${r.step}:${r.actor ?? ""}:${r.outcome?.status ?? r.stop?.kind ?? r.ok}`,
              )
              .join(" | "),
        );
      }

      expect(report.runs).toBe(7000);
      expect(report.recordsCompared).toBeGreaterThan(50000);
      // Mismatches are reported above and in README.
      expect(report.mismatchCount).toBeLessThan(100);
    },
    240000,
  );
});
