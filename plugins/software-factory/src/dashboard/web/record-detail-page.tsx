/** Record detail and virtualized all-records views built on Ant Design. */

import {
  Alert,
  Button,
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
import type { RecordsListView, RecordView } from "../view-types.js";
import { apiUrl, useApi, useDebounced } from "./client.js";
import {
  RecordLink,
  TaskLink,
  TranscriptLink,
  formatTime,
} from "./components.js";
import { OutcomeBadges, RecordCard } from "./record-view.js";
import { QuerySearchInput, distinctFilterOptions } from "./toolkit.js";
import {
  VIRTUAL_TABLE_COMPONENTS,
  VirtualTableContext,
} from "./virtual-table.js";

/** Pure Ant Design view for one record turn, also rendered in SSR tests. */
export function RecordDetailContent({
  id,
  data,
  error,
  loading,
}: {
  id: string;
  data: RecordsListView | null;
  error: string | null;
  loading: boolean;
}) {
  if (loading && !data) {
    return (
      <Spin description="Loading…">
        <div style={{ minHeight: 120 }} />
      </Spin>
    );
  }
  const record = data?.records.find((entry) => entry.id === id);
  if (!data || record === undefined) {
    return (
      <Space orientation="vertical" size={12} style={{ width: "100%" }}>
        <Alert
          type="error"
          showIcon
          title={error ?? `record "${id}" not found`}
        />
        <Typography.Link href="#/agents">← Agents</Typography.Link>
      </Space>
    );
  }
  return (
    <Space orientation="vertical" size={12} style={{ width: "100%" }}>
      <Space size={6}>
        <Typography.Link href="#/agents">← Agents</Typography.Link>
        <Typography.Text type="secondary">·</Typography.Text>
        <Typography.Link href="#/records">All records</Typography.Link>
      </Space>
      {error ? <Alert type="error" showIcon title={error} /> : null}
      <Card title={`Record ${record.id}`}>
        <RecordCard record={record} />
      </Card>
    </Space>
  );
}

/** Fetches and renders one record's full outcome page. */
export function RecordDetailPage({ id }: { id: string }) {
  const url = `/api/records?q=${encodeURIComponent(`id:${id}`)}`;
  const { data, error, loading } = useApi<RecordsListView>(url, {
    pollMs: 3_000,
  });
  return (
    <RecordDetailContent id={id} data={data} error={error} loading={loading} />
  );
}

function buildRecordColumns(
  records: readonly RecordView[],
  onInspect: (record: RecordView) => void,
): TableColumnsType<RecordView> {
  const actorFilters = distinctFilterOptions(
    records.map((record) => record.actor),
  );
  const stepFilters = distinctFilterOptions(
    records.map((record) => record.step),
  );
  return [
    {
      title: "Seq",
      dataIndex: "seq",
      key: "seq",
      width: 72,
      sorter: (a, b) => a.seq - b.seq,
    },
    {
      title: "Step",
      key: "step",
      width: 170,
      filters: stepFilters,
      onFilter: (value, record) => record.step === String(value),
      sorter: (a, b) => a.step.localeCompare(b.step),
      render: (_value, record) => (
        <Space size={6}>
          <Typography.Text strong>{record.step}</Typography.Text>
          <Typography.Text type="secondary">r{record.round}</Typography.Text>
        </Space>
      ),
    },
    {
      title: "Actor",
      key: "actor",
      width: 170,
      filters: actorFilters,
      onFilter: (value, record) => record.actor === String(value),
      sorter: (a, b) => a.actor.localeCompare(b.actor),
      render: (_value, record) => (
        <Space size={6} wrap>
          <span>{record.actor}</span>
          {record.alias ? (
            <Tag style={{ marginInlineEnd: 0 }}>{record.alias}</Tag>
          ) : null}
        </Space>
      ),
    },
    {
      title: "Task",
      key: "task",
      width: 160,
      sorter: (a, b) => (a.slug ?? "").localeCompare(b.slug ?? ""),
      render: (_value, record) =>
        record.slug ? (
          <TaskLink slug={record.slug} />
        ) : (
          <Typography.Text type="secondary">goal</Typography.Text>
        ),
    },
    {
      title: "Outcome",
      key: "outcome",
      width: 320,
      render: (_value, record) => (
        <Space orientation="vertical" size={2} style={{ width: "100%" }}>
          <OutcomeBadges outcome={record.outcome} />
          {record.outcome?.summary ? (
            <Typography.Text
              type="secondary"
              ellipsis
              style={{ maxWidth: 290, fontSize: 12 }}
            >
              {record.outcome.summary}
            </Typography.Text>
          ) : record.error ? (
            <Typography.Text type="danger" style={{ fontSize: 12 }} ellipsis>
              {record.error}
            </Typography.Text>
          ) : null}
        </Space>
      ),
    },
    {
      title: "Started",
      key: "started",
      width: 180,
      sorter: (a, b) => (a.startedAt ?? "").localeCompare(b.startedAt ?? ""),
      render: (_value, record) => formatTime(record.startedAt),
    },
    {
      title: "State",
      key: "state",
      width: 88,
      filters: [
        { text: "live", value: "live" },
        { text: "ended", value: "ended" },
      ],
      onFilter: (value, record) =>
        (record.live ? "live" : "ended") === String(value),
      sorter: (a, b) => Number(b.live) - Number(a.live),
      render: (_value, record) =>
        record.live ? (
          <Tag color="processing" style={{ marginInlineEnd: 0 }}>
            live
          </Tag>
        ) : (
          <Tag style={{ marginInlineEnd: 0 }}>ended</Tag>
        ),
    },
    {
      title: "Links",
      key: "links",
      width: 220,
      render: (_value, record) => (
        <Space size={8} wrap>
          <Button size="small" onClick={() => onInspect(record)}>
            Details
          </Button>
          <RecordLink id={record.id}>open</RecordLink>
          {record.transcriptId ? (
            <TranscriptLink id={record.transcriptId} />
          ) : null}
        </Space>
      ),
    },
  ];
}

/** Pure Ant Design all-records view, also rendered in SSR tests. */
export function RecordsContent({
  data,
  error,
  loading,
  query,
  onQueryChange,
}: {
  data: RecordsListView | null;
  error: string | null;
  loading: boolean;
  query: string;
  onQueryChange: (value: string) => void;
}) {
  const tableRef = useRef<ComponentRef<typeof Table>>(null);
  const [selected, setSelected] = useState<RecordView | null>(null);
  const columns = useMemo(
    () =>
      buildRecordColumns(data?.records ?? [], (record) => setSelected(record)),
    [data?.records],
  );
  const tableContext = useMemo(
    () => ({ tableRef, ariaLabel: "All records rows" }),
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
      <Alert type="error" showIcon title={error ?? "records unavailable"} />
    );
  }

  return (
    <>
      <Card title="All records" extra={<Tag>{data.records.length}</Tag>}>
        <Space orientation="vertical" size={12} style={{ width: "100%" }}>
          <QuerySearchInput
            value={query}
            onChange={onQueryChange}
            error={error}
            placeholder="actor:agent step:review outcome.verdict:approve"
            ariaLabel="Search all records"
          />
          <VirtualTableContext.Provider value={tableContext}>
            <Table<RecordView>
              ref={tableRef}
              rowKey="id"
              columns={columns}
              dataSource={data.records}
              virtual
              size="small"
              pagination={false}
              scroll={{ x: 1380, y: 560 }}
              components={VIRTUAL_TABLE_COMPONENTS}
              locale={{
                emptyText: (
                  <Empty description="No records match this search." />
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
        title={selected ? `Record ${selected.id}` : "Record"}
      >
        {selected ? <RecordCard record={selected} /> : null}
      </Drawer>
    </>
  );
}

/** Fetches and renders the all-records list page. */
export function RecordsPage() {
  const [query, setQuery] = useState("");
  const debounced = useDebounced(query, 200);
  const { data, error, loading } = useApi<RecordsListView>(
    apiUrl("/api/records", debounced),
    { pollMs: 5_000 },
  );
  return (
    <RecordsContent
      data={data}
      error={error}
      loading={loading}
      query={query}
      onQueryChange={setQuery}
    />
  );
}
