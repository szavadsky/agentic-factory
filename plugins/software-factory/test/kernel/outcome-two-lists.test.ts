import { afterEach, describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { recordedConcernId } from "../../src/core/concerns.js";
import {
  deriveConcerns,
  undisposedConcerns,
} from "../../src/kernel/concern-dispositions.js";
import { forwardedConcerns } from "../../src/kernel/context-pack/misc.js";
import { renderDashboard } from "../../src/kernel/dashboard.js";
import { derive } from "../../src/kernel/derive.js";
import {
  NARROWED_OUTCOME_SCHEMAS,
  OUTCOME_SCHEMAS,
} from "../../src/kernel/outcome-schemas.js";
import { buildStatus } from "../../src/kernel/status.js";
import { statusSchema } from "../../src/kernel/status-schema.js";
import { openConcernEntries } from "../../src/kernel/status-triage.js";
import { createFolderStore } from "../../src/kernel/store.js";
import { writeIterationSummary } from "../../src/kernel/summary.js";
import {
  OUTCOME_CONTRACT_VERSION,
  type StepOutcome,
} from "../../src/kernel/types/outcome.js";
import { schemaCheck } from "../../src/schema-check.js";
import { makeTmp, writeTmpFile } from "../helpers/tmp.js";
import { rec, task } from "./helpers.js";

const PACKAGE_ROOT = path.join(import.meta.dir, "..", "..");
const tempDirs: string[] = [];

function tmp(prefix: string): string {
  const dir = makeTmp(prefix);
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("outcome two lists (remarkables and concerns)", () => {
  it("drops calibration from every outcome schema and from statusSchema", () => {
    const schemas: z.ZodType[] = [
      ...Object.values(OUTCOME_SCHEMAS),
      ...Object.values(NARROWED_OUTCOME_SCHEMAS),
      statusSchema,
    ];
    for (const schema of schemas) {
      const json = JSON.stringify(z.toJSONSchema(schema, { io: "input" }));
      expect(json).not.toContain('"calibration"');
    }
    const base: StepOutcome = {
      version: OUTCOME_CONTRACT_VERSION,
      status: "done",
      summary: "split outcome contract",
      remarkables: ["switched cache from JSON file to SQLite"],
      concerns: [
        {
          kind: "plan",
          text: "retry interval needs revisiting",
          evidence: "src/retry.ts",
        },
      ],
      forward: [],
    };
    expect(OUTCOME_SCHEMAS.general.parse(base).concerns[0]?.kind).toBe("plan");
  });

  it("shows remarkables in the iteration summary and keeps them out of open concerns", async () => {
    const root = tmp("outcome-remarkables-");
    const store = createFolderStore(path.join(root, "goal"), undefined, {});
    await store.ensureLayout();
    const remarkable = "tests now run with at most 6 workers";
    const records = [
      rec(1, {
        slug: "alpha",
        step: "implement",
        outcome: {
          version: OUTCOME_CONTRACT_VERSION,
          status: "done",
          summary: "done",
          remarkables: [remarkable],
          concerns: [],
          forward: [],
        },
      }),
    ];
    const tasks = [task("alpha")];
    const state = derive(tasks, records);
    await writeIterationSummary(store, {
      iteration: 1,
      state,
      records,
      tasks,
      status: "in-progress",
    });

    const summary = fs.readFileSync(
      path.join(store.goalDir, "iterations/1/summary.md"),
      "utf8",
    );
    expect(summary).toContain("## Remarkable");
    expect(summary).toContain(`- alpha: ${remarkable}`);

    expect(deriveConcerns(records).concerns.size).toBe(0);
    expect(undisposedConcerns(records)).toEqual([]);
    expect(forwardedConcerns(records)).toEqual([]);
    expect(openConcernEntries(records)).toEqual([]);
  });

  it("reads an older unversioned record without calibration and preserves its concern's last decision", async () => {
    const root = tmp("outcome-legacy-read-");
    const goalDir = path.join(root, "goal");
    const store = createFolderStore(goalDir, undefined, {});
    await store.ensureLayout();

    const concernText = "legacy retry loop drops timeout details";
    const concernId = recordedConcernId({ kind: "risk", text: concernText });

    const r1 = path.join(goalDir, "records", "00001-i1-alpha-implement-r1");
    fs.mkdirSync(r1, { recursive: true });
    fs.writeFileSync(
      path.join(r1, "started.yaml"),
      "seq: 1\niteration: 1\nslug: alpha\nstep: implement\nround: 1\nactor: agent\nstartedAt: '2026-01-01T00:00:00.000Z'\n",
    );
    fs.writeFileSync(
      path.join(r1, "outcome.yaml"),
      `status: done\nsummary: shipped\nconcerns:\n  - kind: risk\n    calibration: fyi\n    text: ${concernText}\n    evidence: src/retry.ts\n`,
    );
    fs.writeFileSync(
      path.join(r1, "end.yaml"),
      "ok: true\nendedAt: '2026-01-01T00:01:00.000Z'\n",
    );

    const r2 = path.join(goalDir, "records", "00002-i1-plancheck-r1");
    fs.mkdirSync(r2, { recursive: true });
    fs.writeFileSync(
      path.join(r2, "started.yaml"),
      "seq: 2\niteration: 1\nstep: plancheck\nround: 1\nactor: agent\nstartedAt: '2026-01-01T00:02:00.000Z'\n",
    );
    fs.writeFileSync(
      path.join(r2, "outcome.yaml"),
      `status: done\nsummary: checked\nplanCheck:\n  verdict: progress\n  concerns:\n    - id: ${concernId}\n      action: dismiss\n      reason: fixed on base\n`,
    );
    fs.writeFileSync(
      path.join(r2, "end.yaml"),
      "ok: true\nendedAt: '2026-01-01T00:03:00.000Z'\n",
    );

    const records = await store.listRecords();
    const concern = records[0]?.outcome?.concerns[0];
    expect(concern?.text).toBe(concernText);
    expect(concern).not.toHaveProperty("calibration");

    const { concerns, dispositions } = deriveConcerns(records);
    expect(concerns.get(concernId)?.text).toBe(concernText);
    expect(dispositions.get(concernId)).toMatchObject({
      kind: "dismissed",
      reason: "fixed on base",
    });
    expect(undisposedConcerns(records)).toEqual([]);
  });

  it("keeps an undismissed legacy fyi concern out of open views without losing its text", async () => {
    const root = tmp("outcome-legacy-fyi-");
    const goalDir = path.join(root, "goal");
    const store = createFolderStore(goalDir, undefined, {});
    await store.ensureLayout();

    const concernText = "legacy fyi note";
    const concernId = recordedConcernId({ kind: "risk", text: concernText });

    const r1 = path.join(goalDir, "records", "00001-i1-alpha-implement-r1");
    fs.mkdirSync(r1, { recursive: true });
    fs.writeFileSync(
      path.join(r1, "started.yaml"),
      "seq: 1\niteration: 1\nslug: alpha\nstep: implement\nround: 1\nactor: agent\nstartedAt: '2026-01-01T00:00:00.000Z'\n",
    );
    fs.writeFileSync(
      path.join(r1, "outcome.yaml"),
      `status: done\nsummary: shipped\nconcerns:\n  - kind: risk\n    calibration: fyi\n    text: ${concernText}\n`,
    );
    fs.writeFileSync(
      path.join(r1, "end.yaml"),
      "ok: true\nendedAt: '2026-01-01T00:01:00.000Z'\n",
    );

    const records = await store.listRecords();
    const concern = records[0]?.outcome?.concerns[0];
    expect(concern?.text).toBe(concernText);
    expect(concern).not.toHaveProperty("calibration");

    expect(deriveConcerns(records).concerns.get(concernId)?.text).toBe(
      concernText,
    );
    expect(undisposedConcerns(records)).toEqual([]);
    expect(forwardedConcerns(records)).toEqual([]);
    expect(openConcernEntries(records)).toEqual([]);
  });

  it("keeps the schema gate green over unversioned legacy records and red on a broken versioned one", async () => {
    const root = tmp("outcome-schema-gate-");
    writeTmpFile(root, ".factory/repo.yaml", "baseBranch: main\n");
    writeTmpFile(root, ".factory/run.yaml", "aliases: {}\n");
    writeTmpFile(
      root,
      ".factory/artifacts/demo/records/00001-i1-alpha-review-r1/outcome.yaml",
      "status: done\nsummary: old record\nconcerns:\n  - kind: debt\n    calibration: owner\n    text: legacy entry\n",
    );
    const green = await schemaCheck({
      packageRoot: PACKAGE_ROOT,
      artifactRoot: root,
    });
    expect(green.code).toBe(0);
    expect(green.out.join("\n")).toContain(
      "1 legacy unversioned outcome file(s) skipped (not judged)",
    );

    writeTmpFile(
      root,
      ".factory/artifacts/demo/records/00002-i1-beta-implement-r1/outcome/implement.yaml",
      `version: ${OUTCOME_CONTRACT_VERSION}\nstatus: invalid-status\n`,
    );
    const red = await schemaCheck({
      packageRoot: PACKAGE_ROOT,
      artifactRoot: root,
    });
    expect(red.code).toBe(1);
    expect(red.err.join("\n").split(path.sep).join("/")).toContain(
      "outcome/implement.yaml",
    );
  });

  it("renders dashboard open concerns without a calibration column or badge", () => {
    const records = [
      rec(1, {
        slug: "alpha",
        step: "implement",
        outcome: {
          version: OUTCOME_CONTRACT_VERSION,
          status: "done",
          summary: "done",
          concerns: [{ kind: "risk", text: "open risk entry" }],
          forward: [],
        },
      }),
    ];
    const tasks = [task("alpha")];
    const status = buildStatus({
      goal: "demo",
      state: derive(tasks, records),
      tasks,
      records,
      updatedAt: "2026-01-01T00:00:00.000Z",
    });
    const html = renderDashboard(status);
    expect(html).toContain("open risk entry");
    expect(html).not.toContain("<th>Calibration</th>");
    expect(html).not.toContain('<th scope="col">Calibration</th>');
    expect(html).not.toContain("cal-architect");
    expect(html).not.toContain("cal-fyi");
    expect(html).not.toContain("cal-owner");
  });
});
