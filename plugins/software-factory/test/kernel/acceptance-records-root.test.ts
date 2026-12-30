/**
 * The PM self-check over task files that name the records root: the folder's
 * copy of them is redacted, the files on disk are not, and the verdict must
 * still be the kernel's.
 */

import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { removeFileSync } from "../../src/core/fs-retry.js";
import { acceptDelivery } from "../../src/kernel/acceptance/delivery.js";
import {
  ACCEPTANCE_FILE,
  decodeFacts,
  encodeFacts,
  refreshSteerClaim,
  turnFacts,
} from "../../src/kernel/acceptance/facts.js";
import type { ForwardedConcern } from "../../src/kernel/context-pack/types.js";
import { derive } from "../../src/kernel/derive.js";
import { parseOutcome } from "../../src/kernel/outcome.js";
import { kernelStepOutcomeSchema } from "../../src/kernel/outcome-schemas.js";
import { readTasks } from "../../src/kernel/pm/reconcile.js";
import { validatePmTurn } from "../../src/kernel/pm/turn-check.js";
import type { PmCheck } from "../../src/kernel/pm/turn-check-types.js";
import { writeFile } from "../helpers/validate.js";
import { setupAgentRuntime } from "./agent-runtime-fixtures.js";
import { folderFiles, launchSession } from "./launch-folder-helpers.js";

const WITHHELD = "<records root withheld>";
const PROTECTED = ["cicd-repair-1", "done", "dropped"] as const;
const QUIET = "status: done\nsummary: routed\n";

function task(slug: string, brief: string, extra: readonly string[] = []) {
  return [
    "---",
    `slug: ${slug}`,
    `title: ${slug}`,
    slug.startsWith("cicd-repair") ? "type: cicd-repair" : "type: development",
    "source: plan.md",
    ...extra,
    "---",
    "",
    brief,
    "",
  ].join("\n");
}

type Turn =
  | { mode: "stall"; slugs: string[]; concerns?: ForwardedConcern[] }
  | { mode: "plan-check"; missingDep: { slug: string; dep: string } };

/**
 * A goal whose named task files cite the records root, plus one PM turn's
 * launch folder written from them before the turn touched anything.
 */
async function pmTurn(
  turn: Turn = { mode: "stall", slugs: [] },
  extra: readonly string[] = [],
) {
  const { root, runtime } = await setupAgentRuntime("factory-accept-root-");
  const delivery = {
    group: "delivery",
    flow: "implement-review",
    kind: "development" as const,
    schema: "outcome",
    useWhen: "work that lands after review",
  };
  runtime.configs.process.taskTypes = {
    development: delivery,
    "cicd-repair": { ...delivery, reserved: true },
  };
  runtime.paths.recordsRoot = path.join(root, ".records");
  runtime.paths.recordsDir = path.join(runtime.paths.recordsRoot, "goal");
  const { goalDir } = runtime.paths;
  const brief = `Read ${path.join(runtime.paths.recordsDir, "00001", "end.yaml")} first.`;
  writeFile(goalDir, "plan.md", "# Plan\n");
  writeFile(goalDir, "tasks/base.md", task("base", "Base."));
  for (const slug of [...PROTECTED, "open"]) {
    writeFile(
      goalDir,
      `tasks/${slug}.md`,
      task(slug, brief, slug === "open" ? extra : ["deps: [base]"]),
    );
  }
  const state = derive(
    (await readTasks(runtime)).tasks,
    [],
    runtime.configs.process.flows,
  );
  state.tasks.done!.status = "merged";
  state.tasks.dropped!.status = "cancelled";
  const texts = await runtime.store.tasks.texts();
  const shared = {
    iteration: 1,
    round: 1,
    state,
    plansBefore: [],
    baselineKeys: new Set<string>(),
  };
  const kernelCheck = (): PmCheck =>
    turn.mode === "stall"
      ? {
          ...shared,
          mode: "stall",
          taskSnapshot: new Map(texts),
          slugs: turn.slugs,
          steerClaim: [],
          concerns: turn.concerns ?? [],
          debts: [],
        }
      : {
          ...shared,
          mode: "plan-check",
          taskSnapshot: new Map(texts),
          followUps: [
            {
              kind: "missing-dep",
              ...turn.missingDep,
              reason: "the dependency is gone",
            },
          ],
          concernTexts: new Map<string, string>(),
        };
  const session = launchSession(runtime, {
    step: "pm",
    facts: await turnFacts(runtime, {
      step: "pm",
      expectation: "any",
      pmCheck: kernelCheck(),
    }),
  });
  session.render("ask\n", {});
  const factsFile = path.join(session.stepDir, ACCEPTANCE_FILE);
  const file = (slug: string) => path.join(goalDir, "tasks", `${slug}.md`);
  return {
    runtime,
    session,
    factsFile,
    file,
    edit(slug: string, from: string, to: string) {
      const text = fs.readFileSync(file(slug), "utf8");
      expect(text).toContain(from);
      fs.writeFileSync(file(slug), text.replace(from, to));
    },
    /** What an older kernel wrote: the replaced texts and no digest. */
    dropDigests() {
      const facts = decodeFacts(fs.readFileSync(factsFile, "utf8"));
      delete facts.pm!.taskDigests;
      fs.writeFileSync(factsFile, encodeFacts(facts));
    },
    /** The self-check first: the kernel's read restores the files. */
    async verdicts(outcome = QUIET) {
      const command = await acceptDelivery(factsFile, outcome);
      const kernel = await validatePmTurn(
        runtime,
        kernelCheck(),
        parseOutcome(outcome, kernelStepOutcomeSchema("pm")),
      );
      return { command, kernel: kernel.introduced };
    },
  };
}

const EDITED = [
  '[pm/frozen-readonly] frozen task "done" was edited; restored: merged work is history, rework needs a new slug',
  '[pm/kernel-repair] kernel-authored task "cicd-repair-1" was edited; restored: the kernel owns a cicd-repair task',
  '[pm/spent-slug] cancelled task "dropped" was edited; restored: a spent slug cannot be reused',
];

const NOT_JUDGED = [...PROTECTED, "open"].map(
  (slug) =>
    `tasks/${slug}.md not judged: the folder holds it with the records root withheld and no digest; the kernel judges it`,
);

describe("PM self-check over task files naming the records root", () => {
  it("reports nothing for files the turn left alone, also after a claim refresh", async () => {
    const turn = await pmTurn();
    refreshSteerClaim(turn.session.stepDir, []);
    const { command, kernel } = await turn.verdicts();
    expect(kernel).toEqual([]);
    expect(command).toEqual({ findings: [], advisories: [] });
  });

  it("keeps the records root and the original text out of the folder", async () => {
    const turn = await pmTurn();
    const root = turn.runtime.paths.recordsRoot;
    const original = fs.readFileSync(turn.file("done"), "utf8");
    const folder = Object.values(folderFiles(turn.session.folderPath)).join();
    expect(folder).toContain(WITHHELD);
    for (const secret of [root, original]) {
      expect(folder).not.toContain(secret);
      for (const encoding of ["base64", "hex"] as const) {
        expect(folder).not.toContain(Buffer.from(secret).toString(encoding));
      }
    }
  });

  it.each([
    ["an edit", "Read ", "Skip "],
    ["a dependency-only change", "deps: [base]", "deps: []"],
  ])("judges %s as the kernel does", async (_name, from, to) => {
    const turn = await pmTurn();
    for (const slug of PROTECTED) turn.edit(slug, from, to);
    const { command, kernel } = await turn.verdicts();
    expect(kernel.toSorted()).toEqual(EDITED);
    expect(command.findings).toEqual(kernel);
  });

  it("judges a root rewritten to the placeholder as an edit", async () => {
    const turn = await pmTurn();
    for (const slug of PROTECTED) {
      turn.edit(slug, turn.runtime.paths.recordsRoot, WITHHELD);
    }
    const { command, kernel } = await turn.verdicts();
    expect(kernel.toSorted()).toEqual(EDITED);
    expect(command.findings).toEqual(kernel);
  });

  it("judges a deletion as the kernel does", async () => {
    const turn = await pmTurn();
    for (const slug of PROTECTED) removeFileSync(turn.file(slug));
    const { command, kernel } = await turn.verdicts();
    expect(kernel.length).toBe(PROTECTED.length);
    expect(command.findings).toEqual(kernel);
  });

  it("credits a dead dependency dropped from a file naming the root", async () => {
    const turn = await pmTurn(
      { mode: "plan-check", missingDep: { slug: "open", dep: "gone" } },
      ["deps: [base, gone]"],
    );
    turn.edit("open", "deps: [base, gone]", "deps: [base]");
    const { command, kernel } = await turn.verdicts(
      `${QUIET}planCheckRoutes:\n  - slug: open\n    action: continue\n    reason: drop it\n`,
    );
    expect(kernel).toEqual([]);
    expect(command.findings).toEqual(kernel);
  });

  it("leaves a fold's kept text to the kernel and says so", async () => {
    const concern: ForwardedConcern = {
      id: "c-1",
      source: "qa",
      kind: "debt",
      text: "the retry path is untested",
    };
    const turn = await pmTurn({
      mode: "stall",
      slugs: [],
      concerns: [concern],
    });
    turn.edit(
      "open",
      "first.",
      `first.\n\n${concern.text}: judge whether it is valid; address it or report it invalid with evidence`,
    );
    turn.edit("open", "source: plan.md", "source: plan.md\nconcerns: [c-1]");
    const { command, kernel } = await turn.verdicts();
    expect(kernel).toEqual([]);
    expect(command).toEqual({
      findings: [],
      advisories: [
        "tasks/open.md fold not judged: the text before the turn is withheld; the kernel judges whether the fold kept it",
      ],
    });
  });

  it("without digests, names untouched files and reports nothing about them", async () => {
    const turn = await pmTurn();
    turn.dropDigests();
    const { command, kernel } = await turn.verdicts();
    expect(kernel).toEqual([]);
    expect(command.findings).toEqual([]);
    expect(command.advisories.toSorted()).toEqual(NOT_JUDGED);
  });

  it("without digests, leaves edited files to the kernel, which restores them", async () => {
    const turn = await pmTurn({ mode: "stall", slugs: ["open"] });
    turn.dropDigests();
    const originals = PROTECTED.map((slug) =>
      fs.readFileSync(turn.file(slug), "utf8"),
    );
    for (const slug of PROTECTED) turn.edit(slug, "Read ", "Skip ");
    turn.edit("open", "source: plan.md", "source: plan.md\nrevision: 1");
    const { command, kernel } = await turn.verdicts(
      `${QUIET}stallRoutes:\n  - slug: open\n    action: amend\n    reason: narrow it\n`,
    );
    expect(kernel.toSorted()).toEqual(EDITED);
    expect(command.findings).toEqual([]);
    expect(command.advisories.toSorted()).toEqual(NOT_JUDGED);
    expect(
      PROTECTED.map((slug) => fs.readFileSync(turn.file(slug), "utf8")),
    ).toEqual(originals);
  });
});
