import type { OmpLogEvidence } from "./types.js";

export class OmpRpcExit extends Error {
  constructor(
    message: string,
    readonly code: number | null,
    readonly signal: string | null,
    readonly stderr: string,
    /** Reads omp's own process log, where fatal errors land that never reach stderr. */
    readonly readLog?: () => OmpLogEvidence | undefined,
  ) {
    super(message);
    this.name = "OmpRpcExit";
  }
}

export class OmpRpcTimeout extends Error {
  constructor(
    readonly label: string,
    readonly timeoutMs?: number,
  ) {
    super(`omp RPC timeout waiting for ${label}`);
    this.name = "OmpRpcTimeout";
  }
}

/** An omp stdout line that is not an RPC frame: the protocol, not the model, failed. */
export class OmpRpcProtocol extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OmpRpcProtocol";
  }
}
