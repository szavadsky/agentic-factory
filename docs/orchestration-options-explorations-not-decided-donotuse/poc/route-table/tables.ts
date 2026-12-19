/**
 * Default route table for the package flows. It states today's targets;
 * outcomes whose transition carries state or a dynamic target/park call a
 * named rule from rules.ts.
 */
import type {
  FlowDefinition,
  TaskKind,
} from "../../../../plugins/software-factory/src/kernel/types.js";
import type { Flow, FlowRoutes, FlowStep, Route } from "./engine.js";

export function defaultRoutes(def: FlowDefinition): FlowRoutes {
  const first = def.steps.find((s) => s.id !== "checks" && s.id !== "resolve");
  const routes: FlowRoutes = {
    fixTarget: first?.id,
    "*.done": { rule: "productiveDone" },
    "*.blocked": "park",
    "*.failed": "park",
    "*.refused": "park",
    "*.truncated": "none",
    "*.cancelled": "none",
    "*.infra": "none",
    "*.recoverySealed": "none",
    "*.crash": { rule: "crash" },
    "*.scriptCrash": { rule: "crash" },
    "*.overflow": { rule: "overflow" },
    "*.breach": { rule: "containment" },
    "*.syncConflict": { rule: "syncConflict" },
    "*.launchOnly": "none",
    "base-advance.advance": { rule: "baseAdvance" },
    "checks.green": "next",
    "checks.infra": "none",
    "checks.red": { rule: "checksRed" },
    "checks.cleanliness": { rule: "checksCleanliness" },
    "checks.crash": { rule: "checksCrash" },
    "qa.accept": "next",
    "qa.changes": { rule: "qaChanges" },
    "qa.invalidOutput": "park",
    "review.approve": "next",
    "review.changes": { rule: "reviewChanges" },
    "review.reject": { rule: "reviewReject" },
    "review.missingVerdict": { rule: "reviewMissing" },
    "review.invalidOutput": { rule: "reviewMissing" },
    "merge.ok": "done",
    "merge.red": { rule: "mergeRed" },
    "merge.conflict": { rule: "mergeConflict" },
    "merge.failed": "park",
    "merge.infra": "none",
    "resolve.done": { rule: "resolveDone" },
    "decide.approve": { rule: "decideApprove" },
    "decide.changes": { rule: "decideChanges" },
    "decide.reject": { rule: "decideReject" },
    "decide.spent": { rule: "decideSpent" },
    "decide.noOutput": { rule: "decideNoOutput" },
    "decide.invalidOutput": { rule: "decideInvalid" },
    "finish.ok": { rule: "terminal" },
    "park.terminal": { rule: "terminal" },
    "cancel.terminal": { rule: "terminal" },
  };
  for (const s of def.steps) {
    if (s.qa === true) {
      routes[`${s.id}.accept`] = "next";
      routes[`${s.id}.changes`] = { rule: "qaChanges" };
      routes[`${s.id}.invalidOutput`] = "park";
    }
    if (s.review === true) {
      routes[`${s.id}.approve`] = "next";
      routes[`${s.id}.changes`] = { rule: "reviewChanges" };
      routes[`${s.id}.reject`] = { rule: "reviewReject" };
      routes[`${s.id}.missingVerdict`] = { rule: "reviewMissing" };
      routes[`${s.id}.invalidOutput`] = { rule: "reviewMissing" };
    }
  }
  return routes;
}

export function makeFlow(
  def: FlowDefinition,
  kind: TaskKind,
  options: { nogit?: boolean; routes?: FlowRoutes } = {},
): Flow {
  const steps: FlowStep[] = def.steps
    .filter((s) => s.id !== "checks" && s.id !== "resolve")
    .map((s) => ({
      id: s.id,
      ...(s.qa === true ? { qa: true } : {}),
      ...(s.review === true ? { review: true } : {}),
      ...(s.adjudicate !== undefined ? { adjudicate: s.adjudicate } : {}),
      ...(s.changeRequests !== undefined
        ? { changeRequests: s.changeRequests }
        : {}),
    }));
  const defaults = defaultRoutes(def);
  const mergedRoutes: FlowRoutes = { ...defaults };
  for (const [key, overrideRoute] of Object.entries(options.routes ?? {})) {
    const override: Route = overrideRoute;
    const defaultRoute: Route | undefined = defaults[key];
    const isRuleOwned =
      typeof defaultRoute === "object" &&
      defaultRoute !== null &&
      "rule" in defaultRoute;
    if (!isRuleOwned) {
      mergedRoutes[key] = override;
      continue;
    }
    const defaultRule = (
      defaultRoute as unknown as Record<string, unknown>
    ).rule as string;
    if (typeof override === "string") {
      throw new Error(
        `Route "${key}" is owned by rule "${defaultRule}"; plain target "${override}" is rejected (use { to?, max?, spent? })`,
      );
    }
    if (typeof override !== "object" || override === null) {
      throw new Error(
        `Route "${key}" is owned by rule "${defaultRule}"; rejected override (use { to?, max?, spent? })`,
      );
    }
    if (
      "rule" in override &&
      (override as unknown as Record<string, unknown>).rule !== defaultRule
    ) {
      throw new Error(
        `Route "${key}" is owned by rule "${defaultRule}"; rejected override (use { to?, max?, spent? })`,
      );
    }
    const allowedParams = new Set(["rule", "to", "max", "spent"]);
    const unknownParams = Object.keys(override).filter(
      (param) => !allowedParams.has(param),
    );
    if (unknownParams.length > 0) {
      throw new Error(
        `Route "${key}" rule "${defaultRule}" does not accept parameter(s): ${unknownParams.join(", ")}`,
      );
    }
    mergedRoutes[key] = {
      ...(defaultRoute as unknown as Record<string, unknown>),
      ...override,
    } as Route;
  }
  return {
    steps,
    routes: mergedRoutes,
    kind,
    hasResolve: def.steps.some((s) => s.id === "resolve"),
    checksBound:
      def.steps.find((s) => s.id === "checks")?.changeRequests ?? 2,
    decideBound: def.decide?.changeRequests ?? 2,
    nogit: options.nogit === true,
  };
}
