import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { fakeTurnResult } from "../../src/harness/fake/index.js";
import { derive } from "../../src/kernel/derive.js";
import { runPm } from "../../src/kernel/pm.js";
import {
  carryDesign,
  DESIGN_HEADING,
  designFileFindings,
  replaceTaskBody,
  resolveDesign,
  tasksGoalDir,
} from "../../src/kernel/task-design.js";
import { parseTaskFile, renderTaskFile } from "../../src/kernel/tasks.js";
import { simpleTask } from "./e2e-helpers.js";
import { pmSetup, pmWriteTaskText } from "./pm-reconciliation-helpers.js";
import { outcome } from "./test-env.js";
import { promptWithMap } from "./turn-map-helpers.js";

const PLAN = [
  "# Plan",
  "",
  "## Design",
  "",
  "The chosen design is extraction, not paraphrase.",
  "",
  "## M1 — work",
  "",
  "Preamble line.",
  "",
  "- alpha — do alpha.",
  "",
  "## Next",
  "",
  "Other text.",
].join("\n");

const DESIGN_TEXT =
  "## Design\n\nThe chosen design is extraction, not paraphrase.";

function designTask(
  selector: string,
  body = "Why: alpha.",
  slug = "alpha",
  file = "alpha.txt",
): string {
  return simpleTask(slug, file, { body }).replace(
    "source: plan",
    `design: ["${selector}"]\nsource: plan`,
  );
}

describe("design selectors", () => {
  it("extracts a heading's section verbatim and stops at the next heading", () => {
    expect(
      resolveDesign({ slug: "alpha", design: ["Design"] }, PLAN, "plan.md"),
    ).toEqual({ ok: true, text: DESIGN_TEXT });
  });

  it("takes an optional line range relative to the heading line", () => {
    expect(
      resolveDesign(
        { slug: "alpha", design: ["Design#L3-L3"] },
        PLAN,
        "plan.md",
      ),
    ).toEqual({
      ok: true,
      text: "The chosen design is extraction, not paraphrase.",
    });
    expect(
      resolveDesign(
        { slug: "alpha", design: ["M1 — work#L1-L5"] },
        PLAN,
        "plan.md",
      ),
    ).toEqual({
      ok: true,
      text: "## M1 — work\n\nPreamble line.\n\n- alpha — do alpha.",
    });
  });

  it("joins several selectors in order", () => {
    expect(
      resolveDesign(
        { slug: "alpha", design: ["Design#L1-L1", "Design#L3-L3"] },
        PLAN,
        "plan.md",
      ),
    ).toEqual({
      ok: true,
      text: "## Design\n\nThe chosen design is extraction, not paraphrase.",
    });
  });

  it("rejects a missing heading, a bad range and a selector outside its section", () => {
    expect(
      resolveDesign({ slug: "alpha", design: ["Ghost"] }, PLAN, "plan.md"),
    ).toEqual({
      ok: false,
      findings: [
        'task "alpha" design selector "Ghost" names no heading in plan.md',
      ],
    });
    expect(
      resolveDesign(
        { slug: "alpha", design: ["Design#L4-L2"] },
        PLAN,
        "plan.md",
      ),
    ).toEqual({
      ok: false,
      findings: [
        'task "alpha" design selector "Design#L4-L2" is invalid: the line range ends before it starts',
      ],
    });
    expect(
      resolveDesign(
        { slug: "alpha", design: ["Design#L3-L9"] },
        PLAN,
        "plan.md",
      ),
    ).toEqual({
      ok: false,
      findings: [
        `task "alpha" design selector "Design#L3-L9" line range is outside plan.md's "Design" section (L1-L4)`,
      ],
    });
  });

  it("fails every selector when the plan file is missing", () => {
    expect(
      resolveDesign({ slug: "alpha", design: ["Design"] }, null, "plan.md"),
    ).toEqual({
      ok: false,
      findings: [
        'task "alpha" design selector "Design" cannot resolve: plan.md is missing',
      ],
    });
  });

  it("keeps the PM note and replaces rather than appends its own section", () => {
    const note = "Why: alpha.\nDone when: alpha.txt exists.";
    const once = carryDesign(note, DESIGN_TEXT);
    expect(once).toBe(`${note}\n\n${DESIGN_HEADING}\n\n${DESIGN_TEXT}`);
    expect(carryDesign(once, DESIGN_TEXT)).toBe(once);
    expect(carryDesign(once, "## Design\n\nNew text.")).toBe(
      `${note}\n\n${DESIGN_HEADING}\n\n## Design\n\nNew text.`,
    );
  });

  it("preserves PM sections appended after the kernel design block", () => {
    const note = "Why: alpha.";
    const fold = `## Concern c-96e10a1de8 (folded by the PM; risk, architect; raised by alpha review r1)\n\nthe retry window drops head names\n\njudge whether it is valid; address it or report it invalid with evidence`;
    const withFold = `${note}\n\n${DESIGN_HEADING}\n\n${DESIGN_TEXT}\n\n${fold}`;
    expect(carryDesign(withFold, DESIGN_TEXT)).toBe(withFold);
    const revised = "## Design\n\nNew text.";
    expect(carryDesign(withFold, revised)).toBe(
      `${note}\n\n${DESIGN_HEADING}\n\n${revised}\n\n${fold}`,
    );
    const longer = "## Design\n\nNew text and more.";
    expect(
      carryDesign(
        `${note}\n\n${DESIGN_HEADING}\n\n${longer}\n\n${fold}`,
        "## Design\n\nNew text",
      ),
    ).toBe(`${note}\n\n${DESIGN_HEADING}\n\n## Design\n\nNew text`);
  });

  it("replaces only the body and keeps the frontmatter bytes", () => {
    const text = designTask("Design");
    const rewritten = replaceTaskBody(text, "A new brief.");
    expect(rewritten).toContain('design: ["Design"]');
    expect(rewritten.endsWith("---\n\nA new brief.\n")).toBe(true);
  });

  it("round-trips selectors through parse and render", () => {
    const parsed = parseTaskFile(designTask("Design"), "alpha");
    expect(parsed.design).toEqual(["Design"]);
    expect(parseTaskFile(renderTaskFile(parsed), "alpha").design).toEqual([
      "Design",
    ]);
  });

  it.skipIf(process.platform === "win32")(
    "maps live and archive tasks directories to their goal directory",
    async () => {
      expect(tasksGoalDir("/goal/tasks")).toEqual({
        goalDir: "/goal",
        archived: false,
      });
      expect(tasksGoalDir("/goal/archive/tasks")).toEqual({
        goalDir: "/goal",
        archived: true,
      });
      const archivedTask = parseTaskFile(designTask("Missing"), "alpha");
      expect(
        await designFileFindings(
          [archivedTask],
          "/nonexistent/goal/archive/tasks",
        ),
      ).toEqual([]);
      expect(
        await designFileFindings(
          [archivedTask],
          path.join("/nonexistent/goal", "tasks"),
        ),
      ).toEqual([
        'task "alpha" design selector "Missing" cannot resolve: plan.md is missing',
      ]);
    },
  );
});

describe("PM derive carries selected design text", () => {
  it("writes the selected plan text verbatim under the fixed heading", async () => {
    const { root, runtime, fake, planPath } = await pmSetup();
    fs.writeFileSync(
      planPath,
      `# Plan\n\n${DESIGN_TEXT}\n\n## alpha\nCreate alpha.txt.\n`,
      "utf8",
    );
    fake.script((req, ctx) => {
      pmWriteTaskText(runtime, designTask("Design", "Why: alpha.\n"));
      ctx.writeOutcome(outcome({ summary: "derived alpha" }));
      return fakeTurnResult(req);
    });

    const result = await runPm(runtime, {
      iteration: 1,
      state: derive([], []),
      cwd: root,
    });

    expect(result.status).toBe("done");
    const task = await runtime.store.readTask("alpha");
    expect(task?.body).toContain("Why: alpha.");
    expect(task?.body).toContain(DESIGN_TEXT);
    expect(task?.body.indexOf("Why: alpha.")).toBeLessThan(
      task!.body.indexOf(DESIGN_HEADING),
    );
  });

  it("fails the rung on a missing heading and repairs on the next turn", async () => {
    const { root, runtime, fake, planPath } = await pmSetup();
    fs.writeFileSync(
      planPath,
      `# Plan\n\n${DESIGN_TEXT}\n\n## alpha\nCreate alpha.txt.\n`,
      "utf8",
    );
    fake.script((req, ctx) => {
      pmWriteTaskText(runtime, designTask("Missing"));
      ctx.writeOutcome(outcome({ summary: "derived alpha" }));
      return fakeTurnResult(req);
    });
    fake.script((req, ctx) => {
      expect(promptWithMap(req)).toContain(
        'task "alpha" design selector "Missing" names no heading in plan.md',
      );
      pmWriteTaskText(runtime, designTask("Design", "Why: alpha.\n"));
      ctx.writeOutcome(outcome({ summary: "repaired the selector" }));
      return fakeTurnResult(req);
    });

    const result = await runPm(runtime, {
      iteration: 1,
      state: derive([], []),
      cwd: root,
    });

    expect(result.status).toBe("done");
    expect(fake.calls).toHaveLength(2);
    const task = await runtime.store.readTask("alpha");
    expect(task?.design).toEqual(["Design"]);
    expect(task?.body).toContain(DESIGN_TEXT);
  });

  it("refreshes an untouched open task after a plan edit under an unchanged heading", async () => {
    const { root, runtime, fake, planPath } = await pmSetup();
    const plan = (design: string) =>
      `# Plan\n\n## Design\n\n${design}\n\n## Stable\n\nUnchanged text.\n\n## alpha\nCreate alpha.txt.\n\n## beta\nCreate beta.txt.\n`;
    fs.writeFileSync(planPath, plan("The original design."), "utf8");
    fake.script((req, ctx) => {
      pmWriteTaskText(runtime, designTask("Design", "Why: alpha.\n"));
      pmWriteTaskText(
        runtime,
        designTask("Stable", "Why: beta.\n", "beta", "beta.txt"),
      );
      ctx.writeOutcome(outcome({ summary: "derived alpha and beta" }));
      return fakeTurnResult(req);
    });
    const first = await runPm(runtime, {
      iteration: 1,
      state: derive([], []),
      cwd: root,
    });
    expect(first.status).toBe("done");

    // The architect revises the design under the unchanged heading; the turn
    // below touches no task file.
    fs.writeFileSync(planPath, plan("The revised design."), "utf8");
    const betaBefore = (await runtime.store.tasks.texts()).get("beta");
    expect(betaBefore).toContain("Unchanged text.");
    fake.script((req, ctx) => {
      ctx.writeOutcome(outcome({ summary: "nothing to derive" }));
      return fakeTurnResult(req);
    });
    const second = await runPm(runtime, {
      iteration: 1,
      state: derive(await runtime.store.listTasks(), []),
      cwd: root,
    });
    expect(second.status).toBe("done");
    const alpha = await runtime.store.readTask("alpha");
    expect(alpha?.body).toContain("The revised design.");
    expect(alpha?.body).not.toContain("The original design.");
    expect((await runtime.store.tasks.texts()).get("beta")).toBe(betaBefore);
  });
});
