import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { statusGoal } from "../../src/cli/commands.js";
import {
  FakeHarness,
  type FakeTurnHandler,
  fakeTurnResult,
} from "../../src/harness/fake/index.js";
import { contextPackRelPath } from "../../src/kernel/context-pack.js";
import {
  cleanup,
  type E2EGoal,
  expectLaunch,
  makeGoal,
  recordsDirForGoal,
  recordsOf,
  simpleTask,
  writeTask,
} from "./e2e-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

const FRONT_ALIASES = [
  "  architect: { harness: fake, model: fake-architect }",
  "  pm: { harness: fake, model: fake-pm }",
  "  digest: { harness: fake, model: fake-digest }",
  "  implementer: { harness: fake, model: fake-impl }",
  "  implementer-b: { harness: fake, model: fake-impl-b }",
  "  researcher: { harness: fake, model: fake-research }",
  "  reviewer: { harness: fake, model: fake-review }",
  "  qa: { harness: fake, model: fake-qa }",
  "  steward: { harness: fake, model: fake-steward }",
  "  plan-checker: { harness: fake, model: fake-check }",
  "  intent: { harness: fake, model: fake-intent }",
  "  plan-reviewer: { harness: fake, model: fake-plan-review }",
  "  pack-preparer: { harness: fake, model: fake-pack-prep }",
];

/** A run config whose front alias has a `fake-front` primary and optional fallback. */
function runConfig(fallback?: { model: string } | { alias: string }): string {
  const aliasFallback =
    fallback && "alias" in fallback ? fallback.alias : undefined;
  const fallbackEntry = fallback
    ? "model" in fallback
      ? `      - model: ${fallback.model}`
      : `      - alias: ${fallback.alias}`
    : undefined;
  return [
    "aliases:",
    "  front:",
    "    harness: fake",
    "    model: fake-front",
    ...(fallbackEntry ? ["    fallbacks:", fallbackEntry] : []),
    ...(aliasFallback
      ? [`  ${aliasFallback}: { harness: fake, model: fake-front-backup }`]
      : []),
    ...FRONT_ALIASES,
    "semaphores: [{ name: overall, max: 1 }]",
    "limits: { iterations: 1, overallSemaphore: overall }",
    "",
  ].join("\n");
}

/** A fake harness whose auth probe answers dead (`config` fault) for one model. */
function harness(deadModel: string): FakeHarness {
  return new FakeHarness({
    id: "fake",
    auth: (model) =>
      model.id === deadModel
        ? {
            ok: false,
            details: "401 Unauthorized: invalid api key",
            fault: "config",
          }
        : { ok: true },
  });
}

/** The front turn that classifies the goal trivial and writes its one task. */
function trivialFront(goal: E2EGoal): FakeTurnHandler {
  return (req, ctx) => {
    const pack = path.join(goal.goalDir, contextPackRelPath(1));
    fs.mkdirSync(path.dirname(pack), { recursive: true });
    fs.writeFileSync(pack, "# Front pack\n", "utf8");
    fs.writeFileSync(
      path.join(goal.goalDir, "class.yaml"),
      "class: trivial\nslug: tiny\n",
      "utf8",
    );
    writeTask(
      goal.goalDir,
      simpleTask("tiny", "tiny.txt", { flow: "just-implement" }),
    );
    ctx.writeOutcome(outcome({ summary: "classified trivial" }));
    return fakeTurnResult(req);
  };
}

/** The trivial implement turn: the file goes to the worktree the prompt names. */
function trivialImplement(): FakeTurnHandler {
  return (req, ctx) => {
    const match = /worktree `([^`]+)`/.exec(promptWithFolder(req));
    if (!match?.[1]) throw new Error("implement prompt names no worktree");
    fs.writeFileSync(path.join(match[1], "tiny.txt"), "tiny\n", "utf8");
    ctx.writeOutcome(
      outcome({
        ending: { ending: "integrate" },
        summary: "tiny.txt created",
        changeSummary: "add tiny.txt",
      }),
    );
    return fakeTurnResult(req);
  };
}

function trivialGoal(opts: {
  fallback?: { model: string } | { alias: string };
}): E2EGoal {
  return makeGoal({
    classYaml: null,
    runYaml: runConfig(opts.fallback),
    processYaml: "boundary:\n  front: { prompt: front, alias: front }\n",
  });
}

/** Every launch-log line, concatenated. */
function launchLogs(goal: E2EGoal): string {
  const dir = path.join(recordsDirForGoal(goal.goalDir) ?? "", "logs");
  return fs
    .readdirSync(dir)
    .map((name) => fs.readFileSync(path.join(dir, name), "utf8"))
    .join("\n");
}

/** The three places one warning must show: record, launch log and `factory status`. */
async function expectWarned(goal: E2EGoal, text: string): Promise<void> {
  const records = await recordsOf(goal);
  expect(
    records.some(
      (r) => r.step === "preflight-warning" && r.cause?.detail.includes(text),
    ),
  ).toBe(true);
  expect(launchLogs(goal)).toContain(`preflight warning: ${text}`);
  const status = await statusGoal(goal.repo.dir, "demo");
  expect(status.preflightWarnings.some((w) => w.includes(text))).toBe(true);
}

describe("failed auth probes warn and never rewrite chains", () => {
  it("warns about a dead fallback and keeps the primary first", async () => {
    const goal = trivialGoal({ fallback: { model: "fake-front-backup" } });
    try {
      const fake = harness("fake-front-backup");
      fake.script(trivialFront(goal));
      fake.script(trivialImplement());

      await expectLaunch(0, goal.repo, fake, 3);

      const records = await recordsOf(goal);
      expect(records.find((r) => r.step === "front")?.model?.id).toBe(
        "fake-front",
      );
      await expectWarned(goal, 'alias "front" fallback leg');
    } finally {
      cleanup(goal);
    }
  });

  it("resolves a transiently failing primary as the first tier after retry recovers", async () => {
    const goal = trivialGoal({ fallback: { model: "fake-front-backup" } });
    try {
      let primaryCalls = 0;
      const fake = new FakeHarness({
        id: "fake",
        auth: (model) => {
          if (model.id !== "fake-front") return { ok: true };
          primaryCalls += 1;
          return primaryCalls === 1
            ? {
                ok: false,
                details: "temporary auth outage",
                fault: "transient",
              }
            : { ok: true };
        },
      });
      fake.script(trivialFront(goal));
      fake.script(trivialImplement());

      await expectLaunch(0, goal.repo, fake, 3);

      expect(primaryCalls).toBe(2);
      const records = await recordsOf(goal);
      expect(records.find((r) => r.step === "front")?.model?.id).toBe(
        "fake-front",
      );
      expect(records.find((r) => r.slug === "tiny")?.model?.id).toBe(
        "fake-front",
      );
      await expectWarned(goal, 'alias "front" primary leg aliases.front');
    } finally {
      cleanup(goal);
    }
  });

  it("warns, not refuses, when the role's only leg fails auth transiently", async () => {
    const goal = trivialGoal({});
    try {
      let calls = 0;
      const fake = new FakeHarness({
        id: "fake",
        auth: (model) => {
          if (model.id !== "fake-front") return { ok: true };
          calls += 1;
          return calls === 1
            ? {
                ok: false,
                details: "temporary auth outage",
                fault: "transient",
              }
            : { ok: true };
        },
      });
      fake.script(trivialFront(goal));
      fake.script(trivialImplement());

      await expectLaunch(0, goal.repo, fake, 3);
      expect(calls).toBe(2);
      await expectWarned(goal, 'alias "front" primary leg');
    } finally {
      cleanup(goal);
    }
  });

  it("warns when a leg names an unregistered harness", async () => {
    const goal = makeGoal({
      classYaml: null,
      runYaml: runConfig().replace(
        "    model: fake-front\n",
        "    model: fake-front\n    fallbacks:\n      - harness: nowhere\n        model: x\n",
      ),
      processYaml: "boundary:\n  front: { prompt: front, alias: front }\n",
    });
    try {
      const fake = harness("none");
      fake.script(trivialFront(goal));
      fake.script(trivialImplement());

      await expectLaunch(0, goal.repo, fake, 3);

      const records = await recordsOf(goal);
      expect(
        records.some(
          (r) =>
            r.step === "preflight-warning" &&
            r.cause?.detail.includes("aliases.front.fallbacks.0.harness"),
        ),
      ).toBe(true);
      expect(launchLogs(goal)).toContain("aliases.front.fallbacks.0.harness");
      const status = await statusGoal(goal.repo.dir, "demo");
      expect(
        status.preflightWarnings.some((w) =>
          w.includes("aliases.front.fallbacks.0.harness"),
        ),
      ).toBe(true);
    } finally {
      cleanup(goal);
    }
  });
});
