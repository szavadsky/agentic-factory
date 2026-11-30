/**
 * The `after` topology of a flow: edges, ready steps and topological order.
 * A flow that names no `after` is a plain linear flow; in a flow that names
 * any, a step without one runs after the previous list step. All steps share
 * the task's worktree, so ready steps keep sequential, topological execution
 * in list order; checks and the merge stay at the flow's end.
 */
import type { FlowDefinition, FlowStep } from "./types.js";

/** Agent steps of the flow: `checks` and `resolve` stay at the flow's end. */
export function dagAgentSteps(flow: FlowDefinition): FlowStep[] {
  return flow.steps.filter(
    (step) => step.id !== "checks" && step.id !== "resolve",
  );
}

/**
 * The `after` edges of a flow, aligned with its agent steps: an explicit
 * list, or the previous step for a step that names none in a DAG flow.
 */
export function dagEdges(flow: FlowDefinition): string[][] {
  const agent = dagAgentSteps(flow);
  const explicit = agent.some((step) => step.after !== undefined);
  const idSet = new Set(agent.map((step) => step.id));
  return agent.map((step, index) => {
    const preds = step.after ?? (explicit ? [agent[index - 1]?.id ?? ""] : []);
    return preds.filter(
      (pred) => pred !== step.id && pred !== "" && idSet.has(pred),
    );
  });
}

/**
 * The normalized `after` closure of a step: every step it transitively
 * depends on, including the step itself.
 */
export function dagUpstream(flow: FlowDefinition, id: string): Set<string> {
  const agent = dagAgentSteps(flow);
  const edges = dagEdges(flow);
  const predecessors = new Map(agent.map((step, i) => [step.id, edges[i]!]));
  const seen = new Set<string>([id]);
  const pending = [id];
  while (pending.length > 0) {
    const current = pending.pop()!;
    for (const pred of predecessors.get(current) ?? []) {
      if (!seen.has(pred)) {
        seen.add(pred);
        pending.push(pred);
      }
    }
  }
  return seen;
}

/**
 * Kahn's algorithm over `ids` with list order as the tiebreak. Predecessors
 * outside `ids` are ignored; a cycle leaves its members out, so the result is
 * shorter than `ids`.
 */
export function topoSort(
  ids: readonly string[],
  predecessors: (id: string) => readonly string[],
): string[] {
  const index = new Map(ids.map((id, i) => [id, i]));
  const indegree = new Map<string, number>();
  const dependents = new Map<string, string[]>(ids.map((id) => [id, []]));
  for (const id of ids) {
    const pre = new Set(predecessors(id).filter((pred) => index.has(pred)));
    indegree.set(id, pre.size);
    for (const pred of pre) dependents.get(pred)!.push(id);
  }
  const order: string[] = [];
  const free = ids.filter((id) => indegree.get(id) === 0);
  while (free.length > 0) {
    free.sort((a, b) => index.get(a)! - index.get(b)!);
    const id = free.shift()!;
    order.push(id);
    for (const dependent of dependents.get(id)!) {
      indegree.set(dependent, indegree.get(dependent)! - 1);
      if (indegree.get(dependent) === 0) free.push(dependent);
    }
  }
  return order;
}

/**
 * The topological ordering of a flow's agent steps, list order as the
 * tiebreak. A validated flow is a DAG, so this totally orders its steps; ready
 * steps keep sequential execution in list order.
 */
export function topoOrder(flow: FlowDefinition): FlowStep[] {
  const agent = dagAgentSteps(flow);
  const edges = dagEdges(flow);
  const preds = new Map(agent.map((step, i) => [step.id, edges[i]!]));
  const byId = new Map(agent.map((step) => [step.id, step]));
  return topoSort(
    agent.map((step) => step.id),
    (id) => preds.get(id)!,
  ).map((id) => byId.get(id)!);
}

/**
 * Whether every predecessor of `step` completed after `step`'s own last turn,
 * so it is ready to run. `lastRound` maps a completed step id to the round it
 * completed in; a step whose predecessor never completed is never ready. A step
 * never completed is ready when every predecessor completed in the current
 * round; a step completed already is ready again only in a later round, whose
 * predecessors must all have completed again since.
 */
export function dagReady(
  step: FlowStep,
  lastRound: ReadonlyMap<string, number>,
  currentRound: number,
): boolean {
  const last = lastRound.get(step.id);
  // A step that completed in the current round is not ready again; it — and
  // every step downstream of it — waits for the next round. A step that never
  // completed is gated by its predecessors' rounds, so it runs once they
  // settle in the current round.
  if (last !== undefined && last >= currentRound) return false;
  for (const pred of step.after ?? []) {
    if (pred === step.id) continue;
    const round = lastRound.get(pred);
    if (round === undefined) return false;
    if (last === undefined ? round < currentRound : round < last) return false;
  }
  return true;
}

/** The first ready step of a flow at a given round, or undefined. */
export function firstReadyStep(
  flow: FlowDefinition,
  lastRound: ReadonlyMap<string, number>,
  currentRound: number,
): FlowStep | undefined {
  for (const step of topoOrder(flow)) {
    if (dagReady(step, lastRound, currentRound)) return step;
  }
  return undefined;
}
