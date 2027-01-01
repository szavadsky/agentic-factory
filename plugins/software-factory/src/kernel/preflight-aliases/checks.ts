/** The public alias checks: leg scan, warnings and all-dead needed-role refusals. */
import type { Finding } from "../findings.js";
import type { AliasConfig } from "../types.js";
import type {
  AliasContext,
  AliasLeg,
  AliasResolution,
  FallbackRef,
  FallbackScan,
  PreflightWarning,
} from "./types.js";
import { scanPrimary } from "./models.js";
import { checkFallbacks } from "./tiers.js";

/** Scans one alias's primary and fallbacks. */
async function scanAlias(
  ctx: AliasContext,
  name: string,
  alias: AliasConfig,
): Promise<FallbackScan> {
  const key = `aliases.${name}`;
  const [primary, fallbacks] = await Promise.all([
    scanPrimary(ctx, key, alias),
    checkFallbacks(ctx, key, alias),
  ]);
  return { legs: [primary, ...fallbacks.legs], refs: fallbacks.refs };
}

/** One alias ladder's aggregate liveness across its legs and fallback refs. */
interface Liveness {
  usable: boolean;
  uncertain: boolean;
  reasons: string[];
}

/** A leg is dead when any issue confirmed it unusable; uncertain only when nothing confirmed it dead. */
function legState(leg: AliasLeg): "usable" | "dead" | "uncertain" {
  if (leg.issues.some((issue) => issue.kind === "dead")) return "dead";
  if (leg.issues.some((issue) => issue.kind === "uncertain"))
    return "uncertain";
  return "usable";
}

function legsLiveness(legs: readonly AliasLeg[]): Liveness {
  let usable = false;
  let uncertain = false;
  const reasons: string[] = [];
  for (const leg of legs) {
    const state = legState(leg);
    if (state === "usable") usable = true;
    else if (state === "uncertain") uncertain = true;
    reasons.push(...leg.issues.map((issue) => issue.message));
  }
  return { usable, uncertain, reasons };
}

function refLiveness(
  ref: FallbackRef,
  scans: ReadonlyMap<string, FallbackScan>,
  path: readonly string[],
  evaluate: (name: string, path: readonly string[]) => Liveness,
): Liveness {
  if (!scans.has(ref.alias)) {
    return {
      usable: false,
      uncertain: false,
      reasons: [`fallback alias "${ref.alias}" names no run-config alias`],
    };
  }
  const at = path.indexOf(ref.alias);
  if (at !== -1) {
    return {
      usable: false,
      uncertain: false,
      reasons: [
        `fallback alias chain forms a cycle: ${[
          ...path.slice(at),
          ref.alias,
        ].join(" -> ")}`,
      ],
    };
  }
  return evaluate(ref.alias, [...path, ref.alias]);
}

function evaluateAlias(
  name: string,
  path: readonly string[],
  scans: ReadonlyMap<string, FallbackScan>,
  cache: Map<string, Liveness>,
  evaluate: (name: string, path: readonly string[]) => Liveness,
): Liveness {
  if (path.length === 1) {
    const cached = cache.get(name);
    if (cached) return cached;
  }
  const scan = scans.get(name);
  const parts: Liveness[] = scan
    ? [
        legsLiveness(scan.legs),
        ...scan.refs.map((ref) => refLiveness(ref, scans, path, evaluate)),
      ]
    : [
        {
          usable: false,
          uncertain: false,
          reasons: [`alias "${name}" is not defined`],
        },
      ];
  const result: Liveness = {
    usable: parts.some((part) => part.usable),
    uncertain: parts.some((part) => part.uncertain),
    reasons: [...new Set(parts.flatMap((part) => part.reasons))],
  };
  if (path.length === 1) cache.set(name, result);
  return result;
}

function allDeadNeededAliases(
  aliases: Record<string, AliasConfig>,
  needed: ReadonlyMap<string, string>,
  staticDead: ReadonlySet<string>,
  scans: ReadonlyMap<string, FallbackScan>,
): Map<string, Liveness> {
  const cache = new Map<string, Liveness>();
  const evaluate = (name: string, path: readonly string[]): Liveness =>
    evaluateAlias(name, path, scans, cache, evaluate);
  const dead = new Map<string, Liveness>();
  for (const [name] of needed) {
    if (!aliases[name] || staticDead.has(name)) continue;
    const live = evaluate(name, [name]);
    if (!live.usable && !live.uncertain) dead.set(name, live);
  }
  return dead;
}

interface ResolvedEntry {
  name: string;
  scan: FallbackScan;
}

function legAuthWarning(
  name: string,
  leg: AliasLeg,
): PreflightWarning | undefined {
  if (leg.auth?.status !== "failed") return undefined;
  return {
    alias: name,
    leg: leg.key,
    primary: leg.key === `aliases.${name}`,
    message: leg.auth.message,
    fault: leg.auth.fault,
    harness: leg.harness,
    model: leg.model,
  };
}

function collectLegResults(
  entries: readonly ResolvedEntry[],
  refused: ReadonlySet<string>,
  file: string,
): { findings: Finding[]; warnings: PreflightWarning[] } {
  const findings: Finding[] = [];
  const warnings: PreflightWarning[] = [];
  const reported = new Set<string>();
  const report = (
    key: string,
    message: string,
    scope: "blocking" | "warning",
  ): void => {
    const id = `${key}\u0000${message}`;
    if (reported.has(id)) return;
    reported.add(id);
    findings.push({ file, key, message, scope });
  };
  for (const { name, scan } of entries) {
    for (const leg of scan.legs) {
      const warning = legAuthWarning(name, leg);
      if (warning) warnings.push(warning);
      for (const issue of leg.issues) {
        if (refused.has(name)) report(issue.key, issue.message, "blocking");
        else if (issue.warn) report(issue.key, issue.message, "warning");
      }
    }
  }
  return { findings, warnings };
}

/**
 * Scans every configured alias and classifies its legs: leg problems warn,
 * while a needed role not already refused by static checks and whose every
 * leg is confirmed unusable refuses by name. An uncertain probe (error,
 * timeout, transient auth) never confirms a leg unusable; a step that is off
 * or an unused/alternate/escalation alias never refuses on its own, and its
 * warnable leg findings warn through the same path. Static-dead aliases keep
 * their warnings/role refusal from static checks: warnable leg findings warn
 * here, while non-warnable findings are omitted.
 */
export async function resolveAliases(
  ctx: AliasContext,
  aliases: Record<string, AliasConfig>,
  options: {
    needed?: ReadonlyMap<string, string>;
    staticDead?: ReadonlySet<string>;
  } = {},
): Promise<AliasResolution> {
  const entries: ResolvedEntry[] = await Promise.all(
    Object.entries(aliases).map(async ([name, alias]) => ({
      name,
      scan: await scanAlias(ctx, name, alias),
    })),
  );
  const scans = new Map(entries.map(({ name, scan }) => [name, scan]));
  const needed = options.needed ?? new Map<string, string>();
  const dead = allDeadNeededAliases(
    aliases,
    needed,
    options.staticDead ?? new Set<string>(),
    scans,
  );
  // Static-dead aliases stay out of refused: static checks own their role
  // refusal, and their non-warnable leg findings are omitted here.
  const legResults = collectLegResults(
    entries,
    new Set(dead.keys()),
    ctx.files.run,
  );
  const findings = [...legResults.findings];
  for (const [name, ref] of needed) {
    const live = dead.get(name);
    if (!live) continue;
    findings.push({
      file: ctx.files.run,
      key: `aliases.${name}`,
      message: `role "${name}" has no usable leg (${ref}): ${live.reasons.join("; ") || "no configured leg"}`,
      scope: "blocking",
    });
  }
  return { findings, warnings: legResults.warnings };
}
