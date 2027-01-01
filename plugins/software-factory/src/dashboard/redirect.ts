/** Local redirect HTML page written into the goal folder on each launch. */

import fs from "node:fs";
import os from "node:os";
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
  type NetworkInterfaceAddress,
  type NetworkInterfaceMap,
  type RedirectPageInput,
} from "./types.js";

/** Converts a bind address into a browser-navigable URL host literal. */
export function redirectHostForBind(host: string): string {
  if (host === "0.0.0.0") return "127.0.0.1";
  if (host === "::") return "[::1]";
  if (host.includes(":") && !host.startsWith("[")) return `[${host}]`;
  return host;
}

/** Link-local addresses are not reachable from another machine. */
function isLinkLocal(address: string): boolean {
  const lower = address.toLowerCase();
  return lower.startsWith("169.254.") || /^fe[89ab][0-9a-f]:/.test(lower);
}

/** The address's IP family when a wildcard bind can reach it, else null. */
function reachableFamily(
  entry: NetworkInterfaceAddress,
  allowIpv6: boolean,
): "IPv4" | "IPv6" | null {
  if (entry.internal || isLinkLocal(entry.address)) return null;
  if (entry.family === "IPv4") return "IPv4";
  if (entry.family === "IPv6" && allowIpv6) return "IPv6";
  return null;
}

function compareFoundHosts(
  [hostA, familyA]: readonly [string, "IPv4" | "IPv6"],
  [hostB, familyB]: readonly [string, "IPv4" | "IPv6"],
): number {
  if (familyA !== familyB) return familyA === "IPv4" ? -1 : 1;
  return hostA < hostB ? -1 : hostA > hostB ? 1 : 0;
}

/**
 * Browser-navigable hosts for a bind: the bind's own host first, then the
 * machine's addresses when the bind is a wildcard. `0.0.0.0` accepts IPv4
 * only; `::` binds dual-stack, so IPv4 addresses are listed there too.
 */
function redirectHostsForBind(
  host: string,
  interfaces: NetworkInterfaceMap,
): string[] {
  const primary = redirectHostForBind(host);
  if (host !== "0.0.0.0" && host !== "::") return [primary];
  const allowIpv6 = host === "::";
  const found = new Map<string, "IPv4" | "IPv6">();
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      const family = reachableFamily(entry, allowIpv6);
      if (family === null) continue;
      const literal = redirectHostForBind(entry.address);
      if (literal !== primary) found.set(literal, family);
    }
  }
  const extras = [...found.entries()].sort(compareFoundHosts);
  return [primary, ...extras.map(([literal]) => literal)];
}

/** Builds the launch redirect URLs carrying the random access token, loopback first. */
export function dashboardRedirectUrls(
  host: string,
  port: number,
  token: string,
  interfaces: NetworkInterfaceMap = os.networkInterfaces(),
): string[] {
  return redirectHostsForBind(host, interfaces).map(
    (targetHost) =>
      `http://${targetHost}:${port}/?token=${encodeURIComponent(token)}`,
  );
}

/** The URL without its access token, for display as link text. */
function displayUrl(url: string): string {
  const parsed = new URL(url);
  return `${parsed.protocol}//${parsed.host}/`;
}

/**
 * Renders the self-contained redirect page; no external assets or requests.
 * A single URL auto-redirects (meta refresh + script). With alternate
 * machine URLs, no automatic redirect happens — the page only lists links
 * so the reader can pick the host that reaches their machine.
 */
export function renderRedirectHtml(input: RedirectPageInput): string {
  const safeGoal = escapeHtml(input.goal);
  const safeUrl = escapeHtml(input.url);
  const safeDisplay = escapeHtml(
    `http://${redirectHostForBind(input.host)}:${input.port}/`,
  );
  const alternates = input.alternateUrls ?? [];
  const hasAlternates = alternates.length > 0;
  const alternateLinks = alternates
    .map((alternate) => {
      const label = escapeHtml(displayUrl(alternate));
      return `    <p><a href="${escapeHtml(alternate)}">${label}</a></p>`;
    })
    .join("\n");
  const primaryLabel = hasAlternates
    ? escapeHtml(displayUrl(input.url))
    : "Open dashboard";
  // JSON-encoded literal escaped against closing the inline script tag.
  const urlLiteral = JSON.stringify(input.url).replaceAll("<", "\\u003c");
  const refreshMeta = hasAlternates
    ? ""
    : `  <meta http-equiv="refresh" content="0;url=${safeUrl}">\n`;
  const redirectScript = hasAlternates
    ? ""
    : `  <script>window.location.replace(${urlLiteral});</script>\n`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="referrer" content="no-referrer">
${refreshMeta}  <title>Factory Dashboard — ${safeGoal}</title>
</head>
<body>
  <main>
    <p>${hasAlternates ? `Choose a dashboard URL for <strong>${safeGoal}</strong>:` : `Opening dashboard for <strong>${safeGoal}</strong> at <code>${safeDisplay}</code>...`}</p>
    <p><a href="${safeUrl}">${primaryLabel}</a></p>
${alternateLinks ? `${alternateLinks}\n` : ""}  </main>
${redirectScript}</body>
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
 * Removes the redirect page only if it still points at `url`, so a newer
 * page written for a different URL is not deleted.
 */
export function removeRedirectPage(
  goalDir: string,
  url: string,
  relPath = DASHBOARD_REDIRECT_REL_PATH,
): boolean {
  const target = path.join(goalDir, relPath);
  let content: string;
  try {
    content = fs.readFileSync(target, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === "ENOENT") return false;
    throw err;
  }
  if (!content.includes(escapeHtml(url))) return false;
  removeFileSync(target);
  return true;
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
