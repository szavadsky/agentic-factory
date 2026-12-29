import { describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse } from "shell-quote";
import { makeTmp } from "../helpers/tmp.js";
import {
  loadConfigs,
  packageRoot,
  repoTarget,
} from "../../src/kernel/config.js";
import {
  loadPromptLibrary,
  loadPrompts,
  validateCmd,
} from "../../src/kernel/prompts.js";
import { hostOs } from "../../src/core/os/index.js";
import { shellQuote } from "../../src/core/shell-quote.js";
import type { ProcessConfig } from "../../src/kernel/types.js";
import { runValidate, taskFile, writeFile } from "../helpers/validate.js";
import { TEST_BOUNDARY } from "./helpers.js";

// The vars each production render site supplies (boundary, pm, promptVars):
// none passes validate_cmd, and none passes the reviewer's author;
// the renderer defaults fill both. Tops that leave the command to the
// launch-folder block (front, digest) are not listed.
const ROLES: Record<string, Record<string, string>> = {
  architect: {
    turn: "boundary",
    iteration: "3",
    intent_path: "/goal/intent.md",
    plan_path: "/goal/plan.md",
    checkout: "/worktrees/demo",
    pack_path: "/goal/iterations/3/context-pack.md",
    digest_path: "/goal/iterations/3/digest.md",
    steers_index: "- s1 (mailbox/inbox/s1.md): keep the API stable",
    outcome_path: "/goal/records/00042-i3-architect-r1/outcome.yaml",
  },
  pm: {
    iteration: "3",
    intent_path: "/goal/intent.md",
    plan_path: "/goal/plan.md",
    tasks_dir: "/goal/tasks",
    existing_tasks: "- alpha | merged | abcdef1234 | deps: none | frozen",
    repair: '- task "beta" depends on missing task "ghost"',
    steers: "- s1 (mailbox/inbox/s1.md):\n  keep the API stable",
    holds_dir: "/goal/mailbox/holds",
    outcome_path: "/goal/records/00043-i3-pm-r1/outcome.yaml",
  },
  implementer: {
    task_path: "/goal/tasks/alpha.md",
    report_path: "",
    front_pack: "/goal/iterations/3/context-pack.md",
    worktree: "/worktrees/demo-tasks/alpha",
    setup_command: "bun install",
    gate_commands: "- test: bun test\n- typecheck: bun run typecheck",
    base_gates: "base abc1234def was red before any task (pre-existing)",
    findings: "- src/x.ts:41 needs a null check",
    outcome_path: "/worktrees/demo-tasks/alpha/outcome.yaml",
  },
  reviewer: {
    task_path: "/goal/tasks/alpha.md",
    worktree: "/worktrees/demo-tasks/alpha",
    base_hash: "abc1234",
    head_hash: "def5678",
    round: "1",
    max_rounds: "2",
    base_gates: "base abc1234def was red before any task (pre-existing)",
    prior_findings: "",
    outcome_path: "/worktrees/demo-tasks/alpha/outcome.yaml",
  },
};

function library() {
  return loadPrompts(
    { flows: {}, boundary: TEST_BOUNDARY, reminders: 1 } as ProcessConfig,
    os.tmpdir(),
    {},
  );
}

/**
 * First backtick-quoted `... bin/factory.ts validate` span. The span may
 * carry the outcome path after the command, which the extraction drops.
 */
function extractCommand(rendered: string): string {
  const match = rendered.match(
    /`([^`]*?bin\/factory\.ts validate)(?:\s+[^`]*)?`/,
  );
  if (!match) throw new Error("rendered prompt has no validate command");
  return match[1]!;
}

/**
 * The whole backtick-quoted validate span naming `outcomePath`, outcome path
 * included. The PM prompt renders the command with a `<file>` placeholder in
 * its primary-files section too, so the span carrying the real outcome path is
 * the one that runs as-is.
 */
function extractValidationInvocation(
  rendered: string,
  outcomePath: string,
): string {
  for (const match of rendered.matchAll(/`([^`]*)`/g)) {
    const span = match[1]!;
    if (span.includes("bin/factory.ts validate") && span.includes(outcomePath))
      return span;
  }
  throw new Error("rendered prompt has no validate invocation for the outcome");
}

function renderPrompt(role: string): string {
  const lib = library();
  // Production-like values above; anything the template gained since
  // (e.g. `resume_note`) renders empty so this test tracks only the
  // validate command and the reviewer author default, not every template
  // variable.
  const filled: Record<string, string> = { ...ROLES[role]! };
  for (const name of lib.placeholders(role))
    if (name !== "validate_cmd" && name !== "author") filled[name] ??= "";
  return lib.render(role, filled);
}

const VALID_OUTCOME = "status: done\nsummary: did the thing\n";
const VALID_TASK_OUTCOME =
  "ending:\n  ending: integrate\nsummary: did the thing\n";
const INVALID_OUTCOME = "status: done\n";

describe("validate_cmd", () => {
  validateCmdPart1();
  validateCmdPart2();
  validateCmdPart3();
  validateCmdPart4();
  validateCmdPart5();
});

async function checksDebtClosedIdAgainstRecordPart1(worktree: string) {
  const records = path.join(worktree, "goal", "records");
  const raise = path.join(records, "00001-i1-alpha-review-r1");
  fs.mkdirSync(raise, { recursive: true });
  fs.writeFileSync(
    path.join(raise, "started.yaml"),
    "seq: 1\niteration: 1\nstep: review\nround: 1\nactor: agent\n",
  );
  fs.writeFileSync(
    path.join(raise, "outcome.yaml"),
    `${VALID_TASK_OUTCOME}verdict: approve\nconcerns: [{kind: debt, text: shim in the writer}]\n`,
  );
  const close = path.join(records, "00002-i1-alpha-architect-r1");
  fs.mkdirSync(close, { recursive: true });
  fs.writeFileSync(
    path.join(close, "started.yaml"),
    "seq: 2\niteration: 1\nstep: architect\nround: 1\nactor: agent\n",
  );
  const outcome = path.join(close, "outcome.yaml");
  const run = () => runValidate(outcome, ["--repo", worktree]);
  const closeWith = (id: string) =>
    fs.writeFileSync(
      outcome,
      `status: done\nsummary: closed\ndecision: continue\ndebtClosed: [{id: "${id}", reason: "shim removed"}]\n`,
    );

  closeWith("00001-i1-alpha-review-r1#1");
  const known = await run();
  expect(known.code).toBe(0);
  expect(known.out).toContain("valid");

  closeWith("00001-i1-alpha-review-r1#2");
  const unknown = await run();
  expect(unknown.code).not.toBe(0);
  expect(unknown.err).toContain("unknown debt id");

  return { outcome, run };
}

async function checksDebtClosedIdAgainstRecordPart2(
  scope: Awaited<ReturnType<typeof checksDebtClosedIdAgainstRecordPart1>>,
) {
  const { outcome, run } = scope;
  fs.writeFileSync(
    outcome,
    [
      "status: done",
      "summary: closed its own debt",
      "decision: continue",
      "concerns: [{kind: debt, text: shim in the reader}]",
      'debtClosed: [{id: "00002-i1-alpha-architect-r1#1", reason: "shim removed"}]',
      "",
    ].join("\n"),
  );
  const own = await run();
  expect(own.code).not.toBe(0);
  expect(own.err).toContain("unknown debt id");
}

function validateCmdPart1() {
  it.skipIf(process.platform === "win32")(
    "resolves to the running build's bin/factory.ts, absolute",
    () => {
      const bin = path.join(packageRoot, "bin", "factory.ts");
      expect(fs.existsSync(bin)).toBe(true);
      expect(validateCmd()).toBe(
        `${shellQuote(process.execPath)} ${bin} validate`,
      );
      expect(path.isAbsolute(bin)).toBe(true);
    },
  );

  it("quotes a build path or runtime path with spaces", () => {
    expect(validateCmd("/tmp/with space/bin/factory.ts")).toBe(
      `${shellQuote(process.execPath)} '/tmp/with space/bin/factory.ts' validate`,
    );
    expect(
      validateCmd("/tmp/with space/bin/factory.ts", "/tmp/my bun/bun"),
    ).toBe("'/tmp/my bun/bun' '/tmp/with space/bin/factory.ts' validate");
  });

  it("carries the run config path when one is given", () => {
    expect(validateCmd("/bin/factory.ts", "/bin/bun", "/tmp/my run.yaml")).toBe(
      "/bin/bun /bin/factory.ts validate --run-config '/tmp/my run.yaml'",
    );
  });

  it("quotes Windows paths and shell metacharacters as one literal shell word", () => {
    expect(shellQuote("C:\\Program Files\\factory")).toBe(
      "'C:\\Program Files\\factory'",
    );
    const winPath = "C:\\Users\\O'Brien\\bin\\factory.ts";
    expect(shellQuote(winPath)).toBe(
      `"C:\\\\Users\\\\O'Brien\\\\bin\\\\factory.ts"`,
    );
    const word = [
      "C:\\Program Files\\factory",
      `"it's"`,
      "$HOME",
      "`whoami`",
      "!",
      "a;b&c|d",
    ].join(" ");
    for (const target of [winPath, word]) {
      const quoted = shellQuote(target);
      expect(parse(quoted)).toEqual([target]);
      const spec = hostOs().shell(`printf '%s' ${quoted}`);
      const result = spawnSync(spec.executable, spec.args, {
        encoding: "utf8",
        env: { ...process.env, ...spec.env },
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe(target);
    }
  });

  it("fills every render as a default; an explicit var wins", () => {
    const dir = makeTmp("validate-cmd-");
    try {
      fs.mkdirSync(path.join(dir, "top", "initial"), { recursive: true });
      fs.writeFileSync(
        path.join(dir, "top", "initial", "ask.md"),
        "run `{{validate_cmd}} <file>`\n",
      );
      const lib = loadPromptLibrary({
        builtinDir: dir,
        defaults: { validate_cmd: "DEFAULT" },
      });
      expect(lib.render("ask", {})).toContain("`DEFAULT <file>`");
      expect(lib.render("ask", { validate_cmd: "EXPLICIT" })).toContain(
        "`EXPLICIT <file>`",
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("renders the delivery-repair ask outside promptVars without it", () => {
    const rendered = library().render("delivery-repair", {
      role: "pm",
      deliverable: "task files",
      findings: "- outcome is missing",
      outcome_path: "/goal/records/00043-i3-pm-r1/outcome.yaml",
    });
    expect(rendered).toContain("task files");
  });
}

function validateCmdPart2() {
  for (const role of Object.keys(ROLES)) {
    it.skipIf(process.platform === "win32")(
      `renders ${role} with the build's validate command`,
      async () => {
        const lib = library();
        const placeholders = lib.placeholders(role);
        expect(placeholders).toContain("validate_cmd");
        const rendered = renderPrompt(role);
        expect(rendered).not.toContain("factory validate");
        expect(extractCommand(rendered)).toBe(validateCmd());

        const worktree = makeTmp("validate-cmd-wt-");
        try {
          const good = path.join(worktree, "outcome.yaml");
          const badDir = path.join(worktree, "bad");
          fs.mkdirSync(badDir, { recursive: true });
          const bad = path.join(badDir, "outcome.yaml");
          fs.writeFileSync(good, VALID_OUTCOME);
          fs.writeFileSync(bad, INVALID_OUTCOME);

          const valid = await runValidate(good, ["--repo", worktree]);
          expect(valid.code).toBe(0);
          expect(valid.out).toContain("valid");

          const invalid = await runValidate(bad, ["--repo", worktree]);
          expect(invalid.code).not.toBe(0);
          expect(invalid.err).toContain("summary");
        } finally {
          fs.rmSync(worktree, { recursive: true, force: true });
        }
      },
    );
  }
}

function validateCmdPart3() {
  it("checks a debtClosed id against the record tree beside the outcome", async () => {
    const worktree = makeTmp("validate-cmd-debt-");
    try {
      const scope1 = await checksDebtClosedIdAgainstRecordPart1(worktree);
      await checksDebtClosedIdAgainstRecordPart2(scope1);
    } finally {
      fs.rmSync(worktree, { recursive: true, force: true });
    }
  });
}

function validateCmdPart4() {
  it("checks a review record's outcome with the step from started.yaml", async () => {
    const worktree = makeTmp("validate-cmd-record-");
    try {
      const record = path.join(worktree, "records", "00042-i1-alpha-review-r1");
      fs.mkdirSync(record, { recursive: true });
      fs.writeFileSync(
        path.join(record, "started.yaml"),
        "seq: 42\niteration: 1\nstep: review\nround: 1\nactor: agent\nslug: alpha\n",
      );
      const outcome = path.join(record, "outcome.yaml");
      const run = () => runValidate(outcome, ["--repo", worktree]);

      fs.writeFileSync(outcome, VALID_TASK_OUTCOME);
      const missing = await run();
      expect(missing.code).not.toBe(0);
      expect(missing.err).toContain("verdict is required");

      fs.writeFileSync(
        outcome,
        `${VALID_TASK_OUTCOME}verdict: approve\nchangeSummary: approved change\n`,
      );
      const valid = await run();
      expect(valid.code).toBe(0);
      expect(valid.out).toContain("valid");
    } finally {
      fs.rmSync(worktree, { recursive: true, force: true });
    }
  });
}

function validateCmdPart5() {
  it.skipIf(process.platform === "win32")(
    "accepts a PM amend the launch's raised parkAmends allows",
    () => {
      const root = makeTmp("validate-cmd-amend-");
      try {
        const goal = path.join(root, "artifacts", "demo");
        writeFile(root, "artifacts/demo/tasks/alpha.md", taskFile("alpha", []));
        writeFile(root, ".records/demo/goal.yaml", `goalDir: ${goal}\n`);
        const runFile = writeFile(
          root,
          ".factory/run.yaml",
          "limits:\n  parkAmends: 2\n",
        );
        // The launch allows two amends; one is already spent here.
        const spent = ".records/demo/00010-i1-alpha-stall-routes-r1";
        writeFile(
          root,
          `${spent}/started.yaml`,
          "seq: 10\niteration: 1\nslug: alpha\nstep: stall-routes\nround: 1\nactor: script\n",
        );
        writeFile(
          root,
          `${spent}/end.yaml`,
          [
            "ok: true",
            "endedAt: 2026-01-02T03:04:05.000Z",
            "outcome:",
            "  status: done",
            "  summary: routed",
            "  concerns: []",
            "  forward: []",
            "  stallRoutes:",
            "    - slug: alpha",
            "      action: amend",
            "      reason: clarified brief",
          ].join("\n") + "\n",
        );
        const pmRecord = ".records/demo/00043-i1-alpha-pm-r1";
        writeFile(
          root,
          `${pmRecord}/started.yaml`,
          "seq: 43\niteration: 1\nslug: alpha\nstep: pm\nround: 1\nactor: agent\n",
        );
        const outcome = writeFile(
          root,
          `${pmRecord}/outcome.yaml`,
          "status: done\nsummary: routed\nstallRoutes:\n  - slug: alpha\n    action: amend\n    reason: clarified brief\n",
        );

        const target = repoTarget(root);
        const configs = loadConfigs(target, { runConfigPath: runFile });
        const renderPm = (runConfigPath?: string): string => {
          const lib = loadPrompts(configs.process, target, {
            aliases: configs.run.aliases,
            run: configs.run,
            repo: configs.repo,
            ...(runConfigPath === undefined ? {} : { runConfigPath }),
          });
          const filled: Record<string, string> = {
            ...ROLES.pm!,
            outcome_path: outcome,
          };
          for (const name of lib.placeholders("pm"))
            if (name !== "validate_cmd" && name !== "author")
              filled[name] ??= "";
          return lib.render("pm", filled);
        };
        const run = (rendered: string) => {
          const result = spawnSync(
            "bash",
            ["-c", extractValidationInvocation(rendered, outcome)],
            { cwd: root, encoding: "utf8" },
          );
          return {
            code: result.status ?? -1,
            output: `${result.stdout}${result.stderr}`,
          };
        };

        const allowed = run(renderPm(configs.files?.run));
        expect(allowed.code).toBe(0);
        expect(allowed.output).toContain(": valid");

        const rendered = renderPm();
        expect(extractCommand(rendered)).not.toContain("--run-config");
        expect(
          extractCommand(renderPm(path.join(root, "absent.yaml"))),
        ).not.toContain("--run-config");
        const denied = run(rendered);
        expect(denied.code).toBe(1);
        expect(denied.output).toContain("[pm/amend-budget]");
        expect(denied.output).toContain("already spent 1 of 1");
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );
}
