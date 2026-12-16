import path from "node:path";

/**
 * A local filesystem path named by a `file:` URL, independent of the host OS.
 * `file:///C:/wt/a.ts` becomes `C:/wt/a.ts`, `file:///base/wt/a.ts` becomes
 * `/base/wt/a.ts` and `file://server/share/a.ts` becomes `//server/share/a.ts`.
 */
export function fileUriToPath(uri: string): string | undefined {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return undefined;
  }
  if (url.protocol !== "file:") return undefined;
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    pathname = url.pathname;
  }
  const host = url.hostname;
  if (host && host.toLowerCase() !== "localhost") return `//${host}${pathname}`;
  return /^\/[A-Za-z]:[\\/]/.test(pathname) ? pathname.slice(1) : pathname;
}

/** Windows drive, UNC or mapped UNC path shape, independent of the host OS. */
export function isWindowsPath(filePath: string): boolean {
  return (
    /^[A-Za-z]:[\\/]/.test(filePath) ||
    filePath.startsWith("\\\\") ||
    /^\/\/[^/]+[\\/]/.test(filePath)
  );
}

function reportPathApi(
  filePath: string,
  cwd: string,
): typeof path.posix | typeof path.win32 | undefined {
  const fileWindows = isWindowsPath(filePath);
  const cwdWindows = isWindowsPath(cwd);
  if (fileWindows !== cwdWindows) return undefined;
  return fileWindows ? path.win32 : path.posix;
}

/**
 * A report path as failure identity: relative to the gate root when inside
 * it, else the path with forward slashes. A worktree root therefore never
 * leaks into a finding's fingerprint.
 */
export function normalizeFindingFile(
  filePath: string | undefined,
  cwd?: string,
): string {
  if (!filePath) return "";
  const slashed = filePath.replace(/\\/g, "/");
  if (!cwd) return slashed;
  const api = reportPathApi(filePath, cwd);
  if (!api?.isAbsolute(filePath) || !api.isAbsolute(cwd)) return slashed;
  const rel = api.relative(cwd, filePath);
  if (rel !== "" && !rel.startsWith("..") && !api.isAbsolute(rel))
    return rel.replace(/\\/g, "/");
  return slashed;
}
