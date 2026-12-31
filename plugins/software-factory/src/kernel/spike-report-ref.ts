/** Pure constants and path helpers for committed spike reports. */

/** Check name a spike's task gates carry for its report. */
export const SPIKE_REPORT_CHECK = "spike-report";

/** Where a spike commits its finding: the one destination the finding has. */
export function spikeReportPath(slug: string): string {
  return `.factory/spikes/${slug}.md`;
}

/** The finish record's reference to the one copy: `<commit>:<report path>`. */
export function spikeReportRef(commit: string, slug: string): string {
  return `${commit}:${spikeReportPath(slug)}`;
}
