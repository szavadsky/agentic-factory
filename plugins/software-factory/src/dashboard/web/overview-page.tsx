/** Landing page on Ant Design: goal status, statistics, delivery chart and live work. */

import {
  Alert,
  Card,
  Col,
  Empty,
  Row,
  Space,
  Spin,
  Table,
  type TableColumnsType,
  Tag,
  Typography,
  theme,
} from "antd";
import { useState } from "react";
import {
  Cell,
  Legend,
  Pie,
  PieChart,
  ResponsiveContainer,
  Tooltip,
} from "recharts";
import type { AgentTurn, OverviewView, TaskView } from "../view-types.js";
import { useApi, useLocalFilter } from "./client.js";
import {
  Markdown,
  RecordLink,
  TaskLink,
  TranscriptLink,
  formatBytes,
  formatMoney,
  formatNumber,
  formatTime,
} from "./components.js";
import {
  QuerySearchInput,
  StatCard,
  StatusTag,
  statusTagColor,
} from "./toolkit.js";

const DELIVERY_COLORS = ["#147a4b", "#9a6200", "#b3261e", "#5a6b8c"] as const;

type ArchitectDecision = NonNullable<
  OverviewView["architect"]
>["decisions"][number];

function recordId(path: string | undefined): string | undefined {
  return path?.replace(/^records\//, "");
}

function formatCounts(counts: Record<string, number>): string {
  return (
    Object.entries(counts)
      .map(([key, count]) => `${key} ${count}`)
      .join(" · ") || "none"
  );
}

function DeliveryChart({ delivery }: { delivery: OverviewView["delivery"] }) {
  const { token } = theme.useToken();
  if (!delivery.known) return null;
  const data = [
    { name: "Satisfied", value: delivery.satisfied },
    { name: "Planned", value: delivery.planned },
    { name: "Tbd", value: delivery.tbd },
    { name: "In epic", value: delivery.epic },
  ];
  return (
    <div
      role="img"
      aria-label="Delivery status chart"
      style={{
        width: "100%",
        maxWidth: 380,
        height: 220,
        margin: "0.5rem auto",
      }}
    >
      <ResponsiveContainer width="100%" height="100%">
        <PieChart>
          <Pie
            data={data}
            dataKey="value"
            nameKey="name"
            innerRadius="55%"
            outerRadius="80%"
            stroke="none"
          >
            {data.map((entry, index) => (
              <Cell
                key={entry.name}
                fill={DELIVERY_COLORS[index] ?? DELIVERY_COLORS[0]}
              />
            ))}
          </Pie>
          <Tooltip
            contentStyle={{
              background: token.colorBgElevated,
              borderColor: token.colorBorder,
              color: token.colorText,
            }}
          />
          <Legend
            verticalAlign="bottom"
            iconType="circle"
            wrapperStyle={{ fontSize: 12 }}
            labelStyle={{ color: token.colorText }}
          />
        </PieChart>
      </ResponsiveContainer>
    </div>
  );
}

function DeliverySummaryPanel({ overview }: { overview: OverviewView }) {
  const { delivery } = overview;
  return (
    <Card title="Delivery status" extra={<Tag>{delivery.total}</Tag>}>
      <Space orientation="vertical" size={8} style={{ width: "100%" }}>
        <DeliveryChart delivery={delivery} />
        {delivery.known ? (
          <Space size={4} wrap>
            {delivery.rows.slice(0, 24).map((row) => (
              <StatusTag
                key={`${row.slug}-${row.line}`}
                value={`${row.slug}: ${row.label}`}
                tone={row.state}
              />
            ))}
          </Space>
        ) : (
          <Empty
            description={
              delivery.hasFile
                ? "delivery-status.md has no slug rows."
                : "No delivery-status.md written yet."
            }
          />
        )}
        {delivery.total > 0 ? (
          <Typography.Link href="#/metrics">All delivery rows</Typography.Link>
        ) : null}
      </Space>
    </Card>
  );
}

function GoalShapePanel({ overview }: { overview: OverviewView }) {
  return (
    <Card title="Goal shape">
      <Space orientation="vertical" size={8} style={{ width: "100%" }}>
        <Space size={4} wrap>
          <Typography.Text strong>Epics:</Typography.Text>
          {overview.epics.length === 0
            ? "none"
            : overview.epics.map((epic) => (
                <Tag key={epic.name}>
                  {epic.name} · {epic.tasks.length}
                </Tag>
              ))}
        </Space>
        <Typography.Text type="secondary">
          origins: {formatCounts(overview.origins)}
        </Typography.Text>
        <Typography.Text type="secondary">
          summons: {formatCounts(overview.summons)}
        </Typography.Text>
        {overview.runLog ? (
          <Typography.Text type="secondary">
            launch log:{" "}
            <Typography.Text code>{overview.runLog}</Typography.Text>
          </Typography.Text>
        ) : null}
        {overview.latestIteration?.summaryExcerpt ? (
          <Markdown text={overview.latestIteration.summaryExcerpt} />
        ) : null}
      </Space>
    </Card>
  );
}

const ACTIVE_TASK_COLUMNS: TableColumnsType<TaskView> = [
  {
    title: "Task",
    key: "task",
    width: 260,
    render: (_value, task) => (
      <Space orientation="vertical" size={0}>
        <TaskLink slug={task.slug}>
          <strong>{task.title}</strong>
        </TaskLink>
        <Typography.Text code>{task.slug}</Typography.Text>
      </Space>
    ),
  },
  {
    title: "Status",
    dataIndex: "status",
    key: "status",
    width: 110,
    render: (status: string) => <StatusTag value={status} />,
  },
  {
    title: "Milestone",
    key: "milestone",
    width: 130,
    render: (_value, task) => task.milestone ?? "—",
  },
  { title: "Round", dataIndex: "round", key: "round", width: 72 },
  { title: "Turns", dataIndex: "turns", key: "turns", width: 72 },
  {
    title: "Latest record",
    key: "record",
    width: 170,
    render: (_value, task) =>
      task.record ? (
        <RecordLink id={recordId(task.record) ?? task.record}>
          {task.record.split("/").at(-1)}
        </RecordLink>
      ) : (
        <Typography.Text type="secondary">—</Typography.Text>
      ),
  },
];

function ActiveTasks({ tasks: allTasks }: { tasks: TaskView[] }) {
  const [query, setQuery] = useState("");
  const { items: tasks, error } = useLocalFilter(allTasks, query);
  return (
    <Card
      title="Active tasks"
      extra={
        <Space size={8}>
          <Tag>
            {tasks.length}/{allTasks.length}
          </Tag>
          <Typography.Link href="#/tasks">All tasks</Typography.Link>
        </Space>
      }
    >
      <Space orientation="vertical" size={8} style={{ width: "100%" }}>
        <QuerySearchInput
          value={query}
          onChange={setQuery}
          error={error}
          placeholder="status:running milestone:dashboard-base"
          ariaLabel="Search active tasks"
        />
        <Table<TaskView>
          rowKey="slug"
          columns={ACTIVE_TASK_COLUMNS}
          dataSource={tasks}
          size="small"
          pagination={false}
          scroll={{ x: 900 }}
          locale={{
            emptyText: <Empty description="No matching active tasks." />,
          }}
        />
      </Space>
    </Card>
  );
}

function LiveAgents({ agents: allAgents }: { agents: AgentTurn[] }) {
  const [query, setQuery] = useState("");
  const { items: agents, error } = useLocalFilter(allAgents, query);
  return (
    <Card title="Live agents" extra={<Tag>{agents.length}</Tag>}>
      <Space orientation="vertical" size={8} style={{ width: "100%" }}>
        <QuerySearchInput
          value={query}
          onChange={setQuery}
          error={error}
          placeholder="role:implementer /^pm$/"
          ariaLabel="Search live agents"
        />
        {agents.length === 0 ? (
          <Empty description="No live agent turn." />
        ) : (
          <Space orientation="vertical" size={8} style={{ width: "100%" }}>
            {agents.map((turn) => (
              <Card key={turn.id} size="small">
                <Space
                  orientation="vertical"
                  size={2}
                  style={{ width: "100%" }}
                >
                  <Space size={6} wrap>
                    <Tag color="processing">live</Tag>
                    <Typography.Text strong>{turn.role}</Typography.Text>
                    <Typography.Text type="secondary">
                      {turn.record.step}
                    </Typography.Text>
                    {turn.taskSlug ? (
                      <>
                        <Typography.Text type="secondary">·</Typography.Text>
                        <TaskLink slug={turn.taskSlug} />
                      </>
                    ) : (
                      <Typography.Text type="secondary">
                        · goal turn
                      </Typography.Text>
                    )}
                  </Space>
                  <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                    started {formatTime(turn.record.startedAt)} · seq{" "}
                    {turn.record.seq}
                    {turn.transcriptId ? (
                      <>
                        {" "}
                        · <TranscriptLink id={turn.transcriptId} />
                      </>
                    ) : null}
                  </Typography.Text>
                  {turn.record.outcome?.summary ? (
                    <Markdown text={turn.record.outcome.summary} />
                  ) : null}
                </Space>
              </Card>
            ))}
          </Space>
        )}
      </Space>
    </Card>
  );
}

const ARCHITECT_DECISION_COLUMNS: TableColumnsType<ArchitectDecision> = [
  { title: "Decision", dataIndex: "decision", key: "decision" },
  {
    title: "Options weighed",
    key: "options",
    render: (_value, entry) => (
      <Space size={4} wrap>
        {entry.options.map((option) => (
          <Tag key={option}>{option}</Tag>
        ))}
      </Space>
    ),
  },
  { title: "Rationale", dataIndex: "rationale", key: "rationale" },
];

function ArchitectPanel({ overview }: { overview: OverviewView }) {
  const architect = overview.architect;
  if (!architect) {
    return (
      <Card title="Architect">
        <Empty description="No architect outcome recorded yet." />
      </Card>
    );
  }
  return (
    <Card title="Architect" extra={<Tag>{architect.decisions.length}</Tag>}>
      <Space orientation="vertical" size={8} style={{ width: "100%" }}>
        <Markdown text={architect.summary} />
        <Typography.Text type="secondary">
          iteration {architect.iteration}
          {architect.decision ? ` · decision ${architect.decision}` : ""}
          {architect.record ? (
            <>
              {" "}
              ·{" "}
              <RecordLink id={recordId(architect.record) ?? architect.record}>
                {architect.record.split("/").at(-1)}
              </RecordLink>
            </>
          ) : null}
        </Typography.Text>
        {architect.decisions.length > 0 ? (
          <Table<ArchitectDecision>
            rowKey="decision"
            columns={ARCHITECT_DECISION_COLUMNS}
            dataSource={architect.decisions}
            size="small"
            pagination={false}
            scroll={{ x: 560 }}
          />
        ) : null}
        {architect.tradeoffs.length > 0 ? (
          <>
            <Typography.Title level={5} style={{ margin: 0 }}>
              Tradeoffs
            </Typography.Title>
            <Space size={4} wrap>
              {architect.tradeoffs.map((tradeoff) => (
                <Tag key={tradeoff}>{tradeoff}</Tag>
              ))}
            </Space>
          </>
        ) : null}
      </Space>
    </Card>
  );
}

function OverviewSummary({ overview }: { overview: OverviewView }) {
  const status = overview.status;
  const stop = overview.stop;
  const summary = status?.summary;
  return (
    <Card>
      <Space orientation="vertical" size={8} style={{ width: "100%" }}>
        {overview.statusError ? (
          <Alert type="error" showIcon title={overview.statusError} />
        ) : null}
        <Space size={6} wrap>
          {status?.status ? <StatusTag value={status.status} /> : null}
          {stop ? (
            <Tag color={statusTagColor(stop.reason)}>
              stopped: {stop.reason}
              {stop.cause ? ` — ${stop.cause}` : ""}
            </Tag>
          ) : null}
          <Tag>iteration {status?.iteration ?? 0}</Tag>
          {overview.packBytes !== undefined ? (
            <Tag>last pack {formatBytes(overview.packBytes)}</Tag>
          ) : null}
        </Space>
        <Typography.Paragraph
          style={{ margin: 0, fontSize: 16, whiteSpace: "pre-line" }}
        >
          {summary?.text ??
            overview.statusError ??
            "No status summary written yet."}
        </Typography.Paragraph>
        <Typography.Text type="secondary">
          {summary?.source === "pm"
            ? `PM summary, iteration ${summary.iteration}`
            : "kernel-derived mechanical status"}
          {summary?.record ? (
            <>
              {" "}
              ·{" "}
              <RecordLink id={recordId(summary.record) ?? summary.record}>
                {summary.record.split("/").at(-1)}
              </RecordLink>
            </>
          ) : null}
          {status?.updatedAt
            ? ` · updated ${formatTime(status.updatedAt)}`
            : ""}
        </Typography.Text>
      </Space>
    </Card>
  );
}

export function OverviewStats({ overview }: { overview: OverviewView }) {
  const { counts, delivery, spend, work, latestIteration } = overview;
  return (
    <Row gutter={[12, 12]}>
      <Col xs={24} sm={12} lg={6}>
        <StatCard
          label="Tasks"
          value={`${counts.tasks.merged + counts.tasks.finished} landed`}
          detail={`${counts.tasks.open} open (${counts.tasks.running} running) · ${counts.tasks.parked} parked · ${counts.tasks.cancelled} cancelled · total ${counts.tasks.total}`}
        />
      </Col>
      <Col xs={24} sm={12} lg={6}>
        <StatCard
          label="Delivery status"
          value={delivery.known ? `${delivery.total} slugs` : "not reported"}
          detail={
            delivery.known
              ? `satisfied ${delivery.satisfied} · planned ${delivery.planned} · tbd ${delivery.tbd} · in epic ${delivery.epic}`
              : "delivery-status.md has no slug rows"
          }
        />
      </Col>
      <Col xs={24} sm={12} lg={6}>
        <StatCard
          label="Spend"
          value={formatMoney(spend.harnessCostUsd)}
          detail={`list ${formatMoney(spend.listCostUsd)} · ${formatNumber(spend.tokens)} tokens · ${spend.unpricedTurns} unpriced turns · per merged ${formatMoney(spend.harnessCostPerMergedTask)}`}
        />
      </Col>
      <Col xs={24} sm={12} lg={6}>
        <StatCard
          label="Work"
          value={`${formatNumber(work?.turns)} turns`}
          detail={`${formatNumber(work?.edits)} edits · +${formatNumber(work?.addedLines)}/-${formatNumber(work?.removedLines)} lines · ${formatNumber(work?.testRuns)} test runs`}
        />
      </Col>
      <Col xs={24} sm={12} lg={6}>
        <StatCard
          label="Concerns"
          value={counts.concerns.open}
          detail={
            <>
              {counts.concerns.openDebt} open debt · {counts.concerns.recorded}{" "}
              recorded · <a href="#/concerns">open list</a>
            </>
          }
        />
      </Col>
      <Col xs={24} sm={12} lg={6}>
        <StatCard
          label="Steers"
          value={counts.steers.total}
          detail={
            <>
              {counts.steers.waiting} waiting · {counts.steers.routed} routed ·{" "}
              {counts.steers.answered} answered · <a href="#/steers">list</a>
            </>
          }
        />
      </Col>
      <Col xs={24} sm={12} lg={6}>
        <StatCard
          label="Records & transcripts"
          value={`${counts.records.total} records`}
          detail={
            <>
              {counts.records.live} live · {counts.records.agents} agent turns ·{" "}
              {counts.transcripts.total} transcripts ({counts.transcripts.live}{" "}
              live) · <a href="#/agents">agents</a> ·{" "}
              <a href="#/transcripts">transcripts</a>
            </>
          }
        />
      </Col>
      <Col xs={24} sm={12} lg={6}>
        <StatCard
          label="Latest iteration"
          value={
            latestIteration ? `iteration ${latestIteration.iteration}` : "none"
          }
          detail={
            latestIteration ? (
              <>
                {latestIteration.hasSummary ? "summary" : "no summary"} ·{" "}
                {latestIteration.hasMetrics ? "metrics" : "no metrics"} ·{" "}
                <a href="#/metrics">metrics</a>
              </>
            ) : (
              "no iteration recorded yet"
            )
          }
        />
      </Col>
    </Row>
  );
}

/** Pure Ant Design overview view, also rendered in SSR tests. */
export function OverviewContent({
  data,
  error,
  loading,
}: {
  data: OverviewView | null;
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
      <Alert type="error" showIcon title={error ?? "overview unavailable"} />
    );
  }
  return (
    <Space orientation="vertical" size={12} style={{ width: "100%" }}>
      {error ? <Alert type="error" showIcon title={error} /> : null}
      <OverviewSummary overview={data} />
      <OverviewStats overview={data} />
      <Row gutter={[12, 12]}>
        <Col xs={24} lg={12}>
          <DeliverySummaryPanel overview={data} />
        </Col>
        <Col xs={24} lg={12}>
          <GoalShapePanel overview={data} />
        </Col>
      </Row>
      <ActiveTasks tasks={data.activeTasks} />
      <LiveAgents agents={data.liveAgents} />
      <ArchitectPanel overview={data} />
    </Space>
  );
}

/** Fetches and renders the overview page. */
export function OverviewPage() {
  const { data, error, loading } = useApi<OverviewView>("/api/overview", {
    pollMs: 5_000,
  });
  return <OverviewContent data={data} error={error} loading={loading} />;
}
