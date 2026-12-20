import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import type { SessionRef } from "../../src/harness/types.js";
import { applyTurnMap } from "../../src/kernel/agent/turn-map.js";
import { runAgentTurn } from "../../src/kernel/agent.js";
import { boundaryTarget, resolveTurn } from "../../src/kernel/flow-context.js";
import { outcomeExampleVar } from "../../src/kernel/outcome-example.js";
import { FOLD_VALIDITY_ASK } from "../../src/kernel/pm/concern-fold.js";
import { loadPromptLibrary, shellQuote } from "../../src/kernel/prompts.js";
import type { KernelRuntime } from "../../src/kernel/types.js";
import { makeTmp } from "../helpers/tmp.js";
import { runtimeFor, setupAgentRuntime } from "./agent-runtime-fixtures.js";
import {
  cleanup,
  implementerVars,
  large,
  mapPathOf,
} from "./turn-map-helpers.js";

const pmVars = {
  iteration: "1",
  pm_mode: "derive",
  epic: "",
  epic_scoped: "false",
  epics_attributable: "false",
  intent_path: "/g/intent.md",
  plans: "- goal: /g/plan.md",
  plan_diff: "none",
  tasks_dir: "/g/tasks",
  existing_tasks: "none",
  repair: "",
  steers: "none",
  concerns: "none",
  holds_dir: "/g/mailbox/holds",
  stalls: "none",
  plan_checks: "none",
  pack_path: "/g/iterations/1/context-pack.md",
  pm_edit_rules: "",
  fold_validity_ask: FOLD_VALIDITY_ASK,
};

/** Runs one PM turn, capturing the map the fake agent could read mid-turn. */
async function runPmTurn(
  runtime: KernelRuntime,
  fake: FakeHarness,
  vars: Record<string, string>,
  seen: { mapPath?: string; mapText?: string; outcomePath?: string },
): Promise<void> {
  fake.script((req, ctx) => {
    seen.mapPath = mapPathOf(req.prompt);
    seen.mapText = fs.readFileSync(seen.mapPath, "utf8");
    seen.outcomePath = req.outcomePath;
    ctx.writeOutcome({ status: "done", summary: "tasks" });
    return fakeTurnResult(req);
  });
  await runAgentTurn(runtime, {
    target: boundaryTarget(runtime, "pm"),
    cwd: runtime.paths.repoRoot,
    meta: { iteration: 1, step: "pm", round: 1 },
    vars,
    expectation: "any",
  });
}

describe("turn context map", () => {
  it("keeps large PM inputs in the map, off the wire", async () => {
    const { root, fake, runtime } =
      await setupAgentRuntime("factory-turn-map-");
    try {
      const concerns = large("PMCONCERN");
      const plans = large("PMPLAN");
      const seen: Parameters<typeof runPmTurn>[3] = {};
      await runPmTurn(runtime, fake, { ...pmVars, concerns, plans }, seen);
      const prompt = fake.calls[0]!.prompt;
      expect(prompt).not.toContain("PMCONCERN");
      expect(prompt).not.toContain("PMPLAN");
      expect(seen.mapText).toContain(concerns);
      expect(seen.mapText).toContain(plans);
      expect(seen.mapPath).toContain(path.dirname(seen.outcomePath!));
      // Delivery stays in the instruction: the prompt carries the runtime
      // validate command for the outcome file (its shell-quoted outcome
      // path), and the map carries the outcome validation line quoting
      // that same file, not only the prepared evidence.
      expect(prompt).toContain(shellQuote(seen.outcomePath!));
      expect(
        seen
          .mapText!.split("\n")
          .some((line) => line.includes(shellQuote(seen.outcomePath!))),
      ).toBe(true);
      // The recorded prompt size is the pointer prompt actually sent.
      expect(fake.calls[0]!.prompt.length).toBeGreaterThan(0);
      // The schema-derived example rides in the map, verbatim.
      const example = outcomeExampleVar("pm", "any");
      expect(prompt).not.toContain(example);
      expect(seen.mapText).toContain("## outcome_schema");
      expect(seen.mapText).toContain(example);
      // The map is transient: retired once the turn (repairs included) ends.
      expect(fs.existsSync(seen.mapPath!)).toBe(false);
    } finally {
      await cleanup(root);
    }
  });

  it("keeps large task inputs in the map with the assignment inline", async () => {
    const { root, fake, runtime } =
      await setupAgentRuntime("factory-turn-map-");
    try {
      const seen: { mapPath?: string; mapText?: string } = {};
      fake.script((req, ctx) => {
        seen.mapPath = mapPathOf(req.prompt);
        seen.mapText = fs.readFileSync(seen.mapPath, "utf8");
        ctx.writeOutcome({ status: "done", summary: "implemented" });
        return fakeTurnResult(req);
      });
      const depFindings = large("DEPFOUND");
      const baseGates = large("BASEGATE");
      const findings = large("PRIORFIND");
      await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "implementer", "implementer"),
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
        vars: {
          ...implementerVars,
          dep_findings: depFindings,
          base_gates: baseGates,
          findings,
        },
        expectation: "any",
      });
      const prompt = fake.calls[0]!.prompt;
      // The assignment pointer stays inline; only prepared evidence moves.
      expect(prompt).toContain("`/g/tasks/a.md`");
      expect(prompt).not.toContain("DEPFOUND");
      expect(prompt).not.toContain("BASEGATE");
      expect(prompt).not.toContain("PRIORFIND");
      expect(seen.mapText).toContain(depFindings);
      expect(seen.mapText).toContain(baseGates);
      expect(seen.mapText).toContain(findings);
    } finally {
      await cleanup(root);
    }
  });

  it("lets goal and task agents navigate a map path containing spaces", async () => {
    const base = makeTmp("factory-turn-map-space-");
    const root = path.join(base, "with space");
    fs.mkdirSync(root, { recursive: true });
    const fake = new FakeHarness({ id: "fake" });
    const runtime = runtimeFor(fake, root);
    await runtime.store.ensureLayout();
    try {
      const seen: Parameters<typeof runPmTurn>[3] = {};
      await runPmTurn(
        runtime,
        fake,
        { ...pmVars, concerns: large("SPACED") },
        seen,
      );
      expect(seen.mapPath).toContain("with space");
      // The pointer carries the whole path verbatim, space included, and
      // the map's validation command quotes the outcome path for the shell.
      expect(fake.calls[0]!.prompt).toContain(`\`${seen.mapPath}\``);
      expect(seen.mapText).toContain(shellQuote(seen.outcomePath!));
    } finally {
      await cleanup(base);
    }
  });

  it.skipIf(process.platform === "win32")(
    "isolates concurrent turns' maps from one another",
    async () => {
      const { root, fake, runtime } =
        await setupAgentRuntime("factory-turn-map-");
      try {
        let releaseB = () => {};
        const gateB = new Promise<void>((resolve) => {
          releaseB = resolve;
        });
        const seen: Record<
          string,
          { mapPath: string; first: string; second: string }
        > = {};
        const capture = (key: string, req: { prompt: string }) => {
          const mapPath = mapPathOf(req.prompt);
          return { mapPath, text: fs.readFileSync(mapPath, "utf8") };
        };
        fake.script(
          async (req, ctx) => {
            const first = capture("pm", req);
            await gateB;
            const secondPath = mapPathOf(req.prompt);
            seen.pm = {
              mapPath: first.mapPath,
              first: first.text,
              second: fs.readFileSync(secondPath, "utf8"),
            };
            ctx.writeOutcome({ status: "done", summary: "tasks" });
            return fakeTurnResult(req);
          },
          { when: (req) => req.model.id === "fake-pm" },
        );
        fake.script(
          (req, ctx) => {
            const first = capture("implementer", req);
            seen.implementer = {
              mapPath: first.mapPath,
              first: first.text,
              second: first.text,
            };
            releaseB();
            ctx.writeOutcome({ status: "done", summary: "implemented" });
            return fakeTurnResult(req);
          },
          { when: (req) => req.model.id === "fake-implementer" },
        );
        await Promise.all([
          runAgentTurn(runtime, {
            target: boundaryTarget(runtime, "pm"),
            cwd: root,
            meta: { iteration: 1, step: "pm", round: 1 },
            vars: { ...pmVars, concerns: large("PMONLY") },
            expectation: "any",
          }),
          runAgentTurn(runtime, {
            target: resolveTurn(runtime, "implementer", "implementer"),
            cwd: root,
            meta: { iteration: 1, slug: "a", step: "implement", round: 1 },
            vars: { ...implementerVars, dep_findings: large("IMPLONLY") },
            expectation: "any",
          }),
        ]);
        expect(seen.pm!.mapPath).not.toBe(seen.implementer!.mapPath);
        expect(seen.pm!.first).toContain("PMONLY");
        expect(seen.pm!.second).toContain("PMONLY");
        expect(seen.pm!.second).not.toContain("IMPLONLY");
        expect(seen.implementer!.first).toContain("IMPLONLY");
        expect(seen.implementer!.first).not.toContain("PMONLY");
      } finally {
        await cleanup(root);
      }
    },
  );

  it("reuses the assignment for a reviewer in its own isolated map", async () => {
    const { root, fake, runtime } =
      await setupAgentRuntime("factory-turn-map-");
    try {
      const seen: { mapPath?: string; mapText?: string } = {};
      fake.script((req, ctx) => {
        seen.mapPath = mapPathOf(req.prompt);
        seen.mapText = fs.readFileSync(seen.mapPath, "utf8");
        ctx.writeOutcome({
          status: "done",
          summary: "reviewed",
          verdict: "approve",
        });
        return fakeTurnResult(req);
      });
      const priorFindings = large("REVIEWFIND");
      await runAgentTurn(runtime, {
        target: resolveTurn(runtime, "reviewer", "reviewer"),
        cwd: root,
        meta: { iteration: 1, slug: "a", step: "review", round: 1 },
        vars: {
          task_path: "/g/tasks/a.md",
          worktree: "/wt/a",
          base_hash: "aaa",
          head_hash: "bbb",
          round: "1",
          max_rounds: "2",
          base_gates: "not recorded",
          prior_findings: priorFindings,
          upscope_ask: "",
          last_call: "false",
        },
        expectation: "review",
        repairTurns: 0,
      });
      const prompt = fake.calls[0]!.prompt;
      // The reviewer re-reads the same assignment file the author had.
      expect(prompt).toContain("`/g/tasks/a.md`");
      expect(prompt).not.toContain("REVIEWFIND");
      expect(seen.mapText).toContain(priorFindings);
      expect(seen.mapText).toContain("## prior_findings");
    } finally {
      await cleanup(root);
    }
  });

  it("renders the instruction through the overlay layer, map attached", async () => {
    const { root, fake, runtime } =
      await setupAgentRuntime("factory-turn-map-");
    try {
      const builtinDir = makeTmp("factory-turn-map-builtin-");
      const concerns = large("OVERLAID");
      runtime.prompts = loadPromptLibrary({
        builtinDir,
        overrides: {
          pm: "OVERLAID ASSIGNMENT\n{{concerns}}\n{{outcome_schema}}",
          "top/messages/turn-map-instruction":
            "OVERLAID INSTRUCTION MARKER\nContext map prepared for you: `{{context_map_path}}`\n§{{context_map_instruction_section}}\n{{outcome_path}} {{validate_invocation}}",
          "top/messages/turn-map":
            "OVERLAID MAP MARKER\n{{context_map_sections}}",
        },
        defaults: { validate_cmd: "factory validate" },
      });
      const seen: { mapText?: string } = {};
      fake.script((req, ctx) => {
        seen.mapText = fs.readFileSync(mapPathOf(req.prompt), "utf8");
        ctx.writeOutcome({ status: "done", summary: "tasks" });
        return fakeTurnResult(req);
      });
      await runAgentTurn(runtime, {
        target: boundaryTarget(runtime, "pm"),
        cwd: root,
        meta: { iteration: 1, step: "pm", round: 1 },
        vars: { ...pmVars, concerns },
        expectation: "any",
      });
      const prompt = fake.calls[0]!.prompt;
      expect(prompt).toContain("OVERLAID INSTRUCTION MARKER");
      expect(prompt).not.toContain("OVERLAID ASSIGNMENT");
      expect(prompt).not.toContain("OVERLAID line");
      expect(seen.mapText).toContain("OVERLAID MAP MARKER");
      expect(seen.mapText).toContain(concerns);
      // The overlaid role template lands in the map's instruction section.
      const instructionAt = seen.mapText!.indexOf("## instruction");
      expect(instructionAt).toBeGreaterThanOrEqual(0);
      expect(seen.mapText!.slice(instructionAt)).toContain(
        "OVERLAID ASSIGNMENT",
      );
    } finally {
      await cleanup(root);
    }
  });

  it("fails loudly when the map cannot be published, never inline", async () => {
    const { root, fake, runtime } =
      await setupAgentRuntime("factory-turn-map-");
    try {
      // The map's parent is a regular file: publishing must throw, and the
      // turn must refuse rather than retry with the prepared text inline
      // or clipped. The unit seam names the failure.
      const blocker = path.join(root, "blocker");
      fs.writeFileSync(blocker, "not a directory");
      expect(() =>
        applyTurnMap(
          `instruction ${large("BLOCKED")}`,
          { concerns: large("BLOCKED") },
          {
            outcomePath: path.join(blocker, "outcome", "pm.yaml"),
            cwd: root,
            step: "pm",
            promptName: "pm",
          },
        ),
      ).toThrow(/context map/);
      // End to end the same refusal reaches no harness call: startRecord's
      // outcome-dir creation is the first loud wall end-to-end (calls stay 0);
      // the publish seam itself is proven by the unit assertion above.
      fs.mkdirSync(path.join(root, "goal", "records"), { recursive: true });
      fs.writeFileSync(
        path.join(root, "goal", "records", "escape"),
        "not a directory",
      );
      await expect(
        runAgentTurn(runtime, {
          target: boundaryTarget(runtime, "pm"),
          cwd: root,
          meta: {
            iteration: 1,
            step: "pm",
            round: 1,
            outcomePath: "../escape/pm.yaml",
          },
          vars: { ...pmVars, concerns: large("BLOCKED") },
          expectation: "any",
        }),
      ).rejects.toThrow();
      expect(fake.calls).toHaveLength(0);
    } finally {
      await cleanup(root);
    }
  });
});

describe("turn context map retirement", () => {
  it("retires only this turn's maps when a later render throws in the initial chain", async () => {
    const { root, fake, runtime } =
      await setupAgentRuntime("factory-turn-map-");
    const builtinDir = makeTmp("factory-turn-map-builtin-");
    try {
      fs.mkdirSync(path.join(builtinDir, "top", "initial"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(builtinDir, "top", "initial", "implementer.md"),
        "Initial ask\n{{front_pack}}\n{{outcome_schema}}",
      );
      fs.mkdirSync(path.join(builtinDir, "top", "resumed"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(builtinDir, "top", "resumed", "implementer.md"),
        "Resumed ask\n{{missing_resumed_var}}",
      );
      fs.mkdirSync(path.join(builtinDir, "top", "messages"), {
        recursive: true,
      });
      fs.writeFileSync(
        path.join(builtinDir, "top", "messages", "turn-map-instruction.md"),
        "Context map prepared for you: `{{context_map_path}}`\nWorktree: `{{worktree}}`\nOutcome: {{outcome_path}} {{validate_invocation}}",
      );
      fs.writeFileSync(
        path.join(builtinDir, "top", "messages", "turn-map.md"),
        "# Turn context map\nWorktree: `{{worktree}}`\nOutcome: {{outcome_path}} {{validate_invocation}}\n{{context_map_sections}}",
      );
      runtime.prompts = loadPromptLibrary({
        builtinDir,
        defaults: { validate_cmd: "factory validate" },
      });
      // A prior session from another harness cannot be resumed, so leg 1
      // renders the initial template (and publishes its map); its infra
      // overflow then sends leg 2 down the resumed-template path.
      const foreignPrior: SessionRef = {
        harness: "foreign",
        id: "prior-1",
        cwd: root,
        model: { id: "foreign-model" },
        lastRequestStartedAt: new Date().toISOString(),
        retentionTier: "short",
        compacted: false,
      };
      const seen: { mapPath?: string; mapText?: string } = {};
      const sentinelText = "foreign sentinel\n";
      let sentinelPath = "";
      fake.script((req) => {
        seen.mapPath = mapPathOf(req.prompt);
        seen.mapText = fs.readFileSync(seen.mapPath, "utf8");
        sentinelPath = path.join(
          path.dirname(seen.mapPath),
          "foreign-map-sentinel.md",
        );
        fs.writeFileSync(sentinelPath, sentinelText, "utf8");
        return fakeTurnResult(req, {
          stop: { kind: "infra", cause: "overflow" },
        });
      });
      const base = resolveTurn(runtime, "implementer", "implementer");
      const primary = base.tiers[0]!;
      const target = {
        ...base,
        tiers: [primary, { ...primary, model: { id: "fake-implementer-2" } }],
      };
      await expect(
        runAgentTurn(runtime, {
          target,
          cwd: root,
          meta: {
            iteration: 1,
            slug: "a",
            step: "implement",
            round: 2,
          },
          session: foreignPrior,
          vars: { ...implementerVars, front_pack: large("FIRSTLEG") },
          expectation: "any",
        }),
      ).rejects.toThrow(
        /Missing required prompt variables.*missing_resumed_var/,
      );
      expect(fake.calls).toHaveLength(1);
      expect(seen.mapText).toContain("FIRSTLEG");
      expect(seen.mapPath).toBeDefined();
      // Leg 2's failed render must still retire leg 1's map, while a
      // foreign file beside it is left untouched.
      expect(fs.existsSync(seen.mapPath!)).toBe(false);
      expect(fs.readFileSync(sentinelPath, "utf8")).toBe(sentinelText);
    } finally {
      await cleanup(root);
      await cleanup(builtinDir);
    }
  });
});
