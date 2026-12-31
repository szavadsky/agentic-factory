/** Tasks view built on Ant Design: table, hierarchy tree and dependency graph. */

import {
  Card,
  Empty,
  Space,
  Spin,
  Table,
  type TableColumnsType,
  Tabs,
  Tag,
  Tree,
  type TreeDataNode,
  Typography,
} from "antd";
import { type ComponentRef, useMemo, useRef, useState } from "react";
import type { TaskHierarchy, TasksView, TaskView } from "../view-types.js";
import { apiUrl, useApi, useDebounced } from "./client.js";
import { RecordLink, TaskLink } from "./components.js";
import { TaskGraphView } from "./task-graph.js";
import {
  QuerySearchInput,
  StatusTag,
  distinctFilterOptions,
} from "./toolkit.js";
import {
  VIRTUAL_TABLE_COMPONENTS,
  VirtualTableContext,
} from "./virtual-table.js";

export type TasksTab = "table" | "hierarchy" | "graph";

function buildTaskColumns(
  tasks: readonly TaskView[],
): TableColumnsType<TaskView> {
  const statusFilters = distinctFilterOptions(tasks.map((task) => task.status));
  const kindFilters = distinctFilterOptions(
    tasks
      .map((task) => task.kind ?? task.type ?? "")
      .filter((value) => value !== ""),
  );
  const epicFilters = distinctFilterOptions(
    tasks.map((task) => task.epic ?? "goal"),
  );
  const milestoneFilters = distinctFilterOptions(
    tasks.map((task) => task.milestone ?? "unassigned"),
  );
  return [
    {
      title: "Slug",
      dataIndex: "slug",
      key: "slug",
      width: 170,
      sorter: (a, b) => a.slug.localeCompare(b.slug),
      render: (slug: string) => <TaskLink slug={slug} />,
    },
    {
      title: "Title",
      dataIndex: "title",
      key: "title",
      width: 240,
      sorter: (a, b) => a.title.localeCompare(b.title),
    },
    {
      title: "Status",
      dataIndex: "status",
      key: "status",
      width: 110,
      filters: statusFilters,
      onFilter: (value, task) => task.status === String(value),
      sorter: (a, b) => a.status.localeCompare(b.status),
      render: (status: string) => <StatusTag value={status} />,
    },
    {
      title: "Kind",
      key: "kind",
      width: 110,
      filters: kindFilters,
      onFilter: (value, task) =>
        (task.kind ?? task.type ?? "") === String(value),
      sorter: (a, b) =>
        (a.kind ?? a.type ?? "").localeCompare(b.kind ?? b.type ?? ""),
      render: (_value, task) => {
        const kind = task.kind ?? task.type;
        return kind ?? <Typography.Text type="secondary">—</Typography.Text>;
      },
    },
    {
      title: "Epic",
      key: "epic",
      width: 130,
      filters: epicFilters,
      onFilter: (value, task) => (task.epic ?? "goal") === String(value),
      sorter: (a, b) => (a.epic ?? "goal").localeCompare(b.epic ?? "goal"),
      render: (_value, task) => task.epic ?? "goal",
    },
    {
      title: "Milestone",
      key: "milestone",
      width: 130,
      filters: milestoneFilters,
      onFilter: (value, task) =>
        (task.milestone ?? "unassigned") === String(value),
      sorter: (a, b) =>
        (a.milestone ?? "unassigned").localeCompare(
          b.milestone ?? "unassigned",
        ),
      render: (_value, task) => task.milestone ?? "unassigned",
    },
    {
      title: "Deps",
      key: "deps",
      width: 220,
      sorter: (a, b) => a.deps.join(" ").localeCompare(b.deps.join(" ")),
      render: (_value, task) =>
        task.deps.length === 0 ? (
          <Typography.Text type="secondary">—</Typography.Text>
        ) : (
          <Space size={4} wrap>
            {task.deps.map((dep) =>
              task.missingDeps.includes(dep) ? (
                <Tag key={dep} color="warning" style={{ marginInlineEnd: 0 }}>
                  {dep}
                </Tag>
              ) : (
                <TaskLink key={dep} slug={dep} />
              ),
            )}
          </Space>
        ),
    },
    {
      title: "Round",
      dataIndex: "round",
      key: "round",
      width: 72,
      sorter: (a, b) => a.round - b.round,
    },
    {
      title: "Turns",
      dataIndex: "turns",
      key: "turns",
      width: 72,
      sorter: (a, b) => a.turns - b.turns,
    },
    {
      title: "Commit",
      key: "commit",
      width: 100,
      sorter: (a, b) => (a.commit ?? "").localeCompare(b.commit ?? ""),
      render: (_value, task) =>
        task.commit ? (
          <Typography.Text code title={task.commit}>
            {task.commit.slice(0, 8)}
          </Typography.Text>
        ) : (
          <Typography.Text type="secondary">—</Typography.Text>
        ),
    },
    {
      title: "Latest record",
      key: "record",
      width: 150,
      sorter: (a, b) => (a.record ?? "").localeCompare(b.record ?? ""),
      render: (_value, task) =>
        task.record ? (
          <RecordLink id={task.record.replace(/^records\//, "")}>
            {task.record.split("/").at(-1)}
          </RecordLink>
        ) : (
          <Typography.Text type="secondary">—</Typography.Text>
        ),
    },
  ];
}

function TaskTable({ tasks }: { tasks: TaskView[] }) {
  const tableRef = useRef<ComponentRef<typeof Table>>(null);
  const columns = useMemo(() => buildTaskColumns(tasks), [tasks]);
  const tableContext = useMemo(
    () => ({ tableRef, ariaLabel: "Tasks rows" }),
    [],
  );
  return (
    <VirtualTableContext.Provider value={tableContext}>
      <Table<TaskView>
        ref={tableRef}
        rowKey="slug"
        columns={columns}
        dataSource={tasks}
        virtual
        size="small"
        pagination={false}
        scroll={{ x: 1504, y: 560 }}
        components={VIRTUAL_TABLE_COMPONENTS}
        locale={{
          emptyText: <Empty description="No tasks match this search." />,
        }}
      />
    </VirtualTableContext.Provider>
  );
}

function HierarchyTree({ hierarchy }: { hierarchy: TaskHierarchy }) {
  const treeData = useMemo<TreeDataNode[]>(
    () =>
      hierarchy.epics.map((epic) => ({
        key: `epic:${epic.name}`,
        title: (
          <Space size={8}>
            <Typography.Text strong>{epic.name}</Typography.Text>
            <Tag style={{ marginInlineEnd: 0 }}>{epic.tasks.length} tasks</Tag>
          </Space>
        ),
        children: epic.milestones.map((milestone) => ({
          key: `milestone:${epic.name}:${milestone.name}`,
          title: (
            <Space size={8}>
              <Typography.Text strong>
                {milestone.title ?? milestone.name}
              </Typography.Text>
              <Typography.Text type="secondary">
                ({milestone.name})
              </Typography.Text>
              <Tag style={{ marginInlineEnd: 0 }}>{milestone.tasks.length}</Tag>
            </Space>
          ),
          children: milestone.tasks.map((task) => ({
            key: `task:${epic.name}:${milestone.name}:${task.slug}`,
            title: (
              <Space size={6}>
                <TaskLink slug={task.slug}>
                  <StatusTag
                    value={task.slug}
                    tone={task.statusGroup === "open" ? "open" : task.status}
                  />
                </TaskLink>
                <Typography.Text type="secondary">{task.title}</Typography.Text>
              </Space>
            ),
          })),
        })),
      })),
    [hierarchy],
  );
  if (hierarchy.epics.length === 0) {
    return <Empty description="No tasks match this search." />;
  }
  return <Tree treeData={treeData} defaultExpandAll selectable={false} />;
}

/** Pure Ant Design tasks view, also rendered in SSR tests. */
export function TasksContent({
  data,
  error,
  loading,
  query,
  onQueryChange,
  onOpenTask,
  tab,
  onTabChange,
}: {
  data: TasksView | null;
  error: string | null;
  loading: boolean;
  query: string;
  onQueryChange: (value: string) => void;
  onOpenTask: (slug: string) => void;
  tab: TasksTab;
  onTabChange: (tab: TasksTab) => void;
}) {
  return (
    <Card title="Tasks">
      <Space orientation="vertical" size={12} style={{ width: "100%" }}>
        <QuerySearchInput
          value={query}
          onChange={onQueryChange}
          error={error}
          placeholder="status:merged milestone:dashboard-base slug:/^dashboard-/"
          ariaLabel="Search tasks"
        />
        {data ? (
          <Typography.Text type="secondary">
            {data.counts.total} tasks · {data.counts.open} open ·{" "}
            {data.counts.merged} merged · {data.counts.finished} finished ·{" "}
            {data.counts.parked} parked
          </Typography.Text>
        ) : null}
        {data?.query ? (
          <Typography.Text type="secondary">
            Filtered by <Typography.Text code>{data.query}</Typography.Text>
          </Typography.Text>
        ) : null}
        {loading && !data ? (
          <Spin description="Loading…">
            <div style={{ minHeight: 80 }} />
          </Spin>
        ) : null}
        <Tabs
          activeKey={tab}
          onChange={(key) => onTabChange(key as TasksTab)}
          items={[
            {
              key: "table",
              label: "table",
              children: data ? <TaskTable tasks={data.tasks} /> : null,
            },
            {
              key: "hierarchy",
              label: "hierarchy",
              children: data ? (
                <HierarchyTree hierarchy={data.hierarchy} />
              ) : null,
            },
            {
              key: "graph",
              label: "graph",
              children: data ? (
                <TaskGraphView graph={data.graph} onOpenTask={onOpenTask} />
              ) : null,
            },
          ]}
        />
      </Space>
    </Card>
  );
}

/** Fetches and renders the tasks page. */
export function TasksPage({
  onOpenTask,
}: {
  onOpenTask: (slug: string) => void;
}) {
  const [tab, setTab] = useState<TasksTab>("table");
  const [query, setQuery] = useState("");
  const debounced = useDebounced(query, 200);
  const { data, error, loading } = useApi<TasksView>(
    apiUrl("/api/tasks", debounced),
    { pollMs: 10_000 },
  );
  return (
    <TasksContent
      data={data}
      error={error}
      loading={loading}
      query={query}
      onQueryChange={setQuery}
      onOpenTask={onOpenTask}
      tab={tab}
      onTabChange={setTab}
    />
  );
}
