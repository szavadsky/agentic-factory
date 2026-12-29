/**
 * Static SPA asset loader resolved relative to `packageRoot` (`import.meta.dir`).
 *
 * Packed releases ship pre-built files in `<packageRoot>/public/` so the
 * bundled server never relies on Bun HTML-route imports or `process.cwd()`.
 * Source checkouts without `public/` build the web entrypoint once into memory.
 */

import fs from "node:fs";
import path from "node:path";
import { packageRoot } from "../core/package-root.js";
import { applySecurityHeaders } from "./access.js";
import type { DashboardAssetStore } from "./types.js";

const DEFAULT_PUBLIC_DIR = path.join(packageRoot, "public");
const DEFAULT_WEB_ENTRY = path.join(
  packageRoot,
  "src",
  "dashboard",
  "web",
  "index.html",
);

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

function contentTypeFor(filePath: string): string {
  return (
    MIME_TYPES[path.extname(filePath).toLowerCase()] ??
    "application/octet-stream"
  );
}

function normalizedAssetPath(pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return null;
  const rel = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "");
  const normalized = path.posix.normalize(rel);
  if (
    normalized === "" ||
    normalized === "." ||
    normalized.startsWith("..") ||
    path.posix.isAbsolute(normalized)
  ) {
    return null;
  }
  return normalized;
}

function makeAssetResponse(
  body: Uint8Array | Buffer,
  assetPath: string,
  mimeType: string,
): Response {
  const headers = new Headers();
  headers.set("Content-Type", mimeType);
  if (assetPath === "index.html") {
    headers.set("Cache-Control", "no-store");
  }
  applySecurityHeaders(headers);
  return new Response(new Uint8Array(body), { status: 200, headers });
}

function diskAssetStore(publicDir: string): DashboardAssetStore {
  const root = path.resolve(publicDir);
  return {
    serve(pathname: string): Response | null {
      const rel = normalizedAssetPath(pathname);
      if (rel === null) return null;
      const target = path.resolve(root, rel);
      const inside = path.relative(root, target);
      if (inside.startsWith("..") || path.isAbsolute(inside)) return null;
      let stat: fs.Stats;
      try {
        stat = fs.statSync(target);
      } catch {
        return null;
      }
      if (!stat.isFile()) return null;
      const bytes = fs.readFileSync(target);
      return makeAssetResponse(bytes, rel, contentTypeFor(target));
    },
  };
}

function vendorAssetStore(vendorDir: string): DashboardAssetStore {
  const root = path.resolve(vendorDir);
  return {
    serve(pathname: string): Response | null {
      const rel = normalizedAssetPath(pathname);
      if (rel === null || !rel.startsWith("vendor/")) return null;
      const subrel = rel.slice("vendor/".length);
      if (subrel === "") return null;
      const target = path.resolve(root, subrel);
      const inside = path.relative(root, target);
      if (inside.startsWith("..") || path.isAbsolute(inside)) return null;
      let stat: fs.Stats;
      try {
        stat = fs.statSync(target);
      } catch {
        return null;
      }
      if (!stat.isFile()) return null;
      const bytes = fs.readFileSync(target);
      return makeAssetResponse(bytes, rel, contentTypeFor(target));
    },
  };
}

function withVendorFallback(store: DashboardAssetStore): DashboardAssetStore {
  const vendor = vendorAssetStore(path.join(packageRoot, "vendor"));
  return {
    serve(pathname: string): Response | null {
      return store.serve(pathname) ?? vendor.serve(pathname);
    },
  };
}

interface MemoryAsset {
  bytes: Uint8Array;
  contentType: string;
}

async function memoryAssetStore(
  webEntry: string,
): Promise<DashboardAssetStore> {
  const built = await Bun.build({
    entrypoints: [webEntry],
    target: "browser",
    minify: false,
    throw: false,
  });
  if (!built.success) {
    const details = built.logs.map((log) => log.message).join("\n");
    throw new Error(`failed to build dashboard web assets:\n${details}`);
  }
  const assets = new Map<string, MemoryAsset>();
  for (const output of built.outputs) {
    const rel = path.posix.normalize(
      output.path.replaceAll("\\", "/").replace(/^\.\//, ""),
    );
    const bytes = new Uint8Array(await output.arrayBuffer());
    const contentType = output.type || contentTypeFor(rel);
    assets.set(rel, { bytes, contentType });
  }
  return {
    serve(pathname: string): Response | null {
      const rel = normalizedAssetPath(pathname);
      if (rel === null) return null;
      const hit = assets.get(rel);
      if (!hit) return null;
      return makeAssetResponse(hit.bytes, rel, hit.contentType);
    },
  };
}

/**
 * Loads dashboard SPA assets: serves pre-built `public/` from disk when
 * present (packed release), otherwise builds `src/dashboard/web/index.html`
 * in memory once (source checkout or pinned install).
 */
export async function loadDashboardAssets(opts?: {
  publicDir?: string;
  webEntry?: string;
}): Promise<DashboardAssetStore> {
  const publicDir = opts?.publicDir ?? DEFAULT_PUBLIC_DIR;
  if (fs.existsSync(path.join(publicDir, "index.html"))) {
    return withVendorFallback(diskAssetStore(publicDir));
  }
  const webEntry = opts?.webEntry ?? DEFAULT_WEB_ENTRY;
  if (!fs.existsSync(webEntry)) {
    throw new Error(
      `dashboard web assets missing: neither ${path.join(publicDir, "index.html")} nor ${webEntry} exists`,
    );
  }
  return withVendorFallback(await memoryAssetStore(webEntry));
}
