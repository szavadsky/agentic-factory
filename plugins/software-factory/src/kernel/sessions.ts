import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  type CacheTtl,
  type Caps,
  type Harness,
  type ModelRef,
  portable,
  type SessionRef,
} from "../harness/types.js";
import { logger } from "../core/logger.js";
import { errorMessage } from "../core/text.js";
import { pruneAcpxSessions } from "../harness/acpx/retention.js";
import { writeYamlAtomic } from "../core/records/io.js";
import type { Steer } from "./mailbox.js";
import type { KernelRuntime } from "./types.js";
import type { LaunchSessions, LiveSteerSink } from "./sessions-types.js";

function stamp(now: Date): string {
  return now.toISOString().replace(/[-:.]/g, "");
}

/** Sortable launch id; the random suffix separates two launches in one millisecond. */
export function newLaunchId(now = new Date()): string {
  return `${stamp(now)}-${crypto.randomBytes(3).toString("hex")}`;
}
/** Cache lifetime per retention tier: the 5-minute provider window, or 1 hour when long. */
const SESSION_CACHE_TTLS_MS: Partial<Record<CacheTtl, number>> = {
  short: 5 * 60_000,
  long: 60 * 60_000,
};

/**
 * True while the session's cached prefix is still hot: a compaction now reads
 * the transcript at cache-read price. The stamp is the last model-stream
 * activity (or the turn's end when none arrived), not the turn's start: a long
 * turn refreshes the cache as it runs. A cold compaction costs full input
 * price — as much as the cold resume it was meant to avoid — so the kernel
 * skips it and keeps the uncompacted ref.
 */
export function sessionCacheHot(
  session: Pick<SessionRef, "lastRequestStartedAt" | "retentionTier">,
  now: Date = new Date(),
): boolean {
  const ttl = SESSION_CACHE_TTLS_MS[session.retentionTier];
  if (ttl === undefined) return false;
  const lastRequest = Date.parse(session.lastRequestStartedAt);
  if (!Number.isFinite(lastRequest)) return false;
  return now.getTime() - lastRequest < ttl;
}

/**
 * Why this target cannot carry the session, or undefined when it can. Resume
 * needs the harness's capability and a portability edge. A model switch
 * resumes only on the session's own harness and only when that harness reports
 * `resumeAcrossModels`; a session carried to another harness keeps the
 * same-model rule, so a cross-harness switch starts de novo. A session whose
 * recorded directory is gone (retention pruned it) cannot be resumed. Every
 * resume path asks this.
 */
export async function sessionBlocker(
  runtime: KernelRuntime,
  target: { harness: Harness; model: ModelRef },
  session: SessionRef,
): Promise<string | undefined> {
  let caps: Caps;
  try {
    caps = await target.harness.caps(target.model);
  } catch (err) {
    return (
      `harness "${target.harness.id}" cannot resume a session: ` +
      (err as Error).message
    );
  }
  if (!caps.resume)
    return `harness "${target.harness.id}" cannot resume a session`;
  if (session.dir !== undefined && !fs.existsSync(session.dir))
    return `session directory "${session.dir}" is gone`;
  if (
    !portable(
      session.harness,
      target.harness.id,
      runtime.configs.run.portability,
    )
  )
    return `harness "${session.harness}" is not portable to "${target.harness.id}"`;
  if (session.model.id !== target.model.id) {
    if (session.harness !== target.harness.id)
      return `session model "${session.model.id}" is not "${target.model.id}"`;
    if (!caps.resumeAcrossModels)
      return (
        `harness "${target.harness.id}" cannot carry a session from model ` +
        `"${session.model.id}" to "${target.model.id}"`
      );
  }
  return undefined;
}

/** The shared rule plus the same-checkout check, for paths that run in the session's own cwd. */
export async function resumeBlocker(
  runtime: KernelRuntime,
  target: { harness: Harness; model: ModelRef },
  session: SessionRef,
  worktree: string,
): Promise<string | undefined> {
  const blocker = await sessionBlocker(runtime, target, session);
  if (blocker !== undefined) return blocker;
  if (path.resolve(session.cwd) !== path.resolve(worktree))
    return `session cwd "${session.cwd}" does not match worktree "${worktree}"`;
  return undefined;
}

/**
 * Whether this target can resume `session`, returning the kept ref or the
 * declined ref as `dropped` after logging the blocker. The shared predicate
 * decides every resume path.
 */
export async function resolveResumableRef(
  runtime: KernelRuntime,
  session: SessionRef,
  target: { harness: Harness; model: ModelRef },
  who: string,
): Promise<{ session?: SessionRef; dropped?: SessionRef }> {
  const blocker = await resumeBlocker(
    runtime,
    target,
    session,
    runtime.paths.goalCheckout,
  );
  if (blocker !== undefined) {
    logger.warn(`[factory] ${who} starts de novo: ${blocker}`);
    return { dropped: session };
  }
  return { session };
}

/**
 * The ref when this target can resume it, or undefined with the blocker
 * logged. The shared predicate decides every resume path.
 */
export async function resumableRef(
  runtime: KernelRuntime,
  session: SessionRef,
  target: { harness: Harness; model: ModelRef },
  who: string,
): Promise<SessionRef | undefined> {
  return (await resolveResumableRef(runtime, session, target, who)).session;
}

async function directories(dir: string): Promise<string[]> {
  try {
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    return entries.filter((e) => e.isDirectory()).map((e) => e.name);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
}

/**
 * Reaps stale global acpx sessions at launch. Best effort: cleanup failures
 * are logged and swallowed so retention can never block a launch.
 */
export async function reapAcpxSessions(
  sessions: { acpxRetentionHours: number },
  options: { acpxSessionsDir?: string; now?: () => number } = {},
): Promise<void> {
  try {
    await pruneAcpxSessions({
      ...(options.acpxSessionsDir !== undefined
        ? { sessionsDir: options.acpxSessionsDir }
        : {}),
      retentionHours: sessions.acpxRetentionHours,
      now: (options.now ?? Date.now)(),
    });
  } catch (err) {
    logger.warn(`[factory] acpx session cleanup failed: ${errorMessage(err)}`);
  }
}

/**
 * Drops every launch run past `keepRuns`, newest first, and returns the removed
 * directories. One run is always kept: a goal never loses its live launch.
 */
export async function pruneLaunchSessions(
  sessionsRoot: string,
  goal: string,
  keepRuns: number,
): Promise<string[]> {
  const goalRoot = path.join(sessionsRoot, goal);
  const names = (await directories(goalRoot)).sort().reverse();
  const removed: string[] = [];
  for (const name of names.slice(Math.max(1, keepRuns))) {
    const dir = path.join(goalRoot, name);
    await fs.promises.rm(dir, { recursive: true, force: true });
    removed.push(dir);
  }
  return removed;
}

/**
 * `<sessions.dir>/<goal>/<launch-id>/`, newest first, only the last `keepRuns`
 * kept. A marker records which launch owns the transcripts and raw agent I/O.
 */
export async function createLaunchSessions(
  sessionsRoot: string,
  goal: string,
  keepRuns: number,
  meta: { repo: string; now?: Date },
): Promise<LaunchSessions> {
  const now = meta.now ?? new Date();
  const launchId = newLaunchId(now);
  const goalRoot = path.join(sessionsRoot, goal);
  const dir = path.join(goalRoot, launchId);
  await fs.promises.mkdir(dir, { recursive: true });
  await writeYamlAtomic(path.join(dir, "launch.yaml"), {
    launchId,
    goal,
    repo: meta.repo,
    pid: process.pid,
    startedAt: now.toISOString(),
  });

  await pruneLaunchSessions(sessionsRoot, goal, keepRuns);
  return { launchId, dir };
}

/**
 * The one live session a steer can be injected into. The inbox watch offers
 * each due steer here before waking the dispatch loop: a delivered steer is
 * answered by the running turn, and the watch wakes the loop only when no
 * session is live — that steer then queues for its own PM turn. One sink at a
 * time is the one-PM invariant, so a second registration is a kernel bug.
 */
export class LiveSteerSessions {
  private sink: LiveSteerSink | undefined;

  /** Registers the live turn; the release clears only its own sink. */
  register(sink: LiveSteerSink): () => void {
    if (this.sink !== undefined) {
      throw new Error(
        "a live steer session is already registered; only one PM turn runs at a time",
      );
    }
    this.sink = sink;
    return () => {
      if (this.sink === sink) this.sink = undefined;
    };
  }

  /** True when the steer reached the live session, false when it must queue. */
  async inject(steer: Steer): Promise<boolean> {
    const sink = this.sink;
    if (sink === undefined) return false;
    try {
      return await sink.inject(steer);
    } catch (error) {
      // Injection is best effort: a harness that refuses it must not lose the
      // steer, so the watch announces it for the next PM turn instead.
      logger.warn(
        `[factory] steer "${steer.id}" not injected into the live session: ${(error as Error).message}; queued for its next PM turn`,
      );
      return false;
    }
  }
}
