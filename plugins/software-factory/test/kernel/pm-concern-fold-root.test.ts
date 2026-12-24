/**
 * A concern whose own text names the records root, folded or filed by a PM
 * that may not see the root: the brief carries the text as the PM read it, and
 * the folder's self-check and the kernel give one verdict.
 */

import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { pmDecisionFindings } from "../../src/cli/commands/validate-pm-decision.js";
import { recordedConcernId } from "../../src/core/concerns.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { acceptDelivery } from "../../src/kernel/acceptance/delivery.js";
import { ACCEPTANCE_FILE } from "../../src/kernel/acceptance/facts.js";
import { derive } from "../../src/kernel/derive.js";
import { FOLD_VALIDITY_ASK } from "../../src/kernel/pm/concern-fold.js";
import { runPlanCheckPm, runStallPm } from "../../src/kernel/pm.js";
import { scriptMeta } from "../../src/kernel/record.js";
import { recordDirName } from "../../src/kernel/store.js";
import { parseTaskFile, renderTaskFile } from "../../src/kernel/tasks.js";
import type { KernelRuntime, TaskFile } from "../../src/kernel/types.js";
import { recordRisk } from "./concern-fixtures.js";
import { cause, task } from "./helpers.js";
import { folderFiles, folderOf } from "./launch-folder-helpers.js";
import {
  makeRuntime,
  setupFlowRepo,
  whenTurn,
  writeTask,
} from "./s2-helpers.js";
import { outcome } from "./test-env.js";

const WITHHELD = "<records root withheld>";
const PLAN =
  "# Plan\n\n## m1-shape — Plan shape\n\n- done: it works.\n\n- alpha — the first file\n- gamma — the last file\n";

type Write = "fold" | "follow-up";

/** Writes the task a turn answers the concern with, its brief quoting `quote`. */
function answer(
  runtime: KernelRuntime,
  write: Write,
  id: string,
  quote: string,
  source = "concern: 1",
): string {
  const slug = write === "fold" ? "gamma" : "eta";
  const file = path.join(runtime.store.tasksDir, `${slug}.md`);
  const base: TaskFile =
    write === "fold"
      ? parseTaskFile(fs.readFileSync(file, "utf8"), slug)
      : task(slug, { source, milestone: "m1-shape" });
  fs.writeFileSync(
    file,
    renderTaskFile({
      ...base,
      concerns: [id],
      body: `${base.body}\n\n${quote}\n${FOLD_VALIDITY_ASK}`,
    }),
  );
  return file;
}

/** The text of concern `id` as the turn's prepared input shows it. */
function shownText(folder: string, input: string, lead: string): string {
  const file = folderFiles(folder)[path.join("steps", "pm", "context", input)];
  const line = file?.split("\n").find((entry) => entry.includes(lead));
  if (!line) throw new Error(`no "${lead}" line in ${input}:\n${file}`);
  return line.slice(line.indexOf(lead) + lead.length);
}

/**
 * A goal with one open concern that names an existing record directory, the
 * reference a launch folder would otherwise copy and repoint.
 */
async function goal(process?: Record<string, unknown>) {
  const { repo, goal: name } = setupFlowRepo(
    process === undefined ? {} : { process },
  );
  const harness = new FakeHarness({ id: "fake" });
  const runtime = await makeRuntime(repo, name, { fake: harness });
  fs.writeFileSync(path.join(runtime.store.goalDir, "plan.md"), PLAN);
  for (const slug of ["alpha", "gamma"]) {
    await writeTask(runtime, task(slug, { milestone: "m1-shape" }));
  }
  await runtime.store.appendRecord(
    scriptMeta(1, "park", { slug: "alpha", round: 1 }),
    { ok: true, cause: cause("blocked: alpha stuck") },
  );
  const { recordsDir, recordsRoot } = runtime.paths;
  const record = fs.readdirSync(recordsDir).find((n) => /^\d{5}-/.test(n));
  const text = `the end record under ${path.join(recordsDir, record!)} drops head names`;
  await recordRisk(runtime, "alpha", text);
  const state = derive(
    await runtime.store.listTasks(),
    await runtime.store.listRecords(),
    runtime.configs.process.flows,
  );
  return {
    runtime,
    harness,
    state,
    recordsRoot,
    text,
    id: recordedConcernId({ kind: "risk", text }),
  };
}

const refusals = async (runtime: KernelRuntime) =>
  (await runtime.store.listRecords())
    .filter((record) => record.step === "pm-validate" && !record.ok)
    .map((record) => record.cause?.detail ?? "");

/** One concern turn that writes `write`, quoting what `quoteOf` makes of the shown text. */
async function concernTurn(
  write: Write,
  quoteOf: (shown: string) => string = (shown) => shown,
  process?: Record<string, unknown>,
) {
  const fixture = await goal(process);
  const { runtime, harness, state, id } = fixture;
  const seen = {
    shown: "",
    folder: "",
    file: "",
    selfCheck: [] as string[],
  };
  harness.script(
    async (req, ctx) => {
      seen.folder = folderOf(req.prompt);
      seen.shown = shownText(
        seen.folder,
        "concerns.md",
        `- ${id} [risk/architect]: `,
      );
      seen.file = answer(runtime, write, id, quoteOf(seen.shown));
      const delivered = outcome({ summary: "judged the concern" });
      ctx.writeOutcome(delivered);
      seen.selfCheck = (
        await acceptDelivery(
          path.join(seen.folder, "steps", "pm", ACCEPTANCE_FILE),
          JSON.stringify(delivered),
        )
      ).findings;
      return fakeTurnResult(req);
    },
    { when: whenTurn({ step: "pm" }), fallback: true },
  );
  await runStallPm(runtime, {
    iteration: 1,
    state,
    slugs: [],
    cwd: runtime.paths.goalCheckout,
  });
  return { ...fixture, ...seen };
}

describe("a concern naming the records root", () => {
  it.each<Write>(["fold", "follow-up"])(
    "is answered by a %s carrying the text the PM read",
    async (write) => {
      const turn = await concernTurn(write);
      expect(turn.shown).toContain(WITHHELD);
      expect(turn.selfCheck).toEqual([]);
      expect(await refusals(turn.runtime)).toEqual([]);
      const brief = fs.readFileSync(turn.file, "utf8");
      expect(brief).toContain(turn.shown);
      expect(brief).not.toContain(turn.recordsRoot);
      for (const content of Object.values(folderFiles(turn.folder))) {
        expect(content).not.toContain(turn.recordsRoot);
      }
    },
  );

  it("still refuses a brief missing the text, in the folder as in the kernel", async () => {
    const turn = await concernTurn("fold", () => "something else");
    const missing = expect.stringContaining("brief carries no concern text");
    expect(turn.selfCheck).toContainEqual(missing);
    expect((await refusals(turn.runtime))[0]).toContain(
      "brief carries no concern text",
    );
  });

  it("reaches a PM with a records grant unchanged", async () => {
    const turn = await concernTurn("fold", undefined, {
      recordsGrant: ["pm"],
    });
    expect(turn.shown.startsWith(turn.text)).toBe(true);
    expect(turn.selfCheck).toEqual([]);
    expect(await refusals(turn.runtime)).toEqual([]);
  });

  it("passes factory validate on the accepted record", async () => {
    const turn = await concernTurn("fold");
    const record = (await turn.runtime.store.listRecords()).find(
      (entry) => entry.step === "pm",
    )!;
    const findings = await pmDecisionFindings(
      path.join(
        turn.runtime.paths.recordsDir,
        recordDirName(record.seq, record),
        "outcome",
        "pm.yaml",
      ),
      record.outcome!,
      turn.runtime.configs.process,
      { iteration: record.iteration, seq: record.seq },
    );
    expect(findings).toEqual([]);
  });

  it("is carried into a plan-check's new follow-up", async () => {
    const { runtime, harness, state, id, recordsRoot } = await goal();
    const file = path.join(runtime.store.tasksDir, "eta.md");
    let selfCheck: string[] | undefined;
    let shown = "";
    harness.script(
      async (req, ctx) => {
        const folder = folderOf(req.prompt);
        shown = shownText(folder, "plan_checks.md", `concern ${id}: `).split(
          " — carry this text",
        )[0]!;
        answer(runtime, "follow-up", id, shown, "plan-check: 1");
        const delivered = outcome({
          summary: "routed",
          planCheckRoutes: [
            { slug: "eta", action: "continue", reason: "a real gap" },
          ],
        });
        ctx.writeOutcome(delivered);
        selfCheck = (
          await acceptDelivery(
            path.join(folder, "steps", "pm", ACCEPTANCE_FILE),
            JSON.stringify(delivered),
          )
        ).findings;
        return fakeTurnResult(req);
      },
      { when: whenTurn({ step: "pm" }), fallback: true },
    );
    const result = await runPlanCheckPm(runtime, {
      iteration: 1,
      state,
      followUps: [
        {
          kind: "new",
          slug: "eta",
          milestone: "m1-shape",
          concerns: [id],
          reason: "a gap inside the milestone",
        },
      ],
      cwd: runtime.paths.goalCheckout,
    });
    expect(shown).toContain(WITHHELD);
    expect(selfCheck).toEqual([]);
    expect(result.status).toBe("routed");
    expect(fs.readFileSync(file, "utf8")).not.toContain(recordsRoot);
  });
});
