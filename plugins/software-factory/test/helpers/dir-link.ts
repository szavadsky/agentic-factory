/** Directory links test fixtures can create without privileges on Windows. */

import fs from "node:fs";
import path from "node:path";

/**
 * Links a directory as a `junction`: Windows refuses a directory symlink
 * without Developer Mode or admin (EPERM) while a junction needs neither, and
 * a junction stores an absolute target, hence the resolve. POSIX ignores the
 * type.
 */
export function linkDir(target: string, link: string): void {
  fs.symlinkSync(path.resolve(target), link, "junction");
}
