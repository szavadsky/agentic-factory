/** The active lease holder shared across one async subtree. */
import type { Lease } from "./lease-store-types.js";

/** One async subtree's current lease; a turn swaps it across script/agent phases. */
export interface LeaseHolder {
  get(): Lease | undefined;
}
