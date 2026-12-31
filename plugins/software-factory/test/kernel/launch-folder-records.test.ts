import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseYaml } from "yaml";
import { schemaCheck } from "../../src/schema-check.js";
import { recordedConcernId } from "../../src/core/concerns.js";
import { OUTCOME_CONTRACT_VERSION } from "../../src/kernel/types/outcome.js";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import {
  deriveConcerns,
  undisposedConcerns,
} from "../../src/kernel/concern-dispositions.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { forwardedConcerns } from "../../src/kernel/context-pack/misc.js";
import { recoverLaunch } from "../../src/kernel/recovery.js";
import { openConcernEntries } from "../../src/kernel/status-triage.js";
import { type KernelRuntime, outcomeSchema } from "../../src/kernel/types.js";
import { setupAgentRuntime } from "./agent-runtime-fixtures.js";
import { recordStart } from "./helpers.js";
import {
  folderFiles,
  folderOf,
  implementerVars,
  large,
  launchSession,
  outcomePathIn,
  STAGED_SCOUT_INGESTION,
} from "./launch-folder-helpers.js";
import { makeRuntime, setupFlowRepo } from "./s2-helpers.js";

const WITHHELD = "<records root withheld>";
const PACKAGE_ROOT = path.join(import.meta.dir, "..", "..");

/** Scripts one turn that writes `outcome` where the instruction asks. */
function deliver(fake: FakeHarness, summary: string): void {
  fake.script((req) => {
    const file = outcomePathIn(req.prompt);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        ending: { ending: "integrate" },
        summary,
        concerns: [],
        forward: [],
      }),
    );
    return fakeTurnResult(req);
  });
}

function implementTurn(
  runtime: KernelRuntime,
  root: string,
  {
    vars,
    ...spec
  }: Partial<Parameters<typeof runAgentTurn>[1]> & {
    vars?: Record<string, string>;
  } = {},
) {
  return runAgentTurn(runtime, {
    target: resolveTurn(runtime, "implementer", "implementer"),
    cwd: root,
    meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
    vars: {
      ...implementerVars,
      task_path: path.join(root, "tasks", "a.md"),
      worktree: root,
      ...vars,
    },
    expectation: "any",
    repairTurns: 0,
    ...spec,
  });
}

function expectRootWithheld(root: string, ...folders: string[]): void {
  for (const folder of folders) {
    for (const content of Object.values(folderFiles(folder))) {
      expect(content).not.toContain(root);
    }
  }
}

const manifestOf = (folder: string) =>
  parseYaml(folderFiles(folder)["manifest.yaml"] ?? "") as Record<string, any>;

describe("launch folder records redaction", () => {
  it("withholds the records root from a non-granted implement turn and delivers its outcome from the folder", async () => {
    const { root, fake, runtime } = await setupAgentRuntime(
      "factory-launch-redact-",
    );
    const { recordsRoot } = runtime.paths;
    const findings = large(
      `FINDING-AT ${path.join(recordsRoot, "prior", "outcome.yaml")}`,
    );
    deliver(fake, "delivered from the launch folder");
    const result = await implementTurn(runtime, root, { vars: { findings } });
    const wire = fake.calls[0]!.prompt;
    const folder = folderOf(wire);
    const folderOutcome = outcomePathIn(wire);
    expect(path.dirname(folderOutcome)).toBe(
      path.join(folder, "steps", "implement", "outcome"),
    );
    expect(result.outcome?.summary).toBe("delivered from the launch folder");
    expect(wire).not.toContain(recordsRoot);
    expectRootWithheld(recordsRoot, folder);
    expect(
      folderFiles(folder)[
        path.join("steps", "implement", "context", "findings.md")
      ],
    ).toContain(WITHHELD);
    const manifest = manifestOf(folder);
    expect(manifest.outcome_path).toBe(folderOutcome);
    expect(manifest.validation.outcome).toBe(folderOutcome);
    expect(
      Object.values(folderFiles(recordsRoot)).some((content) =>
        content.includes("delivered from the launch folder"),
      ),
    ).toBe(true);
  });

  it("names the records root in the wire for a granted digest turn while placing its outcome in the launch folder", async () => {
    const { root, fake, runtime } = await setupAgentRuntime(
      "factory-launch-grant-",
    );
    runtime.configs = {
      ...runtime.configs,
      process: { ...runtime.configs.process, recordsGrant: ["digest"] },
    };
    fake.script((req) => {
      const file = outcomePathIn(req.prompt);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(
        file,
        JSON.stringify({
          status: "done",
          summary: "digest granted",
          concerns: [],
          forward: [],
        }),
      );
      return fakeTurnResult(req);
    });
    const result = await implementTurn(runtime, root, {
      target: resolveTurn(runtime, "digest", "implementer"),
      meta: { iteration: 1, step: "digest", round: 1 },
      vars: {
        launch_id: "prior-launch",
        goal_dir: runtime.paths.goalDir,
        records_dir: runtime.paths.recordsDir,
        transcripts_dir: runtime.paths.sessionsDir,
        digest_out_path: path.join(runtime.paths.goalDir, "digest.md"),
      },
    });
    const wire = fake.calls[0]!.prompt;
    const folder = folderOf(wire);
    const folderOutcome = outcomePathIn(wire);
    expect(result.outcome?.summary).toBe("digest granted");
    expect(wire).toContain(runtime.paths.recordsRoot);
    expect(path.dirname(folderOutcome)).toBe(
      path.join(folder, "steps", "digest", "outcome"),
    );
    expect(
      Object.values(folderFiles(runtime.paths.recordsRoot)).some((content) =>
        content.includes("digest granted"),
      ),
    ).toBe(true);
  });

  it("keeps an outcome path outside the records root unchanged while still redacting the root", async () => {
    const { root, runtime } = await setupAgentRuntime(
      "factory-launch-outside-records-",
    );
    const outcomePath = path.join(root, "sessions", "i1-alpha.yaml");
    const session = launchSession(runtime, {
      step: "subarchitect",
      slug: "alpha",
      outcomePath,
    });
    const { recordsDir, recordsRoot } = runtime.paths;
    const instruction = session.render(
      `outcome: ${outcomePath}\nrecords: ${recordsDir}\n`,
      { records_dir: recordsDir },
    );
    expect(session.outcomePath).toBe(outcomePath);
    expect(instruction).toContain(outcomePath);
    expect(instruction).not.toContain(recordsRoot);
    expect(instruction).toContain(WITHHELD);
    expectRootWithheld(recordsRoot, session.folderPath);
    expect(manifestOf(session.folderPath).outcome_path).toBe(outcomePath);
  });

  it("replaces only the literal absolute records root in agent-written text", async () => {
    const { runtime } = await setupAgentRuntime("factory-launch-literal-root-");
    // Under home so the root has a `~` spelling; nothing is written there.
    const recordsRoot = path.join(os.homedir(), "literal-root", ".records");
    runtime.paths.recordsRoot = recordsRoot;
    runtime.paths.recordsDir = path.join(recordsRoot, "goal");
    const session = launchSession(runtime);
    const otherSpellings = [
      ".records/goal/prior/outcome.yaml",
      "../.records/goal/prior/outcome.yaml",
      `~/${path.join("literal-root", ".records", "goal")}`,
    ].join("\n");
    const findings = large(`AT ${recordsRoot}/prior`);
    const instruction = session.render(
      `records: ${recordsRoot}\n${otherSpellings}\n${findings}\n`,
      { findings },
    );
    expect(instruction).toContain(`records: ${WITHHELD}\n${otherSpellings}\n`);
    expect(instruction).not.toContain(recordsRoot);
    expect(
      fs.readFileSync(
        path.join(session.stepDir, "context", "findings.md"),
        "utf8",
      ),
    ).toContain(`AT ${WITHHELD}/prior line 0 `);
    expectRootWithheld(recordsRoot, session.folderPath);
  });

  it("keeps the records root out of a repair wire whose findings name it", async () => {
    const { root, fake, runtime } = await setupAgentRuntime(
      "factory-launch-repair-redact-",
    );
    const { recordsRoot } = runtime.paths;
    const badPath = path.join(recordsRoot, "prior", "outcome.yaml");
    deliver(fake, "first attempt");
    deliver(fake, "repaired from the launch folder");
    const result = await implementTurn(runtime, root, {
      repairTurns: 1,
      outcomeSchema: outcomeSchema.superRefine((delivered, ctx) => {
        if (delivered.summary === "first attempt")
          ctx.addIssue(`invalid outcome at ${badPath}`);
      }),
    });
    expect(result.outcome?.summary).toBe("repaired from the launch folder");
    expect(fake.calls.length).toBeGreaterThan(1);
    for (const call of fake.calls) {
      expect(call.prompt).not.toContain(recordsRoot);
    }
    expectRootWithheld(
      recordsRoot,
      ...new Set(fake.calls.map((call) => folderOf(call.prompt))),
    );
  });
});

describe("recovery of a folder-delivered outcome", () => {
  /** A goal whose scout already wrote its code map. */
  async function stagedScout() {
    const { repo, goal } = setupFlowRepo({
      process: STAGED_SCOUT_INGESTION,
      classYaml: "class: bigger\n",
    });
    const runtime = await makeRuntime(repo, goal, {
      fake: new FakeHarness({ id: "fake" }),
    });
    fs.writeFileSync(
      runtime.store.pathOf({ area: "goal", rel: "code-map.md" }),
      "- src — two files\n",
    );
    return { runtime, repo };
  }

  const startScout = (runtime: KernelRuntime, iteration: number) =>
    runtime.store.startRecord(
      recordStart({
        iteration,
        step: "scout",
        alias: "pm",
        model: { id: "fake-pm" },
      }),
    );

  function deliverToFolder(
    runtime: KernelRuntime,
    outcomePath: string,
    outcome = "status: done\nsummary: mapped the checkout\nconcerns: []\nforward: []\n",
  ): void {
    const session = launchSession(runtime, {
      step: "scout",
      cwd: runtime.paths.goalCheckout,
      outcomePath,
    });
    expect(session.outcomePath).not.toBe(outcomePath);
    fs.mkdirSync(path.dirname(session.outcomePath), { recursive: true });
    fs.writeFileSync(session.outcomePath, outcome);
  }

  it("adopts a killed non-granted ingestion turn's folder outcome", async () => {
    const { runtime, repo } = await stagedScout();
    const turn = await startScout(runtime, 1);
    deliverToFolder(runtime, turn.outcomePath);
    expect(await recoverLaunch(runtime)).toBe(1);
    const [adopted] = await runtime.store.listRecords();
    expect(adopted?.ok).toBe(true);
    expect(adopted?.stop).toEqual({ kind: "done" });
    expect(adopted?.outcome?.summary).toBe("mapped the checkout");
    expect(adopted?.outcome?.version).toBe(OUTCOME_CONTRACT_VERSION);
    const outcomeFile = runtime.store.records.file(adopted!, "outcome.yaml");
    expect(
      (parseYaml(fs.readFileSync(outcomeFile, "utf8")) as { version?: unknown })
        .version,
    ).toBe(OUTCOME_CONTRACT_VERSION);
    const gate = await schemaCheck({
      packageRoot: PACKAGE_ROOT,
      artifactRoot: repo.dir,
    });
    expect(gate.code).toBe(0);
    expect(gate.out.join("\n")).not.toContain("legacy unversioned outcome");
    expect(fs.readFileSync(turn.outcomePath, "utf8")).toContain(
      "mapped the checkout",
    );
  });

  it("never adopts an earlier turn's folder outcome for a turn killed before delivering", async () => {
    const { runtime } = await stagedScout();
    const first = await startScout(runtime, 1);
    await startScout(runtime, 2);
    deliverToFolder(runtime, first.outcomePath);
    expect(await recoverLaunch(runtime)).toBe(2);
    const records = await runtime.store.listRecords();
    expect(records.find((record) => record.iteration === 1)?.ok).toBe(true);
    const killed = records.find((record) => record.iteration === 2);
    expect(killed?.stop).toEqual({ kind: "infra", cause: "crash" });
    expect(killed?.outcome).toBeUndefined();
  });

  it("keeps an adopted legacy fyi concern not open after stamping version 2", async () => {
    const { runtime, repo } = await stagedScout();
    const turn = await startScout(runtime, 1);
    const concernText = "legacy fyi note";
    const concernId = recordedConcernId({ kind: "risk", text: concernText });
    deliverToFolder(
      runtime,
      turn.outcomePath,
      `status: done\nsummary: mapped the checkout\nconcerns:\n  - kind: risk\n    calibration: fyi\n    text: ${concernText}\nforward: []\n`,
    );
    expect(await recoverLaunch(runtime)).toBe(1);
    const [adopted] = await runtime.store.listRecords();
    expect(adopted?.outcome?.version).toBe(OUTCOME_CONTRACT_VERSION);
    const outcomeFile = runtime.store.records.file(adopted!, "outcome.yaml");
    const raw = fs.readFileSync(outcomeFile, "utf8");
    expect(raw).toContain(`version: ${OUTCOME_CONTRACT_VERSION}`);
    expect(raw).not.toContain("calibration");
    const parsed = parseYaml(raw) as {
      concerns: { kind: string; text: string; calibration?: unknown }[];
    };
    expect(parsed.concerns.length).toBe(1);
    expect(parsed.concerns[0]?.text).toBe(concernText);
    expect(parsed.concerns[0]?.calibration).toBeUndefined();
    const derived = deriveConcerns([adopted!]).concerns.get(concernId);
    expect(derived?.text).toBe(concernText);
    expect(derived?.open).toBe(false);
    expect(undisposedConcerns([adopted!])).toEqual([]);
    expect(forwardedConcerns([adopted!])).toEqual([]);
    expect(openConcernEntries([adopted!])).toEqual([]);
    const gate = await schemaCheck({
      packageRoot: PACKAGE_ROOT,
      artifactRoot: repo.dir,
    });
    expect(gate.code).toBe(0);
    expect(gate.out.join("\n")).not.toContain("legacy unversioned outcome");
  });
});
