/** Shared Ant Design helpers for search inputs, tag colors and column filters. */

import { Alert, Card, Input, Statistic, Tag, Typography } from "antd";
import type { ReactNode } from "react";
import { SEARCH_HELP } from "../search.js";
import type { RecordEnding } from "../view-types.js";

const CONCERN_KIND_COLORS: Record<string, string> = {
  debt: "gold",
  risk: "orange",
  uncertainty: "purple",
  plan: "blue",
  choice: "geekblue",
  upscope: "magenta",
  forward: "cyan",
};

const STATUS_TAG_COLORS: Record<string, string> = {
  satisfied: "success",
  planned: "gold",
  tbd: "warning",
  epic: "geekblue",
  unnamed: "default",
  done: "success",
  completed: "success",
  merged: "success",
  finished: "success",
  approve: "success",
  approved: "success",
  integrate: "success",
  running: "processing",
  active: "processing",
  live: "processing",
  waiting: "warning",
  routed: "processing",
  answered: "cyan",
  processed: "success",
  warn: "warning",
  warning: "warning",
  parked: "warning",
  stopped: "warning",
  "no-commit": "warning",
  open: "warning",
  failed: "error",
  error: "error",
  cancelled: "error",
  reject: "error",
  rejected: "error",
  "do-not-integrate": "error",
  info: "blue",
  ready: "geekblue",
  pending: "default",
  superseded: "default",
  kept: "default",
  ended: "default",
};

/** Maps a concern kind to its Ant Design tag color. */
export function concernKindColor(kind: string): string {
  return CONCERN_KIND_COLORS[kind] ?? "default";
}

/** Maps a status, state or concern tone string to an Ant Design tag color. */
export function statusTagColor(tone: string | undefined): string {
  if (!tone) return "default";
  return CONCERN_KIND_COLORS[tone] ?? STATUS_TAG_COLORS[tone] ?? "default";
}

/** Ant Design tag for a status, state or concern tone string. */
export function StatusTag({ value, tone }: { value: string; tone?: string }) {
  return (
    <Tag color={statusTagColor(tone ?? value)} style={{ marginInlineEnd: 0 }}>
      {value}
    </Tag>
  );
}

/** Maps a record ending value to its Ant Design tag color. */
export function endingTagColor(ending: string): string {
  if (ending === "integrate") return "success";
  if (ending === "no-commit") return "warning";
  if (ending === "do-not-integrate") return "error";
  return "blue";
}

/** Formats a record ending and its optional details into one readable tag label. */
export function endingLabel(ending: RecordEnding): string {
  const parts = [`ending: ${ending.ending}`];
  if (ending.why) parts.push(`why: ${ending.why}`);
  if (ending.note) parts.push(`note: ${ending.note}`);
  if (ending.wrong) parts.push(`wrong: ${ending.wrong}`);
  if (ending.wouldHelp) parts.push(`would help: ${ending.wouldHelp}`);
  if (ending.upscope) parts.push(`upscope: ${ending.upscope}`);
  return parts.join(" · ");
}

/** Builds sorted unique Ant Design Table filter entries from string values. */
export function distinctFilterOptions(values: readonly string[]) {
  return [...new Set(values)]
    .sort((a, b) => a.localeCompare(b))
    .map((value) => ({ text: value, value }));
}

/** Ant Design search input with the shared grammar hint and inline error alert. */
export function QuerySearchInput({
  value,
  onChange,
  placeholder,
  ariaLabel,
  error,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  ariaLabel: string;
  error?: string | null;
}) {
  return (
    <div>
      <Input.Search
        allowClear
        value={value}
        onChange={(event) => onChange(event.target.value)}
        onSearch={onChange}
        placeholder={placeholder}
        aria-label={ariaLabel}
      />
      <Typography.Text
        type="secondary"
        style={{ display: "block", fontSize: 12, marginTop: 4 }}
      >
        {SEARCH_HELP}
      </Typography.Text>
      {error ? (
        <Alert type="error" showIcon title={error} style={{ marginTop: 8 }} />
      ) : null}
    </div>
  );
}

/** Ant Design statistic card with a secondary detail line. */
export function StatCard({
  label,
  value,
  detail,
}: {
  label: string;
  value: string | number;
  detail?: ReactNode;
}) {
  return (
    <Card size="small">
      <Statistic title={label} value={value} />
      {detail !== undefined ? (
        <Typography.Text
          type="secondary"
          style={{ display: "block", marginTop: 4, fontSize: 12 }}
        >
          {detail}
        </Typography.Text>
      ) : null}
    </Card>
  );
}
