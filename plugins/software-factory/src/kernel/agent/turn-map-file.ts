/** Turn context map files: deterministic names, loud publication and retirement. */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/** The map's file name: a hash of its rendered content, stable per distinct ask. */
function mapFileName(content: string): string {
  const hash = createHash("sha1").update(content).digest("hex").slice(0, 12);
  return `context-map-${hash}.md`;
}

function publishError(file: string, error: unknown): Error {
  const detail = error instanceof Error ? error.message : String(error);
  return new Error(
    `turn context map publish failed at ${file}: ${detail} ` +
      `(refusing to send prepared context inline or clipped)`,
    { cause: error },
  );
}

/** The absolute path of the map for `content` beside the resolved outcome. */
export function mapPathFor(outcomePath: string, content: string): string {
  const dir = path.dirname(path.resolve(outcomePath));
  return path.join(dir, mapFileName(content));
}

/**
 * Publishes the map beside the outcome and returns its absolute path.
 * An existing file with identical content is the same ask reused; one
 * with different content is never overwritten — that is another ask's
 * map (or a collision), and silently replacing it would corrupt the
 * pointer that ask's instruction already carries.
 */
export function publishTurnMap(outcomePath: string, content: string): string {
  const dir = path.dirname(path.resolve(outcomePath));
  const file = mapPathFor(outcomePath, content);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (error) {
    throw publishError(file, error);
  }
  if (fs.existsSync(file)) {
    let held = "";
    try {
      held = fs.readFileSync(file, "utf8");
    } catch (error) {
      throw publishError(file, error);
    }
    if (held === content) return file;
    throw new Error(
      `turn context map collision at ${file}: a different ask's map is ` +
        `already published there; refusing to overwrite it`,
    );
  }
  try {
    fs.writeFileSync(file, content, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    throw publishError(file, error);
  }
  return file;
}

/** Retires a turn's maps once its last reader (the repair loop) is done. */
export function retireTurnMaps(mapPaths: readonly string[]): void {
  for (const mapPath of mapPaths) {
    fs.rmSync(mapPath, { force: true });
  }
}
