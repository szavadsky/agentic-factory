/** Run-config settings of the services a launch runs beside its turns. */

export interface DashboardConfig {
  /** Whether `factory run` starts the dashboard server beside the launch; defaults to true. */
  enabled: boolean;
  /** Bind address; loopback (`127.0.0.1`) by default, wider addresses come from config. */
  host: string;
  /** Inclusive start of the port range the server tries to bind. */
  portMin: number;
  /** Inclusive end of the port range the server tries to bind. */
  portMax: number;
}

/** One report series' delivery target: a command, a URL, or both. */
export interface ReportPushTarget {
  /** Shell command run with the rendered template on stdin. */
  command?: string;
  /** URL receiving a POST with the rendered template as its body. */
  url?: string;
  /** Request headers for the URL; values may reference environment variables as `${NAME}`. */
  headers?: Record<string, string>;
  /** Liquid template rendered per report; defaults to the report's Markdown. */
  template?: string;
}

/** Separate delivery targets for the mechanical and agent report series. */
export interface ReportsPushConfig {
  mechanical?: ReportPushTarget;
  agent?: ReportPushTarget;
}

export interface ReportsConfig {
  /** Minutes between the mechanical reports; defaults to 30. */
  everyMinutes?: number;
  /** Minutes after a report before trouble brings the next one sooner; defaults to 5. */
  troubleMinutes?: number;
  /** Minutes between the report agent's turns; absent keeps the agent off. */
  agentEveryMinutes?: number;
  /** Delivery of each report series; absent pushes nothing. */
  push?: ReportsPushConfig;
}
