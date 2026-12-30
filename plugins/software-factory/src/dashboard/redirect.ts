/** Local redirect HTML page written into the goal folder on each launch. */

import fs from "node:fs";
import path from "node:path";
import { removeFileSync, renameSyncWithRetry } from "../core/fs-retry.js";
import {
  appendExcludeLine,
  isGitIgnored,
  isGitTracked,
  resolveGitExclude,
} from "../core/git/exclude.js";
import { escapeHtml } from "./access.js";
import {
  DASHBOARD_REDIRECT_REL_PATH,
  type RedirectPageInput,
} from "./types.js";

/** Converts a bind address into a browser-navigable URL host literal. */
export function redirectHostForBind(host: string): string {
  if (host === "0.0.0.0") return "127.0.0.1";
  if (host === "::") return "[::1]";
  if (host.includes(":") && !host.startsWith("[")) return `[${host}]`;
  return host;
}

/** Builds the launch redirect URL carrying the random access token. */
export function dashboardRedirectUrl(
  host: string,
  port: number,
  token: string,
): string {
  const targetHost = redirectHostForBind(host);
  return `http://${targetHost}:${port}/?token=${encodeURIComponent(token)}`;
}

/** Renders the self-contained redirect page; no external assets or requests. */
export function renderRedirectHtml(input: RedirectPageInput): string {
  const safeGoal = escapeHtml(input.goal);
  const safeUrl = escapeHtml(input.url);
  const safeDisplay = escapeHtml(
    `http://${redirectHostForBind(input.host)}:${input.port}/`,
  );
  // JSON-encoded literal escaped against closing the inline script tag.
  const urlLiteral = JSON.stringify(input.url).replaceAll("<", "\\u003c");
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="referrer" content="no-referrer">
  <meta http-equiv="refresh" content="0;url=${safeUrl}">
  <title>Factory Dashboard — ${safeGoal}</title>
</head>
<body>
  <main>
    <p>Opening dashboard for <strong>${safeGoal}</strong> at <code>${safeDisplay}</code>...</p>
    <p><a href="${safeUrl}">Open dashboard</a></p>
  </main>
  <script>window.location.replace(${urlLiteral});</script>
</body>
</html>
`;
}

/**
 * Keeps the redirect page out of git before the token hits disk: refuses if
 * already tracked, records its anchored path in the repo's shared
 * `info/exclude`, and verifies ignore rules actually cover it (catching a
 * `.gitignore` negation).
 */
async function ensureRedirectExcluded(
  dir: string,
  name: string,
  target: string,
): Promise<void> {
  const exclude = await resolveGitExclude(dir, name);
  if (!exclude) return;
  if (await isGitTracked(dir, name)) {
    throw new Error(
      `${target} is tracked in git; untrack it (git rm --cached ${target}) before launching the dashboard so the secret token is never committed`,
    );
  }
  await appendExcludeLine(exclude.excludeFile, exclude.line);
  if (!(await isGitIgnored(dir, name))) {
    throw new Error(
      `${target} is not ignored by git (check .gitignore for a negation rule); refusing to write the dashboard redirect token into a stageable path`,
    );
  }
}

/**
 * Ensures the target is excluded from git (when inside a work tree), then
 * atomically writes the redirect page inside `goalDir` with owner-only
 * permissions on POSIX so the secret token stays local and is never left half-written.
 */
export async function writeRedirectPage(
  goalDir: string,
  input: RedirectPageInput,
  relPath = DASHBOARD_REDIRECT_REL_PATH,
): Promise<string> {
  const target = path.join(goalDir, relPath);
  const dir = path.dirname(target);
  const name = path.basename(target);
  await fs.promises.mkdir(dir, { recursive: true });
  await ensureRedirectExcluded(dir, name, target);
  const tmp = path.join(dir, `.${name}.${process.pid}.${Date.now()}.tmp`);
  const html = renderRedirectHtml(input);
  try {
    fs.writeFileSync(tmp, html, { encoding: "utf8", mode: 0o600 });
    renameSyncWithRetry(tmp, target);
  } catch (err) {
    removeFileSync(tmp);
    throw err;
  }
  return target;
}
