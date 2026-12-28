/** Open concerns and steers views, linking records and tasks. */

import { useState } from "react";
import type { ConcernsView, SteersView } from "../view-types.js";
import { useApi, useLocalFilter } from "./client.js";
import {
  Badge,
  Empty,
  ErrorNotice,
  LoadingNotice,
  Panel,
  RecordLink,
  SearchBox,
  StatCard,
  TaskLink,
} from "./components.js";

export function ConcernsPage() {
  const { data, error, loading } = useApi<ConcernsView>("/api/concerns", {
    pollMs: 10_000,
  });
  const [query, setQuery] = useState("");
  const { items, error: filterError } = useLocalFilter(data?.concerns, query);
  if (loading && !data) return <LoadingNotice />;
  if (!data) return <ErrorNotice error={error ?? "concerns unavailable"} />;
  return (
    <div className="page-stack">
      <ErrorNotice error={error} />
      <div className="cards-grid">
        <StatCard label="Open concerns" value={data.open} />
        <StatCard label="Open debt" value={data.openDebt} />
        <StatCard label="Recorded concerns" value={data.recorded} />
      </div>
      <Panel
        title="Open concerns"
        count={`${items.length}/${data.concerns.length}`}
      >
        <SearchBox
          value={query}
          onChange={setQuery}
          error={filterError}
          placeholder="kind:debt source:architect c-52f5"
        />
        {items.length === 0 ? (
          <Empty>No matching open concerns.</Empty>
        ) : (
          <ul className="concern-list">
            {items.map((concern, index) => (
              <li key={concern.id ?? `${concern.source}-${index}`}>
                <div className="concern-head">
                  <Badge tone={concern.kind}>{concern.kind}</Badge>
                  {concern.id ? <code>{concern.id}</code> : null}
                  {concern.taskSlug ? (
                    <TaskLink slug={concern.taskSlug} />
                  ) : null}
                  {concern.record ? (
                    <RecordLink id={concern.record.replace(/^records\//, "")}>
                      <code>{concern.record.split("/").at(-1)}</code>
                    </RecordLink>
                  ) : null}
                </div>
                <p>{concern.text}</p>
                {concern.evidence ? (
                  <p className="muted">
                    evidence: <code>{concern.evidence}</code>
                  </p>
                ) : null}
                <p className="muted">source: {concern.source}</p>
              </li>
            ))}
          </ul>
        )}
      </Panel>
    </div>
  );
}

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
