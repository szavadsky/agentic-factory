/** Model and fallback checks: registry, effort, auth and quota. */

import type { AuthProbe, ModelProbe, ModelRef } from "../../harness/types.js";
import type { AliasConfig } from "../types.js";
import type { AliasContext, AliasLeg, LegAuth } from "./types.js";

export function add(
  ctx: AliasContext,
  key: string,
  message: string,
  file = ctx.files.run,
): void {
  ctx.findings.push({ file, key, message });
}

async function liveProbe(
  ctx: AliasContext,
  harness: string,
  model: ModelRef,
): Promise<ModelProbe | undefined> {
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

interface CheckedModel {
  /** The harness-probed effort surface; absent only for a probe-less harness. */
  effort?: readonly string[] | null;
  /** Effort named by the configured model-id suffix. */
  modelEffort?: string;
}

/**
 * Checks one model against the harness's live session probe. Effort is opaque:
 * the kernel compares the configured string only against what the probe reports.
 * A harness without a probe (an injected one) leaves the model unchecked.
 */
export async function checkedModel(
  ctx: AliasContext,
  key: string,
  harness: string,
  model: string,
  label: "model" | "fallback",
): Promise<CheckedModel | undefined> {
  let live: ModelProbe | undefined;
  try {
    live = await liveProbe(ctx, harness, { id: model });
  } catch (err) {
    add(ctx, `${key}.model`, `cannot probe model: ${(err as Error).message}`);
    return undefined;
  }
  if (live) {
    if (!live.listed) {
      add(
        ctx,
        `${key}.model`,
        `${label} "${model}" is not listed by harness "${harness}"; available models: ${live.available.join(", ") || "none"}`,
      );
      return undefined;
    }
    return { effort: live.effort, modelEffort: live.modelEffort };
  }

  return {};
}

/**
 * Probes one leg's live credential health. A probe that cannot answer is a
 * transient failure of its own: pre-flight must not bless a leg it could not verify.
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
 * absent effort means the harness default and always passes; a configured one
 * is refused before any turn starts when the model offers no effort (the probe
 * reports `null`), when its list does not name it, or when the harness has no
 * probe to report one.
 */
export function checkEffort(
  ctx: AliasContext,
  key: string,
  harness: string,
  model: string,
  effort: string | undefined,
  probed: readonly string[] | null | undefined,
): void {
  if (effort === undefined) return;
  if (probed === undefined) {
    add(
      ctx,
      `${key}.effort`,
      `effort "${effort}" cannot be validated: harness "${harness}" does not report an effort surface for model "${model}"`,
    );
    return;
  }
  if (probed === null) {
    add(
      ctx,
      `${key}.effort`,
      `effort "${effort}" is not supported; model "${model}" on harness "${harness}" offers no effort`,
    );
    return;
  }
  if (!probed.includes(effort)) {
    add(
      ctx,
      `${key}.effort`,
      `effort "${effort}" is not supported; model accepts: ${probed.join(", ") || "none"}`,
    );
  }
}

/**
 * Scans the alias's primary model, its configured effort, and its auth health,
 * returning the leg with its auth verdict.
 */
export async function scanPrimary(
  ctx: AliasContext,
  key: string,
  alias: AliasConfig,
): Promise<AliasLeg> {
  const leg: AliasLeg = {
    key,
    harness: alias.harness,
    model: alias.model,
  };
  if (!(await checkPrimaryModel(ctx, key, alias))) return leg;
  leg.auth = await checkAuth(ctx, alias.harness, alias.model);
  return leg;
}

/**
 * Checks the alias's primary model and its configured effort. A false result
 * means the leg's model is unusable, so an auth probe would add only noise.
 */
async function checkPrimaryModel(
  ctx: AliasContext,
  key: string,
  alias: AliasConfig,
): Promise<boolean> {
  if (ctx.unavailable.has(alias.harness)) return false;
  const primary = await checkedModel(
    ctx,
    key,
    alias.harness,
    alias.model,
    "model",
  );
  if (!primary) return false;
  checkEffort(
    ctx,
    key,
    alias.harness,
    alias.model,
    alias.effort ?? primary.modelEffort,
    primary.effort,
  );
  return true;
}
