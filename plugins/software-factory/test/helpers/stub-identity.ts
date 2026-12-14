import { fileURLToPath } from "node:url";
import { makeTmp } from "./tmp.js";

/** The ownership recorder a stub imports, bundled below for the child. */
const OWNER_MODULE = fileURLToPath(new URL("./stub-owner.ts", import.meta.url));

/**
 * Bundles the stub's ownership recorder into one standalone module. A stub
 * runs under the compiled runner, which cannot resolve the host driver's
 * package imports (`loglevel`) from an external script's module graph;
 * bundling once here gives the stub a self-contained import that reads the
 * same host start token cleanup later proves ownership with.
 */
export async function buildStubOwnerModule(): Promise<string> {
  const outdir = makeTmp("stub-owner-");
  const built = await Bun.build({
    entrypoints: [OWNER_MODULE],
    outdir,
    target: "bun",
    format: "esm",
  });
  const output = built.outputs[0];
  if (!built.success || output === undefined) {
    const detail = built.logs.map((log) => log.message).join("; ");
    throw new Error(`stub owner bundle failed: ${detail || "no output"}`);
  }
  return output.path;
}
