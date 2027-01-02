/** Task-file shapes. */

import type { Outcome } from "./outcome.js";

export type GoalDecision = NonNullable<Outcome["decision"]>;
/** Spike finishes with findings; development merges its branch. */
export type TaskKind = "development" | "spike";

/** One task type group: when to issue any of its types. */
export interface TaskTypeGroup {
  useWhen: string;
}

/** One configured task type: the flow it runs, its kind, its output schema and when it fits. */
export interface TaskTypeDefinition {
  flow: string;
  kind: TaskKind;
  /** A kernel outcome schema name; a task type never supplies its own. */
  schema: string;
  /**
   * The type's product may live outside git: the task may finish without a
   * commit. A spike type then never merges; a development type merges only
   * when it did commit. Absent reads as false.
   */
  nogit?: boolean;
  /**
   * The type is an operator barrier: the task runs no flow, its readiness drains
   * the launch and stops it so the operator promotes the build, and it is
   * recorded finished at that stop so a relaunch continues. Absent reads as false.
   */
  promote?: boolean;
  /** The kernel alone writes tasks of this type; planners and the front never issue it. */
  reserved?: boolean;
  /** The `taskTypeGroups` entry this type is rendered under. */
  group: string;
  /** One line naming the work this type fits, so a planner never picks by name. */
  useWhen: string;
}

export interface TaskFile {
  slug: string;
  title: string;
  /** The configured type this file named; absent on a legacy file. */
  type?: string;
  /** Resolved from `type`; a legacy file declares it directly. */
  kind: TaskKind;
  /** Resolved from `type`; a legacy file declares it directly. */
  flow: string;
  /** The type's product may live outside git; absent reads as false. */
  nogit?: boolean;
  /** The type stops the launch for operator promotion; absent reads as false. */
  promote?: boolean;
  deps: string[];
  /**
   * Deliverable intent slugs this task serves, from its plan bullet's `reqs`;
   * empty for foundational or exploratory work. The landing commit cites them.
   */
  relatedIntentSlugs: string[];
  /** The epic that owns this task; absent means goal-level work. */
  epic?: string;
  /** Plan start sequence; lower numbers start first, before unordered tasks. */
  order?: number;
  tier?: string;
  /**
   * The PM's revision of this task, 0 until it amends a park under the
   * same slug. Derive counts only records after the park an earlier revision
   * ended, so a bump restarts the flow with its counts while the kept branch
   * and the records stay.
   */
  revision: number;
  /** A parked task whose kept branch this task continues from. */
  base?: string;
  /**
   * Quarantined task slugs this replacement task supersedes during resume
   * repair; absent unless the task replaces one or more unreadable files.
   */
  replaces?: string[];
  /**
   * The plan milestone section this task serves; absent on a task a bullet,
   * steer, stall or plan check originated. `source` stays the origin.
   */
  milestone?: string;
  /**
   * Concern keys and debt ids this task owns: a folded or filed concern's id
   * (else its `source` plus a content hash). An owned item leaves the architect
   * pack while this task is open.
   */
  concerns?: string[];
  /** Plan heading this task derives from. */
  source: string;
  /**
   * Selectors naming plan headings whose text the kernel extracts verbatim into
   * the body.
   */
  design?: string[];
  /**
   * Environment facts this task's implementer turns render: infra facts, known
   * flakes and workarounds. Per task; absent or empty renders nothing.
   */
  envNotes?: string[];
  body: string;
  /** Outcome reminders for this task's turns; defaults to process `reminders`. */
  repairTurns?: number;
  /**
   * Per-turn wall bound in minutes for this task's turns; overrides the alias
   * wall, still capped by the run's `limits.turnMinutes`. Owner ruling 2.
   */
  turnMinutes?: number;
  /**
   * This task's checks are advisory: their reds are recorded and shown to the
   * reviewer and steward, but never open a fix round, park or merge block.
   */
  advisory?: boolean;
  /**
   * Concern ids this task addresses. A task naming an open gating or
   * separate tester concern here is resolution work and its hold skips it.
   */
  fixes?: string[];
  /**
   * PM mark for a simple first upscope in a chain: skips the tech-lead
   * follow-up review wait before dispatch. Ignored on non-upscope tasks and
   * second upscopes.
   */
  simpleUpscope?: boolean;
  /**
   * The question the architect has to settle; while set, the unstarted task and
   * what depends on it wait. Ignored once the task has started.
   */
  onHold?: string;
  /**
   * Why the goal stands without this task for now, the architect's decision;
   * while set, the unstarted task does not start and holds nothing else.
   * Ignored once the task has started.
   */
  deferred?: string;
}

export interface TaskFileFinding {
  slug: string;
  file: string;
  kind: "malformed" | "unconfigured-type";
  reason: string;
}

export type TaskStatus =
  | "pending"
  | "ready"
  | "running"
  | "merged"
  | "finished"
  | "parked"
  | "cancelled";

/**
 * The next thing the task needs: a flow step id, or one of the script phases.
 * Flow step ids are open so a configured flow (not this union) drives dispatch.
 */
export type TaskPhase = string;
