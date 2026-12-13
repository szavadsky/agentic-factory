import { describe, expect, it } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  existingPlans,
  formatPlanDiff,
  formatPlanList,
  goalPlan,
  isPlanPath,
  milestoneAfterFindings,
  milestoneLimitFindings,
  planBullets,
  planMilestones,
  planMilestoneTexts,
  registeredPlans,
  resolvePlan,
  withoutBullets,
} from "../../src/kernel/plan-file.js";
import { makeTmp } from "../helpers/tmp.js";

const REGISTER = [
  "# Goal plan",
  "",
  "## Architect register",
  "",
  "- epic `auth` | architect `subarchitect` | plan `epics/auth.md` | scope `src/auth/**` | opened i2 | active",
  "- epic `billing` | architect `main` | plan `plan.md` | scope `src/billing/**` | opened i3 | active",
  "- epic `search` | architect `subarchitect` | plan `epics/search.md` | scope `src/search/**` | opened i1 | closed i4: folded into `auth`",
  "",
  "## Work",
  "",
  "- goal.docs — Document the goal.",
  "",
].join("\n");

function goalDir(): string {
  return makeTmp("plan-file-");
}

describe("plan resolver", () => {
  it("maps the goal and an epic to their plan files", () => {
    const dir = goalDir();
    try {
      expect(resolvePlan(dir, { kind: "goal" })).toEqual({
        scope: { kind: "goal" },
        rel: "plan.md",
        path: path.join(dir, "plan.md"),
      });
      expect(resolvePlan(dir, { kind: "epic", epic: "auth" })).toEqual({
        scope: { kind: "epic", epic: "auth" },
        rel: "epics/auth.md",
        path: path.join(dir, "epics/auth.md"),
      });
      expect(goalPlan(dir).rel).toBe("plan.md");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("registered plans", () => {
  it("lists the goal plan and every active subarchitect plan once", () => {
    const dir = goalDir();
    try {
      fs.writeFileSync(path.join(dir, "plan.md"), REGISTER, "utf8");
      const plans = registeredPlans(dir);
      expect(plans.map((plan) => plan.rel)).toEqual([
        "plan.md",
        "epics/auth.md",
      ]);
      // A main-owned epic plans in `plan.md`; a closed epic is history.
      expect(plans.some((plan) => plan.rel === "epics/billing.md")).toBe(false);
      expect(plans.some((plan) => plan.rel === "epics/search.md")).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("has one plan when the goal plan is absent or carries no register", () => {
    const dir = goalDir();
    try {
      expect(registeredPlans(dir).map((plan) => plan.rel)).toEqual(["plan.md"]);
      fs.writeFileSync(path.join(dir, "plan.md"), "# Plan\n\n- a — A.\n");
      expect(registeredPlans(dir).map((plan) => plan.rel)).toEqual(["plan.md"]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("canonicalizes an epic plan path from its epic id", () => {
    const dir = goalDir();
    try {
      fs.writeFileSync(
        path.join(dir, "plan.md"),
        "# Plan\n\n## Architect register\n\n- epic `auth` | architect `subarchitect` | plan `elsewhere/auth.md` | scope `src/auth/**` | opened i1 | active\n",
      );
      expect(registeredPlans(dir).map((plan) => plan.rel)).toEqual([
        "plan.md",
        "epics/auth.md",
      ]);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("plan list", () => {
  it("filters plans by existence and formats them for a prompt", () => {
    const dir = goalDir();
    try {
      const plans = [
        resolvePlan(dir, { kind: "goal" }),
        resolvePlan(dir, { kind: "epic", epic: "auth" }),
      ];
      fs.mkdirSync(path.join(dir, "epics"));
      fs.writeFileSync(plans[0]!.path, "# Plan\n");
      expect(existingPlans(plans).map((plan) => plan.rel)).toEqual(["plan.md"]);
      expect(formatPlanList(plans)).toBe(
        `- goal: ${plans[0]!.path}\n  - epic \`auth\`: ${plans[1]!.path}`,
      );
      expect(formatPlanList([])).toBe("- none");
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recognizes goal and epic plan paths, not a lookalike", () => {
    expect(isPlanPath("plan.md")).toBe(true);
    expect(isPlanPath("epics/auth.md")).toBe(true);
    expect(isPlanPath("epics/auth/plan.md")).toBe(false);
    expect(isPlanPath("tasks/plan.md")).toBe(false);
  });
});

describe("plan diff", () => {
  it("carries none on the first derived plan and states an unchanged plan", () => {
    const plan = {
      rel: "plan.md",
      text: "# Plan\n\n- alpha — Create alpha.\n",
    };
    expect(formatPlanDiff([plan], null)).toBe("none");
    expect(formatPlanDiff([plan], [plan])).toBe("empty (unchanged)");
  });

  it("keys added, changed and cancelled bullets by task slug", () => {
    const previous = {
      rel: "plan.md",
      text: "# Plan\n\n- alpha — Alpha v1.\n- gamma — Gamma.\n",
    };
    const current = {
      rel: "plan.md",
      text: "# Plan\n\n- alpha — Alpha v2.\n- beta — Beta new.\ncancelled: gamma — obsolete\n",
    };
    const diff = formatPlanDiff([current], [previous]);
    expect(diff).toContain("added:\n  - beta — Beta new.");
    expect(diff).toContain("changed:\n  - alpha — Alpha v2.");
    expect(diff).toContain("cancelled:\n  - gamma — obsolete");
  });

  it("reports a bullet removed without a cancellation line as cancelled", () => {
    const diff = formatPlanDiff(
      [{ rel: "plan.md", text: "# Plan\n\n- alpha — Alpha.\n" }],
      [
        {
          rel: "plan.md",
          text: "# Plan\n\n- alpha — Alpha.\n- beta — Beta.\n",
        },
      ],
    );
    expect(diff).toContain("cancelled:\n  - beta — removed");
  });

  it("leaves closed slugs and their cancellations out of the diff", () => {
    const previous = {
      rel: "plan.md",
      text: "# Plan\n\n- alpha — Alpha.\n",
    };
    const current = {
      rel: "plan.md",
      text: "# Plan\n\n- alpha — Alpha.\n- done — merged.\n- retired — cancelled.\n- new — New.\ncancelled: retired — obsolete\n",
    };
    const diff = formatPlanDiff(
      [current],
      [previous],
      new Set(["done", "retired"]),
    );
    expect(diff).toContain("added:\n  - new — New.");
    expect(diff).not.toContain("done");
    expect(diff).not.toContain("retired");
  });

  it("reports a bullet without a slug by its heading, not dropped", () => {
    const previous = {
      rel: "plan.md",
      text: "# Plan\n\n## Section One\n- alpha — Alpha.\n",
    };
    const current = {
      rel: "plan.md",
      text: "# Plan\n\n## Section One\n- alpha — Alpha.\n- Do something without a slug.\n",
    };
    const diff = formatPlanDiff([current], [previous]);
    expect(diff).toContain(
      'added:\n  - heading "Section One": - Do something without a slug.',
    );
  });
});

describe("plan diff across plans", () => {
  it("keys one slug across plans and reports a plan's removed bullet", () => {
    const previous = [
      { rel: "plan.md", text: "# Plan\n\n- alpha — Alpha.\n" },
      { rel: "epics/auth.md", text: "# Auth\n\n- beta — Beta.\n" },
    ];
    const current = [
      { rel: "plan.md", text: "# Plan\n" },
      {
        rel: "epics/auth.md",
        text: "# Auth\n\n- alpha — Alpha moved here.\n",
      },
    ];
    const diff = formatPlanDiff(current, previous);
    expect(diff).toContain("changed:\n  - alpha — Alpha moved here.");
    expect(diff).toContain("cancelled:\n  - beta — removed");
  });
});

describe("withoutBullets", () => {
  it("drops done bullets with their indented bodies", () => {
    const text =
      "# Plan\n\n- open — Open.\n  scope: keep.\n- done — Done.\n  scope: drop.\n  - nested: drop too.\n- next — Next.\n";
    expect(withoutBullets(text, new Set(["done"]))).toEqual(
      "# Plan\n\n- open — Open.\n  scope: keep.\n- next — Next.\n",
    );
  });
});

describe("planBullets", () => {
  it("yields the bare slug for plain, ticked and typed bullets", () => {
    const plan = [
      "- plain — Plain.",
      "- `ticked` — Ticked.",
      "- `typed` (spike) — Typed.",
      "- plaintyped (task) — Typed plain.",
      "  - nested — not a task.",
      "- `merged` — merged.",
    ].join("\n");
    expect([...planBullets(plan).keys()]).toEqual([
      "plain",
      "ticked",
      "typed",
      "plaintyped",
      "merged",
    ]);
    expect(planBullets(plan).get("typed")?.line).toBe(3);
  });

  it("drops lines that are not bullets", () => {
    expect(planBullets("Prose `x` — mention.\n- no dash here\n").size).toBe(0);
  });
});

describe("planMilestones", () => {
  it("reads `## <slug> — <title>` sections and ignores other headings and bullets", () => {
    const plan = [
      "## Milestone 1",
      "## m1-shape — Plan shape",
      "- done: it works",
      "### nested-slug — not a milestone",
      "## `m2` — Second",
      "- bullet-slug — Not a milestone.",
      "## m1-shape — duplicate heading",
    ].join("\n");
    expect([...planMilestones(plan).values()]).toEqual([
      { slug: "m1-shape", title: "Plan shape", line: 2, after: [] },
      { slug: "m2", title: "Second", line: 5, after: [] },
    ]);
  });

  it("finds none in a bullet-only plan", () => {
    expect(planMilestones("## M1\n\n- alpha — Do alpha.\n").size).toBe(0);
  });

  it("extracts milestone body limits while ignoring fences, task bullets, and duplicates", () => {
    const plan = [
      "## m1-shape — Plan shape",
      "- done: it works",
      "- limits: keep old API — live callers depend on it",
      "limits: max 2 calls — preference",
      "```markdown",
      "## fenced — ignored",
      "- limits: inside fence — ignored",
      "```",
      "- alpha — Implement alpha.",
      "  - limits: nested in bullet — ignored",
      "## m2 — No limits",
      "- done: simple",
      "## m1-shape — duplicate heading",
      "- limits: duplicate — ignored",
    ].join("\n");
    expect([...planMilestones(plan).values()]).toEqual([
      {
        slug: "m1-shape",
        title: "Plan shape",
        line: 1,
        after: [],
        limits: [
          "keep old API — live callers depend on it",
          "max 2 calls — preference",
        ],
      },
      { slug: "m2", title: "No limits", line: 11, after: [] },
    ]);
  });
});

describe("planMilestoneTexts", () => {
  it("ignores a fenced milestone heading, excludes fenced lines, and keeps post-fence body", () => {
    const plan = [
      "## m1 — First",
      "before fence",
      "```markdown",
      "## m2 — phantom",
      "fenced line",
      "```",
      "after fence",
    ].join("\n");
    const texts = planMilestoneTexts(plan);
    expect(texts.has("m2")).toBe(false);
    const m1 = texts.get("m1")?.text ?? "";
    expect(m1).toContain("before fence");
    expect(m1).not.toContain("fenced line");
    expect(m1).not.toContain("phantom");
    expect(m1).toContain("after fence");
  });
});

describe("milestoneLimitFindings", () => {
  it("flags milestone limits without an em-dash reason and accepts any reason", () => {
    const reasonless = [
      "# Plan",
      "",
      "## m1-shape — Shape",
      "",
      "- done: shaped",
      "- limits: keep old API",
      "limits: max 2 calls",
      "- limits: no foo —   ",
      "- limits: — missing limit",
    ].join("\n");
    expect(milestoneLimitFindings(reasonless)).toEqual([
      'plan.md:6: milestone "m1-shape" `limits:` entry has no `— <reason>`',
      'plan.md:7: milestone "m1-shape" `limits:` entry has no `— <reason>`',
      'plan.md:8: milestone "m1-shape" `limits:` entry has no `— <reason>`',
      'plan.md:9: milestone "m1-shape" `limits:` entry has no `— <reason>`',
    ]);

    const reasoned = [
      "# Plan",
      "",
      "## m1-shape — Shape",
      "",
      "- done: shaped",
      "- limits: keep old API — live callers depend on it",
      "limits: max 2 calls — preference",
    ].join("\n");
    expect(milestoneLimitFindings(reasoned)).toEqual([]);
  });

  it("ignores limits outside milestones, in code fences, and inside task bullets", () => {
    const plan = [
      "limits: top-level prose",
      "",
      "## Design",
      "",
      "- limits: in non-milestone heading",
      "",
      "## m1-shape — Shape",
      "",
      "```markdown",
      "- limits: inside code fence",
      "```",
      "",
      "- alpha — Implement alpha.",
      "  - limits: nested inside a task bullet",
      "",
      "Prose mentions limits: mid-line.",
    ].join("\n");
    expect(milestoneLimitFindings(plan)).toEqual([]);
  });
});

describe("planMilestones after", () => {
  it("parses after: lines per milestone and leaves absent ones empty", () => {
    const milestones = planMilestones(
      [
        "## a-one — One",
        "- done: x",
        "## b-two — Two",
        "- after: a-one, `c-three`",
        "- slug — a bullet",
        "  - after: ignored-sub-line",
        "## c-three — Three",
        "",
      ].join("\n"),
    );
    expect(milestones.get("a-one")?.after).toEqual([]);
    expect(milestones.get("b-two")?.after).toEqual(["a-one", "c-three"]);
    expect(milestones.get("c-three")?.after).toEqual([]);
  });
});

describe("milestoneAfterFindings", () => {
  it("flags after: targets not in the plan and accepts known targets in any order", () => {
    const unknown = [
      "# Plan",
      "",
      "## m1-shape — Shape",
      "- after: m2-build, `m9-typo`",
      "",
      "## m2-build — Build",
      "- after: m1-shape",
      "after: m8-ghost",
    ].join("\n");
    expect(milestoneAfterFindings(unknown)).toEqual([
      'plan.md:4: milestone "m1-shape" `after:` names unknown milestone "m9-typo"',
      'plan.md:8: milestone "m2-build" `after:` names unknown milestone "m8-ghost"',
    ]);

    const clean = [
      "# Plan",
      "",
      "## m1-shape — Shape",
      "- after: m2-build",
      "",
      "## m2-build — Build",
      "- after:",
    ].join("\n");
    expect(milestoneAfterFindings(clean)).toEqual([]);
  });

  it("ignores after: outside milestones, in code fences, and inside task bullets", () => {
    const plan = [
      "- after: top-level",
      "",
      "## Design",
      "",
      "- after: in-non-milestone",
      "",
      "## m1-shape — Shape",
      "",
      "```markdown",
      "- after: fenced-ghost",
      "```",
      "",
      "- alpha — Implement alpha.",
      "  - after: nested-in-bullet",
    ].join("\n");
    expect(milestoneAfterFindings(plan)).toEqual([]);
  });
});
