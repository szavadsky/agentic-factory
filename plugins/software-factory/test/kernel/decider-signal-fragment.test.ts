import { describe, expect, it } from "bun:test";
import { builtinPrompts } from "../../src/kernel/prompts.js";
import { promptVars } from "../../src/kernel/flow-context-vars.js";
import {
  DECIDER_FRAGMENT_KEYS,
  deciderSignalFragment,
  deciderSignalKey,
  deciderVerdictFragment,
} from "../../src/kernel/decider-fragments.js";
import type {
  CauseKind,
  FlowDefinition,
  KernelRuntime,
  PendingSignal,
  TaskFile,
} from "../../src/kernel/types.js";

const flow = {
  steps: [{ id: "decide", prompt: "decider", alias: "reviewer" }],
} as unknown as FlowDefinition;

function runtime(): KernelRuntime {
  return {
    prompts: builtinPrompts(),
    store: {
      goalDir: "/nowhere",
      pathOf: () => "/nowhere/class.yaml",
      tasks: { path: (slug: string) => `/tasks/${slug}.md` },
      records: { checksLog: () => "/logs/checks" },
    },
    configs: {
      repo: { setup: [], gates: [] },
      process: { taskTypes: {} },
    },
  } as unknown as KernelRuntime;
}

function renderDecider(signal: PendingSignal | undefined): string {
  const vars = promptVars(
    runtime(),
    { slug: "a", kind: "development" } as TaskFile,
    "/wt",
    [],
    1,
    flow,
    { pendingSignal: signal } as never,
    "decide",
  );
  const filled: Record<string, string> = { ...vars };
  for (const name of builtinPrompts().placeholders("decider")) {
    filled[name] ??= `x-${name}`;
  }
  filled.last_call = "false";
  return builtinPrompts().render("decider", filled);
}

/** The glossary and verdict text the key's own fragments render. */
function ownFragments(key: string): string[] {
  const lib = builtinPrompts();
  const signal = lib.render(deciderSignalFragment(key), {}).trim();
  const verdictFile = `decider-verdict-${key}`;
  const verdict =
    verdictFile === "decider-verdict-change-requests-exhausted"
      ? lib.render("decider-verdict-round-limit", {}).trim()
      : lib.render(verdictFile, {}).trim();
  return [signal, verdict];
}

/** Verdict keys sharing one rendered outcome text. */
function sharedVerdict(key: string, other: string): boolean {
  const groups = [
    [
      "empty-diff",
      "round-limit",
      "change-requests-exhausted",
      "no-progress",
      "invalid-outcome",
    ],
    ["infra-repeat", "overflow"],
    ["gates-merge", "conflict"],
  ];
  return groups.some((group) => group.includes(key) && group.includes(other));
}

describe("decider signal fragments", () => {
  const signals: Array<{ signal: PendingSignal; key: string }> = [
    {
      signal: {
        kind: "empty-diff",
        evidence: "implement r1 committed no changes",
      },
      key: "empty-diff",
    },
    {
      signal: {
        kind: "round-limit",
        evidence: 'after verdict "none" (2 calls)',
      },
      key: "round-limit",
    },
    {
      signal: {
        kind: "change-requests-exhausted",
        evidence: 'after verdict "changes" (3 calls)',
      },
      key: "change-requests-exhausted",
    },
    {
      signal: {
        kind: "gates",
        evidence: "task checks red after 1 fix turn: typecheck",
      },
      key: "gates-task",
    },
    {
      signal: {
        kind: "gates",
        evidence: "merge gates red after the gate fix: typecheck",
      },
      key: "gates-merge",
    },
    {
      signal: {
        kind: "infra-repeat",
        evidence: "implement reported crash twice",
      },
      key: "infra-repeat",
    },
    {
      signal: {
        kind: "conflict",
        evidence: "the merge conflicted again: a.ts",
      },
      key: "conflict",
    },
    {
      signal: {
        kind: "no-progress",
        evidence: "implement r2 repeats r1 (abcd1234)",
      },
      key: "no-progress",
    },
    {
      signal: { kind: "overflow", evidence: "overflow in implement" },
      key: "overflow",
    },
    {
      signal: {
        kind: "invalid-outcome",
        evidence: "changes on the last review call: try again",
      },
      key: "invalid-outcome",
    },
  ];

  it("selects the pending signal's key, splitting the two gates evidence shapes", () => {
    for (const { signal, key } of signals) {
      expect(deciderSignalKey(signal.kind, signal.evidence)).toBe(key);
    }
    expect(deciderSignalKey(undefined, undefined)).toBe("");
    expect(deciderSignalKey("note" as CauseKind, "a note")).toBe("");
  });

  it("renders only the pending signal's glossary line and verdict text", () => {
    for (const { signal, key } of signals) {
      const text = renderDecider(signal);
      const decisionAt = text.indexOf("## Decision");
      const signalBlock = text.slice(0, decisionAt);
      const decisionBlock = text.slice(decisionAt);
      for (const own of ownFragments(key)) {
        expect(signalBlock.includes(own) || decisionBlock.includes(own)).toBe(
          true,
        );
      }
      for (const other of DECIDER_FRAGMENT_KEYS.filter((k) => k !== key)) {
        const [otherSignal, otherVerdict] = ownFragments(other);
        // The round-limit pair shares one glossary line by design.
        const sharedSignal =
          (key === "round-limit" && other === "change-requests-exhausted") ||
          (key === "change-requests-exhausted" && other === "round-limit");
        if (!sharedSignal) expect(text).not.toContain(otherSignal!);
        if (!sharedVerdict(key, other))
          expect(text).not.toContain(otherVerdict!);
      }
    }
  });

  it("renders no signal fragment without a pending signal", () => {
    const text = renderDecider(undefined);
    for (const key of DECIDER_FRAGMENT_KEYS) {
      for (const fragment of ownFragments(key)) {
        expect(text).not.toContain(fragment);
      }
    }
  });

  it("keeps the shared decision contract on every signal", () => {
    for (const { signal } of signals) {
      const text = renderDecider(signal);
      expect(text).toContain("Put the numbered ask in the summary");
      expect(text).toContain("Record any risk you accept as a concern.");
      expect(text).toContain("The verdict applies to the branch as it stands");
    }
  });
});
