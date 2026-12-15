import { darwinOs } from "../../src/core/os/darwin.js";
import type { Os, OsPrimitives } from "../../src/core/os/types.js";
import { errno, primitives } from "../core/os-test-helpers.js";

/**
 * A macOS driver whose `ps` status probe reports `status(pid)` (or fails when
 * it returns undefined) and whose signal probe follows `signal` (default ESRCH).
 */
export function darwinProbeOs(
  options: {
    status?: (pid: number) => string | undefined;
    signal?: OsPrimitives["signal"];
  } = {},
): Os {
  return darwinOs(
    primitives({
      exec: (_executable, args) => {
        if (args.includes("lstart=")) return "";
        const answer = options.status?.(Number(args.at(-1)));
        if (answer === undefined) throw errno("ENOENT");
        return answer;
      },
      ...(options.signal ? { signal: options.signal } : {}),
    }),
  );
}
