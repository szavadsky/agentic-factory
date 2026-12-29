/**
 * Backpressure validation, cycle/inversion detection and hysteresis state
 * shared by the semaphore pool and config pre-flight.
 */

import type {
  NormalizedBackpressureRule,
  SemaphoreBackpressureRule,
  SemaphoreDeclaration,
} from "./semaphores-types.js";

interface RuleEntry extends NormalizedBackpressureRule {
  source: string;
  active: boolean;
}

/** Stable key identifying one directed backpressure edge. */
function backpressureKey(source: string, target: string): string {
  return `${source}\0${target}`;
}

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

function validateOneRule(
  source: string,
  rule: SemaphoreBackpressureRule,
  declaredNames: ReadonlySet<string>,
  seenTargets: Set<string>,
): NormalizedBackpressureRule {
  return validateBackpressureRule(source, rule, declaredNames, seenTargets);
}

/** Validates all backpressure rules across `declarations` and returns normalized entries. */
function buildRuleMap(
  declarations: readonly SemaphoreDeclaration[],
  declaredNames: ReadonlySet<string>,
): Map<string, RuleEntry> {
  const entries = new Map<string, RuleEntry>();
  for (const declaration of declarations) {
    const rules = declaration.backpressure;
    if (!rules || rules.length === 0) continue;
    const seenTargets = new Set<string>();
    for (const rule of rules) {
      const normalized = validateOneRule(
        declaration.name,
        rule,
        declaredNames,
        seenTargets,
      );
      entries.set(backpressureKey(declaration.name, normalized.target), {
        source: declaration.name,
        ...normalized,
        active: false,
      });
    }
  }
  const cycle = findBackpressureCycle(declarations);
  if (cycle !== undefined) {
    throw new Error(`backpressure cycle detected: ${cycle.join(" -> ")}`);
  }
  return entries;
}

function indexByTarget(
  entries: ReadonlyMap<string, RuleEntry>,
): Map<string, RuleEntry[]> {
  const byTarget = new Map<string, RuleEntry[]>();
  for (const entry of entries.values()) {
    const list = byTarget.get(entry.target);
    if (list !== undefined) list.push(entry);
    else byTarget.set(entry.target, [entry]);
  }
  return byTarget;
}

/**
 * Tracks hysteresis state for all backpressure rules inside one `Semaphores`
 * pool. A rule activates when its source's queued count reaches `triggerAt`
 * and clears only once that count drops to or below `releaseAt`.
 */
export class BackpressureState {
  private entries: Map<string, RuleEntry>;
  private byTarget: Map<string, RuleEntry[]>;

  constructor(
    declarations: readonly SemaphoreDeclaration[],
    declaredNames: ReadonlySet<string>,
  ) {
    this.entries = buildRuleMap(declarations, declaredNames);
    this.byTarget = indexByTarget(this.entries);
  }

  /**
   * Validates and replaces rules atomically, preserving active hysteresis
   * state for surviving `(source, target)` pairs. Returns true when an active
   * rule was dropped so callers know to re-pump and notify waiters.
   */
  public retune(
    declarations: readonly SemaphoreDeclaration[],
    declaredNames: ReadonlySet<string>,
  ): boolean {
    const next = buildRuleMap(declarations, declaredNames);
    for (const [key, entry] of next) {
      const previous = this.entries.get(key);
      if (previous !== undefined) entry.active = previous.active;
    }
    let droppedActive = false;
    for (const [key, entry] of this.entries) {
      if (entry.active && !next.has(key)) droppedActive = true;
    }
    this.entries = next;
    this.byTarget = indexByTarget(next);
    return droppedActive;
  }

  /** Evaluates hysteresis for every rule from current queued counts. */
  public refresh(queuedCount: (name: string) => number): {
    changed: boolean;
    released: boolean;
  } {
    if (this.entries.size === 0) return { changed: false, released: false };
    let changed = false;
    let released = false;
    for (const entry of this.entries.values()) {
      const queued = queuedCount(entry.source);
      if (!entry.active && queued >= entry.triggerAt) {
        entry.active = true;
        changed = true;
      } else if (entry.active && queued <= entry.releaseAt) {
        entry.active = false;
        changed = true;
        released = true;
      }
    }
    return { changed, released };
  }

  /** Effective limit for `target`: never below 1 so one start always stays possible. */
  public effectiveLimit(target: string, declaredMax: number): number {
    const rules = this.byTarget.get(target);
    if (rules === undefined) return declaredMax;
    let limit = declaredMax;
    for (const entry of rules) {
      if (entry.active && entry.limit < limit) limit = entry.limit;
    }
    return Math.max(1, limit);
  }
}
