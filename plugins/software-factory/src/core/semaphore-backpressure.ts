/**
 * Backpressure validation and graph checks shared by the lease store and
 * config pre-flight.
 */

import type {
  NormalizedBackpressureRule,
  SemaphoreBackpressureRule,
  SemaphoreDeclaration,
} from "./semaphores-types.js";

/** Normalizes an optional `limit` to 1 (at least one start always stays possible). */
export function normalizeBackpressureRule(
  rule: SemaphoreBackpressureRule,
): NormalizedBackpressureRule {
  return {
    target: rule.target,
    ...(rule.targetScope !== undefined
      ? { targetScope: rule.targetScope }
      : {}),
    triggerAt: rule.triggerAt,
    releaseAt: rule.releaseAt,
    limit: rule.limit ?? 1,
  };
}

/** Whether two backpressure rules express the exact same normalized parameters. */
export function sameBackpressureRule(
  a: SemaphoreBackpressureRule,
  b: SemaphoreBackpressureRule,
): boolean {
  const na = normalizeBackpressureRule(a);
  const nb = normalizeBackpressureRule(b);
  return (
    na.target === nb.target &&
    na.targetScope === nb.targetScope &&
    na.triggerAt === nb.triggerAt &&
    na.releaseAt === nb.releaseAt &&
    na.limit === nb.limit
  );
}

/** Builds the directed adjacency list `source -> targets[]` from declarations. */
function backpressureGraph(
  declarations: readonly SemaphoreDeclaration[],
): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  for (const declaration of declarations) {
    const rules = declaration.backpressure;
    if (!rules || rules.length === 0) continue;
    const targets = graph.get(declaration.name) ?? [];
    for (const rule of rules) targets.push(rule.target);
    graph.set(declaration.name, targets);
  }
  return graph;
}

/**
 * Returns the first cycle in the backpressure graph (e.g. `["a", "b", "a"]`),
 * or undefined when the graph is acyclic.
 */
export function findBackpressureCycle(
  declarations: readonly SemaphoreDeclaration[],
): string[] | undefined {
  const graph = backpressureGraph(declarations);
  const state = new Map<string, 1 | 2>();
  const stack: string[] = [];

  const visit = (node: string): string[] | undefined => {
    state.set(node, 1);
    stack.push(node);
    for (const next of graph.get(node) ?? []) {
      const nextState = state.get(next);
      if (nextState === 1) {
        const start = stack.indexOf(next);
        return [...stack.slice(start), next];
      }
      if (nextState === undefined) {
        const found = visit(next);
        if (found !== undefined) return found;
      }
    }
    stack.pop();
    state.set(node, 2);
    return undefined;
  };

  for (const node of [...graph.keys()].sort()) {
    if (state.has(node)) continue;
    const found = visit(node);
    if (found !== undefined) return found;
  }
  return undefined;
}

/**
 * Returns the first directed backpressure path from a turn semaphore to a
 * distinct gate semaphore, or undefined when none exists. A turn may wait for
 * gate capacity; a gate must never wait for turn capacity.
 */
export function findTurnToGateBackpressurePath(
  declarations: readonly SemaphoreDeclaration[],
  turnNames: ReadonlySet<string>,
  gateNames: ReadonlySet<string>,
): string[] | undefined {
  if (turnNames.size === 0 || gateNames.size === 0) return undefined;
  const graph = backpressureGraph(declarations);
  for (const start of [...turnNames].sort()) {
    if (!graph.has(start)) continue;
    const visited = new Set<string>([start]);
    const queue: string[][] = [[start]];
    while (queue.length > 0) {
      const path = queue.shift()!;
      const current = path[path.length - 1]!;
      for (const next of graph.get(current) ?? []) {
        if (next !== start && gateNames.has(next)) {
          return [...path, next];
        }
        if (visited.has(next)) continue;
        visited.add(next);
        queue.push([...path, next]);
      }
    }
  }
  return undefined;
}

/**
 * Validates one backpressure rule from `source` against `declaredNames` and
 * returns its normalized form. When `seenTargets` is supplied, also rejects
 * duplicate rules targeting the same semaphore.
 */
export function validateBackpressureRule(
  source: string,
  rule: SemaphoreBackpressureRule,
  declaredNames?: ReadonlySet<string>,
  seenTargets?: Set<string>,
): NormalizedBackpressureRule {
  if (rule.target === "") {
    throw new Error(
      `semaphore "${source}" backpressure rule needs a non-empty target`,
    );
  }
  if (rule.target === source) {
    throw new Error(
      `semaphore "${source}" cannot apply backpressure to itself`,
    );
  }
  if (declaredNames !== undefined && !declaredNames.has(rule.target)) {
    throw new Error(
      `semaphore "${source}" backpressure target "${rule.target}" is not declared`,
    );
  }
  if (seenTargets !== undefined) {
    if (seenTargets.has(rule.target)) {
      throw new Error(
        `semaphore "${source}" declares backpressure on "${rule.target}" twice`,
      );
    }
    seenTargets.add(rule.target);
  }
  if (!Number.isInteger(rule.triggerAt) || rule.triggerAt < 1) {
    throw new Error(
      `semaphore "${source}" backpressure triggerAt must be a positive integer, got ${rule.triggerAt}`,
    );
  }
  if (!Number.isInteger(rule.releaseAt) || rule.releaseAt < 0) {
    throw new Error(
      `semaphore "${source}" backpressure releaseAt must be a non-negative integer, got ${rule.releaseAt}`,
    );
  }
  if (rule.releaseAt >= rule.triggerAt) {
    throw new Error(
      `semaphore "${source}" backpressure releaseAt (${rule.releaseAt}) must be strictly lower than triggerAt (${rule.triggerAt})`,
    );
  }
  const normalized = normalizeBackpressureRule(rule);
  if (!Number.isInteger(normalized.limit) || normalized.limit < 1) {
    throw new Error(
      `semaphore "${source}" backpressure limit must be a positive integer, got ${normalized.limit}`,
    );
  }
  return normalized;
}
