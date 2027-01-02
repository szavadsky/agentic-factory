/** Report history page: both series, search, filters and links to referenced work. */

import {
  Alert,
  Card,
  Drawer,
  Empty,
  Space,
  Spin,
  Table,
  type TableColumnsType,
  Tag,
  Typography,
} from "antd";
import { type ComponentRef, useMemo, useRef, useState } from "react";
import type { ReportsView, ReportView } from "../view-types.js";
import { apiUrl, useApi, useDebounced } from "./client.js";
import {
  ConcernLink,
  formatTime,
  Markdown,
  RecordLink,
  TaskLink,
} from "./components.js";
import { distinctFilterOptions, QuerySearchInput } from "./toolkit.js";
import {
  VIRTUAL_TABLE_COMPONENTS,
  VirtualTableContext,
} from "./virtual-table.js";

const KIND_COLORS: Record<ReportView["kind"], string> = {
  mechanical: "blue",
  agent: "purple",
};

/** First non-heading line of the report body, as the table's short preview. */
function excerptOf(body: string): string {
  const line = body
    .split("\n")
    .map((entry) => entry.trim())
    .find(
      (entry) =>
        entry !== "" &&
        !entry.startsWith("#") &&
        !entry.startsWith("- trigger:") &&
        !entry.startsWith("- window:") &&
        !entry.startsWith("- goal:") &&
        !entry.startsWith("- stopped:"),
    );
  return line ?? "";
}

export function ReportLinks({ report }: { report: ReportView }) {
  const links = [
    ...report.tasks.map((slug) => (
      <TaskLink key={`task-${slug}`} slug={slug} />
    )),
    ...report.concerns.map((id) => (
      <ConcernLink key={`concern-${id}`} id={id} />
    )),
    ...report.records.map((id) => <RecordLink key={`record-${id}`} id={id} />),
  ];
  return links.length === 0 ? (
    <Typography.Text type="secondary">—</Typography.Text>
  ) : (
    <Space size={6} wrap>
      {links}
    </Space>
  );
}

function buildColumns(
  reports: readonly ReportView[],
  onOpen: (report: ReportView) => void,
): TableColumnsType<ReportView> {
  const kindFilters = distinctFilterOptions(reports.map((r) => r.kind));
  const triggerFilters = distinctFilterOptions(
    reports.flatMap((r) => (r.trigger === undefined ? [] : [r.trigger])),
  );
  return [
    {
      title: "Time",
      dataIndex: "at",
      key: "at",
      width: 190,
      sorter: (a, b) => a.at.localeCompare(b.at),
      render: (at: string) => formatTime(at),
    },
    {
      title: "Series",
      dataIndex: "kind",
      key: "kind",
      width: 120,
      filters: kindFilters,
      onFilter: (value, report) => report.kind === String(value),
      render: (kind: ReportView["kind"]) => (
        <Tag color={KIND_COLORS[kind]} style={{ marginInlineEnd: 0 }}>
          {kind}
        </Tag>
      ),
    },
    {
      title: "Trigger",
      dataIndex: "trigger",
      key: "trigger",
      width: 120,
      filters: triggerFilters,
      onFilter: (value, report) => report.trigger === String(value),
      render: (trigger: string | undefined) =>
        trigger === undefined ? (
          <Typography.Text type="secondary">—</Typography.Text>
        ) : (
          <Typography.Text code>{trigger}</Typography.Text>
        ),
    },
    {
      title: "Report",
      key: "report",
      width: 420,
      render: (_value, report) => (
        <Typography.Link onClick={() => onOpen(report)}>
          {excerptOf(report.body) || report.name}
        </Typography.Link>
      ),
    },
    {
      title: "Links",
      key: "links",
      width: 300,
      render: (_value, report) => <ReportLinks report={report} />,
    },
  ];
}

/** Pure Ant Design reports view, also rendered in SSR tests. */
export function ReportsContent({
  data,
  error,
  loading,
  query,
  onQueryChange,
}: {
  data: ReportsView | null;
  error: string | null;
  loading: boolean;
  query: string;
  onQueryChange: (value: string) => void;
}) {
  const tableRef = useRef<ComponentRef<typeof Table>>(null);
  const [selected, setSelected] = useState<ReportView | null>(null);
  const columns = useMemo(
    () => buildColumns(data?.reports ?? [], setSelected),
    [data?.reports],
  );
  const tableContext = useMemo(
    () => ({ tableRef, ariaLabel: "Reports rows" }),
    [],
  );

  if (loading && !data) {
    return (
      <Spin description="Loading…">
        <div style={{ minHeight: 120 }} />
      </Spin>
    );
  }
  if (!data) {
    return (
      <Alert type="error" showIcon title={error ?? "reports unavailable"} />
    );
  }

  return (
    <Space orientation="vertical" size={12} style={{ width: "100%" }}>
      {error ? <Alert type="error" showIcon title={error} /> : null}
      <Card
        title="Reports"
        extra={
          <Tag>
            {data.reports.length}
            {data.query ? ` · ${data.query}` : ""}
          </Tag>
        }
      >
        <Space orientation="vertical" size={12} style={{ width: "100%" }}>
          <QuerySearchInput
            value={query}
            onChange={onQueryChange}
            placeholder="kind:agent trigger:trouble alpha"
            ariaLabel="Search reports"
            error={error}
          />
          <VirtualTableContext.Provider value={tableContext}>
            <Table<ReportView>
              ref={tableRef}
              rowKey="name"
              columns={columns}
              dataSource={data.reports}
              virtual
              size="small"
              pagination={false}
              scroll={{ x: 1150, y: 560 }}
              components={VIRTUAL_TABLE_COMPONENTS}
              locale={{
                emptyText: (
                  <Empty description="No reports match this search." />
                ),
              }}
            />
          </VirtualTableContext.Provider>
        </Space>
      </Card>
      <Drawer
        open={selected !== null}
        onClose={() => setSelected(null)}
        size="large"
        title={
          selected
            ? `${selected.kind} report · ${formatTime(selected.at)}`
            : "Report"
        }
      >
        {selected ? (
          <Space orientation="vertical" size={12} style={{ width: "100%" }}>
            <Typography.Text code>{selected.path}</Typography.Text>
            <ReportLinks report={selected} />
            <Markdown text={selected.body} />
          </Space>
        ) : null}
      </Drawer>
    </Space>
  );
}

/** Fetches and renders the report history page. */
export function ReportsPage() {
  const [query, setQuery] = useState("");
  const debounced = useDebounced(query, 200);
  const { data, error, loading } = useApi<ReportsView>(
    apiUrl("/api/reports", debounced),
    { pollMs: 10_000 },
  );
  return (
    <ReportsContent
      data={data}
      error={error}
      loading={loading}
      query={query}
      onQueryChange={setQuery}
    />
  );
}
