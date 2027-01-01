/** Public shapes and constants for the dashboard server, access guard and redirect page. */

import type { DashboardConfig } from "../kernel/types/services.js";
import type { TaskTypeDefinition } from "../kernel/types.js";

export { DASHBOARD_REDIRECT_REL_PATH } from "../core/git/private-artifacts.js";

/** HttpOnly cookie carrying the session token after the first query-token redirect. */
export const DASHBOARD_COOKIE_NAME = "factory_dashboard_token";

/** Optional request header accepted for programmatic API calls. */
export const DASHBOARD_TOKEN_HEADER = "x-factory-dashboard-token";

/** Byte length of the random per-launch token (hex-encoded to 64 chars). */
export const DASHBOARD_TOKEN_BYTES = 32;

export interface DashboardServerOptions {
  /** Goal name shown in the shell UI and health endpoint. */
  goal: string;
  /** Absolute goal artifact directory containing `status.json` and the redirect page. */
  goalDir: string;
  /** Absolute kernel records directory for this goal. */
  recordsDir: string;
  /** Absolute goal session-store directory holding launch transcript folders; optional for record-only views. */
  sessionsDir?: string;
  /** Bind address and port range; absent uses loopback `127.0.0.1` ports `4340-4399`. */
  config?: Partial<DashboardConfig>;
  /** Explicit access token; absent generates a fresh cryptographic token. */
  token?: string;
  /** Process task types used to parse task files. */
  taskTypes?: Record<string, TaskTypeDefinition>;
  /** Optional pre-built static asset directory override (defaults to `<packageRoot>/public`). */
  publicDir?: string;
  /** Optional source `index.html` override for in-memory checkout builds. */
  webEntry?: string;
  /** Test seam: extra API handler invoked after token and origin checks pass. */
  onApiRequest?: (
    request: Request,
    url: URL,
  ) => Response | null | Promise<Response | null>;
  /** Test seam: network interfaces used to name machine addresses on a wildcard bind. */
  networkInterfaces?: NetworkInterfaceMap;
}

export interface DashboardApiContext {
  goal: string;
  goalDir: string;
  recordsDir: string;
  sessionsDir?: string;
  /** Process task types used to parse task files. */
  taskTypes?: Record<string, TaskTypeDefinition>;
  onApiRequest?: DashboardServerOptions["onApiRequest"];
}

export interface DashboardServerHandle {
  /** Actual bound hostname/IP. */
  host: string;
  /** Actual bound TCP port selected from the configured range. */
  port: number;
  /** Full redirect URL carrying the access token. */
  url: string;
  /** Full path to the local redirect HTML page written in `goalDir`. */
  redirectPath: string;
  /** The secret access token required by every request. */
  token: string;
  /** Stops the HTTP server and closes active connections. */
  stop: () => Promise<void>;
}

export interface DashboardReadyMessage {
  type: "ready";
  host: string;
  port: number;
  url: string;
  redirectPath: string;
}

export interface DashboardLaunchOptions {
  goal: string;
  goalDir: string;
  recordsDir: string;
  sessionsDir?: string;
  config?: Partial<DashboardConfig>;
  /** Process task types used to parse task files. */
  taskTypes?: Record<string, TaskTypeDefinition>;
  /** Bounded wait for the child server's ready line; defaults to 5000 ms. */
  readyTimeoutMs?: number;
  /** Test seam: override the spawned server script path. */
  serverScript?: string;
}

export interface DashboardLaunchHandle {
  /** Present when the child reported readiness before the timeout. */
  ready?: DashboardReadyMessage;
  /** Stops the child server process safely and idempotently. */
  stop: () => Promise<void>;
}

export interface ExtractedToken {
  token: string | undefined;
  /** True when the token arrived in the `?token=` query parameter. */
  fromQuery: boolean;
}

export interface RedirectPageInput {
  goal: string;
  url: string;
  host: string;
  port: number;
  /** Additional tokenized URLs (machine addresses) listed after the primary URL. */
  alternateUrls?: readonly string[];
}

export interface DashboardAssetStore {
  serve: (pathname: string) => Response | null;
}

/** One network interface address (`os.networkInterfaces()` shape). */
export interface NetworkInterfaceAddress {
  address: string;
  family: string;
  internal: boolean;
}

/** Named network interfaces (`os.networkInterfaces()` shape). */
export type NetworkInterfaceMap = Readonly<
  Record<string, readonly NetworkInterfaceAddress[] | undefined>
>;
