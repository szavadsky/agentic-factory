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
