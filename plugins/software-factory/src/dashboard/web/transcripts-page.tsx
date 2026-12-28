/** Transcripts: all kept/live transcripts and the tail viewer with polling. */

import { useState } from "react";
import type {
  TranscriptDetail,
  TranscriptListView,
  TranscriptSummary,
} from "../view-types.js";
import { apiUrl, useApi, useDebounced } from "./client.js";
import {
  Badge,
  Empty,
  ErrorNotice,
  LoadingNotice,
  Panel,
  RecordLink,
  SearchBox,
  TaskLink,
  TranscriptLink,
  formatBytes,
  formatTime,
} from "./components.js";

function TranscriptTable({
  transcripts,
}: {
  transcripts: TranscriptSummary[];
}) {
  if (transcripts.length === 0)
    return <Empty>No transcripts match this search.</Empty>;
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Session</th>
            <th>Harness</th>
            <th>Task / step</th>
            <th>Role</th>
            <th>Iteration</th>
            <th>State</th>
            <th>Size</th>
            <th>Updated</th>
            <th>Links</th>
          </tr>
        </thead>
        <tbody>
          {transcripts.map((entry) => (
            <tr key={entry.id}>
              <td>
                <TranscriptLink id={entry.id}>
                  <code>{entry.sessionId}</code>
                </TranscriptLink>
              </td>
              <td>
                {entry.harness}
                {entry.launchId ? (
                  <span className="muted"> · {entry.launchId}</span>
                ) : null}
              </td>
              <td>
                {entry.taskSlug ? (
                  <TaskLink slug={entry.taskSlug} />
                ) : (
                  <span className="muted">goal</span>
                )}
                {" · "}
                {entry.step ?? "—"}
              </td>
              <td>{entry.alias ?? "—"}</td>
              <td>
                {entry.iteration ?? "—"}
                {entry.round !== undefined ? ` · r${entry.round}` : ""}
              </td>
              <td>
                {entry.live ? (
                  <Badge tone="running">live</Badge>
                ) : (
                  <Badge>kept</Badge>
                )}
              </td>
              <td>{formatBytes(entry.sizeBytes)}</td>
              <td>{formatTime(entry.mtimeMs)}</td>
              <td>
                {entry.records.map((record) => (
                  <span key={record.id} className="chip-inline">
                    <RecordLink id={record.id}>{record.step}</RecordLink>
                  </span>
                ))}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function TranscriptsPage() {
  const [query, setQuery] = useState("");
  const debounced = useDebounced(query, 200);
  const { data, error, loading } = useApi<TranscriptListView>(
    apiUrl("/api/transcripts", debounced),
    { pollMs: 5_000 },
  );
  return (
    <div className="page-stack">
      <Panel title="Transcripts" count={data?.transcripts.length}>
        <SearchBox
          value={query}
          onChange={setQuery}
          error={error}
          placeholder="harness:fake slug:dashboard-views step:implement"
        />
        <ErrorNotice error={error} />
        {loading && !data ? <LoadingNotice /> : null}
        {data ? <TranscriptTable transcripts={data.transcripts} /> : null}
      </Panel>
    </div>
  );
}

function TranscriptLineCard({
  line,
}: {
  line: TranscriptDetail["lines"][number];
}) {
  return (
    <article className="transcript-line">
      <header>
        <span className="muted">#{line.index + 1}</span>{" "}
        <Badge>{line.kind}</Badge>
        {line.role ? <Badge tone="info">{line.role}</Badge> : null}
        {line.method ? <code>{line.method}</code> : null}
        {line.timestamp ? (
          <span className="muted"> · {formatTime(line.timestamp)}</span>
        ) : null}
        {line.truncated ? (
          <Badge tone="warn">truncated ({formatBytes(line.rawBytes)})</Badge>
        ) : null}
      </header>
      {line.text ? (
        <pre className="transcript-text">{line.text}</pre>
      ) : (
        <p className="muted">{line.summary}</p>
      )}
      <details>
        <summary>raw frame</summary>
        <pre className="transcript-raw">{line.raw}</pre>
      </details>
    </article>
  );
}

export function TranscriptDetailPage({ id }: { id: string }) {
  const [lines, setLines] = useState(100);
  const [query, setQuery] = useState("");
  const [livePoll, setLivePoll] = useState(true);
  const debounced = useDebounced(query, 250);
  const params = new URLSearchParams({ lines: String(lines) });
  if (debounced.trim() !== "") params.set("q", debounced.trim());
  const url = `/api/transcripts/${encodeURIComponent(id)}?${params.toString()}`;
  const { data, error, loading, reload } = useApi<TranscriptDetail>(url, {
    pollMs: livePoll ? 1_000 : undefined,
  });
  const transcript = data?.transcript;
  return (
    <div className="page-stack">
      <p>
        <a href="#/transcripts">← Transcripts</a>
      </p>
      <Panel
        title={transcript ? `${transcript.sessionId}` : "Transcript"}
        actions={
          <button type="button" onClick={reload}>
            Refresh
          </button>
        }
      >
        <ErrorNotice error={error} />
        {transcript ? (
          <div className="transcript-meta">
            <p className="badges">
              <Badge>{transcript.harness}</Badge>
              {transcript.live ? (
                <Badge tone="running">live</Badge>
              ) : (
                <Badge>kept</Badge>
              )}
              <Badge>{formatBytes(transcript.sizeBytes)}</Badge>
              <Badge>updated {formatTime(transcript.mtimeMs)}</Badge>
              {transcript.taskSlug ? (
                <TaskLink slug={transcript.taskSlug} />
              ) : (
                <span className="muted">goal turn</span>
              )}
              {transcript.step ? <span>{transcript.step}</span> : null}
              {transcript.records.map((record) => (
                <RecordLink key={record.id} id={record.id}>
                  {record.step} r{record.round}
                </RecordLink>
              ))}
            </p>
            <p className="muted">{transcript.path}</p>
          </div>
        ) : null}
        <div className="transcript-controls">
          <label>
            Tail lines{" "}
            <select
              value={lines}
              onChange={(event) => setLines(Number(event.target.value))}
            >
              {[20, 50, 100, 200, 500].map((count) => (
                <option key={count} value={count}>
                  {count}
                </option>
              ))}
            </select>
          </label>
          <label>
            <input
              type="checkbox"
              checked={livePoll}
              onChange={(event) => setLivePoll(event.target.checked)}
            />{" "}
            auto-refresh live tail
          </label>
        </div>
        <SearchBox
          value={query}
          onChange={setQuery}
          error={error}
          placeholder="agent_message_chunk text:git /^implement$/"
          label="Search loaded tail"
        />
        <p className="muted">
          Tail reads backwards in growing chunks and stops at {lines} complete
          lines; search filters those loaded lines. Raise the line count to
          inspect further back.
        </p>
        {data ? (
          <p className="muted transcript-window">
            {data.requestedLines} requested · {data.lines.length} shown ·{" "}
            {data.matched} matched · read {formatBytes(data.bytesRead)} of{" "}
            {formatBytes(data.fileBytes)} · window starts at byte{" "}
            {data.startOffset}
            {data.hasMoreBefore
              ? " · older lines exist before this window"
              : ""}
          </p>
        ) : null}
        {loading && !data ? <LoadingNotice /> : null}
        {data && data.lines.length === 0 ? (
          <Empty>
            {data.requestedLines > 0
              ? "No complete lines match in the loaded tail."
              : "No complete lines found."}
          </Empty>
        ) : null}
        {data ? (
          <div className="transcript-lines">
            {data.lines.map((line) => (
              <TranscriptLineCard key={line.index} line={line} />
            ))}
          </div>
        ) : null}
      </Panel>
    </div>
  );
}
