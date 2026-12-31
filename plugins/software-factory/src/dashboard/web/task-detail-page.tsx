/** Task detail built on Ant Design: description, links, records and open concerns. */

import { Alert, Card, Empty, Space, Spin, Tag, Typography } from "antd";
import { useState } from "react";
import type { TaskDetailView, TaskView } from "../view-types.js";
import { useApi, useLocalFilter } from "./client.js";
import { Markdown, RecordLink, TaskLink, formatTime } from "./components.js";
import { RecordCard } from "./record-view.js";
import { QuerySearchInput, StatusTag, concernKindColor } from "./toolkit.js";

function TaskRelations({ task }: { task: TaskView }) {
  return (
    <Space orientation="vertical" size={4} style={{ width: "100%" }}>
      <Space size={6} wrap>
        <Typography.Text strong>Dependencies:</Typography.Text>
        {task.deps.length === 0 ? (
          <Typography.Text type="secondary">none</Typography.Text>
        ) : (
          task.deps.map((dep) =>
            task.missingDeps.includes(dep) ? (
              <Tag key={dep} color="warning" style={{ marginInlineEnd: 0 }}>
                {dep} (missing)
              </Tag>
            ) : (
              <TaskLink key={dep} slug={dep} />
            ),
          )
        )}
      </Space>
      <Space size={6} wrap>
        <Typography.Text strong>Dependents:</Typography.Text>
        {task.dependents.length === 0 ? (
          <Typography.Text type="secondary">none</Typography.Text>
        ) : (
          task.dependents.map((slug) => <TaskLink key={slug} slug={slug} />)
        )}
      </Space>
      {task.relatedIntentSlugs.length > 0 ? (
        <Space size={6} wrap>
          <Typography.Text strong>Intent slugs:</Typography.Text>
          {task.relatedIntentSlugs.map((slug) => (
            <Tag key={slug} style={{ marginInlineEnd: 0 }}>
              {slug}
            </Tag>
          ))}
        </Space>
      ) : null}
      {task.concerns.length > 0 ? (
        <Space size={6} wrap>
          <Typography.Text strong>Concerns:</Typography.Text>
          {task.concerns.map((id) => (
            <Typography.Text key={id} code>
              {id}
            </Typography.Text>
          ))}
        </Space>
      ) : null}
      {task.fixes.length > 0 ? (
        <Space size={6} wrap>
          <Typography.Text strong>Fixes:</Typography.Text>
          {task.fixes.map((id) => (
            <Typography.Text key={id} code>
              {id}
            </Typography.Text>
          ))}
        </Space>
      ) : null}
      {task.replaces && task.replaces.length > 0 ? (
        <Space size={6} wrap>
          <Typography.Text strong>Replaces:</Typography.Text>
          {task.replaces.map((value) => (
            <Tag key={value} style={{ marginInlineEnd: 0 }}>
              {value}
            </Tag>
          ))}
        </Space>
      ) : null}
      {task.design && task.design.length > 0 ? (
        <Space size={6} wrap>
          <Typography.Text strong>Design:</Typography.Text>
          {task.design.map((value) => (
            <Tag key={value} style={{ marginInlineEnd: 0 }}>
              {value}
            </Tag>
          ))}
        </Space>
      ) : null}
      {task.envNotes && task.envNotes.length > 0 ? (
        <Space size={6} wrap>
          <Typography.Text strong>Env notes:</Typography.Text>
          {task.envNotes.map((value) => (
            <Tag key={value} style={{ marginInlineEnd: 0 }}>
              {value}
            </Tag>
          ))}
        </Space>
      ) : null}
      {task.base ? (
        <Space size={6} wrap>
          <Typography.Text strong>Base task:</Typography.Text>
          <TaskLink slug={task.base} />
        </Space>
      ) : null}
    </Space>
  );
}

function TaskMeta({ task }: { task: TaskView }) {
  const cause = task.cause
    ? `${task.cause.kind ?? ""}${task.cause.detail ? `: ${task.cause.detail}` : ""}`
    : "";
  return (
    <Space orientation="vertical" size={8} style={{ width: "100%" }}>
      <Space size={6} wrap>
        <StatusTag value={task.status} />
        {task.kind ? (
          <Tag style={{ marginInlineEnd: 0 }}>{task.kind}</Tag>
        ) : null}
        {task.type ? (
          <Tag style={{ marginInlineEnd: 0 }}>{task.type}</Tag>
        ) : null}
        {task.milestone ? (
          <Tag style={{ marginInlineEnd: 0 }}>milestone: {task.milestone}</Tag>
        ) : null}
        {task.epic ? (
          <Tag style={{ marginInlineEnd: 0 }}>epic: {task.epic}</Tag>
        ) : null}
        <Tag style={{ marginInlineEnd: 0 }}>round {task.round}</Tag>
        <Tag style={{ marginInlineEnd: 0 }}>{task.turns} turns</Tag>
        {task.order !== undefined ? (
          <Tag style={{ marginInlineEnd: 0 }}>order {task.order}</Tag>
        ) : null}
        {task.advisory ? (
          <Tag color="warning" style={{ marginInlineEnd: 0 }}>
            advisory
          </Tag>
        ) : null}
      </Space>
      <Typography.Text type="secondary">
        file <Typography.Text code>{task.file}</Typography.Text>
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
            · commit <Typography.Text code>{task.commit}</Typography.Text>
          </>
        ) : null}
      </Typography.Text>
      {cause !== "" ? <Alert type="error" showIcon title={cause} /> : null}
      {task.parseError ? (
        <Alert type="error" showIcon title={`Task file: ${task.parseError}`} />
      ) : null}
      <TaskRelations task={task} />
    </Space>
  );
}

/** Pure Ant Design task detail view, also rendered in SSR tests. */
export function TaskDetailContent({
  slug,
  data,
  error,
  loading,
  recordQuery,
  onRecordQueryChange,
  concernQuery,
  onConcernQueryChange,
}: {
  slug: string;
  data: TaskDetailView | null;
  error: string | null;
  loading: boolean;
  recordQuery: string;
  onRecordQueryChange: (value: string) => void;
  concernQuery: string;
  onConcernQueryChange: (value: string) => void;
}) {
  const loaded = data && data.task?.slug === slug ? data : null;
  const recordFilter = useLocalFilter(loaded?.records, recordQuery);
  const concernFilter = useLocalFilter(loaded?.openConcerns, concernQuery);
  if (loading && !loaded) {
    return (
      <Spin description="Loading…">
        <div style={{ minHeight: 120 }} />
      </Spin>
    );
  }
  if (!loaded || loaded.task === null) {
    return (
      <Space orientation="vertical" size={12} style={{ width: "100%" }}>
        <Alert
          type="error"
          showIcon
          title={error ?? `task "${slug}" not found`}
        />
        <Typography.Link href="#/tasks">Back to tasks</Typography.Link>
      </Space>
    );
  }
  const task = loaded.task;
  const agentRecords = loaded.records.filter(
    (record) => record.actor === "agent",
  );
  const lastRecord = loaded.records.at(-1);
  return (
    <Space orientation="vertical" size={12} style={{ width: "100%" }}>
      <Typography.Link href="#/tasks">← Tasks</Typography.Link>
      {error ? <Alert type="error" showIcon title={error} /> : null}
      <Card>
        <Space orientation="vertical" size={8} style={{ width: "100%" }}>
          <Typography.Title
            level={1}
            style={{ margin: 0, overflowWrap: "anywhere" }}
          >
            {task.title}
          </Typography.Title>
          <Typography.Text type="secondary">
            <Typography.Text code>{task.slug}</Typography.Text> · last record
            change{" "}
            {loaded.records.length > 0
              ? formatTime(lastRecord?.endedAt ?? lastRecord?.startedAt)
              : "—"}
          </Typography.Text>
          <TaskMeta task={task} />
        </Space>
      </Card>

      <Card title="Description">
        {task.body ? (
          <Markdown text={task.body} />
        ) : (
          <Empty description="No task description on disk." />
        )}
      </Card>

      <Card
        title="Agent outcomes and records"
        extra={
          <Tag>
            {recordFilter.items.length}/{loaded.records.length}
          </Tag>
        }
      >
        <Space orientation="vertical" size={12} style={{ width: "100%" }}>
          <Typography.Text type="secondary">
            {agentRecords.length} agent turn(s) · {loaded.records.length}{" "}
            record(s) in this task's flow. Every agent's outcome is listed
            below.
          </Typography.Text>
          <QuerySearchInput
            value={recordQuery}
            onChange={onRecordQueryChange}
            error={recordFilter.error}
            placeholder="step:review outcome.verdict:approve outcome.status:done outcome.ending.ending:integrate"
            ariaLabel="Search task records"
          />
          {recordFilter.items.length === 0 ? (
            <Empty
              description={
                loaded.records.length === 0
                  ? "No records for this task yet."
                  : "No records match this search."
              }
            />
          ) : (
            <Space orientation="vertical" size={12} style={{ width: "100%" }}>
              {recordFilter.items.map((record) => (
                <RecordCard
                  key={record.id}
                  record={record}
                  showTaskLink={false}
                />
              ))}
            </Space>
          )}
        </Space>
      </Card>

      {loaded.openConcerns.length > 0 ? (
        <Card
          title="Open concerns raised in this task"
          extra={
            <Tag>
              {concernFilter.items.length}/{loaded.openConcerns.length}
            </Tag>
          }
        >
          <Space orientation="vertical" size={12} style={{ width: "100%" }}>
            <QuerySearchInput
              value={concernQuery}
              onChange={onConcernQueryChange}
              error={concernFilter.error}
              placeholder="kind:debt source:architect"
              ariaLabel="Search task open concerns"
            />
            {concernFilter.items.length === 0 ? (
              <Empty description="No open concerns match this search." />
            ) : (
              <Space orientation="vertical" size={8} style={{ width: "100%" }}>
                {concernFilter.items.map((concern, index) => (
                  <div key={concern.id ?? index} className="antd-concern-item">
                    <Space size={6} wrap>
                      <Tag
                        color={concernKindColor(concern.kind)}
                        style={{ marginInlineEnd: 0 }}
                      >
                        {concern.kind}
                      </Tag>
                      {concern.record ? (
                        <RecordLink
                          id={concern.record.replace(/^records\//, "")}
                        >
                          <Typography.Text code>
                            {concern.record.split("/").at(-1)}
                          </Typography.Text>
                        </RecordLink>
                      ) : null}
                    </Space>
                    <Typography.Paragraph style={{ margin: "4px 0 0" }}>
                      {concern.text}
                    </Typography.Paragraph>
                    {concern.evidence ? (
                      <Typography.Text
                        type="secondary"
                        style={{ fontSize: 12 }}
                      >
                        evidence:{" "}
                        <Typography.Text code>
                          {concern.evidence}
                        </Typography.Text>
                      </Typography.Text>
                    ) : null}
                  </div>
                ))}
              </Space>
            )}
          </Space>
        </Card>
      ) : null}
    </Space>
  );
}

/** Fetches and renders one task's detail page. */
export function TaskDetailPage({ slug }: { slug: string }) {
  const [recordQuery, setRecordQuery] = useState("");
  const [concernQuery, setConcernQuery] = useState("");
  const { data, error, loading } = useApi<TaskDetailView>(
    `/api/tasks/${encodeURIComponent(slug)}`,
    { pollMs: 10_000 },
  );
  return (
    <TaskDetailContent
      slug={slug}
      data={data}
      error={error}
      loading={loading}
      recordQuery={recordQuery}
      onRecordQueryChange={setRecordQuery}
      concernQuery={concernQuery}
      onConcernQueryChange={setConcernQuery}
    />
  );
}
