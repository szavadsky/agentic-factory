import { expect } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { FakeHarness, fakeTurnResult } from "../../src/harness/fake/index.js";
import { contextPackRelPath } from "../../src/kernel/context-pack.js";
import { derive } from "../../src/kernel/derive.js";
import { runFront } from "../../src/kernel/front.js";
import { infraPath } from "../../src/kernel/infra.js";
import type { KernelRuntime, State } from "../../src/kernel/types.js";
import { makeRuntime, setupFlowRepo, whenTurn } from "./s2-helpers.js";
import { outcome as outcomeOf } from "./test-env.js";

export const INFRA_STEP = {
  ingestion: [
    { id: "branch" },
    { id: "front" },
    { id: "infra", prompt: "infra", alias: "pm" },
  ],
};

export const DISCOVERED = `gates:
  - name: unit
    command: test -f README.md
    tier: fast
    status: green
  - name: lint
    command: test -f missing.txt
    tier: fast
    status: red
    flaky: true
    notes: failed on a timeout,
      then passed on the same tree
`;

/** A bigger front that writes the pack and the class the boundary reads. */
export function biggerFront(goalDir: string) {
  return (
    req: Parameters<FakeHarness["turn"]>[0],
    ctx: { writeOutcome(v: unknown): void },
  ) => {
    const pack = path.join(goalDir, contextPackRelPath(1));
    fs.mkdirSync(path.dirname(pack), { recursive: true });
    fs.writeFileSync(pack, "# Front pack\n\nthe goal index\n", "utf8");
    fs.writeFileSync(
      path.join(goalDir, "class.yaml"),
      "class: bigger\n",
      "utf8",
    );
    ctx.writeOutcome(outcomeOf({ summary: "classified bigger" }));
    return Promise.resolve(fakeTurnResult(req));
  };
}

/** An infra turn whose whole output is the YAML it writes. */
export function infraTurn(goalDir: string, text: string | null) {
  return (
    req: Parameters<FakeHarness["turn"]>[0],
    ctx: { writeOutcome(v: unknown): void },
  ) => {
    expect(req.prompt).toContain("You are the infra agent");
    if (text !== null) fs.writeFileSync(infraPath(goalDir), text, "utf8");
    ctx.writeOutcome(outcomeOf({ summary: "gates reported" }));
    return Promise.resolve(fakeTurnResult(req));
  };
}

export async function emptyState(runtime: KernelRuntime): Promise<State> {
  return derive([], [], runtime.configs.process.flows);
}

export async function runBiggerFront(opts: {
  gates?: { id: string; command: string }[];
  infra: string | null;
}) {
  const { repo, goalDir, goal } = setupFlowRepo({
    process: INFRA_STEP,
    classYaml: null,
    gates: opts.gates ?? [],
  });
  // An annotated intent keeps these turns on infra, not slug triage.
  fs.writeFileSync(
    path.join(goalDir, "intent.md"),
    "# Goal\n\n[[Demo]] Test goal.\n",
    "utf8",
  );
  const harness = new FakeHarness({ id: "fake" });
  harness.script(biggerFront(goalDir), { when: whenTurn({ step: "front" }) });
  harness.script(infraTurn(goalDir, opts.infra), {
    when: whenTurn({ step: "infra" }),
  });
  const runtime = await makeRuntime(repo, goal, { fake: harness });
  const result = await runFront(runtime, {
    iteration: 1,
    state: await emptyState(runtime),
  });
  return { repo, goalDir, runtime, result };
}

export function packText(goalDir: string): string {
  return fs.readFileSync(path.join(goalDir, contextPackRelPath(1)), "utf8");
}
