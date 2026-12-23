import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import yaml from "yaml";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { contextPackRelPath } from "../../src/kernel/context-pack.js";
import { runFront } from "../../src/kernel/front.js";
import { writeTask } from "./e2e-helpers.js";
import { TWO_TYPE_PROCESS, typedTask } from "./front-task-type-fixtures.js";
import {
  DISCOVERED,
  emptyState,
  INFRA_STEP,
  infraTurn,
  packText,
  runBiggerFront,
} from "./infra-fixtures.js";
import {
  cleanupFlowRepo,
  makeRuntime,
  setupFlowRepo,
  whenTurn,
} from "./s2-helpers.js";
import { outcome as outcomeOf } from "./test-env.js";
import { promptWithFolder } from "./launch-folder-helpers.js";

/** The kernel-appended section: the marker through the end of the pack. */
function infraSection(pack: string): string {
  const at = pack.indexOf("<!-- factory-infra -->");
  expect(at).toBeGreaterThanOrEqual(0);
  return pack.slice(at);
}

/** The same section with the repo root normalized: it names absolute config paths. */
function normalizedSection(dir: string, repoDir: string): string {
  return infraSection(packText(dir)).replaceAll(repoDir, "<repo>");
}

/** A goal whose class the front already wrote, resumed with only the infra step scripted. */
async function resumeFront(opts: {
  classYaml: string;
  process: Record<string, unknown>;
  front?: typeof typeFollowUp;
}) {
  const { repo, goalDir, goal } = setupFlowRepo({
    process: opts.process,
    classYaml: opts.classYaml,
    gates: [],
  });
  fs.writeFileSync(
    path.join(goalDir, "intent.md"),
    "# Goal\n\n[[Demo]] Test goal.\n",
    "utf8",
  );
  const pack = path.join(goalDir, contextPackRelPath(1));
  fs.mkdirSync(path.dirname(pack), { recursive: true });
  fs.writeFileSync(pack, "# Front pack\n\nthe goal index\n", "utf8");
  const harness = new FakeHarness({ id: "fake" });
  if (opts.front)
    harness.script(opts.front(goalDir), { when: whenTurn({ step: "front" }) });
  harness.script(infraTurn(goalDir, DISCOVERED), {
    when: whenTurn({ step: "infra" }),
  });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  const run = async () =>
    await runFront(runtime, { iteration: 1, state: await emptyState(runtime) });
  return { repo, goalDir, run };
}

/** The follow-up turn the stranded recovery asks: it writes the typed task. */
function typeFollowUp(goalDir: string) {
  return (
    req: Parameters<FakeHarness["turn"]>[0],
    ctx: { writeOutcome(v: unknown): void },
  ) => {
    expect(promptWithFolder(req)).toContain("`feature` or `quick` for task");
    writeTask(goalDir, typedTask("feat", "feat.txt", "feature"));
    ctx.writeOutcome(outcomeOf({ summary: "typed the task" }));
    return Promise.resolve(fakeTurnResult(req));
  };
}

describe("infra on a resumed front pack", () => {
  it("attaches the fresh pack's Infra section after an ingestion-steps-only resume", async () => {
    const fresh = await runBiggerFront({ infra: DISCOVERED });
    const resumed = await resumeFront({
      classYaml: "class: bigger\n",
      process: INFRA_STEP,
    });
    try {
      expect((await resumed.run()).action).toBe("boundary");
      expect(normalizedSection(resumed.goalDir, resumed.repo.dir)).toBe(
        normalizedSection(fresh.goalDir, fresh.repo.dir),
      );
    } finally {
      cleanupFlowRepo(fresh.repo);
      cleanupFlowRepo(resumed.repo);
    }
  });

  it("attaches the fresh pack's Infra section after a stranded type follow-up recovery", async () => {
    const fresh = await runBiggerFront({ infra: DISCOVERED });
    const resumed = await resumeFront({
      classYaml: "class: task\nslug: feat\n",
      process: { ...yaml.parse(TWO_TYPE_PROCESS), ...INFRA_STEP },
      front: typeFollowUp,
    });
    try {
      const result = await resumed.run();
      expect(result.action, result.cause ?? "").toBe("dispatch");
      expect(normalizedSection(resumed.goalDir, resumed.repo.dir)).toBe(
        normalizedSection(fresh.goalDir, fresh.repo.dir),
      );
    } finally {
      cleanupFlowRepo(fresh.repo);
      cleanupFlowRepo(resumed.repo);
    }
  });

  it("leaves a pack that already carries the section unchanged on a further resume", async () => {
    const resumed = await resumeFront({
      classYaml: "class: bigger\n",
      process: INFRA_STEP,
    });
    try {
      await resumed.run();
      const once = packText(resumed.goalDir);
      await resumed.run();
      expect(packText(resumed.goalDir)).toBe(once);
      expect(once.split("<!-- factory-infra -->")).toHaveLength(2);
    } finally {
      cleanupFlowRepo(resumed.repo);
    }
  });
});
