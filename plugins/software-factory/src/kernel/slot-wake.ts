import type { SlotWake } from "./dispatch-types.js";

export function createSlotWake(): SlotWake {
  let pending = false;
  let waiter: (() => void) | undefined;
  return {
    wait(): Promise<void> {
      if (pending) {
        pending = false;
        return Promise.resolve();
      }
      return new Promise((resolve) => {
        waiter = resolve;
      });
    },
    notify(): void {
      if (waiter !== undefined) {
        const resolve = waiter;
        waiter = undefined;
        resolve();
        return;
      }
      pending = true;
    },
  };
}
