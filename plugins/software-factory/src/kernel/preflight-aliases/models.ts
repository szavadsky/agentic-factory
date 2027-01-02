/** Model, effort, auth and leg scanning: registry, effort, auth and quota. */

import { isStartupFailure } from "../../harness/prerequisite.js";
import type {
  AuthProbe,
  ModelProbe,
  ModelRef,
  ProbeAnswers,
} from "../../harness/types.js";
import type { AliasConfig } from "../types.js";
import type {
  AliasContext,
  AliasLeg,
  CheckedModel,
  LegAuth,
  LegIssue,
} from "./types.js";

async function liveLeg(
  ctx: AliasContext,
  harness: string,
  model: ModelRef,
): Promise<ProbeAnswers | undefined> {
  const found = ctx.harnesses.get(harness);
  if (!found?.probeLeg) return undefined;
  const key = `${harness}\u0000${model.id}`;
  let pending = ctx.legProbeCache.get(key);
  if (!pending) {
    pending = found.probeLeg(model);
    ctx.legProbeCache.set(key, pending);
  }
  return pending;
}

async function liveProbe(
  ctx: AliasContext,
  harness: string,
  model: ModelRef,
): Promise<ModelProbe | undefined> {
  const leg = await liveLeg(ctx, harness, model);
  if (leg) {
    if (!leg.model.ok) throw new Error(leg.model.error);
    return leg.model.value;
  }
  const found = ctx.harnesses.get(harness);
  if (!found?.probe) return undefined;
  const key = `${harness}\u0000${model.id}`;
  let pending = ctx.probeCache.get(key);
  if (!pending) {
    pending = found.probe(model);
    ctx.probeCache.set(key, pending);
    pending.catch(() => ctx.probeCache.delete(key));
  }
  return pending;
}

async function liveAuth(
  ctx: AliasContext,
  harness: string,
  model: ModelRef,
): Promise<AuthProbe | undefined> {
  const leg = await liveLeg(ctx, harness, model);
  if (leg) {
    if (!leg.auth.ok) throw new Error(leg.auth.error);
    return leg.auth.value;
  }
  const found = ctx.harnesses.get(harness);
  if (!found?.auth) return undefined;
  const key = `${harness}\u0000${model.id}`;
  let pending = ctx.authCache.get(key);
  if (!pending) {
    pending = found.auth(model);
    ctx.authCache.set(key, pending);
    pending.catch(() => ctx.authCache.delete(key));
  }
  return pending;
}

/**
 * Checks one model against the harness's live session probe. Effort is opaque:
 * the kernel compares the configured string only against what the probe reports.
 * A harness without a probe (an injected one) leaves the model unchecked; a
 * confirmed startup failure is dead, while other probe failures or timeouts are
 * uncertain, leaving the leg open to auth/config fault checks.
 */
export async function checkedModel(
  ctx: AliasContext,
  key: string,
  harness: string,
  model: string,
  label: "model" | "fallback",
): Promise<CheckedModel> {
  let live: ModelProbe | undefined;
  try {
    live = await liveProbe(ctx, harness, { id: model });
  } catch (err) {
    const message = (err as Error).message;
    return {
      ok: false,
      issue: {
        kind: isStartupFailure(message) ? "dead" : "uncertain",
        key: `${key}.model`,
        message: `cannot probe model: ${message}`,
        warn: true,
      },
    };
  }
  if (live) {
    if (!live.listed) {
      return {
        ok: false,
        issue: {
          kind: "dead",
          key: `${key}.model`,
          message: `${label} "${model}" is not listed by harness "${harness}"; available models: ${live.available.join(", ") || "none"}`,
          warn: true,
        },
      };
    }
    return { ok: true, effort: live.effort, modelEffort: live.modelEffort };
  }
  return { ok: true };
}

/**
 * Probes one leg's live credential health. A probe that cannot answer is
 * uncertain: pre-flight warns and never refuses on a probe it could not finish.
 */
export async function checkAuth(
  ctx: AliasContext,
  harness: string,
  model: string,
): Promise<LegAuth> {
  let probe: AuthProbe | undefined;
  try {
    probe = await liveAuth(ctx, harness, { id: model });
  } catch (err) {
    return {
      status: "failed",
      message: `cannot probe auth: ${(err as Error).message}`,
      fault: "transient",
    };
  }
  if (!probe) return { status: "unprobed" };
  if (probe.ok) return { status: "live" };
  const details = probe.details ? `: ${probe.details}` : "";
  return {
    status: "failed",
    message: `auth probe failed for model "${model}" on harness "${harness}"${details}`,
    fault: probe.fault ?? "transient",
  };
}

/**
 * Validates one configured effort against the harness's probe answer. An
 * absent effort means the harness default and always passes; a probe surface
 * that says no effort or lacks the level is a dead leg, while a harness with
 * no probe surface leaves the level unconfirmed and warns.
 */
export function checkEffort(
  _ctx: AliasContext,
  key: string,
  harness: string,
  model: string,
  effort: string | undefined,
  probed: readonly string[] | null | undefined,
): LegIssue | undefined {
  if (effort === undefined) return undefined;
  if (probed === undefined) {
    return {
      kind: "uncertain",
      key: `${key}.effort`,
      message: `effort "${effort}" cannot be validated: harness "${harness}" does not report an effort surface for model "${model}"`,
      warn: true,
    };
  }
  if (probed === null) {
    return {
      kind: "dead",
      key: `${key}.effort`,
      message: `effort "${effort}" is not supported; model "${model}" on harness "${harness}" offers no effort`,
      warn: true,
    };
  }
  if (!probed.includes(effort)) {
    return {
      kind: "dead",
      key: `${key}.effort`,
      message: `effort "${effort}" is not supported; model accepts: ${probed.join(", ") || "none"}`,
      warn: true,
    };
  }
  return undefined;
}

interface LegSpec {
  key: string;
  harness: string;
  model: string;
  effort?: string;
  label: "model" | "fallback";
}

/**
 * Scans one leg: harness, binary availability, model listing, effort and auth;
 * dead legs stop early, while uncertain model failures still check auth/config faults.
 */
async function scanLeg(ctx: AliasContext, spec: LegSpec): Promise<AliasLeg> {
  const leg: AliasLeg = {
    key: spec.key,
    harness: spec.harness,
    model: spec.model,
    issues: [],
  };
  if (!ctx.harnesses.has(spec.harness)) {
    leg.issues.push({
      kind: "dead",
      key: `${spec.key}.harness`,
      message: `harness "${spec.harness}" is not registered (registered: ${[...ctx.harnesses.keys()].join(", ") || "none"})`,
      warn: false,
    });
    return leg;
  }
  if (ctx.unavailable.has(spec.harness)) {
    leg.issues.push({
      kind: "dead",
      key: `${spec.key}.binary`,
      message: `harness "${spec.harness}" binary is not executable or not on PATH`,
      warn: false,
    });
    return leg;
  }
  const model = await checkedModel(
    ctx,
    spec.key,
    spec.harness,
    spec.model,
    spec.label,
  );
  if (!model.ok && model.issue) leg.issues.push(model.issue);
  if (model.ok) {
    const effortIssue = checkEffort(
      ctx,
      spec.key,
      spec.harness,
      spec.model,
      spec.effort ?? model.modelEffort,
      model.effort,
    );
    if (effortIssue) leg.issues.push(effortIssue);
  }
  if (leg.issues.some((issue) => issue.kind === "dead")) return leg;
  leg.auth = await checkAuth(ctx, spec.harness, spec.model);
  if (leg.auth.status === "failed") {
    leg.issues.push({
      kind: leg.auth.fault === "config" ? "dead" : "uncertain",
      key: `${spec.key}.auth`,
      message: leg.auth.message,
      warn: false,
    });
  }
  return leg;
}

/** Scans the alias's primary model, effort and auth health. */
export async function scanPrimary(
  ctx: AliasContext,
  key: string,
  alias: AliasConfig,
): Promise<AliasLeg> {
  return await scanLeg(ctx, {
    key,
    harness: alias.harness,
    model: alias.model,
    ...(alias.effort !== undefined ? { effort: alias.effort } : {}),
    label: "model",
  });
}

export { scanLeg };
