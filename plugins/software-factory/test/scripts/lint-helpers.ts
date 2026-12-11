import path from "node:path";
import { writeStubExecutable } from "../helpers/stub-exe.js";

/** Exit-0 biome and knip stand-ins, so a lint-gate test runs only its checks. */
export function stubTools(root: string): void {
  const bin = path.join(root, "node_modules", ".bin");
  for (const tool of ["biome", "knip"]) {
    writeStubExecutable(bin, tool, "process.exit(0);");
  }
}
