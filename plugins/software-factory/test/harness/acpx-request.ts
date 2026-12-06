import type { TurnRequest } from "../../src/harness/types.js";

/** No prompt runs near these bounds; a hung stub ends on the harness's own wall. */
const TIMEOUTS = { responseMs: 0, noProgressMs: 10_000, abortMs: 30_000 };

/**
 * A turn against the acpx stub bound to `model`. `extra` overrides any turn
 * field, including the model itself.
 */
export function acpxRequest(model: string) {
  return (
    cwd: string,
    prompt: string,
    extra: Partial<TurnRequest> = {},
  ): TurnRequest => ({
    model: { id: model },
    cwd,
    prompt,
    timeouts: TIMEOUTS,
    ...extra,
  });
}

/** The default turn for the stub's free model. */
export const request = acpxRequest("fake-host/lamp-mini-free");
