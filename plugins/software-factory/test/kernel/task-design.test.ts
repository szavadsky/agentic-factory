import { describe, expect, it } from "bun:test";
import path from "node:path";
import {
  carryDesign,
  DESIGN_HEADING,
  designFileFindings,
  replaceTaskBody,
  resolveDesign,
  tasksGoalDir,
} from "../../src/kernel/task-design.js";
import { parseTaskFile, renderTaskFile } from "../../src/kernel/tasks.js";
import {
  carried,
  DESIGN_TEXT,
  designTask,
  FOLD,
  occurrences,
  PLAN,
} from "./task-design-helpers.js";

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
    // heading that names no id.
    const looseOnly = `## Concern about the retry window\n\nthe retry window drops head names\n\njudge whether it is valid; address it or report it invalid with evidence`;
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
    // heading that names no id.
    const removedLooseOnly = carryDesign(
      `${note}\n\n${DESIGN_HEADING}\n\n${DESIGN_TEXT}\n\n${looseOnly}`,
      "",
    );
    expect(removedLooseOnly.ok).toBe(false);
    if (!removedLooseOnly.ok) {
      expect(removedLooseOnly.reason).toMatch(/ambigu/i);
    }

    // (e) A shortened prefix excerpt whose only appended section,
    // after the retained prefix, has a heading that names no id.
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
      // A written excerpt outlives its heading.
      const written = {
        ...archivedTask,
        body: `${archivedTask.body}\n\n${DESIGN_HEADING}\n\nThe excerpt.`,
      };
      expect(
        await designFileFindings(
          [written],
          path.join("/nonexistent/goal", "tasks"),
        ),
      ).toEqual([]);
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
