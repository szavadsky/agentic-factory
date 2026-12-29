import { describe, expect, it } from "bun:test";
import { promptVars } from "../../src/kernel/flow-context-vars.js";
import { builtinPrompts } from "../../src/kernel/prompts.js";
import {
  STOPPED_TASK_SETTLER_FRAGMENT_KEYS,
  stoppedTaskSettlerSignalKey,
} from "../../src/kernel/stopped-task-settler-fragments.js";
import type {
  CauseKind,
  FlowDefinition,
  KernelRuntime,
  PendingSignal,
  TaskFile,
} from "../../src/kernel/types.js";

const flow = {
  steps: [
    {
      id: "stopped-task-settler",
      prompt: "stopped-task-settler",
      alias: "reviewer",
    },
  ],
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

function renderSettler(signal: PendingSignal | undefined): string {
  const vars = promptVars(
    runtime(),
    { slug: "a", kind: "development" } as TaskFile,
    "/wt",
    [],
    1,
    flow,
    { pendingSignal: signal } as never,
    "stopped-task-settler",
  );
  const filled: Record<string, string> = { ...vars };
  for (const name of builtinPrompts().placeholders("stopped-task-settler")) {
    filled[name] ??= `x-${name}`;
  }
  filled.last_call = "false";
  return builtinPrompts().render("stopped-task-settler", filled);
}

/** Rendered fragments per key, memoized: the renders-only test would otherwise re-render every fragment for every signal. */
const ownCache = new Map<string, string[]>();

/** The glossary and verdict text the key's own fragments render. */
function ownFragments(key: string): string[] {
  const cached = ownCache.get(key);
  if (cached) return cached;
  const lib = builtinPrompts();
  const signal = lib
    .render(`include/stopped-task-settler/signal/${key}`, {})
    .trim();
  const verdict = lib
    .render(`include/stopped-task-settler/verdict/${key}`, {})
    .trim();
  const fragments = [signal, verdict];
  ownCache.set(key, fragments);
  return fragments;
}

/** Verdict keys sharing one rendered outcome text. */
function sharedVerdict(key: string, other: string): boolean {
  const groups = [
    ["empty-diff", "change-requests-exhausted", "invalid-outcome"],
    ["infra", "overflow"],
    ["gates-merge", "conflict", "merge-failed"],
  ];
  return groups.some((group) => group.includes(key) && group.includes(other));
}

describe("settler signal fragments", () => {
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
        kind: "infra",
        evidence: "implement reported crash twice",
      },
      key: "infra",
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
        kind: "conflict",
        evidence:
          "branch sync refused: refusing to merge a worktree with files with conflict markers: clash.txt",
      },
      key: "sync-refused",
    },
    {
      signal: {
        kind: "merge-failed",
        evidence: "merge-failed: landing refused",
      },
      key: "merge-failed",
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
    {
      signal: {
        kind: "merge-failed",
        evidence: "merge-failed: branch does not exist",
      },
      key: "merge-failed",
    },
    {
      signal: {
        kind: "verdict-edit",
        evidence: "verdict turn review seq 3 changed the tree",
      },
      key: "verdict-edit",
    },
  ];

  it("selects the pending signal's key, splitting the two gates evidence shapes", () => {
    for (const { signal, key } of signals) {
      expect(stoppedTaskSettlerSignalKey(signal.kind, signal.evidence)).toBe(
        key,
      );
    }
    expect(stoppedTaskSettlerSignalKey(undefined, undefined)).toBe("");
    expect(stoppedTaskSettlerSignalKey("note" as CauseKind, "a note")).toBe("");
  });

  it("renders only the pending signal's glossary line and verdict text", () => {
    for (const { signal, key } of signals) {
      const text = renderSettler(signal);
      const decisionAt = text.indexOf("## Decision");
      const signalBlock = text.slice(0, decisionAt);
      const decisionBlock = text.slice(decisionAt);
      for (const own of ownFragments(key)) {
        expect(signalBlock.includes(own) || decisionBlock.includes(own)).toBe(
          true,
        );
      }
      for (const other of STOPPED_TASK_SETTLER_FRAGMENT_KEYS.filter(
        (k) => k !== key,
      )) {
        const [otherSignal, otherVerdict] = ownFragments(other);
        expect(text).not.toContain(otherSignal!);
        if (!sharedVerdict(key, other))
          expect(text).not.toContain(otherVerdict!);
      }
    }
  });

  it("renders no signal fragment without a pending signal", () => {
    const text = renderSettler(undefined);
    for (const key of STOPPED_TASK_SETTLER_FRAGMENT_KEYS) {
      for (const fragment of ownFragments(key)) {
        expect(text).not.toContain(fragment);
      }
    }
  });
});
