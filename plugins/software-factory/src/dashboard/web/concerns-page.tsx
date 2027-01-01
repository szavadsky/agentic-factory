/** Open concerns page built on Ant Design with virtual scrolling and filtering. */

import {
  Alert,
  Card,
  Col,
  Empty,
  Row,
  Space,
  Statistic,
  Table,
  type TableColumnsType,
  Tag,
  Typography,
} from "antd";
import { type ComponentRef, useEffect, useMemo, useRef, useState } from "react";
import type { ConcernsView, ConcernView } from "../view-types.js";
import { useApi, useLocalFilter } from "./client.js";
import { RecordLink, TaskLink } from "./components.js";
import {
  concernKindColor,
  distinctFilterOptions,
  QuerySearchInput,
} from "./toolkit.js";
import {
  VIRTUAL_TABLE_COMPONENTS,
  VirtualTableContext,
} from "./virtual-table.js";

interface ConcernRow extends ConcernView {
  rowKey: string;
}

function buildColumns(
  allConcerns: readonly ConcernView[],
): TableColumnsType<ConcernRow> {
  const kindFilters = distinctFilterOptions(
    allConcerns.map((item) => item.kind),
  );
  const sourceFilters = distinctFilterOptions(
    allConcerns.map((item) => item.source),
  );
  return [
    {
      title: "Kind",
      dataIndex: "kind",
      key: "kind",
      width: 130,
      filters: kindFilters,
      onFilter: (value, record) => record.kind === String(value),
      sorter: (a, b) => a.kind.localeCompare(b.kind),
      render: (kind: string) => (
        <Tag color={concernKindColor(kind)} style={{ marginInlineEnd: 0 }}>
          {kind}
        </Tag>
      ),
    },
    {
      title: "ID",
      dataIndex: "id",
      key: "id",
      width: 130,
      sorter: (a, b) => (a.id ?? "").localeCompare(b.id ?? ""),
      render: (id: string | undefined) =>
        id ? (
          <Typography.Text code>{id}</Typography.Text>
        ) : (
          <Typography.Text type="secondary">—</Typography.Text>
        ),
    },
    {
      title: "Concern",
      dataIndex: "text",
      key: "text",
      width: 560,
      render: (text: string, record: ConcernRow) => (
        <Space orientation="vertical" size={2} style={{ width: "100%" }}>
          <Typography.Text>{text}</Typography.Text>
          {record.evidence ? (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              evidence:{" "}
              <Typography.Text code>{record.evidence}</Typography.Text>
            </Typography.Text>
          ) : null}
        </Space>
      ),
    },
    {
      title: "Source",
      dataIndex: "source",
      key: "source",
      width: 160,
      filters: sourceFilters,
      onFilter: (value, record) => record.source === String(value),
      sorter: (a, b) => a.source.localeCompare(b.source),
    },
    {
      title: "Links",
      key: "links",
      width: 200,
      render: (_value: unknown, record: ConcernRow) => (
        <Space size={8} wrap>
          {record.taskSlug ? <TaskLink slug={record.taskSlug} /> : null}
          {record.record ? (
            <RecordLink id={record.record.replace(/^records\//, "")}>
              <Typography.Text code>
                {record.record.split("/").at(-1)}
              </Typography.Text>
            </RecordLink>
          ) : null}
          {!record.taskSlug && !record.record ? (
            <Typography.Text type="secondary">—</Typography.Text>
          ) : null}
        </Space>
      ),
    },
  ];
}

function ConcernsSummary({ data }: { data: ConcernsView }) {
  return (
    <Row gutter={[12, 12]}>
      <Col xs={24} sm={8}>
        <Card size="small">
          <Statistic title="Open concerns" value={data.open} />
        </Card>
      </Col>
      <Col xs={24} sm={8}>
        <Card size="small">
          <Statistic title="Open debt" value={data.openDebt} />
        </Card>
      </Col>
      <Col xs={24} sm={8}>
        <Card size="small">
          <Statistic title="Recorded concerns" value={data.recorded} />
        </Card>
      </Col>
    </Row>
  );
}

/** Pure Ant Design view for open concerns, also rendered in SSR tests. */
export function ConcernsContent({
  data,
  error,
  loading,
  query,
  onQueryChange,
}: {
  data: ConcernsView | null;
  error: string | null;
  loading: boolean;
  query: string;
  onQueryChange: (value: string) => void;
}) {
  const tableRef = useRef<ComponentRef<typeof Table>>(null);
  const indexed = useMemo<ConcernRow[]>(() => {
    const list = data?.concerns ?? [];
    return list.map((concern, index) => ({
      ...concern,
      rowKey: concern.id
        ? `${concern.id}-${index}`
        : `${concern.source}-${concern.kind}-${index}`,
    }));
  }, [data?.concerns]);

  const { items, error: filterError } = useLocalFilter(indexed, query);
  const columns = useMemo(
    () => buildColumns(data?.concerns ?? []),
    [data?.concerns],
  );
  const tableContext = useMemo(
    () => ({ tableRef, ariaLabel: "Open concerns rows" }),
    [],
  );

  if (!data && !loading) {
    return (
      <Alert type="error" showIcon title={error ?? "concerns unavailable"} />
    );
  }

  return (
    <Space orientation="vertical" size={16} style={{ width: "100%" }}>
      {error ? <Alert type="error" showIcon title={error} /> : null}
      {data ? <ConcernsSummary data={data} /> : null}
      <Card
        title="Open concerns"
        extra={
          data ? (
            <Tag>
              {items.length}/{data.concerns.length}
            </Tag>
          ) : null
        }
      >
        <Space orientation="vertical" size={12} style={{ width: "100%" }}>
          <QuerySearchInput
            value={query}
            onChange={onQueryChange}
            placeholder="kind:debt source:/architect/ c-52f5"
            ariaLabel="Search open concerns"
            error={filterError}
          />
          <VirtualTableContext.Provider value={tableContext}>
            <Table<ConcernRow>
              ref={tableRef}
              rowKey="rowKey"
              columns={columns}
              dataSource={items}
              loading={loading && !data}
              virtual
              size="small"
              pagination={false}
              scroll={{ x: 1180, y: 560 }}
              components={VIRTUAL_TABLE_COMPONENTS}
              locale={{
                emptyText: <Empty description="No matching open concerns." />,
              }}
            />
          </VirtualTableContext.Provider>
        </Space>
      </Card>
    </Space>
  );
}

/** Fetches and renders the open concerns page. */
export function ConcernsPage({
  initialQuery = "",
}: {
  initialQuery?: string;
} = {}) {
  const { data, error, loading } = useApi<ConcernsView>("/api/concerns", {
    pollMs: 10_000,
  });
  const [query, setQuery] = useState(initialQuery);
  useEffect(() => {
    setQuery(initialQuery);
  }, [initialQuery]);
  return (
    <ConcernsContent
      data={data}
      error={error}
      loading={loading}
      query={query}
      onQueryChange={setQuery}
    />
  );
}
