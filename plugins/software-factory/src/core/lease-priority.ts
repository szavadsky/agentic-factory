/** Environment-carried default queue priority for lease requests. */

/** Overrides the priority of lease requests that name none. */
export const LEASE_PRIORITY_ENV = "FACTORY_LEASE_PRIORITY";
/** Priority served first when neither the request nor the environment names one. */
export const DEFAULT_LEASE_PRIORITY = 0;

/** Reads the environment default priority, or 0 when unset or empty. */
export function leasePriorityFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env[LEASE_PRIORITY_ENV];
  if (raw === undefined || raw.trim() === "") return DEFAULT_LEASE_PRIORITY;
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(
      `${LEASE_PRIORITY_ENV} must be a finite number, got "${raw}"`,
    );
  }
  return value;
}

/** Resolves an explicit priority before falling back to the environment default. */
export function resolveLeasePriority(
  priority: number | undefined,
  env: NodeJS.ProcessEnv = process.env,
): number {
  return priority ?? leasePriorityFromEnv(env);
}

/** A raw order or a plan carrying an optional order. */
type OrderSource =
  number | { readonly order?: number | null } | null | undefined;

function finiteOrder(source: OrderSource): number | undefined {
  const order = typeof source === "number" ? source : source?.order;
  return typeof order === "number" && Number.isFinite(order)
    ? order
    : undefined;
}

/** Ranks distinct finite plan orders in ascending order into (0, 1). */
export function planOrderRanks(
  sources: Iterable<OrderSource>,
): Map<number, number> {
  const orders = [
    ...new Set(
      Array.from(sources, finiteOrder).filter(
        (order): order is number => order !== undefined,
      ),
    ),
  ].sort((a, b) => a - b);
  const count = orders.length;
  return new Map(
    orders.map((order, index): [number, number] => [
      order,
      (index + 1) / (count + 1),
    ]),
  );
}

/** Returns the normalized rank for an order, or 1 when missing or non-finite. */
export function orderRankFor(
  source: OrderSource,
  ranks: ReadonlyMap<number, number>,
): number {
  const order = finiteOrder(source);
  return order === undefined ? 1 : (ranks.get(order) ?? 1);
}
