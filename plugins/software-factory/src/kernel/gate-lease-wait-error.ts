/** A gate that never ran: its lease was not granted within the wait limit. */
export class GateLeaseWaitError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "GateLeaseWaitError";
  }
}
