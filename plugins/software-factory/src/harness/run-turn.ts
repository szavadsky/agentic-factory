import { runWithFallbacks, type RetryPolicy } from "./fallback.js";
import type { ModelRef, SessionRef, TurnRequest, TurnResult } from "./types.js";
/** Shared adapter turn: one model's turn under the retry/fallback policy. */
export async function retryTurn(
  req: TurnRequest,
  retry: Partial<RetryPolicy>,
  run: (model: ModelRef) => Promise<TurnResult>,
  isLive: (session?: SessionRef) => boolean,
): Promise<TurnResult> {
  return runWithFallbacks({
    primary: req.model,
    fallbacks: req.fallbacks,
    retry,
    pool: req.pool,
    onAttempt: req.onAttempt,
    run: (model) =>
      run(model).then((value) => ({
        ...value,
        value,
        stillLive: isLive(value.session),
      })),
  }).then((result) => ({ ...result.outcome.value, attempts: result.attempts }));
}
