/** One record's full outcome view, linked from agents, tasks and concerns. */

import { useState } from "react";
import type { RecordsListView } from "../view-types.js";
import { apiUrl, useApi, useDebounced } from "./client.js";
import {
  Empty,
  ErrorNotice,
  LoadingNotice,
  Panel,
  SearchBox,
} from "./components.js";
import { RecordCard } from "./record-view.js";

export function RecordDetailPage({ id }: { id: string }) {
  const url = `/api/records?q=${encodeURIComponent(`id:${id}`)}`;
  const { data, error, loading } = useApi<RecordsListView>(url, {
    pollMs: 3_000,
  });
  if (loading && !data) return <LoadingNotice />;
  const record = data?.records.find((entry) => entry.id === id);
  if (!data || record === undefined) {
    return (
      <div className="page-stack">
        <ErrorNotice error={error ?? `record "${id}" not found`} />
        <p>
          <a href="#/agents">← Agents</a>
        </p>
      </div>
    );
  }
  return (
    <div className="page-stack">
      <p>
        <a href="#/agents">← Agents</a> · <a href="#/records">All records</a>
      </p>
      <ErrorNotice error={error} />
      <Panel title={`Record ${record.id}`}>
        <RecordCard record={record} />
      </Panel>
    </div>
  );
}

export function RecordsPage() {
  const [query, setQuery] = useState("");
  const debounced = useDebounced(query, 200);
  const { data, error, loading } = useApi<RecordsListView>(
    apiUrl("/api/records", debounced),
    {
      pollMs: 5_000,
    },
  );
  if (loading && !data) return <LoadingNotice />;
  if (!data) return <ErrorNotice error={error ?? "records unavailable"} />;
  return (
    <div className="page-stack">
      <Panel title="All records" count={data.records.length}>
        <SearchBox
          value={query}
          onChange={setQuery}
          error={error}
          placeholder="actor:agent step:review outcome.verdict:approve"
        />
        {data.records.length === 0 ? (
          <Empty>No records match this search.</Empty>
        ) : (
          <div className="record-list">
            {data.records.map((record) => (
              <RecordCard key={record.id} record={record} />
            ))}
          </div>
        )}
      </Panel>
    </div>
  );
}
