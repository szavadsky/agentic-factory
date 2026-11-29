/** A PATH prefix of executable stubs, so host provisioning never decides a test. */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * A temp directory where each name is a no-op executable; prepend it to a
 * child's PATH. Bun.which reads PATH at process start, so in-process stubs are
 * invisible to pre-flight and the child is the only honest seam.
 */
export function makeStubBinaries(names: readonly string[]): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "factory-bin-stubs-"));
  for (const name of names) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, "#!/bin/sh\nexit 0\n");
    fs.chmodSync(file, 0o755);
  }
  return dir;
}
