import { expect, test } from "bun:test";
import { NonDeterminism, Run, taskFlow, type Entry, type FlowConfig } from "./task-flow";

const flow: FlowConfig = {
  steps: [{ id: "implement" }, { id: "qa", acceptance: true }, { id: "review", acceptance: true }],
  gateFixes: 2,
};

/** Live kernel stub: scripted results by step name prefix; throws to simulate a crash. */
function kernel(script: Record<string, unknown[]>, crashAt?: string) {
  return async (name: string) => {
    if (name === crashAt) throw new Error("process died");
    const key = Object.keys(script).find((k) => name.startsWith(k));
    const queue = key ? script[key]! : [];
    return queue.length ? queue.shift() : name.includes("checks") ? "green" : name.includes("turn") ? { status: "done", verdict: "approve" } : "ok";
  };
}

test("review changes rewind to the first step; second round merges", async () => {
  const journal: Entry[] = [];
  const out = await taskFlow(new Run(journal, kernel({ "review#1:turn": [{ status: "done", verdict: "changes" }] })), flow);
  expect(out).toBe("merged");
  expect(journal.filter((e) => e.name.endsWith(":turn")).map((e) => e.name)).toEqual([
    "implement#1:turn", "qa#1:turn", "review#1:turn", "implement#2:turn", "qa#2:turn", "review#2:turn",
  ]);
});

test("fixTarget: review changes return to implement without replaying research", async () => {
  const journal: Entry[] = [];
  const withResearch = { ...flow, steps: [{ id: "research" }, ...flow.steps], fixTarget: "implement" };
  await taskFlow(new Run(journal, kernel({ "review#1:turn": [{ status: "done", verdict: "changes" }] })), withResearch);
  expect(journal.filter((e) => e.name.startsWith("research") && e.name.endsWith(":turn")).map((e) => e.name)).toEqual(["research#1:turn"]);
});

test("crash mid-flow: relaunch replays the journal and continues live", async () => {
  const journal: Entry[] = [];
  await expect(taskFlow(new Run(journal, kernel({}, "review#1:turn")), flow)).rejects.toThrow("process died");
  const before = journal.length;
  expect(await taskFlow(new Run(journal, kernel({})), flow)).toBe("merged");
  expect(journal.slice(0, before).some((e) => e.name === "review#1:turn")).toBe(false);
  expect(journal.filter((e) => e.name === "implement#1:turn").length).toBe(1);
});

test("changing the flow while a task is in flight breaks replay", async () => {
  const journal: Entry[] = [];
  await expect(taskFlow(new Run(journal, kernel({}, "review#1:turn")), flow)).rejects.toThrow();
  const edited = { ...flow, steps: [flow.steps[0]!, { id: "style" }, ...flow.steps.slice(1)] };
  await expect(taskFlow(new Run(journal, kernel({})), edited)).rejects.toBeInstanceOf(NonDeterminism);
});
