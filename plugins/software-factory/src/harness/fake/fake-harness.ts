import fs from "node:fs";
import path from "node:path";
import { reapSeamStrays } from "../../core/seam-processes.js";
import { STOPPED_TASK_SETTLER_STEP } from "../../kernel/pending-signal.js";
import type {
  AuthProbe,
  Caps,
  CompactResult,
  Harness,
  LiveTurn,
  ModelProbe,
  ModelRef,
  SessionRef,
  Stop,
  TurnRequest,
  TurnResult,
  Usage,
} from "../types.js";
import type {
  FakeHarnessOptions,
  FakeScriptOptions,
  FakeTurnHandler,
  FakeTurnIdentity,
} from "./types.js";

export type {
  FakeHarnessOptions,
  FakeScriptOptions,
  FakeTurnContext,
  FakeTurnHandler,
  FakeTurnIdentity,
} from "./types.js";

/**
 * The agent-visible ask (instruction plus the launch folder it points at) captured
 * while the turn runs: the folder files may be overwritten by its repairs, so tests
 * asserting on a recorded call read the snapshot instead.
 */
const visibleAsks = new WeakMap<object, string>();

/** The captured visible ask for a recorded request, when it was snapshotted. */
export function fakeVisibleAsk(req: object): string | undefined {
  return visibleAsks.get(req);
}

/**
 * The ask an agent can read: the instruction plus the launch-folder contents its
 * marker names, when the folder exists. Only the folder's manifest and the
 * current step named by that manifest are included, so files belonging to
 * other steps (an already-rendered fragment, say) are not part of the ask. A
 * caller judging the ask's content (an already-rendered fragment, a duplicate
 * note, a recorded turn) reads this, never the bare marker text.
 */
export function visibleAskText(prompt: string): string {
  const marker = /Prepared for this turn: `([^`]+)`/.exec(prompt);
  if (!marker) return prompt;
  return `${prompt}\n${readFolderText(marker[1]!)}`;
}

/** Step named by a launch folder's manifest, when present. */
function manifestStepOf(folder: string): string | undefined {
  try {
    const text = fs.readFileSync(path.join(folder, "manifest.yaml"), "utf8");
    const match = /^step:\s*(?:"([^"]+)"|'([^']+)'|([^\s#]+))/m.exec(text);
    return match?.[1] ?? match?.[2] ?? match?.[3];
  } catch {
    return undefined;
  }
}

/**
 * The manifest and current-step files under a launch folder, headers before
 * bodies, in path order. Files belonging to sibling steps are not this ask.
 */
function readFolderText(folder: string): string {
  const step = manifestStepOf(folder);
  const roots =
    step === undefined
      ? [folder]
      : [path.join(folder, "manifest.yaml"), path.join(folder, "steps", step)];
  const files: string[] = [];
  const walk = (target: string): void => {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(target);
    } catch {
      return;
    }
    if (stat.isFile()) {
      files.push(target);
      return;
    }
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(target, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(target, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) files.push(full);
    }
  };
  for (const root of roots) walk(root);
  return files
    .sort()
    .map((file) => {
      try {
        const rel = path.relative(folder, file).split(path.sep).join("/");
        return `\n## ${rel}\n\n${fs.readFileSync(file, "utf8")}`;
      } catch {
        return "";
      }
    })
    .join("");
}

const DEFAULT_FAKE_CAPS: Caps = {
  resume: true,
  resumeAcrossModels: true,
  compact: "local",
  structuredOutput: "none",
  usage: { cache: true, cost: true },
};

/**
+ * Recovers the turn's identity from `req.outcomePath`. Record directories are
+ * `NNNNN-i<iteration>[-<slug>]-<step>-r<round>`; agent steps are single
+ * tokens except the stopped-task settler's, so the step is that id or the
+ * last segment, and the slug is the rest. Script
+ * steps never reach the harness, so their dashed ids never appear here.
+ */
export function fakeTurnIdentity(req: TurnRequest): FakeTurnIdentity {
  if (!req.outcomePath) return { record: "" };
  const outcomeDir = path.dirname(req.outcomePath);
  const record = path.basename(
    path.basename(outcomeDir) === "outcome"
      ? path.dirname(outcomeDir)
      : outcomeDir,
  );
  const middle = record.replace(/^\d{5}-i\d+/, "").replace(/-r\d+$/, "");
  if (middle.endsWith(`-${STOPPED_TASK_SETTLER_STEP}`)) {
    return {
      record,
      slug:
        middle.slice(1, -(STOPPED_TASK_SETTLER_STEP.length + 1)) || undefined,
      step: STOPPED_TASK_SETTLER_STEP,
    };
  }
  const parts = middle.split("-").filter((part) => part.length > 0);
  if (parts.length === 0) return { record };
  const step = parts[parts.length - 1];
  const slug = parts.length > 1 ? parts.slice(0, -1).join("-") : undefined;
  return { record, slug, step };
}

/** Names the request an unmatched turn carried, for the failure message. */
function describeRequest(req: TurnRequest): string {
  const { record, slug, step } = fakeTurnIdentity(req);
  if (!record) return "";
  const named = [
    slug === undefined ? "no slug" : `slug "${slug}"`,
    step === undefined ? "no step" : `step "${step}"`,
  ].join(", ");
  return ` (${record}: ${named})`;
}

export function emptyUsage(): Usage {
  return {
    in: 0,
    cacheRead: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    out: 0,
    reasoningOut: 0,
  };
}

/**
 * Builds a TurnResult for a scripted handler. Missing fields default to a
 * completed turn with zero usage; the harness fills in the session when the
 * handler leaves it out.
 */
export function fakeTurnResult(
  req: TurnRequest,
  patch: Partial<Omit<TurnResult, "usage">> & { usage?: Partial<Usage> } = {},
): TurnResult {
  const model = patch.model ?? req.model;
  const stop = patch.stop ?? { kind: "done" };
  const usage = { ...emptyUsage(), ...patch.usage };
  return {
    stop,
    text: patch.text ?? "",
    usage,
    session: patch.session ?? req.session,
    model,
    attempts: patch.attempts ?? [{ model, stop, usage }],
    served: patch.served,
    transcript: patch.transcript,
  };
}

/**
 * Scripted harness for behavior tests. Each call to `turn` consumes the first
 * queued handler whose `when` matches (or the head of the queue when nothing
 * is bound); the handler may write files under `req.cwd` and the outcome
 * file, and returns the TurnResult the harness reports.
 *
 * Session ids: a resumed request keeps its SessionRef (including id and cwd),
 * a fresh request gets a unique id. Usage numbers and every Stop cause
 * (including each `infra` cause) pass through unchanged.
 */
export class FakeHarness implements Harness {
  public readonly id: string;
  public readonly calls: TurnRequest[] = [];
  public readonly compactions: SessionRef[] = [];
  /** The harness's child-process probe, when the test staged one. */
  public isLive?: (session?: SessionRef) => boolean | Promise<boolean>;
  /** The harness's child-exit wait, when the test staged one. */
  public waitExit?: (session?: SessionRef, timeoutMs?: number) => Promise<void>;
  /**
   * The fake's live probe, answering every model with the canned answer when
   * the constructor was given one; absent keeps the fake probe-less so
   * pre-flight's static checks apply. Tests may reassign it.
   */
  public probe?: (model: ModelRef) => Promise<ModelProbe>;
  /**
   * The fake's auth probe, answering through the constructor's handler; absent
   * keeps the fake auth-probe-less. Tests may reassign it.
   */
  public auth?: (model: ModelRef) => Promise<AuthProbe>;
  private readonly capsConfig: Caps;
  private readonly handlers: {
    handler: FakeTurnHandler;
    when?: (req: TurnRequest) => boolean;
    fallback: boolean;
    undelivered: boolean;
  }[] = [];
  private readonly sessions = new Map<string, SessionRef>();
  private readonly live?: (req: TurnRequest) => LiveTurn | Promise<LiveTurn>;
  private sessionCounter = 0;

  constructor(opts: FakeHarnessOptions = {}) {
    this.id = opts.id ?? "fake";
    this.live = opts.live;
    const probeEffort = opts.probe?.effort;
    if (probeEffort !== undefined) {
      this.probe = async () => ({
        listed: true,
        available: [],
        effort: probeEffort,
      });
    }
    const auth = opts.auth;
    if (auth) this.auth = async (model) => await auth(model);
    this.capsConfig = {
      ...DEFAULT_FAKE_CAPS,
      ...opts.caps,
      usage: { ...DEFAULT_FAKE_CAPS.usage, ...opts.caps?.usage },
    };
  }

  /**
+   * Queues a turn's scripted behavior. With `when`, the handler serves the
+   * first matching request no matter which turn calls first; without it, the
+   * handler serves the next unmatched request in queue order.
+   */
  script(handler: FakeTurnHandler, opts: FakeScriptOptions = {}): this {
    this.handlers.push({
      handler,
      when: opts.when,
      fallback: opts.fallback ?? false,
      undelivered: opts.undelivered ?? false,
    });
    return this;
  }

  /** Queues a turn that only differs from the defaults by `patch`. */
  scriptResult(
    patch: Partial<Omit<TurnResult, "usage">> & { usage?: Partial<Usage> },
    opts: FakeScriptOptions = {},
  ): this {
    return this.script((req) => fakeTurnResult(req, patch), opts);
  }

  async caps(_model: ModelRef): Promise<Caps> {
    return this.capsConfig;
  }

  /** Consumes the handler that serves this request, or throws when none does. */
  private takeHandler(
    req: TurnRequest,
    n: number,
  ): (typeof this.handlers)[number] {
    // The match runs synchronously at call time, so concurrent turns cannot
    // interleave between the scan and the splice. A fallback bound to this
    // request beats an unbound positional script, while an explicit binding
    // still beats the fallback.
    const matches = (entry: { when?: (req: TurnRequest) => boolean }) =>
      !entry.when || entry.when(req);
    let index = this.handlers.findIndex(
      (entry) => entry.fallback && matches(entry),
    );
    if (index >= 0) {
      const explicit = this.handlers.findIndex(
        (entry) =>
          !entry.fallback && entry.when !== undefined && matches(entry),
      );
      if (explicit >= 0) index = explicit;
    } else {
      index = this.handlers.findIndex(matches);
    }
    if (index < 0) {
      throw new Error(
        `FakeHarness: no scripted turn for request ${n}${describeRequest(req)}`,
      );
    }
    const entry = this.handlers[index];
    if (!entry) throw new Error("FakeHarness: handler index out of range");
    if (!entry.fallback) this.handlers.splice(index, 1);
    return entry;
  }

  /** Resolves the session a turn reports, keeping or refreshing its lifetime. */
  private resolveSession(req: TurnRequest, outcome: TurnResult): SessionRef {
    // A resumed request keeps its id, cwd and compacted flag, but the request
    // restarts the cache lifetime, as the real adapters report. Only a
    // handler-set session (a different ref than the request carried) passes
    // through untouched, so tests can stage a cold transcript.
    const override =
      outcome.session !== undefined && outcome.session !== req.session
        ? outcome.session
        : undefined;
    const base = override ?? req.session ?? this.newSession(req);
    const session = override
      ? base
      : { ...base, lastRequestStartedAt: new Date().toISOString() };
    this.sessions.set(session.id, session);
    return session;
  }

  /** Writes the handler's outcome JSON to the request's outcome path. */
  private writeOutcome(req: TurnRequest, value: unknown): void {
    if (!req.outcomePath) {
      throw new Error("FakeHarness: request has no outcomePath");
    }
    fs.mkdirSync(path.dirname(req.outcomePath), { recursive: true });
    fs.writeFileSync(
      req.outcomePath,
      `${JSON.stringify(value, null, 2)}\n`,
      "utf8",
    );
  }

  async turn(req: TurnRequest): Promise<TurnResult> {
    visibleAsks.set(req, visibleAskText(req.prompt));
    this.calls.push(req);
    if (req.onLive && this.live) req.onLive(await this.live(req));
    const n = this.calls.length;
    const entry = this.takeHandler(req, n);
    if (!entry.undelivered) req.onPromptDelivered?.();
    // An aborted request ends the turn even when the script never settles,
    // so the `finally` seam reap runs on abort like a real harness whose
    // child was signalled. The late script result is dropped by the caller.
    const signal = req.signal;
    let onAbort: (() => void) | undefined;
    const aborted = signal
      ? new Promise<TurnResult>((resolve) => {
          const resolveCancelled = (): void =>
            resolve(fakeTurnResult(req, { stop: { kind: "cancelled" } }));
          if (signal.aborted) {
            resolveCancelled();
            return;
          }
          onAbort = resolveCancelled;
          signal.addEventListener("abort", onAbort, { once: true });
        })
      : undefined;
    try {
      const scripted = entry.handler(req, {
        n,
        writeOutcome: (value) => this.writeOutcome(req, value),
        streamUsage: (usage, model) => {
          req.onUsage?.({ ...emptyUsage(), ...usage }, model ?? req.model);
        },
        streamAttempt: (attempt) => {
          req.onAttempt?.({
            model: attempt.model,
            stop: attempt.stop,
            usage: { ...emptyUsage(), ...attempt.usage },
            ...(attempt.harness ? { harness: attempt.harness } : {}),
          });
        },
      });
      const outcome = aborted
        ? await Promise.race([scripted, aborted])
        : await scripted;
      const session = this.resolveSession(req, outcome);
      return {
        ...outcome,
        stop: outcome.stop as Stop,
        usage: { ...emptyUsage(), ...outcome.usage },
        session,
      };
    } finally {
      if (onAbort) signal?.removeEventListener("abort", onAbort);
      await reapSeamStrays();
    }
  }

  /**
   * A hot compaction: the transcript reread from cache plus the summary
   * write. Fixed synthetic tokens; the kernel prices them like any usage.
   */
  async compact(ref: SessionRef): Promise<CompactResult> {
    this.compactions.push(ref);
    const session = {
      ...ref,
      lastRequestStartedAt: new Date().toISOString(),
      compacted: true,
    };
    this.sessions.set(session.id, session);
    return { session, usage: { ...emptyUsage(), cacheRead: 8000, out: 400 } };
  }

  /** Sessions the harness has seen, keyed by id. */
  knownSessions(): ReadonlyMap<string, SessionRef> {
    return this.sessions;
  }

  private newSession(req: TurnRequest): SessionRef {
    return {
      harness: this.id,
      id: `fake-session-${++this.sessionCounter}`,
      cwd: req.cwd,
      model: req.model,
      lastRequestStartedAt: new Date().toISOString(),
      retentionTier: "short",
      compacted: false,
    };
  }
}
