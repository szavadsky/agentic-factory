/** Steers view, linking records and tasks. */

import { useState } from "react";
import type { SteersView } from "../view-types.js";
import { useApi, useLocalFilter } from "./client.js";
import {
  Badge,
  Empty,
  ErrorNotice,
  LoadingNotice,
  Panel,
  RecordLink,
  SearchBox,
  TaskLink,
} from "./components.js";

function routeLabel(route: unknown): string | undefined {
  if (typeof route === "string") return route;
  if (route !== null && typeof route === "object") {
    const architect = (route as { architect?: unknown }).architect;
    if (typeof architect === "string") return `architect: ${architect}`;
  }
  return undefined;
}

export function SteersPage() {
  const { data, error, loading } = useApi<SteersView>("/api/steers", {
    pollMs: 10_000,
  });
  const [query, setQuery] = useState("");
  const { items, error: filterError } = useLocalFilter(data?.steers, query);
  if (loading && !data) return <LoadingNotice />;
  if (!data) return <ErrorNotice error={error ?? "steers unavailable"} />;
  return (
    <div className="page-stack">
      <ErrorNotice error={error} />
      <Panel title="Steers" count={`${items.length}/${data.steers.length}`}>
        <SearchBox
          value={query}
          onChange={setQuery}
          error={filterError}
          placeholder="state:waiting route:task"
        />
        {items.length === 0 ? (
          <Empty>No matching steers.</Empty>
        ) : (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Steer</th>
                  <th>State</th>
                  <th>Route</th>
                  <th>Answer</th>
                  <th>Record</th>
                  <th>Task</th>
                </tr>
              </thead>
              <tbody>
                {items.map((steer) => (
                  <tr key={steer.id}>
                    <td>
                      <code>{steer.id}</code>
                    </td>
                    <td>
                      <Badge tone={steer.state}>{steer.state}</Badge>
                    </td>
                    <td>{routeLabel(steer.route) ?? "—"}</td>
                    <td>{steer.answer ?? "—"}</td>
                    <td>
                      {steer.record ? (
                        <RecordLink id={steer.record.replace(/^records\//, "")}>
                          <code>{steer.record.split("/").at(-1)}</code>
                        </RecordLink>
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                    <td>
                      {steer.taskSlug ? (
                        <TaskLink slug={steer.taskSlug} />
                      ) : (
                        <span className="muted">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Panel>
    </div>
  );
}
