import os from "node:os";
import path from "node:path";
import { logger } from "../../core/logger.js";
import { errorMessage } from "../../core/text.js";
import { LocalConfig } from "../local-config.js";
import { promptGroupIsLive, waitForPromptGroupExit } from "./liveness.js";
import type { RetryPolicy } from "../fallback.js";
import { retryTurn } from "../run-turn.js";
import type {
  AuthProbe,
  Caps,
  CompactResult,
  Harness,
  ModelRef,
  ModelProbe,
  ProbeAnswers,
  SessionRef,
  TurnRequest,
  TurnResult,
} from "../types.js";
import { aliasConfigFor, resolveAcpxAlias } from "./alias.js";
import { compactionVerdict } from "./compaction.js";
import type { CompactionVerdictPatterns } from "./compaction-types.js";
import { packageBinDir, resolveAcpxCommand } from "./command.js";
import { acpxArgs, acpxEnv, acpxEnvAppend, appendEnvPath } from "./options.js";
import { probeAcpxLeg } from "./probe.js";
import { acpxStateRoot, resolveAcpxAgentRoute } from "./raw-route.js";
import { preparedConfig } from "./run-config.js";
import {
  type AcpxRuntime,
  readAcpxSessionUsage,
  runAcpxCommand,
  runAcpxTurn,
} from "./turn.js";
import { zeroUsage } from "../usage.js";
import { turnUsageFromTotals } from "./usage.js";
import type { AcpxHarnessOptions, AliasResolution } from "./types.js";

export type { AcpxHarnessOptions } from "./types.js";

/**
 * One named acpx session per turn chain, model via the global flag, effort via
 * the session config option; a run-config suffix map splits effort out of the
 * model id. Every harness is a route here: what sets one apart is its entry's
 * data, never code.
 */
export class AcpxHarness implements Harness {
  readonly id: string;
  private readonly runtime: ReturnType<typeof runtimeOf>;
  private readonly retry: Partial<RetryPolicy>;
  private readonly compactCommand: string;
  private readonly compactVerdict: CompactionVerdictPatterns | undefined;
  private readonly aliases = new Map<string, Promise<AliasResolution>>();
  // Direct probe/auth callers share one session per model.
  private readonly probes = new Map<string, Promise<ProbeAnswers>>();

  constructor(opts: AcpxHarnessOptions) {
    this.id = opts.id;
    this.runtime = runtimeOf(opts);
    this.retry = opts.retry ?? {};
    this.compactCommand = opts.compactCommand ?? "/compact";
    this.compactVerdict = opts.compactVerdict;
  }

  /** Whether the prompt child recorded for this session still has a live group. */
  isLive(session?: SessionRef): boolean {
    return promptGroupIsLive(this.runtime.activePids, session);
  }

  /** Polls the session's prompt group until it exits or the caller's bound ends. */
  async waitExit(session?: SessionRef, timeoutMs = 0): Promise<void> {
    await waitForPromptGroupExit(this.runtime.activePids, session, timeoutMs);
  }

  async caps(_model: ModelRef): Promise<Caps> {
    return {
      resume: true,
      resumeAcrossModels: this.runtime.acpx.resumeAcrossModels !== false,
      compact: this.runtime.acpx.compact === true ? "server" : "none",
      structuredOutput: "none",
      // ACP carries cost on `usage_update`; a silent agent leaves it unknown.
      usage: { cache: this.runtime.acpx.usage?.cache ?? false, cost: true },
    };
  }

  async turn(req: TurnRequest): Promise<TurnResult> {
    return retryTurn(req, this.retry, async (requested) => {
      let model: ModelRef;
      try {
        model = await this.concreteModel(requested);
      } catch (error) {
        return unresolvedTurn(requested, error);
      }
      return runAcpxTurn(this.runtime, req, model);
    });
  }

  async probeLeg(model: ModelRef): Promise<ProbeAnswers> {
    const resolution = await this.resolveAlias(model);
    if (resolution && "known" in resolution) {
      return {
        model: {
          ok: true,
          value: { listed: false, available: resolution.known, effort: null },
        },
        auth: {
          ok: false,
          error: `harness "${this.id}" knows no model alias "${model.id}"; known: ${resolution.known.join(", ")}`,
        },
      };
    }
    const concrete = resolution?.model ?? model;
    const answers = await probeAcpxLeg(
      this.runtime,
      this.runtime.acpx,
      concrete,
    );
    if (!resolution) return answers;
    if (!answers.model.ok) return answers;
    logger.info(
      `[factory] harness "${this.id}" serves ${model.id} with ${concrete.id}${concrete.effort ? ` at ${concrete.effort}` : ""}`,
    );
    return {
      ...answers,
      model: {
        ok: true,
        value: concrete.effort
          ? { ...answers.model.value, modelEffort: concrete.effort }
          : answers.model.value,
      },
    };
  }

  /** One shared probe session per model for direct probe/auth callers. */
  private cachedProbe(model: ModelRef): Promise<ProbeAnswers> {
    let pending = this.probes.get(model.id);
    if (!pending) {
      pending = this.probeLeg(model);
      this.probes.set(model.id, pending);
      pending.catch(() => this.probes.delete(model.id));
    }
    return pending;
  }

  async probe(model: ModelRef): Promise<ModelProbe> {
    const answers = await this.cachedProbe(model);
    if (!answers.model.ok) throw new Error(answers.model.error);
    return answers.model.value;
  }

  /** Probes whether the model is selectable; makes no live model call. */
  async auth(model: ModelRef): Promise<AuthProbe> {
    const answers = await this.cachedProbe(model);
    if (!answers.auth.ok) {
      this.probes.delete(model.id);
      throw new Error(answers.auth.error);
    }
    if (!answers.auth.value.ok) this.probes.delete(model.id);
    return answers.auth.value;
  }

  /** The harness's answer for one of its own model names, asked once per launch. */
  private resolveAlias(model: ModelRef): Promise<AliasResolution> | undefined {
    const aliases = aliasConfigFor(this.runtime.acpx, model);
    if (!aliases) return undefined;
    let pending = this.aliases.get(model.id);
    if (!pending) {
      pending = resolveAcpxAlias(this.runtime, aliases, model.id);
      this.aliases.set(model.id, pending);
      pending.catch(() => this.aliases.delete(model.id));
    }
    return pending;
  }

  /** The model a turn runs: an alias's own model, at the configured effort when there is one. */
  private async concreteModel(model: ModelRef): Promise<ModelRef> {
    const resolution = await this.resolveAlias(model);
    if (!resolution) return model;
    if ("known" in resolution) {
      throw new Error(
        `harness "${this.id}" knows no model alias "${model.id}"; known: ${resolution.known.join(", ")}`,
      );
    }
    const effort = model.effort ?? resolution.model.effort;
    return {
      id: resolution.model.id,
      ...(effort === undefined ? {} : { effort }),
    };
  }

  /**
   * Session-end compaction: ACP reports one but has no request for it, so the
   * agent's slash command is the whole prompt. Only evidence makes it a
   * compaction (`compactionVerdict`); a small session with nothing to compact
   * stays as it is. Every failure throws, and the kernel's `compactSession`
   * contains it so the turn that ended still settles with the uncompacted ref.
   */
  async compact(ref: SessionRef): Promise<CompactResult> {
    if (ref.harness !== this.id) {
      throw new Error(`AcpxHarness cannot compact a ${ref.harness} session`);
    }
    if (this.runtime.acpx.compact !== true) {
      throw new Error(
        `acpx harness "${this.id}" is not configured for compaction`,
      );
    }
    const config = await preparedConfig(
      this.runtime,
      this.runtime.acpx,
      ref.cwd,
    );
    const route = await resolveAcpxAgentRoute(config, { cwd: ref.cwd });
    const result = await runAcpxCommand(
      this.runtime,
      config,
      ref,
      this.compactCommand,
      undefined,
      undefined,
      route,
    );
    const verdict = compactionVerdict(result, this.compactVerdict);
    if (verdict.kind === "noop") return { session: ref };
    if (verdict.kind === "failed") {
      throw new Error(`acpx compact failed: ${verdict.reason}`);
    }
    if (verdict.kind === "silent" && ref.contextTokens === undefined) {
      throw new Error(
        "acpx compact failed: the harness reports neither a result nor a context size to prove one",
      );
    }
    const compacted: SessionRef = {
      ...ref,
      lastRequestStartedAt: new Date().toISOString(),
      compacted: verdict.kind === "compacted",
      ...(ref.contextTokens === undefined
        ? {}
        : { compactedFrom: ref.contextTokens }),
    };
    // The usage command's totals are cumulative, so the compaction's own tokens
    // sit between the baseline recorded on the ref and the next turn. Refresh
    // it here (no model turn) and report the delta as the compaction's spend.
    const cumulative = await readAcpxSessionUsage(
      this.runtime,
      config,
      ref,
      undefined,
      undefined,
      route,
    );
    if (!cumulative) return { session: compacted };
    const session = { ...compacted, cumulativeUsage: cumulative };
    if (!ref.cumulativeUsage) return { session };
    return {
      session,
      usage: turnUsageFromTotals(cumulative, ref.cumulativeUsage),
    };
  }
}

/** The turn of a model name the harness could not resolve: infrastructure, so the chain walks on. */
function unresolvedTurn(model: ModelRef, error: unknown): TurnResult {
  return {
    stop: { kind: "infra", cause: "crash", details: errorMessage(error) },
    text: "",
    usage: zeroUsage(),
    model,
  };
}

function runtimeOf(opts: AcpxHarnessOptions): AcpxRuntime {
  return {
    id: opts.id,
    command: resolveAcpxCommand(opts.binary),
    sessionDir: path.resolve(opts.sessionDir),
    retention: opts.retention,
    localConfig:
      opts.config &&
      new LocalConfig({
        files: opts.config,
        retention: opts.retention,
        stateRoot: opts.stateRoot ?? acpxStateRoot(os.homedir()),
        lspConfig: opts.lspConfig,
      }),
    activePids: new Map(),
    // The entry's process options win over the structured block.
    acpx: {
      ...opts.acpx,
      args: acpxArgs(opts.options?.args),
      env: acpxEnv(opts.options?.env),
      envAppend: appendEnvPath(
        acpxEnvAppend(opts.options?.envAppend),
        packageBinDir(),
      ),
    },
  };
}
