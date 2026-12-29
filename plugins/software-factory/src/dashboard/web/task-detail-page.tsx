/** Task detail: description, links, every record's outcome and open concerns. */

import { useState } from "react";
import type { TaskDetailView, TaskView } from "../view-types.js";
import { useApi, useLocalFilter } from "./client.js";
import {
  Badge,
  Empty,
  ErrorNotice,
  LoadingNotice,
  Markdown,
  Panel,
  RecordLink,
  SearchBox,
  StatusBadge,
  TaskLink,
  formatTime,
} from "./components.js";
import { RecordCard } from "./record-view.js";

function TaskMeta({ task }: { task: TaskView }) {
  return (
    <div className="task-meta">
      <p className="badges">
        <StatusBadge status={task.status} />
        {task.kind ? <Badge>{task.kind}</Badge> : null}
        {task.type ? <Badge>{task.type}</Badge> : null}
        {task.milestone ? <Badge>milestone: {task.milestone}</Badge> : null}
        {task.epic ? <Badge>epic: {task.epic}</Badge> : null}
        <Badge>round {task.round}</Badge>
        <Badge>{task.turns} turns</Badge>
        {task.advisory ? <Badge tone="warn">advisory</Badge> : null}
      </p>
      <p className="muted">
        file <code>{task.file}</code>
        {task.missingFile ? " (missing task file)" : ""}
        {task.source ? ` · source ${task.source}` : ""}
        {task.record ? (
          <>
            {" "}
            · latest record{" "}
            <RecordLink id={task.record.replace(/^records\//, "")}>
              {task.record.split("/").at(-1)}
            </RecordLink>
          </>
        ) : null}
        {task.commit ? (
          <>
            {" "}
            · commit <code>{task.commit}</code>
          </>
        ) : null}
      </p>
      {task.cause ? (
        <p className="inline-error">
          {task.cause.kind}
          {task.cause.detail ? `: ${task.cause.detail}` : ""}
        </p>
      ) : null}
      {task.parseError ? (
        <p className="inline-error">Task file: {task.parseError}</p>
      ) : null}
      <div className="link-grid">
        <div>
          <strong>Dependencies:</strong>{" "}
          {task.deps.length === 0 ? (
            <span className="muted">none</span>
          ) : (
            task.deps.map((dep) => (
              <span key={dep} className="chip-inline">
                {task.missingDeps.includes(dep) ? (
                  <Badge tone="warn">{dep} (missing)</Badge>
                ) : (
                  <TaskLink slug={dep} />
                )}
              </span>
            ))
          )}
        </div>
        <div>
          <strong>Dependents:</strong>{" "}
          {task.dependents.length === 0 ? (
            <span className="muted">none</span>
          ) : (
            task.dependents.map((slug) => (
              <span key={slug} className="chip-inline">
                <TaskLink slug={slug} />
              </span>
            ))
          )}
        </div>
        {task.relatedIntentSlugs.length > 0 ? (
          <div>
            <strong>Intent slugs:</strong>{" "}
            {task.relatedIntentSlugs.map((slug) => (
              <Badge key={slug}>{slug}</Badge>
            ))}
          </div>
        ) : null}
        {task.concerns.length > 0 ? (
          <div>
            <strong>Concerns:</strong>{" "}
            {task.concerns.map((id) => (
              <code key={id} className="chip-inline">
                {id}
              </code>
            ))}
          </div>
        ) : null}
        {task.fixes.length > 0 ? (
          <div>
            <strong>Fixes:</strong>{" "}
            {task.fixes.map((id) => (
              <code key={id} className="chip-inline">
                {id}
              </code>
            ))}
          </div>
        ) : null}
        {task.base ? (
          <div>
            <strong>Base task:</strong> <TaskLink slug={task.base} />
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function TaskDetailContent({
  slug,
  data,
  error,
}: {
  slug: string;
  data: TaskDetailView | null;
  error: string | null;
}) {
  const [recordQuery, setRecordQuery] = useState("");
  const [concernQuery, setConcernQuery] = useState("");
  const recordFilter = useLocalFilter(data?.records, recordQuery);
  const concernFilter = useLocalFilter(data?.openConcerns, concernQuery);
  if (!data || data.task === null) {
    return (
      <div className="page-stack">
        <ErrorNotice error={error ?? `task "${slug}" not found`} />
        <p>
          <a href="#/tasks">Back to tasks</a>
        </p>
      </div>
    );
  }
  const task = data.task;
  const agentRecords = data.records.filter(
    (record) => record.actor === "agent",
  );
  return (
    <div className="page-stack">
      <p>
        <a href="#/tasks">← Tasks</a>
      </p>
      <ErrorNotice error={error} />
      <section className="panel">
        <h1>{task.title}</h1>
        <p className="slug-line">
          <code>{task.slug}</code> · last record change{" "}
          {data.records.length > 0
            ? formatTime(
                data.records.at(-1)?.endedAt ?? data.records.at(-1)?.startedAt,
              )
            : "—"}
        </p>
        <TaskMeta task={task} />
      </section>

      <Panel title="Description">
        {task.body ? (
          <Markdown text={task.body} />
        ) : (
          <Empty>No task description on disk.</Empty>
        )}
      </Panel>

      <Panel
        title="Agent outcomes and records"
        count={`${recordFilter.items.length}/${data.records.length}`}
      >
        <p className="muted">
          {agentRecords.length} agent turn(s) · {data.records.length} record(s)
          in this task's flow. Every agent's outcome is listed below.
        </p>
        <SearchBox
          value={recordQuery}
          onChange={setRecordQuery}
          error={recordFilter.error}
          placeholder="step:review outcome.verdict:approve outcome.status:done outcome.ending.ending:integrate"
        />
        {recordFilter.items.length === 0 ? (
          <Empty>
            {data.records.length === 0
              ? "No records for this task yet."
              : "No records match this search."}
          </Empty>
        ) : (
          <div className="record-list">
            {recordFilter.items.map((record) => (
              <RecordCard
                key={record.id}
                record={record}
                showTaskLink={false}
              />
            ))}
          </div>
        )}
      </Panel>

      {data.openConcerns.length > 0 ? (
        <Panel
          title="Open concerns raised in this task"
          count={data.openConcerns.length}
        >
          <SearchBox
            value={concernQuery}
            onChange={setConcernQuery}
            error={concernFilter.error}
            placeholder="kind:debt source:architect"
          />
          <ul className="concern-list">
            {concernFilter.items.map((concern, index) => (
              <li key={concern.id ?? index}>
                <div className="concern-head">
                  <Badge tone={concern.kind}>{concern.kind}</Badge>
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
              </li>
            ))}
          </ul>
        </Panel>
      ) : null}
    </div>
  );
}

export function TaskDetailPage({ slug }: { slug: string }) {
  const { data, error, loading } = useApi<TaskDetailView>(
    `/api/tasks/${encodeURIComponent(slug)}`,
    { pollMs: 10_000 },
  );
  if (loading && !data) return <LoadingNotice />;
  return <TaskDetailContent slug={slug} data={data} error={error} />;
}
