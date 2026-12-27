import { parseJsonLine, parseJsonLines } from "../../core/json.js";
import type { Usage } from "../types.js";
import type { AcpxUsageFields } from "./config.js";
import { usageFromAcpxResult } from "./result-usage.js";
import type { AcpxError, AcpxTurnSummary } from "./types.js";

/**
 * ACP `usage_update.cost` is the session-cumulative figure in USD, not this
 * turn's spend. Any other currency is not a `Usage` dollar amount, so it
 * stays unknown (config/acpx-verify.md §4).
 */
function usageUpdateCost(update: unknown): number | undefined {
  const cost = objectValue(objectValue(update)?.cost);
  if (cost?.currency !== "USD") return undefined;
  return typeof cost.amount === "number" &&
    Number.isFinite(cost.amount) &&
    cost.amount >= 0
    ? cost.amount
    : undefined;
}

/** An object value, or undefined for primitives, null and absent values. */
function objectValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Error objects a session_info_update's `_meta` names, direct and nested. */
function errorCandidates(
  meta: Record<string, unknown>,
): Record<string, unknown>[] {
  const candidates: Record<string, unknown>[] = [];
  const direct = objectValue(meta.error);
  if (direct) candidates.push(direct);
  for (const value of Object.values(meta)) {
    const nested = objectValue(objectValue(value)?.error);
    if (nested) candidates.push(nested);
  }
  return candidates;
}

/** The status an adapter's error-info object names, whatever the adapter called it: its own or one nested level down. */
function errorInfoStatus(raw: Record<string, unknown>): number | undefined {
  for (const [key, value] of Object.entries(raw)) {
    if (!key.endsWith("ErrorInfo")) continue;
    const info = objectValue(value);
    if (!info) continue;
    if (typeof info.httpStatusCode === "number") return info.httpStatusCode;
    for (const child of Object.values(info)) {
      const status = objectValue(child)?.httpStatusCode;
      if (typeof status === "number") return status;
    }
  }
  return undefined;
}

/** One candidate's code, message and nested data, as the adapter reported them. */
function adapterError(raw: Record<string, unknown>): AcpxError {
  const infoStatus = errorInfoStatus(raw);
  const code =
    typeof raw.httpStatusCode === "number"
      ? raw.httpStatusCode
      : (infoStatus ?? (typeof raw.code === "number" ? raw.code : undefined));
  const message = typeof raw.message === "string" ? raw.message : undefined;
  const details =
    typeof raw.additionalDetails === "string"
      ? raw.additionalDetails
      : typeof raw.details === "string"
        ? raw.details
        : undefined;
  const errorName =
    typeof raw.errorName === "string" ? raw.errorName : undefined;
  return {
    ...(code !== undefined ? { code } : {}),
    ...(message ? { message } : {}),
    data: {
      ...(details ? { details } : {}),
      ...(errorName ? { errorName } : {}),
    },
  };
}

/** Extracts adapter-level error metadata from a session_info_update frame. */
function extractAdapterError(update: unknown): AcpxError | undefined {
  const meta = objectValue(objectValue(update)?._meta);
  if (!meta) return undefined;
  const raw = errorCandidates(meta)[0];
  return raw ? adapterError(raw) : undefined;
}

/**
 * A `session_info_update` with an adapter's `<agent>/retry` notice: set while
 * the provider transport is retried, null when the next attempt starts. It
 * repeats for as long as an outage lasts, so it is no turn progress.
 */
function isProviderRetry(frame: unknown): boolean {
  const rpc = objectValue(frame);
  if (rpc?.method !== "session/update") return false;
  const update = objectValue(objectValue(rpc.params)?.update);
  if (update?.sessionUpdate !== "session_info_update") return false;
  const meta = objectValue(update._meta);
  return !!meta && Object.keys(meta).some((key) => key.endsWith("/retry"));
}

/**
 * Methods an agent sends to the client (permission asks, file access and
 * terminal control), as opposed to the client's `session/prompt` request.
 * These are agent-to-client requests, except `mcp/message`, which is
 * bidirectional; `terminal/cancel` is client-to-agent and excluded.
 */
const CLIENT_REQUEST_METHODS = new Set([
  "session/request_permission",
  "fs/read_text_file",
  "fs/write_text_file",
  "terminal/create",
  "terminal/output",
  "terminal/wait_for_exit",
  "terminal/kill",
  "terminal/release",
  "elicitation/create",
  "mcp/message",
]);

/** acpx's own mid-turn request to the agent, printed on the running prompt's stream. */
const STEERING_METHOD = "_session/steering";

/** The user's words coming back, a steer's included: no sign of life from the agent's turn. */
function isUserEcho(frame: unknown): boolean {
  const params = objectValue(objectValue(frame)?.params);
  return objectValue(params?.update)?.sessionUpdate === "user_message_chunk";
}

/**
 * Parser for acpx's `--format json` stdout: a raw ACP JSON-RPC transcript, not
 * an acpx event stream. The two directions run independent id sequences in one
 * stream, so an agent-to-client answer can reuse the prompt id; the prompt
 * result is the id-matching `session/prompt` response carrying a `stopReason`.
 *
 * Client-to-agent traffic is the `session/prompt` request and its response.
 * Agent-to-client traffic is the requests in `CLIENT_REQUEST_METHODS` and
 * their answers: a pending request's id marks its answer as neither a turn
 * error nor the prompt result, even when the id collides with the prompt's.
 *
 * Agent text arrives as `agent_message_chunk` notifications. Flush on every
 * other session update so a banner and the model reply are separate messages;
 * the last one is what the turn returns.
 */
export class AcpxTranscriptParser {
  private promptId: string | number | undefined;
  private readonly pendingClientRequests = new Set<string | number>();
  private readonly pendingSteers = new Set<string | number>();
  private promptResult?: Record<string, unknown>;
  private sessionId?: string;
  private readonly errors: AcpxError[] = [];
  private adapterError?: AcpxError;
  private currentText = "";
  private lastText = "";
  private messageId?: string;
  private readonly openToolCalls = new Map<string, string | undefined>();
  private costUsd?: number;
  private readonly fields?: AcpxUsageFields;
  private readonly onUsage?: (usage: Usage) => void;
  private readonly onDelivered?: () => void;

  /** Told every piece of agent text that answers the prompt. */
  onAgentText?: (text: string) => void;
  private compaction?: string;
  private contextFirst?: number;
  private contextLast?: number;
  private toolCallSeen = false;

  constructor(
    fields?: AcpxUsageFields,
    onUsage?: (usage: Usage) => void,
    onDelivered?: () => void,
  ) {
    this.fields = fields;
    this.onUsage = onUsage;
    this.onDelivered = onDelivered;
  }

  /** Whether the prompt result settled; a settled-but-live child is yielded. */
  hasPromptResult(): boolean {
    return this.promptResult !== undefined;
  }

  /** Name of the first still-open tool call, when one is open. */
  openToolCallName(): string | undefined {
    const first = this.openToolCalls.entries().next().value;
    if (!first) return undefined;
    const [id, title] = first;
    return title ? `${title} (${id})` : id;
  }

  /** Takes a steering request or its answer out of the turn's frames; a refused steer is not a turn error. */
  private feedSteering(frame: unknown): boolean {
    const rpc = objectValue(frame);
    const id = rpc?.id;
    if (typeof id !== "string" && typeof id !== "number") return false;
    if (rpc?.method === STEERING_METHOD) {
      this.pendingSteers.add(id);
      return true;
    }
    if (rpc?.method !== undefined || this.pendingClientRequests.has(id))
      return false;
    return this.pendingSteers.delete(id);
  }

  /** Applies one stdout line; false when it is no turn progress: a provider retry notice, steering traffic or an echo of the user's text. */
  feedLine(line: string): boolean {
    const frame = parseJsonLine(line);
    if (frame === undefined) return true;
    if (this.feedSteering(frame)) return false;
    this.feed(frame);
    return !isProviderRetry(frame) && !isUserEcho(frame);
  }

  result(): AcpxTurnSummary {
    this.flush();
    const usage = usageFromAcpxResult(this.promptResult?.usage, this.fields);
    const stopReason = this.promptResult?.stopReason;
    // The last update of the turn carries the newest session total.
    if (this.costUsd !== undefined) usage.costUsd = this.costUsd;
    return {
      text: this.lastText,
      usage,
      ...(typeof stopReason === "string" ? { stopReason } : {}),
      ...(this.sessionId ? { sessionId: this.sessionId } : {}),
      errors: [...this.errors],
      ...(this.adapterError ? { adapterError: this.adapterError } : {}),
      ...(this.compaction !== undefined ? { compaction: this.compaction } : {}),
      ...(this.contextLast !== undefined
        ? {
            contextTokens: { first: this.contextFirst, last: this.contextLast },
          }
        : {}),
    };
  }

  /** Records a `session/prompt` request id; true when the frame was one. */
  private feedPromptRequest(frame: Record<string, unknown>): boolean {
    const id = frame.id;
    if (
      frame.method !== "session/prompt" ||
      (typeof id !== "string" && typeof id !== "number")
    ) {
      return false;
    }
    this.promptId = id;
    // Text replayed while the session loaded answers an earlier prompt.
    this.currentText = "";
    this.lastText = "";
    this.messageId = undefined;
    this.openToolCalls.clear();
    return true;
  }

  private emitUsage(): void {
    if (!this.onUsage) return;
    const usage = usageFromAcpxResult(this.promptResult?.usage, this.fields);
    if (this.costUsd !== undefined) usage.costUsd = this.costUsd;
    this.onUsage(usage);
  }

  /** Context size and compaction status, once the prompt was sent: replayed updates name neither. */
  private feedSessionFacts(update: Record<string, unknown>): void {
    if (update.sessionUpdate === "tool_call") this.toolCallSeen = true;
    if (update.sessionUpdate === "compaction_update") {
      if (typeof update.status === "string") this.compaction = update.status;
      return;
    }
    if (update.sessionUpdate !== "usage_update") return;
    const { used } = update;
    if (typeof used !== "number" || !(used > 0)) return;
    if (!this.toolCallSeen) this.contextFirst ??= used;
    this.contextLast = used;
  }

  /** Applies one `session/update` notification's update and session id. */
  private feedUpdate(params: unknown): void {
    const notification = objectValue(params);
    const update = objectValue(notification?.update);
    // Updates replayed while a session loads precede the prompt request.
    if (
      this.promptId !== undefined &&
      (update?.sessionUpdate === "agent_message_chunk" ||
        update?.sessionUpdate === "agent_thought_chunk" ||
        update?.sessionUpdate === "tool_call")
    ) {
      this.onDelivered?.();
    }
    if (typeof notification?.sessionId === "string")
      this.sessionId = notification.sessionId;
    if (this.promptId !== undefined && update) this.feedSessionFacts(update);
    if (update?.sessionUpdate === "usage_update") {
      const cost = usageUpdateCost(update);
      if (cost !== undefined) {
        this.costUsd = cost;
        this.emitUsage();
      }
    }
    if (update?.sessionUpdate === "session_info_update") {
      const adapterErr = extractAdapterError(update);
      if (adapterErr) this.adapterError = adapterErr;
    }
    if (
      update?.sessionUpdate === "tool_call" ||
      update?.sessionUpdate === "tool_call_update"
    ) {
      this.feedToolUpdate(update);
    }
    if (update?.sessionUpdate === "agent_message_chunk") {
      this.feedChunk(update);
    } else if (update?.sessionUpdate !== "agent_thought_chunk") {
      this.flush();
    }
  }

  /** Tracks tool calls that are still running across the turn's updates. */
  private feedToolUpdate(update: Record<string, unknown>): void {
    const toolCallId = update.toolCallId;
    if (typeof toolCallId !== "string") return;
    const title = typeof update.title === "string" ? update.title : undefined;
    const status = update.status;
    if (status === "completed" || status === "failed") {
      this.openToolCalls.delete(toolCallId);
    } else if (status !== undefined) {
      this.openToolCalls.set(
        toolCallId,
        title ?? this.openToolCalls.get(toolCallId),
      );
    } else if (update.sessionUpdate === "tool_call") {
      this.openToolCalls.set(
        toolCallId,
        title ?? this.openToolCalls.get(toolCallId),
      );
    }
  }

  /** Records the turn's prompt result; true when the frame carried it. */
  private feedPromptResult(frame: Record<string, unknown>): boolean {
    const result = objectValue(frame.result);
    if (!result || this.promptId === undefined || frame.id !== this.promptId) {
      return false;
    }
    // Agent-to-client answers (permission asks) run their own id sequence in
    // the same stream and can reuse the prompt id; only a PromptResponse
    // (a string stopReason) settles the prompt.
    if (typeof result.stopReason !== "string") return false;
    this.promptResult = result;
    if (typeof result.sessionId === "string") this.sessionId = result.sessionId;
    this.flush();
    if (result.stopReason !== "cancelled") this.onDelivered?.();
    if (result.usage !== undefined) this.emitUsage();
    return true;
  }

  /** Records an agent-to-client request id; true when the frame was one. */
  private noteClientRequest(frame: Record<string, unknown>): boolean {
    if (
      typeof frame.method !== "string" ||
      !CLIENT_REQUEST_METHODS.has(frame.method)
    ) {
      return false;
    }
    const id = frame.id;
    if (typeof id !== "string" && typeof id !== "number") return false;
    this.pendingClientRequests.add(id);
    return true;
  }

  /** Pending agent-to-client request id this frame answers, if any. */
  private pendingClientRequestId(
    frame: Record<string, unknown>,
  ): string | number | undefined {
    const id = frame.id;
    return (typeof id === "string" || typeof id === "number") &&
      this.pendingClientRequests.has(id)
      ? id
      : undefined;
  }

  private feed(frame: unknown): void {
    const rpc = objectValue(frame);
    if (!rpc) return;
    if (this.feedPromptRequest(rpc)) return;
    if (this.noteClientRequest(rpc)) return;
    if (rpc.method === "session/update") {
      this.feedUpdate(rpc.params);
      return;
    }
    const pendingId = this.pendingClientRequestId(rpc);
    if (rpc.error) {
      // An error answer to an agent-to-client request (e.g. an unsupported
      // permission ask) is not a turn error.
      if (pendingId !== undefined) {
        this.pendingClientRequests.delete(pendingId);
        return;
      }
      this.errors.push(rpc.error as AcpxError);
      return;
    }
    if (this.feedPromptResult(rpc)) return;
    if (pendingId !== undefined) {
      this.pendingClientRequests.delete(pendingId);
      return;
    }
    const sessionId = objectValue(rpc.result)?.sessionId;
    if (typeof sessionId === "string") this.sessionId = sessionId;
  }

  private feedChunk(update: Record<string, unknown>): void {
    const text = objectValue(update.content)?.text;
    if (typeof text !== "string") return;
    if (this.promptId !== undefined) this.onAgentText?.(text);
    const messageId =
      typeof update.messageId === "string" ? update.messageId : undefined;
    if (messageId !== this.messageId) {
      this.flush();
      this.messageId = messageId;
    }
    this.currentText += text;
  }

  private flush(): void {
    if (!this.currentText) return;
    this.lastText = this.currentText;
    this.currentText = "";
    this.messageId = undefined;
  }
}

/** Collects the error frames from one acpx process's stdout. */
export function acpxErrors(stdout: string): AcpxError[] {
  const errors: AcpxError[] = [];
  for (const frame of parseJsonLines(stdout)) {
    const error = (frame as { error?: unknown } | null | undefined)?.error;
    if (error) errors.push(error as AcpxError);
  }
  return errors;
}
