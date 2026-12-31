/** A gate that never ran: its lease was not granted within the wait limit. */
export class GateLeaseWaitError extends Error {
  waitedMs: number;

  constructor(message: string, options?: ErrorOptions & { waitedMs?: number }) {
    super(message, options);
    this.name = "GateLeaseWaitError";
    this.waitedMs = options?.waitedMs ?? 0;
  }
}
