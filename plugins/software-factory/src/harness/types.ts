/**
 * Harness contract (KERNEL0 §4). Caps/Stop/Usage/SessionRef are adapted from
 * `manifesto.advice.md:96-143`; flows branch on Caps, never on harness id.
 */

import type { SilenceProbeExchange } from "./silence-probe-types.js";

/** Provider-qualified model id plus the effort level to request. */
export interface ModelRef {
  id: string;
  effort?: string;
}

export type Caps = {
  resume: boolean;
  /** A resumed session keeps working when the next turn names another model on this harness. */
  resumeAcrossModels: boolean;
  compact: "none" | "local" | "server";
  structuredOutput: "none" | "native";
  usage: { cache: boolean; cost: boolean };
};

/**
 * Provider cache TTL (`auto|short|long|none`). The run config declares it; no
 * adapter or kernel default stands in. `auto` is the provider's own default,
 * so its window is unknown to the factory; `none` disables caching.
 */
export const CACHE_TTLS = ["auto", "short", "long", "none"] as const;
export type CacheTtl = (typeof CACHE_TTLS)[number];

/**
 * A harness's live answer for one model's effort surface. `null` means the
 * model has no effort selection (it passes with no effort and fails with
 * any); an array is the model's accepted levels, so an absent configured
 * effort means the harness default. Pre-flight refuses a pair the harness
 * does not report.
 */
export interface ModelProbe {
  /** Whether the harness offers this model in a live session. */
  listed: boolean;
  /** Live model ids, used to explain a rejected model. */
  available: string[];
  /** Effort levels this model accepts; null when it has no effort selection. */
  effort: readonly string[] | null;
  /** Effort encoded in the configured model id, when its suffix names one. */
  modelEffort?: string;
}

/**
 * A harness's live answer about the credentials for one configured leg.
 */
export type AuthFault = "config" | "transient";
export interface AuthProbe {
  ok: boolean;
  /** Scrubbed one-line harness text when not ok. */
  details?: string;
  /** Fault class when not ok: `config` refuses the launch, `transient` warns. Absent means `transient`. */
  fault?: AuthFault;
}

/**
 * One probe's answer, wrapped so a failure in one probe does not
 * discard the other's result. `error` is scrubbed, one-line harness text.
 */
export type ProbeAnswer<T> =
  { ok: true; value: T } | { ok: false; error: string };

/**
 * One leg's pre-flight answers: `model` and `auth` are always present,
 * so a missing answer is a failure, not an unanswered probe.
 */
export interface ProbeAnswers {
  model: ProbeAnswer<ModelProbe>;
  auth: ProbeAnswer<AuthProbe>;
}

export type Stop =
  | { kind: "done" }
  | { kind: "cancelled" }
  /** Task-side: the model declined. */
  | { kind: "refusal"; details?: string }
  /** Task-side: the turn was cut short with a half-written artifact. */
  | { kind: "truncated"; cause: "max-tokens" | "turn-limit" }
  /**
   * Infrastructure trouble must never consume a review round.
   * `details` carries scrubbed, one-line harness error text capped at 501
   * characters, including a leading `…` when truncated. For an acpx crash the
   * exit code and signal are kept outside the cut, followed by the last
   * non-banner stderr line, the last ACP error frame, or a synthetic cause. When the turn sampled them, the CLI, queue-owner and agent pids with their exit-time liveness and the owner's last heartbeat follow as the last clause.
   * Other crash paths use stderr or fall back to their exit facts.
   * `protocol` is a harness stdout line that is not a frame; `details`
   * carries the malformed line.
   * `network` is a transport loss (reset socket, failed fetch) or an error the
   * provider itself marked retryable; `quota` and `rate` are retried alike.
   * A `crash` the harness log shows is a known, avoidable failure carries
   * its `remedy`; the relaunch prompt tells the task what to change.
   * `unavailable` means the turn never reached a harness: its alias had no live
   * tier, and `details` names the exhausted pools and their stored resets.
   * `lease-wait` means lease admission expired before the turn was dispatched.
   * `killed` is an acpx child that died from an outside SIGINT (exit 130, no
   * signal) with no result; `evidence` holds what the factory could capture.
   */
  | {
      kind: "infra";
      cause:
        | "quota"
        | "rate"
        | "network"
        | "auth"
        | "crash"
        | "overflow"
        | "timeout"
        | "unavailable"
        | "lease-wait"
        // Only in records of earlier releases; an empty turn now stops as "rate".
        | "glitch"
        | "protocol"
        | "killed";
      details?: string;
      evidence?: KillEvidence;
      remedy?: StopRemedy;
    };

/**
 * What the next attempt of a crashed turn must do differently, when the crash
 * names a cause the retry can avoid. `redirect-output`: the harness ran out of
 * room for turn output, which a streaming job feeds. The relaunch tells the
 * task to write long commands' output to a file and poll it, not stream it.
 */
export type StopRemedy = "redirect-output";

/**
 * Who ended a killed child, as far as the factory can tell: neither a timeout
 * tier nor the kernel's AbortSignal fired, so the kill came from outside.
 * `missing` names every fact that could not be obtained.
 */
type KillProvenance = {
  origin: "external";
  timeoutTier: "none";
  abortSignal: "not-fired";
  missing: string[];
};

/** What an abnormal acpx exit left behind: scrubbed stderr, last stdout lines, provenance. */
export type KillEvidence = {
  stderrTail: string;
  transcriptTail: string[];
  provenance: KillProvenance;
};

/** Exit facts encoded in the prefix produced by `exitDetails`. */
export type ExitFacts = {
  code: number | null;
  signal: string | null;
};

/** The silence tier that ended a turn; a timeout stop's details name it. */
export type TimeoutTier = "response" | "no-progress" | "abort";

/** The stop details for a fired tier: the tier name and its bound. */
export function timeoutTierDetails(tier: TimeoutTier, ms: number): string {
  return `${tier} timeout ${ms}ms exceeded`;
}

/** Every infrastructure cause a stop can carry. */
export type InfraCause = Extract<Stop, { kind: "infra" }>["cause"];

export type Usage = {
  in: number;
  cacheRead: number;
  cacheWrite5m: number;
  cacheWrite1h: number;
  out: number;
  reasoningOut: number;
  /**
   * false means the harness returned no token counters (a zero, not a measured zero);
   * absent on records before the marker and when the harness reported counters.
   */
  tokensReported?: boolean;
  costUsd?: number;
  /** List-price equivalent from OpenRouter's model list, ignoring any harness figure. */
  listCostUsd?: number;
  /** The harness-reported figure before pricing filled costUsd from OpenRouter. */
  harnessCostUsd?: number;
};

export type SessionRef = {
  harness: string;
  id: string;
  /** Resume is cwd-bound. */
  cwd: string;
  model: ModelRef;
  /** Last model-stream activity in the turn, or the turn's end when none arrived. */
  lastRequestStartedAt: string;
  /** Cache TTL bound to this session. */
  retentionTier: CacheTtl;
  compacted: boolean;
  /**
   * Session-cumulative token totals last read from the harness's usage command;
   * a later turn reports the delta. Adapters without cumulative counters omit it.
   */
  cumulativeUsage?: Usage;
  /** Context size the harness last reported for this session, in tokens. */
  contextTokens?: number;
  /** Context size before a compaction the next turn still has to prove. */
  compactedFrom?: number;
};

/** One call to the harness, after fallback expansion. */
export type TurnAttempt = {
  model: ModelRef;
  stop: Stop;
  usage: Usage;
  /** Harness that ran this call; stamped by the kernel tier walk. */
  harness?: string;
};

/**
 * One adapter call: a TurnResult without the fallback list. `attempts` holds
 * calls the adapter made inside this one (a lost session retried de novo), in
 * order, so the caller can record every restart.
 */
export type AdapterTurnResult = Omit<TurnResult, "attempts"> & {
  attempts: TurnAttempt[];
};

/**
 * One model a single call actually served, with the tokens it served. A
 * harness-native chain (a harness's own model aliases) can switch models
 * inside one call; these entries are measurement only — routing, admission
 * and fallback accounting keep using the requested alias.
 */
export interface ServedUsage {
  model: ModelRef;
  usage: Usage;
}

/** The live handle of a turn that is still running; it dies with the turn. */
export interface LiveTurn {
  /** Adds text to the running turn. Rejects when nothing was sent. */
  steer(text: string): Promise<void>;
}

/**
 * One tier's quota pool as the caller sees it. `live()` is the pre-call
 * decision before every retry and fallback; `dead(stop)` latches the pool the
 * moment a quota stop is final. The latch lands in memory before the store
 * write, so a leg already in flight sees it.
 */
export interface PoolLatch {
  live(): boolean;
  dead(stop: Stop): void;
}

export interface TurnRequest {
  model: ModelRef;
  effort?: string;
  cwd: string;
  prompt: string;
  /**
   * De-novo ask sent when a resumed launch cannot load its session and
   * retries fresh inside the same harness call. Rendered on demand, so the
   * files only it references reach the launch folder only when it is sent.
   */
  denovoPrompt?: () => string;
  session?: SessionRef;
  /** Same-harness fallback chain, tried in order after the primary. */
  fallbacks?: ModelRef[];
  /**
   * The quota pool this turn draws on. Absent when the caller tracks none: a
   * quota stop is still final, but there is no latch for another leg to read.
   */
  pool?: PoolLatch;
  /** Where a harness without native structured output expects the agent to write its outcome. */
  outcomePath?: string;
  /**
   * The three silence tiers (FI-103): response bounds waiting for the first
   * frame after the prompt, no-progress bounds silence between frames, and
   * abort bounds the whole turn. Zero disables a tier.
   */
  timeouts: { responseMs: number; noProgressMs: number; abortMs: number };
  /**
   * Kernel-supplied path to the shared wait-event log for this turn. Adapters
   * append harness-side wait events there so the kernel can exclude them from
   * silence accounting: recorded waits count against none of the turn timeouts
   * (response, no-progress, abort). Absent means no wait log is shared.
   */
  waitsPath?: string;
  /** Extra child-process environment entries for this turn. */
  env?: Record<string, string>;
  /**
   * Mid-turn silence probe (FI-103): text the adapter sends when no-progress
   * fires on a probeable harness, and the lenient Silent N
   * reply parse. Supplied by the kernel; a turn without one is never probed.
   */
  silenceProbe?: SilenceProbeExchange;
  /**
   * Cancellation from the kernel (the wall bound fired). Adapters kill their
   * child and report `cancelled`; aborting after the turn resolved is a no-op.
   */
  signal?: AbortSignal;
  /** Harness configuration passed through untouched. */
  opaque?: unknown;
  /**
   * Called once the prompt is on its way, when the harness can take text
   * mid-turn, so the caller can steer the running turn. A harness that cannot
   * never calls it.
   */
  onLive?: (turn: LiveTurn) => void;
  /**
   * Called once the harness knows the model received this turn's prompt: its
   * first output answering it. A turn that ends before that never calls it.
   * May be called again by a retry inside the same turn.
   */
  onPromptDelivered?: () => void;
  /**
   * Streamed usage from the active attempt while the turn is running. Each
   * call reports the active attempt's cumulative usage so far; a completed
   * attempt reported through `onAttempt` resets it for the next attempt.
   */
  onUsage?: (usage: Usage, model?: ModelRef) => void;
  /**
   * Streamed completed attempt (e.g. a retry or fallback hop) reported before
   * the turn returns, so a wall-bounded abort keeps earlier attempts alongside
   * the active one's streamed usage.
   */
  onAttempt?: (attempt: TurnAttempt) => void;
  /**
   * Adapter's abort-deadline report: every extension and probe outcome.
   * `deadlineMs` is absolute (`Date.now`); `note` is the probe engagement.
   * Kernel re-arms its wall, never shortens, ignores late signals.
   * `declaredWait` marks a deadline from a declared `Silent N` wait, which the
   * kernel wall may follow past its `2x abortMs` cap; absent reports stay capped.
   */
  onDeadline?: (event: {
    deadlineMs: number;
    note?: string;
    /** Deadline from a declared `Silent N` wait. */
    declaredWait?: true;
  }) => void;
}

export type TurnResult = {
  stop: Stop;
  /** The turn's process cleanup stayed unresolved: a process of it may still run. */
  unsettled?: boolean;
  text: string;
  usage: Usage;
  session?: SessionRef;
  /**
   * Only kernel-synthesized timeout/cancel results set it; `false` means the
   * orphaned harness turn had not settled when the settle grace expired, so
   * `session` is dropped (resuming it could queue a second writer behind the
   * orphan) and callers must start the next leg fresh without offering the
   * prior session either.
   */
  orphanSettled?: boolean;
  /** Model actually used (primary or the last fallback that produced this result). */
  model: ModelRef;
  /** Every attempt made for this turn; empty/one entry when no retry or fallback ran. */
  attempts?: TurnAttempt[];
  /**
   * Per-model split of this turn when the harness resolved its model inside one
   * call (a native chain); `usage` is the sum of these entries. Absent when the
   * call retried — earlier calls are outside it — so such a turn keeps the
   * aggregate usage and its single attributable model.
   */
  served?: ServedUsage[];
  /** Path to the raw stream transcript, when the harness stores one. */
  transcript?: string;
};

/**
 * Whether a session recorded by `from` may be resumed by `to`. Same-harness
 * resume is always allowed; every other pair starts de novo with the rendered
 * prompt unless the run config declares that edge in its `from` -> `to`
 * direction.
 */
export function portable(
  from: string,
  to: string,
  graph: { from: string; to: string }[] = [],
): boolean {
  return from === to || graph.some((e) => e.from === from && e.to === to);
}

/**
 * What a session-end compaction produced: the stored ref plus the tokens the
 * summarization call consumed. `usage` is absent when the harness cannot
 * measure it (no adapter reports compaction usage yet except the fake).
 */
export interface CompactResult {
  session: SessionRef;
  usage?: Usage;
}

/**
 * The handles one harness child's shared exit path needs: stdin close, group
 * kill and the leader's exit.
 */
export interface HarnessExitHandle {
  /** Closes stdin (drains accepted commands); no-op when stdin is ignored. */
  closeStdin: () => void;
  /** Signals the harness process group (capturing re-grouped trees first). */
  kill: (signal: NodeJS.Signals) => void;
  /** Resolves when the harness leader exits and its exit path settles (stdio close or the kill/settlement bound). */
  exited: Promise<unknown>;
  /** Observed leader exit (stdio may still be open). */
  hasExited: () => boolean;
}

export interface Harness {
  id: string;
  /** Probed at pre-flight, per model. */
  caps(model: ModelRef): Promise<Caps>;
  /** Live model/effort discovery for harnesses that only expose it in a session. */
  probe?(model: ModelRef): Promise<ModelProbe>;
  /**
   * Pre-flight probes each configured leg's credentials; absent skips the check.
   */
  auth?(model: ModelRef): Promise<AuthProbe>;
  /**
   * One probe session answers both the model and credential questions
   * for a configured leg. Absent falls back to the individual
   * `probe`/`auth` members.
   */
  probeLeg?(model: ModelRef): Promise<ProbeAnswers>;
  turn(req: TurnRequest): Promise<TurnResult>;
  /**
   * Whether the harness's process for this session is still running. A turn
   * may report its stop before a child that writes the outcome has exited;
   * absent means the harness cannot tell, so the kernel does not wait.
   */
  isLive?(session?: SessionRef): boolean | Promise<boolean>;
  /**
   * Resolves when that process exits, or after `timeoutMs` when positive.
   * The caller rechecks `isLive` and owns the bound.
   */
  waitExit?(session?: SessionRef, timeoutMs?: number): Promise<void>;
  /** Absent capability = missing member, a type error at the call site. */
  compact?(ref: SessionRef): Promise<CompactResult>;
}
