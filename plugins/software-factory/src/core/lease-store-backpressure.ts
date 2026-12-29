/**
 * Backpressure validation and cross-process hysteresis state for the
 * machine-wide lease store. Active rules live in SQLite so every grant
 * decision in every process sees the same trigger and release state.
 */

import type { Database } from "bun:sqlite";
import type {
  LeaseBackpressureRuleRow,
  LeaseRow,
} from "./lease-store-types.js";
import {
  sameBackpressureRule,
  validateBackpressureRule,
} from "./semaphore-backpressure.js";
import type {
  NormalizedBackpressureRule,
  SemaphoreBackpressureRule,
} from "./semaphores-types.js";

interface RuleRow {
  scope: string;
  source: string;
  target: string;
  target_scope: string;
  trigger_at: number;
  release_at: number;
  limit_value: number;
}

interface BackpressureRule {
  scope: string;
  source: string;
  target: string;
  targetScope: string;
  triggerAt: number;
  releaseAt: number;
  limit: number;
}

export function semaphoreKey(scope: string, name: string): string {
  return `${scope}\0${name}`;
}

function ruleKey(rule: BackpressureRule): string {
  return [
    rule.scope,
    rule.source,
    rule.targetScope,
    rule.target,
    rule.triggerAt,
    rule.releaseAt,
    rule.limit,
  ].join("\0");
}

function rowToRule(row: RuleRow): BackpressureRule {
  return {
    scope: row.scope,
    source: row.source,
    target: row.target,
    targetScope: row.target_scope,
    triggerAt: row.trigger_at,
    releaseAt: row.release_at,
    limit: row.limit_value,
  };
}

/** Validates backpressure rules attached to one lease semaphore declaration. */
export function normalizeLeaseBackpressure(
  source: string,
  rules: readonly SemaphoreBackpressureRule[] | undefined,
): NormalizedBackpressureRule[] {
  if (rules === undefined || rules.length === 0) return [];
  const seenTargets = new Set<string>();
  return rules.map((rule) => {
    const normalized = validateBackpressureRule(source, rule);
    if (seenTargets.has(normalized.target)) {
      throw new Error(
        `semaphore "${source}" declares backpressure on "${normalized.target}" twice`,
      );
    }
    seenTargets.add(normalized.target);
    return normalized;
  });
}

/** Merges rules from duplicate declarations of the same semaphore in one request. */
export function mergeLeaseBackpressure(
  source: string,
  existing: readonly NormalizedBackpressureRule[],
  next: readonly NormalizedBackpressureRule[],
): NormalizedBackpressureRule[] {
  const merged = [...existing];
  for (const rule of next) {
    const previous = merged.find(
      (candidate) => candidate.target === rule.target,
    );
    if (previous === undefined) {
      merged.push(rule);
    } else if (!sameBackpressureRule(previous, rule)) {
      throw new Error(
        `semaphore "${source}" has conflicting backpressure rules for "${rule.target}"`,
      );
    }
  }
  return merged;
}

function parseStoredRules(row: LeaseBackpressureRuleRow): BackpressureRule[] {
  const rules = JSON.parse(row.rule_json) as NormalizedBackpressureRule[];
  return rules.map((rule) => ({
    scope: row.scope,
    source: row.name,
    target: rule.target,
    targetScope: rule.targetScope ?? row.scope,
    triggerAt: rule.triggerAt,
    releaseAt: rule.releaseAt,
    limit: rule.limit,
  }));
}

/**
 * Tracks each live rule's hysteresis state in the store and returns the
 * active cap per target semaphore key for one grant transaction.
 */
export class LeaseBackpressureTracker {
  private readonly rules = new Map<string, BackpressureRule>();
  private readonly active = new Map<string, BackpressureRule>();
  private readonly insertActive: ReturnType<Database["query"]>;
  private readonly deleteActive: ReturnType<Database["query"]>;

  constructor(
    db: Database,
    leases: readonly LeaseRow[],
    rulesByLease: ReadonlyMap<number, readonly LeaseBackpressureRuleRow[]>,
  ) {
    for (const lease of leases) {
      for (const row of rulesByLease.get(lease.id) ?? []) {
        for (const rule of parseStoredRules(row)) {
          this.rules.set(ruleKey(rule), rule);
        }
      }
    }
    this.insertActive = db.query(
      `INSERT OR IGNORE INTO lease_backpressure_active
         (scope, source, target, target_scope, trigger_at, release_at, limit_value)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    );
    this.deleteActive = db.query(
      `DELETE FROM lease_backpressure_active
        WHERE scope = ? AND source = ? AND target = ?
          AND target_scope = ?
          AND trigger_at = ? AND release_at = ? AND limit_value = ?`,
    );
    const rows = db
      .query<RuleRow, []>(
        `SELECT scope, source, target, target_scope, trigger_at, release_at, limit_value
           FROM lease_backpressure_active`,
      )
      .all();
    for (const row of rows) {
      const rule = rowToRule(row);
      this.active.set(ruleKey(rule), rule);
    }
  }

  /**
   * Reconciles persisted hysteresis state with current queued counts and
   * returns the lowest active cap per target key.
   */
  refresh(queuedCounts: ReadonlyMap<string, number>): Map<string, number> {
    this.dropMissingRules();
    const caps = new Map<string, number>();
    for (const rule of this.rules.values()) {
      if (!this.nextActive(rule, queuedCounts)) continue;
      const targetKey = semaphoreKey(rule.targetScope, rule.target);
      const previous = caps.get(targetKey);
      if (previous === undefined || rule.limit < previous) {
        caps.set(targetKey, rule.limit);
      }
    }
    return caps;
  }

  private dropMissingRules(): void {
    for (const [key, rule] of this.active) {
      if (this.rules.has(key)) continue;
      this.removeActive(rule);
    }
  }

  private nextActive(
    rule: BackpressureRule,
    queuedCounts: ReadonlyMap<string, number>,
  ): boolean {
    const key = ruleKey(rule);
    const wasActive = this.active.has(key);
    const queued = queuedCounts.get(semaphoreKey(rule.scope, rule.source)) ?? 0;
    if (!wasActive && queued >= rule.triggerAt) {
      this.addActive(key, rule);
      return true;
    }
    if (wasActive && queued <= rule.releaseAt) {
      this.removeActive(rule);
      return false;
    }
    return wasActive;
  }

  private addActive(key: string, rule: BackpressureRule): void {
    this.insertActive.run(
      rule.scope,
      rule.source,
      rule.target,
      rule.targetScope,
      rule.triggerAt,
      rule.releaseAt,
      rule.limit,
    );
    this.active.set(key, rule);
  }

  private removeActive(rule: BackpressureRule): void {
    this.deleteActive.run(
      rule.scope,
      rule.source,
      rule.target,
      rule.targetScope,
      rule.triggerAt,
      rule.releaseAt,
      rule.limit,
    );
    this.active.delete(ruleKey(rule));
  }
}

/** Applies active rule caps to effective maxima, never below one start. */
export function applyBackpressureLimits(
  effectiveMax: ReadonlyMap<string, number>,
  activeCaps: ReadonlyMap<string, number>,
): Map<string, number> {
  const limits = new Map(effectiveMax);
  for (const [key, cap] of activeCaps) {
    const max = limits.get(key);
    if (max === undefined) continue;
    limits.set(key, Math.max(1, Math.min(max, cap)));
  }
  return limits;
}

/** Loads all stored backpressure rules grouped by lease id. */
export function loadBackpressureRules(
  db: Database,
): Map<number, LeaseBackpressureRuleRow[]> {
  const rows = db
    .query<LeaseBackpressureRuleRow, []>(
      `SELECT lease_id, scope, name, rule_json
         FROM lease_backpressure_rules
        ORDER BY lease_id ASC, scope ASC, name ASC`,
    )
    .all();
  const rulesByLease = new Map<number, LeaseBackpressureRuleRow[]>();
  for (const row of rows) {
    const list = rulesByLease.get(row.lease_id);
    if (list !== undefined) list.push(row);
    else rulesByLease.set(row.lease_id, [row]);
  }
  return rulesByLease;
}
