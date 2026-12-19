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
import {
  pmSetup,
  pmWriteTaskText,
  readTaskFile,
  taskFilePath,
} from "./pm-reconciliation-helpers.js";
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

const FOLD = `## Concern c-96e10a1de8 (folded by the PM; risk, architect; raised by alpha review r1)\n\nthe retry window drops head names\n\njudge whether it is valid; address it or report it invalid with evidence`;

function carried(body: string, extracted: string): string {
  const result = carryDesign(body, extracted);
  if (!result.ok) {
    throw new Error(result.reason);
  }
  return result.text;
}

function occurrences(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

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
    const once = carried(note, DESIGN_TEXT);
    expect(once).toBe(`${note}\n\n${DESIGN_HEADING}\n\n${DESIGN_TEXT}`);
    expect(carried(once, DESIGN_TEXT)).toBe(once);
    expect(carried(once, "## Design\n\nNew text.")).toBe(
      `${note}\n\n${DESIGN_HEADING}\n\n## Design\n\nNew text.`,
    );
  });

  it("preserves PM sections appended after the kernel design block", () => {
    const note = "Why: alpha.";
    const fold = FOLD;
    const withFold = `${note}\n\n${DESIGN_HEADING}\n\n${DESIGN_TEXT}\n\n${fold}`;
    expect(carried(withFold, DESIGN_TEXT)).toBe(withFold);
    const revised = "## Design\n\nNew text.";
    expect(carried(withFold, revised)).toBe(
      `${note}\n\n${DESIGN_HEADING}\n\n${revised}\n\n${fold}`,
    );
    const longer = "## Design\n\nNew text and more.";
    expect(
      carried(
        `${note}\n\n${DESIGN_HEADING}\n\n${longer}\n\n${fold}`,
        "## Design\n\nNew text",
      ),
    ).toBe(`${note}\n\n${DESIGN_HEADING}\n\n## Design\n\nNew text\n\n${fold}`);
  });

  it("retains appended folds through shortened, lengthened and removed excerpts, once", () => {
    const note = "Why: alpha.";
    const foldHeading = FOLD.split("\n")[0]!;
    const validityAsk =
      "judge whether it is valid; address it or report it invalid with evidence";
    const withFold = `${note}\n\n${DESIGN_HEADING}\n\n${DESIGN_TEXT}\n\n${FOLD}`;

    // Whole-line shortening: the old two-line design is replaced by its
    // first line only, dropping the stale second line but keeping the fold.
    const oldTwoLine = "## Design\n\nNew text.\nStale second line.";
    const withOldTwoLine = `${note}\n\n${DESIGN_HEADING}\n\n${oldTwoLine}\n\n${FOLD}`;
    const shortenedToFirstLine = carried(withOldTwoLine, "## Design");
    expect(shortenedToFirstLine).toBe(
      `${note}\n\n${DESIGN_HEADING}\n\n## Design\n\n${FOLD}`,
    );
    expect(shortenedToFirstLine).not.toContain("Stale second line.");
    const shortened = carried(withOldTwoLine, "## Design\n\nNew text.");
    expect(shortened).toBe(
      `${note}\n\n${DESIGN_HEADING}\n\n## Design\n\nNew text.\n\n${FOLD}`,
    );
    expect(shortened).not.toContain("Stale second line.");

    // Lengthening: a short design already in the body is replaced by a
    // longer extracted excerpt, keeping the fold after it.
    const shortBody = `${note}\n\n${DESIGN_HEADING}\n\n## Design\n\nNew text\n\n${FOLD}`;
    const longerExtracted = "## Design\n\nNew text and more.";
    const lengthened = carried(shortBody, longerExtracted);
    expect(lengthened).toBe(
      `${note}\n\n${DESIGN_HEADING}\n\n${longerExtracted}\n\n${FOLD}`,
    );

    // Removed excerpt: the design block goes away, the fold stays.
    const removed = carried(withFold, "");
    expect(removed).toBe(`${note}\n\n${FOLD}`);
    expect(removed).not.toContain(DESIGN_HEADING);
    const removedNoFold = carried(
      `${note}\n\n${DESIGN_HEADING}\n\n${DESIGN_TEXT}`,
      "",
    );
    expect(removedNoFold).toBe(note);

    // Re-carrying each result with the same extracted text is a byte-for-byte
    // no-op, and the fold (heading and validity ask) appears exactly once.
    for (const [result, extracted] of [
      [shortenedToFirstLine, "## Design"],
      [shortened, "## Design\n\nNew text."],
      [lengthened, longerExtracted],
      [removed, ""],
    ] as const) {
      expect(carried(result, extracted)).toBe(result);
      expect(occurrences(result, foldHeading)).toBe(1);
      expect(occurrences(result, validityAsk)).toBe(1);
    }
    expect(carried(removedNoFold, "")).toBe(removedNoFold);

    // A loose heading after the canonical fold is part of the kept
    // tail: everything from the canonical fold onward survives a
    // replaced excerpt, with both sections appearing exactly once.
    const looseAfterFold = "## Concern handling\n\nHandled somehow.";
    const withLooseAfterFold = `${note}\n\n${DESIGN_HEADING}\n\n${DESIGN_TEXT}\n\n${FOLD}\n\n${looseAfterFold}`;
    const replacedWithLooseAfterFold = carried(
      withLooseAfterFold,
      "## Design\n\nNew text.",
    );
    expect(replacedWithLooseAfterFold).toBe(
      `${note}\n\n${DESIGN_HEADING}\n\n## Design\n\nNew text.\n\n${FOLD}\n\n${looseAfterFold}`,
    );
    expect(occurrences(replacedWithLooseAfterFold, foldHeading)).toBe(1);
    expect(occurrences(replacedWithLooseAfterFold, validityAsk)).toBe(1);
    expect(occurrences(replacedWithLooseAfterFold, looseAfterFold)).toBe(1);
    expect(carried(replacedWithLooseAfterFold, "## Design\n\nNew text.")).toBe(
      replacedWithLooseAfterFold,
    );
  });

  it("refuses to guess the boundary when a loose fold heading makes ownership ambiguous", () => {
    const note = "Why: alpha.";

    // (a) A replaced excerpt whose only appended section has a
    // non-canonical fold heading.
    const looseOnly = `## Concern c-123 (risk, architect)\n\nthe retry window drops head names\n\njudge whether it is valid; address it or report it invalid with evidence`;
    const replacedLooseOnly = carryDesign(
      `${note}\n\n${DESIGN_HEADING}\n\n${DESIGN_TEXT}\n\n${looseOnly}`,
      "## Design\n\nNew text.",
    );
    expect(replacedLooseOnly.ok).toBe(false);
    if (!replacedLooseOnly.ok) {
      expect(replacedLooseOnly.reason).toMatch(/ambigu/i);
    }

    // (b) A replaced excerpt where a loose heading sits inside the old
    // design text, before a canonical fold.
    const looseInsideDesign = `${note}\n\n${DESIGN_HEADING}\n\n${DESIGN_TEXT}\n\n## Concern handling\n\nHow concerns are handled.\n\n${FOLD}`;
    const replacedLooseInside = carryDesign(
      looseInsideDesign,
      "## Design\n\nNew text.",
    );
    expect(replacedLooseInside.ok).toBe(false);
    if (!replacedLooseInside.ok) {
      expect(replacedLooseInside.reason).toMatch(/ambigu/i);
    }

    // (c) A shortened excerpt where a loose heading sits in the stale
    // segment (after the retained prefix), before a canonical fold.
    const looseInStale = `${note}\n\n${DESIGN_HEADING}\n\n## Design\n\nNew text and more.\n\n## Concern handling\n\nHandled somehow.\n\n${FOLD}`;
    const shortenedLooseInStale = carryDesign(
      looseInStale,
      "## Design\n\nNew text",
    );
    expect(shortenedLooseInStale.ok).toBe(false);
    if (!shortenedLooseInStale.ok) {
      expect(shortenedLooseInStale.reason).toMatch(/ambigu/i);
    }

    // (d) A removed excerpt whose only appended section has a
    // non-canonical fold heading.
    const removedLooseOnly = carryDesign(
      `${note}\n\n${DESIGN_HEADING}\n\n${DESIGN_TEXT}\n\n${looseOnly}`,
      "",
    );
    expect(removedLooseOnly.ok).toBe(false);
    if (!removedLooseOnly.ok) {
      expect(removedLooseOnly.reason).toMatch(/ambigu/i);
    }

    // (e) A shortened prefix excerpt whose only appended section,
    // after the retained prefix, has a non-canonical fold heading.
    const shortenedPrefixLooseOnly = carryDesign(
      `${note}\n\n${DESIGN_HEADING}\n\n## Design\n\nNew text and more.\n\n${looseOnly}`,
      "## Design\n\nNew text",
    );
    expect(shortenedPrefixLooseOnly.ok).toBe(false);
    if (!shortenedPrefixLooseOnly.ok) {
      expect(shortenedPrefixLooseOnly.reason).toMatch(/ambigu/i);
    }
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

describe("design refresh refuses ambiguous ownership", () => {
  it("refuses a headless appended fold in shortened, replaced and removed excerpts", () => {
    const note = "Why: alpha.";
    const ask =
      "judge whether it is valid; address it or report it invalid with evidence";
    // Validity-ask-bearing but no heading; foldBriefFindings accepts
    // this form, so refresh must not silently drop it.
    const headless = `Folded c-123: the retry window drops head names. ${ask}.`;

    const replaced = carryDesign(
      `${note}\n\n${DESIGN_HEADING}\n\n${DESIGN_TEXT}\n\n${headless}`,
      "## Design\n\nNew text.",
    );
    expect(replaced.ok).toBe(false);
    if (!replaced.ok) {
      expect(replaced.reason).toMatch(/ambigu/i);
    }

    const shortened = carryDesign(
      `${note}\n\n${DESIGN_HEADING}\n\n## Design\n\nNew text and more.\n\n${headless}`,
      "## Design\n\nNew text",
    );
    expect(shortened.ok).toBe(false);
    if (!shortened.ok) {
      expect(shortened.reason).toMatch(/ambigu/i);
    }

    const removed = carryDesign(
      `${note}\n\n${DESIGN_HEADING}\n\n${DESIGN_TEXT}\n\n${headless}`,
      "",
    );
    expect(removed.ok).toBe(false);
    if (!removed.ok) {
      expect(removed.reason).toMatch(/ambigu/i);
    }

    // Marker-only (no ask): still ambiguous ownership.
    const markerOnly = carryDesign(
      `${note}\n\n${DESIGN_HEADING}\n\n${DESIGN_TEXT}\n\nFolded c-123: the retry window drops head names.`,
      "## Design\n\nNew text.",
    );
    expect(markerOnly.ok).toBe(false);
    if (!markerOnly.ok) {
      expect(markerOnly.reason).toMatch(/ambigu/i);
    }

    // Control unchanged: canonical FOLD after design still carries.
    expect(
      carryDesign(
        `${note}\n\n${DESIGN_HEADING}\n\n${DESIGN_TEXT}\n\n${FOLD}`,
        "## Design\n\nNew text.",
      ).ok,
    ).toBe(true);
  });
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

  it("keeps a folded section once when a plan edit shortens the excerpt", async () => {
    const { root, runtime, fake, planPath } = await pmSetup();
    const plan = (design: string) =>
      `# Plan\n\n## Design\n\n${design}\n\n## alpha\nCreate alpha.txt.\n`;
    const originalDesign =
      "## Design\n\nThe original design.\nStale remainder line.";
    const shortenedDesign = "## Design\n\nThe original design.";
    fs.writeFileSync(
      planPath,
      plan("The original design.\nStale remainder line."),
      "utf8",
    );
    fake.script((req, ctx) => {
      pmWriteTaskText(
        runtime,
        designTask(
          "Design",
          `Why: alpha.\n\n${DESIGN_HEADING}\n\n${originalDesign}\n\n${FOLD}`,
        ),
      );
      ctx.writeOutcome(outcome({ summary: "derived alpha" }));
      return fakeTurnResult(req);
    });
    const first = await runPm(runtime, {
      iteration: 1,
      state: derive([], []),
      cwd: root,
    });
    expect(first.status).toBe("done");

    // The excerpt is shortened between turns; the next turn touches no
    // task file itself.
    fs.writeFileSync(planPath, plan("The original design."), "utf8");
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
    expect(alpha?.body).toContain(shortenedDesign);
    expect(alpha?.body).not.toContain("Stale remainder line.");
    expect(occurrences(alpha!.body, FOLD)).toBe(1);
    expect(occurrences(alpha!.body, FOLD.split("\n")[0]!)).toBe(1);
  });

  it("drops the design block but keeps the fold when the selectors are removed", async () => {
    const { root, runtime, fake, planPath } = await pmSetup();
    fs.writeFileSync(
      planPath,
      `# Plan\n\n${DESIGN_TEXT}\n\n## alpha\nCreate alpha.txt.\n`,
      "utf8",
    );
    fake.script((req, ctx) => {
      pmWriteTaskText(
        runtime,
        designTask(
          "Design",
          `Why: alpha.\n\n${DESIGN_HEADING}\n\n${DESIGN_TEXT}\n\n${FOLD}`,
        ),
      );
      ctx.writeOutcome(outcome({ summary: "derived alpha" }));
      return fakeTurnResult(req);
    });
    const first = await runPm(runtime, {
      iteration: 1,
      state: derive([], []),
      cwd: root,
    });
    expect(first.status).toBe("done");
    const derived = await runtime.store.readTask("alpha");
    expect(derived?.body).toContain(DESIGN_HEADING);
    expect(derived?.body).toContain(FOLD);

    fake.script((req, ctx) => {
      const before = readTaskFile(runtime, "alpha");
      expect(before.body).toContain(FOLD);
      const raw = fs.readFileSync(taskFilePath(runtime, "alpha"), "utf8");
      const withoutSelectors = raw.replace('design: ["Design"]\n', "");
      expect(withoutSelectors).not.toContain("design:");
      pmWriteTaskText(runtime, withoutSelectors);
      ctx.writeOutcome(outcome({ summary: "removed the design selectors" }));
      return fakeTurnResult(req);
    });
    const second = await runPm(runtime, {
      iteration: 1,
      state: derive(await runtime.store.listTasks(), []),
      cwd: root,
    });
    expect(second.status).toBe("done");
    const alpha = await runtime.store.readTask("alpha");
    expect(alpha?.body).not.toContain(DESIGN_HEADING);
    expect(alpha?.body).not.toContain(
      "The chosen design is extraction, not paraphrase.",
    );
    expect(occurrences(alpha!.body, FOLD)).toBe(1);
  });

  it("leaves an ambiguous design block unchanged for PM repair, then refreshes it", async () => {
    const { root, runtime, fake, planPath } = await pmSetup();
    const plan = (design: string) =>
      `# Plan\n\n## Design\n\n${design}\n\n## alpha\nCreate alpha.txt.\n`;
    fs.writeFileSync(planPath, plan("The revised design."), "utf8");
    const looseHeading = "## Concern c-96e10a1de8 (risk, architect)";
    const looseFold = `${looseHeading}\n\nthe retry window drops head names\n\njudge whether it is valid; address it or report it invalid with evidence`;
    const originalDesign = "## Design\n\nThe original design.";
    fake.script((req, ctx) => {
      pmWriteTaskText(
        runtime,
        designTask(
          "Design",
          `Why: alpha.\n\n${DESIGN_HEADING}\n\n${originalDesign}\n\n${looseFold}`,
        ),
      );
      ctx.writeOutcome(outcome({ summary: "derived alpha" }));
      return fakeTurnResult(req);
    });
    let repairPrompt = "";
    fake.script((req, ctx) => {
      repairPrompt = promptWithMap(req);
      pmWriteTaskText(
        runtime,
        designTask(
          "Design",
          `Why: alpha.\n\n${DESIGN_HEADING}\n\n${originalDesign}\n\n${FOLD}`,
        ),
      );
      ctx.writeOutcome(
        outcome({ summary: "canonicalized the folded concern heading" }),
      );
      return fakeTurnResult(req);
    });
    const result = await runPm(runtime, {
      iteration: 1,
      state: derive([], []),
      cwd: root,
    });
    expect(repairPrompt).toContain('task "alpha"');
    expect(repairPrompt).toMatch(/design refresh skipped/i);
    expect(repairPrompt).toMatch(/ambiguous/i);
    expect(result.status).toBe("done");
    const alpha = await runtime.store.readTask("alpha");
    expect(alpha?.body).toContain("The revised design.");
    expect(alpha?.body).not.toContain("The original design.");
    expect(alpha?.body).not.toContain(looseHeading);
    expect(occurrences(alpha!.body, FOLD)).toBe(1);
    expect(
      occurrences(
        alpha!.body,
        "judge whether it is valid; address it or report it invalid with evidence",
      ),
    ).toBe(1);
  });
});
