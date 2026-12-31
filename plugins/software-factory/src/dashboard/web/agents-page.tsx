/** Agents view built on Ant Design: outside-task turns, live turns and virtualized all-turns table. */

import {
  Card,
  Collapse,
  Empty,
  Space,
  Spin,
  Table,
  type TableColumnsType,
  Tabs,
  Tag,
  Typography,
} from "antd";
import { type ComponentRef, useMemo, useRef, useState } from "react";
import type { AgentTurn, AgentsView } from "../view-types.js";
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

export type AgentsTab = "outside" | "live" | "all";

function groupByRole(turns: readonly AgentTurn[]): [string, AgentTurn[]][] {
  const groups = new Map<string, AgentTurn[]>();
  for (const turn of turns) {
    const list = groups.get(turn.role);
    if (list) list.push(turn);
    else groups.set(turn.role, [turn]);
  }
  return [...groups.entries()].sort(
    (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]),
  );
}

function TurnGroups({ turns }: { turns: AgentTurn[] }) {
  const groups = useMemo(() => groupByRole(turns), [turns]);
  const [collapsedRoles, setCollapsedRoles] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  if (groups.length === 0) {
    return <Empty description="No matching agent turns." />;
  }
  const activeKeys = groups
    .map(([role]) => role)
    .filter((role) => !collapsedRoles.has(role));

  return (
    <Collapse
      activeKey={activeKeys}
      onChange={(nextKeys) => {
        const open = new Set(Array.isArray(nextKeys) ? nextKeys : [nextKeys]);
        const nextCollapsed = new Set<string>();
        for (const [role] of groups) {
          if (!open.has(role)) nextCollapsed.add(role);
        }
        setCollapsedRoles(nextCollapsed);
      }}
      items={groups.map(([role, list]) => ({
        key: role,
        label: (
          <Space size={8}>
            <Typography.Text strong>{role}</Typography.Text>
            <Tag style={{ marginInlineEnd: 0 }}>{list.length}</Tag>
          </Space>
        ),
        children: (
          <Space orientation="vertical" size={12} style={{ width: "100%" }}>
            {list.map((turn) => (
              <RecordCard key={turn.id} record={turn.record} />
            ))}
          </Space>
        ),
      }))}
    />
  );
}

function buildAllTurnsColumns(
  turns: readonly AgentTurn[],
): TableColumnsType<AgentTurn> {
  const roleFilters = distinctFilterOptions(turns.map((turn) => turn.role));
  const stepFilters = distinctFilterOptions(
    turns.map((turn) => turn.record.step),
  );
  return [
    {
      title: "Seq",
      key: "seq",
      width: 72,
      sorter: (a, b) => a.record.seq - b.record.seq,
      render: (_value, turn) => turn.record.seq,
    },
    {
      title: "Role",
      dataIndex: "role",
      key: "role",
      width: 150,
      filters: roleFilters,
      onFilter: (value, turn) => turn.role === String(value),
      sorter: (a, b) => a.role.localeCompare(b.role),
      render: (role: string) => (
        <Typography.Text strong>{role}</Typography.Text>
      ),
    },
    {
      title: "Step",
      key: "step",
      width: 150,
      filters: stepFilters,
      onFilter: (value, turn) => turn.record.step === String(value),
      sorter: (a, b) => a.record.step.localeCompare(b.record.step),
      render: (_value, turn) => turn.record.step,
    },
    {
      title: "Task",
      key: "task",
      width: 180,
      sorter: (a, b) => (a.taskSlug ?? "").localeCompare(b.taskSlug ?? ""),
      render: (_value, turn) =>
        turn.taskSlug ? (
          <TaskLink slug={turn.taskSlug} />
        ) : (
          <Typography.Text type="secondary">goal</Typography.Text>
        ),
    },
    {
      title: "Outcome",
      key: "outcome",
      width: 280,
      render: (_value, turn) => <OutcomeBadges outcome={turn.record.outcome} />,
    },
    {
      title: "Model",
      key: "model",
      width: 180,
      render: (_value, turn) =>
        turn.record.model ? (
          <Typography.Text code>{turn.record.model.id}</Typography.Text>
        ) : (
          <Typography.Text type="secondary">—</Typography.Text>
        ),
    },
    {
      title: "Started",
      key: "started",
      width: 180,
      sorter: (a, b) =>
        (a.record.startedAt ?? "").localeCompare(b.record.startedAt ?? ""),
      render: (_value, turn) => formatTime(turn.record.startedAt),
    },
    {
      title: "State",
      key: "state",
      width: 96,
      filters: [
        { text: "live", value: "live" },
        { text: "ended", value: "ended" },
      ],
      onFilter: (value, turn) =>
        (turn.record.live ? "live" : "ended") === String(value),
      sorter: (a, b) => Number(b.record.live) - Number(a.record.live),
      render: (_value, turn) =>
        turn.record.live ? (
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
      width: 200,
      render: (_value, turn) => (
        <Space size={8} wrap>
          <RecordLink id={turn.record.id} />
          {turn.transcriptId ? <TranscriptLink id={turn.transcriptId} /> : null}
        </Space>
      ),
    },
  ];
}

function AllTurnsTable({ turns }: { turns: AgentTurn[] }) {
  const tableRef = useRef<ComponentRef<typeof Table>>(null);
  const columns = useMemo(() => buildAllTurnsColumns(turns), [turns]);
  const tableContext = useMemo(
    () => ({ tableRef, ariaLabel: "All agent turns rows" }),
    [],
  );
  if (turns.length === 0) {
    return <Empty description="No matching agent turns." />;
  }
  return (
    <VirtualTableContext.Provider value={tableContext}>
      <Table<AgentTurn>
        ref={tableRef}
        rowKey="id"
        columns={columns}
        dataSource={turns}
        virtual
        size="small"
        pagination={false}
        scroll={{ x: 1488, y: 560 }}
        components={VIRTUAL_TABLE_COMPONENTS}
        locale={{ emptyText: <Empty description="No matching agent turns." /> }}
      />
    </VirtualTableContext.Provider>
  );
}

/** Pure Ant Design agents view, also rendered in SSR tests. */
export function AgentsContent({
  data,
  error,
  loading,
  query,
  onQueryChange,
  tab,
  onTabChange,
}: {
  data: AgentsView | null;
  error: string | null;
  loading: boolean;
  query: string;
  onQueryChange: (value: string) => void;
  tab: AgentsTab;
  onTabChange: (tab: AgentsTab) => void;
}) {
  return (
    <Card title="Agents">
      <Space orientation="vertical" size={12} style={{ width: "100%" }}>
        <QuerySearchInput
          value={query}
          onChange={onQueryChange}
          error={error}
          placeholder="role:pm record.step:architect record.slug:/^dashboard-/"
          ariaLabel="Search agents"
        />
        {data && data.roles.length > 0 ? (
          <Space size={6} wrap>
            {data.roles.map((entry) => (
              <Tag key={entry.role} style={{ marginInlineEnd: 0 }}>
                {entry.role} · {entry.count}
                {entry.live > 0 ? ` (${entry.live} live)` : ""}
              </Tag>
            ))}
          </Space>
        ) : null}
        {loading && !data ? (
          <Spin description="Loading…">
            <div style={{ minHeight: 80 }} />
          </Spin>
        ) : null}
        <Tabs
          activeKey={tab}
          onChange={(key) => onTabChange(key as AgentsTab)}
          items={[
            {
              key: "outside",
              label: `Outside task flows (${data?.outsideTaskFlow.length ?? 0})`,
              children: data ? (
                <TurnGroups turns={data.outsideTaskFlow} />
              ) : null,
            },
            {
              key: "live",
              label: `Live agents (${data?.live.length ?? 0})`,
              children: data ? (
                data.live.length === 0 ? (
                  <Empty description="No live agent turn." />
                ) : (
                  <Space
                    orientation="vertical"
                    size={12}
                    style={{ width: "100%" }}
                  >
                    {data.live.map((turn) => (
                      <RecordCard key={turn.id} record={turn.record} />
                    ))}
                  </Space>
                )
              ) : null,
            },
            {
              key: "all",
              label: `All agent turns (${data?.agents.length ?? 0})`,
              children: data ? <AllTurnsTable turns={data.agents} /> : null,
            },
          ]}
        />
      </Space>
    </Card>
  );
}

/** Fetches and renders the agents page. */
export function AgentsPage() {
  const [tab, setTab] = useState<AgentsTab>("outside");
  const [query, setQuery] = useState("");
  const debounced = useDebounced(query, 200);
  const { data, error, loading } = useApi<AgentsView>(
    apiUrl("/api/agents", debounced),
    { pollMs: 5_000 },
  );
  return (
    <AgentsContent
      data={data}
      error={error}
      loading={loading}
      query={query}
      onQueryChange={setQuery}
      tab={tab}
      onTabChange={setTab}
    />
  );
}
