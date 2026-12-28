/** Tasks view: searchable table, hierarchy by epic/milestone and dependency graph. */

import {
  type ColumnDef,
  flexRender,
  getCoreRowModel,
  getSortedRowModel,
  type SortingState,
  useReactTable,
} from "@tanstack/react-table";
import { useMemo, useState } from "react";
import type { TaskHierarchy, TasksView, TaskView } from "../view-types.js";
import { apiUrl, useApi, useDebounced } from "./client.js";
import {
  Badge,
  Empty,
  ErrorNotice,
  LoadingNotice,
  Panel,
  RecordLink,
  SearchBox,
  StatusBadge,
  TaskLink,
} from "./components.js";
import { TaskGraphView } from "./task-graph.js";

type Tab = "table" | "hierarchy" | "graph";

function TaskTable({ tasks }: { tasks: TaskView[] }) {
  const [sorting, setSorting] = useState<SortingState>([]);
  const columns = useMemo<ColumnDef<TaskView>[]>(
    () => [
      {
        accessorKey: "slug",
        header: "Slug",
        cell: ({ row }) => <TaskLink slug={row.original.slug} />,
      },
      { accessorKey: "title", header: "Title" },
      {
        accessorKey: "status",
        header: "Status",
        cell: ({ row }) => <StatusBadge status={row.original.status} />,
      },
      {
        id: "kind",
        header: "Kind",
        accessorFn: (task) => task.kind ?? task.type ?? "",
      },
      {
        id: "epic",
        header: "Epic",
        accessorFn: (task) => task.epic ?? "goal",
      },
      {
        id: "milestone",
        header: "Milestone",
        accessorFn: (task) => task.milestone ?? "unassigned",
      },
      {
        id: "deps",
        header: "Deps",
        accessorFn: (task) => task.deps.join(" "),
        cell: ({ row }) => (
          <span>
            {row.original.deps.length === 0
              ? "—"
              : row.original.deps.map((dep, index) => (
                  <span key={dep}>
                    {index > 0 ? ", " : ""}
                    {row.original.missingDeps.includes(dep) ? (
                      <Badge tone="warn">{dep}</Badge>
                    ) : (
                      <TaskLink slug={dep}>{dep}</TaskLink>
                    )}
                  </span>
                ))}
          </span>
        ),
      },
      { accessorKey: "round", header: "Round" },
      { accessorKey: "turns", header: "Turns" },
      {
        id: "commit",
        header: "Commit",
        accessorFn: (task) => task.commit ?? "",
        cell: ({ row }) =>
          row.original.commit ? (
            <code title={row.original.commit}>
              {row.original.commit.slice(0, 8)}
            </code>
          ) : (
            <span className="muted">—</span>
          ),
      },
      {
        id: "record",
        header: "Latest record",
        accessorFn: (task) => task.record ?? "",
        cell: ({ row }) =>
          row.original.record ? (
            <RecordLink id={row.original.record.replace(/^records\//, "")}>
              {row.original.record.split("/").at(-1)}
            </RecordLink>
          ) : (
            <span className="muted">—</span>
          ),
      },
    ],
    [],
  );
  const table = useReactTable({
    data: tasks,
    columns,
    state: { sorting },
    onSortingChange: setSorting,
    getCoreRowModel: getCoreRowModel(),
    getSortedRowModel: getSortedRowModel(),
  });
  if (tasks.length === 0) return <Empty>No tasks match this search.</Empty>;
  return (
    <div className="table-wrap">
      <table>
        <thead>
          {table.getHeaderGroups().map((group) => (
            <tr key={group.id}>
              {group.headers.map((header) => (
                <th key={header.id}>
                  <button
                    type="button"
                    className="sort-button"
                    onClick={header.column.getToggleSortingHandler()}
                  >
                    {flexRender(
                      header.column.columnDef.header,
                      header.getContext(),
                    )}
                    {header.column.getIsSorted() === "asc"
                      ? " ▲"
                      : header.column.getIsSorted() === "desc"
                        ? " ▼"
                        : ""}
                  </button>
                </th>
              ))}
            </tr>
          ))}
        </thead>
        <tbody>
          {table.getRowModel().rows.map((row) => (
            <tr key={row.id}>
              {row.getVisibleCells().map((cell) => (
                <td key={cell.id}>
                  {flexRender(cell.column.columnDef.cell, cell.getContext())}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function HierarchyView({ hierarchy }: { hierarchy: TaskHierarchy }) {
  if (hierarchy.epics.length === 0) {
    return <Empty>No tasks match this search.</Empty>;
  }
  return (
    <div className="hierarchy">
      {hierarchy.epics.map((epic) => (
        <details key={epic.name} open className="hierarchy-epic">
          <summary>
            <strong>{epic.name}</strong>{" "}
            <Badge>{epic.tasks.length} tasks</Badge>
          </summary>
          {epic.milestones.map((milestone) => (
            <div key={milestone.name} className="hierarchy-milestone">
              <h4>
                {milestone.title ?? milestone.name}{" "}
                <span className="muted">({milestone.name})</span>{" "}
                <Badge>{milestone.tasks.length}</Badge>
              </h4>
              <ul className="chip-list">
                {milestone.tasks.map((task) => (
                  <li key={task.slug}>
                    <TaskLink slug={task.slug}>
                      <Badge
                        tone={
                          task.statusGroup === "open" ? "open" : task.status
                        }
                      >
                        {task.slug}
                      </Badge>
                    </TaskLink>{" "}
                    <span className="muted">{task.title}</span>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </details>
      ))}
    </div>
  );
}

export function TasksPage({
  onOpenTask,
}: {
  onOpenTask: (slug: string) => void;
}) {
  const [tab, setTab] = useState<Tab>("table");
  const [query, setQuery] = useState("");
  const debounced = useDebounced(query, 200);
  const { data, error, loading } = useApi<TasksView>(
    apiUrl("/api/tasks", debounced),
    { pollMs: 10_000 },
  );
  return (
    <div className="page-stack">
      <Panel title="Tasks">
        <SearchBox
          value={query}
          onChange={setQuery}
          error={error}
          placeholder="status:merged milestone:dashboard-base slug:/^dashboard-/"
        />
        <div className="tab-row" role="tablist">
          {(["table", "hierarchy", "graph"] as const).map((entry) => (
            <button
              key={entry}
              type="button"
              role="tab"
              aria-selected={tab === entry}
              className={tab === entry ? "tab active" : "tab"}
              onClick={() => setTab(entry)}
            >
              {entry}
            </button>
          ))}
          {data ? (
            <span className="muted tab-counts">
              {data.counts.total} tasks · {data.counts.open} open ·{" "}
              {data.counts.merged} merged · {data.counts.finished} finished ·{" "}
              {data.counts.parked} parked
            </span>
          ) : null}
        </div>
        <ErrorNotice error={error} />
        {data?.query ? (
          <p className="muted">
            Filtered by <code>{data.query}</code>
          </p>
        ) : null}
        {loading && !data ? <LoadingNotice /> : null}
        {data && tab === "table" ? <TaskTable tasks={data.tasks} /> : null}
        {data && tab === "hierarchy" ? (
          <HierarchyView hierarchy={data.hierarchy} />
        ) : null}
        {data && tab === "graph" ? (
          <TaskGraphView graph={data.graph} onOpenTask={onOpenTask} />
        ) : null}
      </Panel>
    </div>
  );
}
