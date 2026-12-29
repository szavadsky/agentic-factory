/** Minimal spies for verifying timers are cancelled without fixed sleeps. */

export interface TimerSpy<THandle> {
  /** The first handle scheduled with the target delay. */
  handle: () => THandle | undefined;
  /** Invokes the captured callback directly. */
  fire: () => void;
  /** Whether the captured handle was passed to clearTimeout/clearInterval. */
  cleared: () => boolean;
  /** Restores the global timer functions. */
  restore: () => void;
}

function captureTimer<THandle>(
  kind: "timeout" | "interval",
  targetMs: number,
): TimerSpy<THandle> {
  const origSet =
    kind === "timeout" ? globalThis.setTimeout : globalThis.setInterval;
  const origClear =
    kind === "timeout" ? globalThis.clearTimeout : globalThis.clearInterval;
  let captured: THandle | undefined;
  let callback: (() => void) | undefined;
  const clearedHandles = new Set<unknown>();
  const setWrapper = (
    fn: Parameters<typeof setTimeout>[0],
    ms?: number,
    ...args: unknown[]
  ) => {
    const handle = (
      origSet as unknown as (
        f: Parameters<typeof setTimeout>[0],
        m?: number,
        ...a: unknown[]
      ) => THandle
    )(fn, ms, ...args);
    if (captured === undefined && ms === targetMs && typeof fn === "function") {
      captured = handle;
      callback = () => (fn as (...a: unknown[]) => void)(...args);
    }
    return handle;
  };
  const clearWrapper = (handle?: THandle) => {
    clearedHandles.add(handle);
    (origClear as (h?: THandle) => void)(handle);
  };
  if (kind === "timeout") {
    globalThis.setTimeout = setWrapper as unknown as typeof setTimeout;
    globalThis.clearTimeout = clearWrapper as unknown as typeof clearTimeout;
  } else {
    globalThis.setInterval = setWrapper as unknown as typeof setInterval;
    globalThis.clearInterval = clearWrapper as unknown as typeof clearInterval;
  }
  return {
    handle: () => captured,
    fire: () => callback?.(),
    cleared: () => captured !== undefined && clearedHandles.has(captured),
    restore: () => {
      if (kind === "timeout") {
        globalThis.setTimeout = origSet as typeof setTimeout;
        globalThis.clearTimeout = origClear as typeof clearTimeout;
      } else {
        globalThis.setInterval = origSet as typeof setInterval;
        globalThis.clearInterval = origClear as typeof clearInterval;
      }
    },
  };
}

export const spyOnTimeout = (targetMs: number) =>
  captureTimer<ReturnType<typeof setTimeout>>("timeout", targetMs);

export const spyOnInterval = (targetMs: number) =>
  captureTimer<ReturnType<typeof setInterval>>("interval", targetMs);
