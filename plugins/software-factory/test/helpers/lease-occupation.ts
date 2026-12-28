import { acquireLease, repoLeaseScope } from "../../src/core/lease-store.js";

export interface OccupiableGate {
  dir: string;
  configPath: string;
  dbPath: string;
}

/** Holds `count` leases of a fixture's test gate up to `max`; returns releases. */
export async function occupyTestGate(
  fixture: OccupiableGate,
  max: number,
  count: number,
): Promise<Array<() => Promise<void>>> {
  const releases: Array<() => Promise<void>> = [];
  for (let index = 0; index < count; index += 1) {
    const lease = await acquireLease(
      {
        semaphores: [
          {
            name: "tests-gate",
            max,
            declaredIn: fixture.configPath,
            scope: repoLeaseScope(fixture.dir),
          },
        ],
        priority: 0,
        waitLimitMs: 5_000,
      },
      { dbPath: fixture.dbPath },
    );
    releases.push(() => lease.release());
  }
  return releases;
}
