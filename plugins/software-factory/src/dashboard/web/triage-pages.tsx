/** Steers view built on Ant Design with virtual scrolling, filtering and links. */

import {
  Alert,
  Card,
  Empty,
  Space,
  Spin,
  Table,
  type TableColumnsType,
  Tag,
  Typography,
} from "antd";
import { type ComponentRef, useMemo, useRef, useState } from "react";
import type { SteersView, SteerView } from "../view-types.js";
import { useApi, useLocalFilter } from "./client.js";
import { RecordLink, TaskLink } from "./components.js";
import {
  QuerySearchInput,
  distinctFilterOptions,
  statusTagColor,
} from "./toolkit.js";
import {
  VIRTUAL_TABLE_COMPONENTS,
  VirtualTableContext,
} from "./virtual-table.js";

function routeLabel(route: unknown): string | undefined {
  if (typeof route === "string") return route;
  if (route !== null && typeof route === "object") {
    const architect = (route as { architect?: unknown }).architect;
    if (typeof architect === "string") return `architect: ${architect}`;
  }
  return undefined;
}

function buildColumns(
  steers: readonly SteerView[],
): TableColumnsType<SteerView> {
  const stateFilters = distinctFilterOptions(steers.map((s) => s.state));
  const routeFilters = distinctFilterOptions(
    steers
      .map((s) => routeLabel(s.route))
      .filter((label): label is string => label !== undefined),
  );
  return [
    {
      title: "Steer",
      dataIndex: "id",
      key: "id",
      width: 140,
      sorter: (a, b) => a.id.localeCompare(b.id),
      render: (id: string) => <Typography.Text code>{id}</Typography.Text>,
    },
    {
      title: "State",
      dataIndex: "state",
      key: "state",
      width: 130,
      filters: stateFilters,
      onFilter: (value, steer) => steer.state === String(value),
      sorter: (a, b) => a.state.localeCompare(b.state),
      render: (state: string) => (
        <Tag color={statusTagColor(state)} style={{ marginInlineEnd: 0 }}>
          {state}
        </Tag>
      ),
    },
    {
      title: "Route",
      key: "route",
      width: 180,
      filters: routeFilters,
      onFilter: (value, steer) => routeLabel(steer.route) === String(value),
      sorter: (a, b) =>
        (routeLabel(a.route) ?? "").localeCompare(routeLabel(b.route) ?? ""),
      render: (_value, steer) => routeLabel(steer.route) ?? "—",
    },
    {
      title: "Answer",
      dataIndex: "answer",
      key: "answer",
      width: 360,
      render: (answer: string | undefined) => answer ?? "—",
    },
    {
      title: "Record",
      key: "record",
      width: 210,
      render: (_value, steer) =>
        steer.record ? (
          <RecordLink id={steer.record.replace(/^records\//, "")}>
            <Typography.Text code>
              {steer.record.split("/").at(-1)}
            </Typography.Text>
          </RecordLink>
        ) : (
          <Typography.Text type="secondary">—</Typography.Text>
        ),
    },
    {
      title: "Task",
      key: "task",
      width: 160,
      render: (_value, steer) =>
        steer.taskSlug ? (
          <TaskLink slug={steer.taskSlug} />
        ) : (
          <Typography.Text type="secondary">—</Typography.Text>
        ),
    },
  ];
}

/** Pure Ant Design steers view, also rendered in SSR tests. */
export function SteersContent({
  data,
  error,
  loading,
  query,
  onQueryChange,
}: {
  data: SteersView | null;
  error: string | null;
  loading: boolean;
  query: string;
  onQueryChange: (value: string) => void;
}) {
  const tableRef = useRef<ComponentRef<typeof Table>>(null);
  const { items, error: filterError } = useLocalFilter(data?.steers, query);
  const columns = useMemo(
    () => buildColumns(data?.steers ?? []),
    [data?.steers],
  );
  const tableContext = useMemo(
    () => ({ tableRef, ariaLabel: "Steers rows" }),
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
      <Alert type="error" showIcon title={error ?? "steers unavailable"} />
    );
  }

  return (
    <Space orientation="vertical" size={12} style={{ width: "100%" }}>
      {error ? <Alert type="error" showIcon title={error} /> : null}
      <Card
        title="Steers"
        extra={
          <Tag>
            {items.length}/{data.steers.length}
          </Tag>
        }
      >
        <Space orientation="vertical" size={12} style={{ width: "100%" }}>
          <QuerySearchInput
            value={query}
            onChange={onQueryChange}
            error={filterError}
            placeholder="state:waiting route:task"
            ariaLabel="Search steers"
          />
          <VirtualTableContext.Provider value={tableContext}>
            <Table<SteerView>
              ref={tableRef}
              rowKey="id"
              columns={columns}
              dataSource={items}
              virtual
              size="small"
              pagination={false}
              scroll={{ x: 1180, y: 560 }}
              components={VIRTUAL_TABLE_COMPONENTS}
              locale={{
                emptyText: <Empty description="No matching steers." />,
              }}
            />
          </VirtualTableContext.Provider>
        </Space>
      </Card>
    </Space>
  );
}

/** Fetches and renders the steers page. */
export function SteersPage() {
  const { data, error, loading } = useApi<SteersView>("/api/steers", {
    pollMs: 10_000,
  });
  const [query, setQuery] = useState("");
  return (
    <SteersContent
      data={data}
      error={error}
      loading={loading}
      query={query}
      onQueryChange={setQuery}
    />
  );
}
