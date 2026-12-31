/** Metrics view on Ant Design: spend, work, delivery status, iterations and goal metrics. */

import {
  Alert,
  Card,
  Col,
  Collapse,
  Descriptions,
  Empty,
  Row,
  Space,
  Spin,
  Table,
  type TableColumnsType,
  Tag,
  Typography,
} from "antd";
import { useState } from "react";
import type {
  DeliveryRowView,
  IterationView,
  MetricsView,
} from "../view-types.js";
import { useApi, useLocalFilter } from "./client.js";
import {
  Markdown,
  formatBytes,
  formatMoney,
  formatNumber,
} from "./components.js";
import { QuerySearchInput, StatCard, StatusTag } from "./toolkit.js";

interface CostRow {
  name: string;
  turns: number;
  tokens: number;
  harnessCostUsd: number | null;
  listCostUsd: number | null;
  unpricedTurns: number;
}

interface WorkRow {
  name: string;
  turns: number;
  edits: number;
  addedLines: number;
  removedLines: number;
  testRuns: number;
}

type CostMap = NonNullable<MetricsView["cost"]>["byRole"];
type WorkMap = NonNullable<MetricsView["work"]>["byRole"];

function costRows(by: CostMap | undefined): CostRow[] {
  return Object.entries(by ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, row]) => ({
      name,
      turns: row.turns,
      tokens: row.tokens,
      harnessCostUsd: row.harnessCostUsd,
      listCostUsd: row.listCostUsd,
      unpricedTurns: row.unpricedTurns,
    }));
}

function workRows(by: WorkMap | undefined): WorkRow[] {
  return Object.entries(by ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, row]) => ({ name, ...row }));
}

const COST_COLUMNS: TableColumnsType<CostRow> = [
  { title: "Name", dataIndex: "name", key: "name" },
  {
    title: "Turns",
    dataIndex: "turns",
    key: "turns",
    render: (value: number) => formatNumber(value),
  },
  {
    title: "Tokens",
    dataIndex: "tokens",
    key: "tokens",
    render: (value: number) => formatNumber(value),
  },
  {
    title: "Harness cost",
    dataIndex: "harnessCostUsd",
    key: "harnessCostUsd",
    render: (value: number | null) => formatMoney(value),
  },
  {
    title: "List cost",
    dataIndex: "listCostUsd",
    key: "listCostUsd",
    render: (value: number | null) => formatMoney(value),
  },
  {
    title: "Unpriced",
    dataIndex: "unpricedTurns",
    key: "unpricedTurns",
    render: (value: number) => formatNumber(value),
  },
];

const WORK_COLUMNS: TableColumnsType<WorkRow> = [
  { title: "Name", dataIndex: "name", key: "name" },
  {
    title: "Turns",
    dataIndex: "turns",
    key: "turns",
    render: (value: number) => formatNumber(value),
  },
  {
    title: "Edits",
    dataIndex: "edits",
    key: "edits",
    render: (value: number) => formatNumber(value),
  },
  {
    title: "Added lines",
    dataIndex: "addedLines",
    key: "addedLines",
    render: (value: number) => formatNumber(value),
  },
  {
    title: "Removed lines",
    dataIndex: "removedLines",
    key: "removedLines",
    render: (value: number) => formatNumber(value),
  },
  {
    title: "Test runs",
    dataIndex: "testRuns",
    key: "testRuns",
    render: (value: number) => formatNumber(value),
  },
];

const DELIVERY_COLUMNS: TableColumnsType<DeliveryRowView> = [
  {
    title: "Intent slug",
    dataIndex: "slug",
    key: "slug",
    render: (slug: string) => <Typography.Text code>{slug}</Typography.Text>,
  },
  {
    title: "State",
    dataIndex: "label",
    key: "state",
    render: (label: string, row) => (
      <StatusTag value={label} tone={row.state} />
    ),
  },
  {
    title: "Satisfied",
    dataIndex: "satisfied",
    key: "satisfied",
    render: (value: string | undefined) => value ?? "—",
  },
  {
    title: "Planned",
    dataIndex: "planned",
    key: "planned",
    render: (planned: string[]) =>
      planned.length === 0 ? (
        "—"
      ) : (
        <Space size={4} wrap>
          {planned.map((slug) => (
            <Tag key={slug}>{slug}</Tag>
          ))}
        </Space>
      ),
  },
  {
    title: "Tbd",
    dataIndex: "tbd",
    key: "tbd",
    render: (value: string | undefined) => value ?? "—",
  },
  {
    title: "Epic",
    key: "epic",
    render: (_value, row) =>
      row.epic
        ? `${row.epic}${row.epicStatus ? `: ${row.epicStatus}` : ""}`
        : "—",
  },
];

function CostTable({ title, rows }: { title: string; rows: CostRow[] }) {
  const [query, setQuery] = useState("");
  const { items, error } = useLocalFilter(rows, query);
  return (
    <Space orientation="vertical" size={8} style={{ width: "100%" }}>
      <Typography.Title level={5} style={{ margin: 0 }}>
        {title}
      </Typography.Title>
      <QuerySearchInput
        value={query}
        onChange={setQuery}
        error={error}
        placeholder="name:pm turns:2"
        ariaLabel={`Search ${title}`}
      />
      <Table<CostRow>
        rowKey="name"
        columns={COST_COLUMNS}
        dataSource={items}
        size="small"
        pagination={false}
        scroll={{ x: 620 }}
        locale={{ emptyText: <Empty description="No rows." /> }}
      />
    </Space>
  );
}

function WorkTable({ title, rows }: { title: string; rows: WorkRow[] }) {
  const [query, setQuery] = useState("");
  const { items, error } = useLocalFilter(rows, query);
  return (
    <Space orientation="vertical" size={8} style={{ width: "100%" }}>
      <Typography.Title level={5} style={{ margin: 0 }}>
        {title}
      </Typography.Title>
      <QuerySearchInput
        value={query}
        onChange={setQuery}
        error={error}
        placeholder="name:implementer edits:3"
        ariaLabel={`Search ${title}`}
      />
      <Table<WorkRow>
        rowKey="name"
        columns={WORK_COLUMNS}
        dataSource={items}
        size="small"
        pagination={false}
        scroll={{ x: 680 }}
        locale={{ emptyText: <Empty description="No rows." /> }}
      />
    </Space>
  );
}

function DeliveryTable({ data }: { data: MetricsView }) {
  const [query, setQuery] = useState("");
  const { items, error } = useLocalFilter(data.delivery.rows, query);
  return (
    <Card title="Delivery status" extra={<Tag>{data.delivery.total}</Tag>}>
      {!data.delivery.known ? (
        <Empty
          description={
            data.delivery.hasFile
              ? "delivery-status.md has no slug rows."
              : "No delivery-status.md written yet."
          }
        />
      ) : (
        <Space orientation="vertical" size={8} style={{ width: "100%" }}>
          <Typography.Text type="secondary">
            satisfied {data.delivery.satisfied} · planned{" "}
            {data.delivery.planned} · tbd {data.delivery.tbd} · in epic{" "}
            {data.delivery.epic} · unnamed {data.delivery.unnamed}
          </Typography.Text>
          <QuerySearchInput
            value={query}
            onChange={setQuery}
            error={error}
            placeholder="slug:/^dashboard/ state:epic"
            ariaLabel="Search delivery rows"
          />
          <Table<DeliveryRowView>
            rowKey={(row) => `${row.slug}-${row.line}`}
            columns={DELIVERY_COLUMNS}
            dataSource={items}
            size="small"
            pagination={false}
            scroll={{ x: 920 }}
            locale={{
              emptyText: (
                <Empty description="No delivery rows match this search." />
              ),
            }}
          />
        </Space>
      )}
    </Card>
  );
}

function MetricValue({ value }: { value: unknown }) {
  if (value === null || value === undefined) {
    return <Typography.Text type="secondary">—</Typography.Text>;
  }
  if (typeof value !== "object") {
    return <Typography.Text>{String(value)}</Typography.Text>;
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return <Typography.Text type="secondary">[]</Typography.Text>;
    }
    return (
      <Space size={4} wrap>
        {value.map((entry, index) => (
          <Tag key={index}>
            {typeof entry === "object" && entry !== null
              ? JSON.stringify(entry)
              : String(entry)}
          </Tag>
        ))}
      </Space>
    );
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) {
    return <Typography.Text type="secondary">{"{}"}</Typography.Text>;
  }
  return (
    <Descriptions
      size="small"
      column={1}
      items={entries.map(([key, entry]) => ({
        key,
        label: key,
        children: <MetricValue value={entry} />,
      }))}
    />
  );
}

function IterationCard({ iteration }: { iteration: IterationView }) {
  return (
    <Card
      size="small"
      title={
        <Space size={6} wrap>
          <span>Iteration {iteration.iteration}</span>
          {iteration.hasSummary ? <Tag>summary</Tag> : null}
          {iteration.hasMetrics ? <Tag>metrics</Tag> : null}
        </Space>
      }
    >
      <Space orientation="vertical" size={8} style={{ width: "100%" }}>
        {iteration.summary ? (
          <Markdown text={iteration.summary} />
        ) : (
          <Empty description="No summary.md." />
        )}
        {iteration.metricsError ? (
          <Alert type="error" showIcon title={iteration.metricsError} />
        ) : null}
        {iteration.metrics !== undefined ? (
          <>
            <Typography.Title level={5} style={{ margin: 0 }}>
              metrics.yaml
            </Typography.Title>
            <MetricValue value={iteration.metrics} />
            <Collapse
              size="small"
              items={[
                {
                  key: "json",
                  label: "metrics.json",
                  children: (
                    <pre className="antd-pre-block">
                      {JSON.stringify(iteration.metrics, null, 2)}
                    </pre>
                  ),
                },
              ]}
            />
          </>
        ) : null}
      </Space>
    </Card>
  );
}

function IterationList({ data }: { data: MetricsView }) {
  const [query, setQuery] = useState("");
  const { items, error } = useLocalFilter(data.iterations, query);
  return (
    <Card title="Iterations" extra={<Tag>{data.iterations.length}</Tag>}>
      <Space orientation="vertical" size={8} style={{ width: "100%" }}>
        <QuerySearchInput
          value={query}
          onChange={setQuery}
          error={error}
          placeholder="iteration:1 metrics.usage.costUsd:0.5"
          ariaLabel="Search iterations"
        />
        {items.length === 0 ? (
          <Empty description="No iterations recorded yet." />
        ) : (
          <Space orientation="vertical" size={8} style={{ width: "100%" }}>
            {items
              .slice()
              .reverse()
              .map((iteration) => (
                <IterationCard
                  key={iteration.iteration}
                  iteration={iteration}
                />
              ))}
          </Space>
        )}
      </Space>
    </Card>
  );
}

/** Pure Ant Design metrics view, also rendered in SSR tests. */
export function MetricsContent({
  data,
  error,
  loading,
}: {
  data: MetricsView | null;
  error: string | null;
  loading: boolean;
}) {
  if (loading && !data) {
    return (
      <Spin description="Loading…">
        <div style={{ minHeight: 80 }} />
      </Spin>
    );
  }
  if (!data) {
    return (
      <Alert type="error" showIcon title={error ?? "metrics unavailable"} />
    );
  }
  const roleCost = costRows(data.cost?.byRole);
  const modelCost = costRows(data.cost?.byModel);
  const roleWork = workRows(data.work?.byRole);
  const modelWork = workRows(data.work?.byModel);
  return (
    <Space orientation="vertical" size={12} style={{ width: "100%" }}>
      {error || data.statusError ? (
        <Alert type="error" showIcon title={error ?? data.statusError} />
      ) : null}
      <Row gutter={[12, 12]}>
        <Col xs={24} sm={12} lg={6}>
          <StatCard
            label="Spend"
            value={formatMoney(data.cost?.harnessCostUsd)}
            detail={`list ${formatMoney(data.cost?.listCostUsd)} · unpriced turns ${formatNumber(data.cost?.unpricedTurns)}`}
          />
        </Col>
        <Col xs={24} sm={12} lg={6}>
          <StatCard
            label="Per merged task"
            value={formatMoney(data.cost?.harnessCostPerMergedTask)}
            detail={`list ${formatMoney(data.cost?.listCostPerMergedTask)}`}
          />
        </Col>
        <Col xs={24} sm={12} lg={6}>
          <StatCard
            label="Work"
            value={`${formatNumber(data.work?.turns)} turns`}
            detail={`${formatNumber(data.work?.edits)} edits · +${formatNumber(data.work?.addedLines)}/-${formatNumber(data.work?.removedLines)} · ${formatNumber(data.work?.testRuns)} test runs`}
          />
        </Col>
        <Col xs={24} sm={12} lg={6}>
          <StatCard
            label="Pack & log"
            value={
              data.packBytes !== undefined ? formatBytes(data.packBytes) : "n/a"
            }
            detail={data.runLog ? data.runLog : "no run log recorded"}
          />
        </Col>
      </Row>
      {data.stop ? (
        <Card title="Last stop">
          <Space size={6} wrap>
            <StatusTag value={data.stop.reason} />
            <Typography.Text>{data.stop.cause ?? ""}</Typography.Text>
          </Space>
        </Card>
      ) : null}
      <Row gutter={[12, 12]}>
        <Col xs={24} lg={12}>
          <Card title="Cost by role">
            <CostTable title="By role" rows={roleCost} />
          </Card>
        </Col>
        <Col xs={24} lg={12}>
          <Card title="Cost by model">
            <CostTable title="By model" rows={modelCost} />
          </Card>
        </Col>
      </Row>
      <Row gutter={[12, 12]}>
        <Col xs={24} lg={12}>
          <Card title="Work by role">
            <WorkTable title="By role" rows={roleWork} />
          </Card>
        </Col>
        <Col xs={24} lg={12}>
          <Card title="Work by model">
            <WorkTable title="By model" rows={modelWork} />
          </Card>
        </Col>
      </Row>
      <DeliveryTable data={data} />
      <IterationList data={data} />
      {data.goalMetrics !== undefined ? (
        <Card title="Goal metrics.yaml">
          <Space orientation="vertical" size={8} style={{ width: "100%" }}>
            {data.goalMetricsError ? (
              <Alert type="error" showIcon title={data.goalMetricsError} />
            ) : null}
            <MetricValue value={data.goalMetrics} />
          </Space>
        </Card>
      ) : null}
      <Card title="Origins and summons">
        <Space size={4} wrap>
          {Object.entries(data.origins).map(([name, count]) => (
            <Tag key={`origin-${name}`}>
              origin {name}: {count}
            </Tag>
          ))}
          {Object.entries(data.summons).map(([name, count]) => (
            <Tag key={`summon-${name}`}>
              summon {name}: {count}
            </Tag>
          ))}
        </Space>
      </Card>
    </Space>
  );
}

/** Fetches and renders the metrics page. */
export function MetricsPage() {
  const { data, error, loading } = useApi<MetricsView>("/api/metrics", {
    pollMs: 10_000,
  });
  return <MetricsContent data={data} error={error} loading={loading} />;
}
