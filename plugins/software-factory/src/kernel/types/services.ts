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

export interface ReportsConfig {
  /** Minutes between the mechanical reports; defaults to 30. */
  everyMinutes?: number;
  /** Minutes after a report before trouble brings the next one sooner; defaults to 5. */
  troubleMinutes?: number;
  /** Minutes between the report agent's turns; absent keeps the agent off. */
  agentEveryMinutes?: number;
}
