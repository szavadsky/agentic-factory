import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import type { SessionRef } from "../../src/harness/types.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { resolveTurn } from "../../src/kernel/flow-context.js";
import { formatPlanList, resolvePlan } from "../../src/kernel/plan-file.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { runtimeFor } from "./agent-runtime-fixtures.js";
import { cleanup, folderOf, implementerVars } from "./launch-folder-helpers.js";

interface Launch {
  prompt: string;
  session: SessionRef | undefined;
}

/** One architect-owner launch; `edit` is what the agent itself does in it. */
async function launch(
  fake: FakeHarness,
  runtime: KernelRuntime,
  root: string,
  opts: {
    session?: SessionRef | undefined;
    edit?: () => void;
    /** The launch is cut off before the model receives the prompt. */
    interrupted?: boolean;
    plans?: string;
    vars?: Record<string, string>;
  } = {},
): Promise<Launch> {
  let prompt = "";
  fake.script(
    (req, ctx) => {
      prompt = req.prompt;
      opts.edit?.();
      if (opts.interrupted) {
        return fakeTurnResult(req, { stop: { kind: "cancelled" } });
      }
      ctx.writeOutcome({ status: "done", summary: "planned" });
      return fakeTurnResult(req);
    },
    { undelivered: opts.interrupted ?? false },
  );
  const result = await runAgentTurn(runtime, {
    target: resolveTurn(runtime, "implementer", "implementer"),
    cwd: root,
    meta: { iteration: 1, step: "architect", round: 1, architect: "main" },
    vars: {
      ...implementerVars,
      ...opts.vars,
      plan_path: runtime.store.plans.path,
      ...(opts.plans ? { plans: opts.plans } : {}),
    },
    expectation: "any",
    repairTurns: 0,
    ...(opts.session ? { session: opts.session } : {}),
  });
  return { prompt, session: result.record.session ?? opts.session };
}

/** The plan diff file an instruction links, if any. */
function linkedDiff(prompt: string, planPath: string): string | undefined {
  const line = prompt
    .split("\n")
    .find((candidate) => candidate.startsWith(`- \`${planPath}\`: \``));
  return line?.split("`")[3];
}

/** Added and removed lines of a unified diff. */
function edits(diffFile: string): string[] {
  return fs
    .readFileSync(diffFile, "utf8")
    .split("\n")
    .filter((line) => /^[+-](?![+-]{2} )/.test(line));
}

async function setup() {
  const root = makeTmp("factory-launch-diffs-");
  const fake = new FakeHarness({ id: "fake" });
  const runtime = runtimeFor(fake, root);
  await runtime.store.ensureLayout();
  const planPath = runtime.store.plans.path;
  fs.writeFileSync(planPath, "# Plan\n\n- alpha\n", "utf8");
  const epicPlanPath = resolvePlan(path.dirname(planPath), {
    kind: "epic",
    epic: "auth",
  }).path;
  fs.mkdirSync(path.dirname(epicPlanPath), { recursive: true });
  fs.writeFileSync(epicPlanPath, "# Epic\n\n- epic alpha\n", "utf8");
  const append = (line: string) => () =>
    fs.appendFileSync(planPath, `${line}\n`, "utf8");
  return { root, fake, runtime, planPath, epicPlanPath, append };
}

describe("resume diffs of referenced files", () => {
  it("links exactly the other stage's edit, across folder loss and an interrupted launch", async () => {
    const { root, fake, runtime, planPath, append } = await setup();
    try {
      const first = await launch(fake, runtime, root, {
        edit: append("- own"),
      });
      expect(first.session).toBeDefined();
      expect(linkedDiff(first.prompt, planPath)).toBeUndefined();

      append("- other")();
      const cut = await launch(fake, runtime, root, {
        session: first.session,
        interrupted: true,
      });
      const cutDiff = linkedDiff(cut.prompt, planPath)!;
      expect(cutDiff.startsWith(folderOf(cut.prompt))).toBe(true);
      expect(edits(cutDiff)).toEqual(["+- other"]);

      fs.rmSync(folderOf(cut.prompt), { recursive: true, force: true });
      append("- later")();
      const resumed = await launch(fake, runtime, root, {
        session: first.session,
      });
      expect(edits(linkedDiff(resumed.prompt, planPath)!)).toEqual([
        "+- other",
        "+- later",
      ]);

      const unchanged = await launch(fake, runtime, root, {
        session: resumed.session,
      });
      expect(linkedDiff(unchanged.prompt, planPath)).toBeUndefined();
      expect(
        fs.existsSync(
          path.join(
            folderOf(unchanged.prompt),
            "steps",
            "architect",
            "context",
            "changes",
          ),
        ),
      ).toBe(false);
    } finally {
      await cleanup(root);
    }
  });

  it("links nothing on a fresh session, which advances the baseline", async () => {
    const { root, fake, runtime, planPath, append } = await setup();
    try {
      await launch(fake, runtime, root);
      append("- seen fresh")();
      const fresh = await launch(fake, runtime, root);
      expect(linkedDiff(fresh.prompt, planPath)).toBeUndefined();

      append("- after")();
      const resumed = await launch(fake, runtime, root, {
        session: fresh.session,
      });
      expect(edits(linkedDiff(resumed.prompt, planPath)!)).toEqual([
        "+- after",
      ]);
    } finally {
      await cleanup(root);
    }
  });

  it("diffs a referenced file removed since delivery", async () => {
    const { root, fake, runtime, planPath } = await setup();
    try {
      const first = await launch(fake, runtime, root);
      fs.rmSync(planPath);
      const resumed = await launch(fake, runtime, root, {
        session: first.session,
      });
      const removed = edits(linkedDiff(resumed.prompt, planPath)!);
      expect(removed).toContain("-# Plan");
      expect(removed).toContain("-- alpha");
      expect(removed.filter((line) => line.startsWith("+"))).toEqual([]);
    } finally {
      await cleanup(root);
    }
  });

  it("diffs every plan in the `plans` variable, not only its first line", async () => {
    const { root, fake, runtime, planPath, epicPlanPath } = await setup();
    try {
      const plans = formatPlanList([
        resolvePlan(path.dirname(planPath), { kind: "goal" }),
        resolvePlan(path.dirname(planPath), { kind: "epic", epic: "auth" }),
      ]);
      const first = await launch(fake, runtime, root, {
        plans,
      });
      fs.appendFileSync(epicPlanPath, "- epic edit\n", "utf8");
      const resumed = await launch(fake, runtime, root, {
        session: first.session,
        plans,
      });
      expect(linkedDiff(resumed.prompt, epicPlanPath)).toBeDefined();
      expect(edits(linkedDiff(resumed.prompt, epicPlanPath)!)).toEqual([
        "+- epic edit",
      ]);
      expect(linkedDiff(resumed.prompt, planPath)).toBeUndefined();
    } finally {
      await cleanup(root);
    }
  });

  it("diffs prior-outcome evidence the resumed ask names as a context file", async () => {
    const { root, fake, runtime } = await setup();
    try {
      const first = await launch(fake, runtime, root, {
        vars: { findings: "1. off-by-one" },
      });
      const resumed = await launch(fake, runtime, root, {
        session: first.session,
        vars: { findings: "1. missing test" },
      });
      const file = path.join(
        folderOf(resumed.prompt),
        "steps",
        "architect",
        "context",
        "findings.md",
      );
      expect(fs.readFileSync(file, "utf8")).toBe("1. missing test");
      expect(edits(linkedDiff(resumed.prompt, file)!)).toEqual([
        "-1. off-by-one",
        "+1. missing test",
      ]);
    } finally {
      await cleanup(root);
    }
  });
});
