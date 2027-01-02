import { tryAcquireLease } from "../../src/core/lease-store.js";
import { hostOs } from "../../src/core/os/index.js";

export interface ContinuousLeaseProbe {
  attempts(): number;
  leaked(): boolean;
  stop(): Promise<void>;
}

/** Repeatedly tries to take a held semaphore, recording any grant while `pid` lives. */
export function startContinuousLeaseProbe(
  dbPath: string,
  semaphore: string,
  pid: number,
): ContinuousLeaseProbe {
  let attempts = 0;
  let leaked = false;
  let running = true;
  const loop = (async () => {
    while (running && !leaked) {
      const attempt = await tryAcquireLease(
        {
          semaphores: [{ name: semaphore, max: 1, declaredIn: "test.yaml" }],
          priority: 0,
          waitLimitMs: 0,
        },
        { dbPath },
      );
      attempts += 1;
      if (attempt !== undefined) {
        if (hostOs().isProcessAlive(pid)) leaked = true;
        await attempt.release();
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  })();
  return {
    attempts: () => attempts,
    leaked: () => leaked,
    stop: async () => {
      running = false;
      await loop;
    },
  };
}
