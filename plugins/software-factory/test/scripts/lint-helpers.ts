import fs from "node:fs";
import path from "node:path";

/** Exit-0 biome and knip stand-ins, so a lint-gate test runs only its checks. */
export function stubTools(root: string): void {
  for (const tool of ["biome", "knip"]) {
    const file = path.join(root, "node_modules", ".bin", tool);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, "#!/usr/bin/env bash\nexit 0\n");
    fs.chmodSync(file, 0o755);
  }
}
