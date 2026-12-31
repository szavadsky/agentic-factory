/** Ant Design card for one record turn and its outcome, shared across agent, task and record pages. */

import { Alert, Card, Collapse, Space, Tag, Typography, theme } from "antd";
import type { RecordConcern, RecordView } from "../view-types.js";
import {
  Markdown,
  RecordLink,
  TaskLink,
  TranscriptLink,
  formatMoney,
  formatNumber,
  formatTime,
} from "./components.js";
import {
  concernKindColor,
  endingLabel,
  endingTagColor,
  statusTagColor,
} from "./toolkit.js";

type Outcome = NonNullable<RecordView["outcome"]>;

function JsonCollapse({ label, value }: { label: string; value: unknown }) {
  return (
    <Collapse
      size="small"
      items={[
        {
          key: label,
          label,
          children: (
            <pre className="antd-pre-block">
              {JSON.stringify(value, null, 2)}
            </pre>
          ),
        },
      ]}
    />
  );
}

function ConcernList({ concerns }: { concerns: RecordConcern[] }) {
  if (concerns.length === 0) return null;
  return (
    <Space orientation="vertical" size={8} style={{ width: "100%" }}>
      {concerns.map((concern) => (
        <div key={concern.id} className="antd-concern-item">
          <Space size={6} wrap>
            <Tag
              color={concernKindColor(concern.kind)}
              style={{ marginInlineEnd: 0 }}
            >
              {concern.kind}
            </Tag>
            <Typography.Text code>{concern.id}</Typography.Text>
          </Space>
          <Typography.Paragraph style={{ margin: "4px 0 0" }}>
            {concern.text}
          </Typography.Paragraph>
          {concern.evidence ? (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              evidence:{" "}
              <Typography.Text code>{concern.evidence}</Typography.Text>
            </Typography.Text>
          ) : null}
        </div>
      ))}
    </Space>
  );
}

function StringList({ title, items }: { title: string; items: unknown }) {
  if (!Array.isArray(items) || items.length === 0) return null;
  return (
    <div>
      <Typography.Text strong>{title}</Typography.Text>
      <ul style={{ margin: "4px 0 0", paddingLeft: 20 }}>
        {items.map((entry) => {
          const key = typeof entry === "string" ? entry : JSON.stringify(entry);
          return <li key={key}>{key}</li>;
        })}
      </ul>
    </div>
  );
}

/** Semantic Ant Design tags summarizing a record's outcome status, ending, verdict and decision. */
export function OutcomeBadges({ outcome }: { outcome: Outcome | undefined }) {
  if (!outcome) return null;
  const ending = outcome.ending;
  return (
    <Space size={4} wrap>
      {outcome.status ? (
        <Tag
          color={statusTagColor(outcome.status)}
          style={{ marginInlineEnd: 0 }}
        >
          {outcome.status}
        </Tag>
      ) : null}
      {ending ? (
        <Tag
          color={endingTagColor(ending.ending)}
          style={{ marginInlineEnd: 0 }}
        >
          {endingLabel(ending)}
        </Tag>
      ) : null}
      {outcome.verdict ? (
        <Tag color="blue" style={{ marginInlineEnd: 0 }}>
          verdict: {outcome.verdict}
        </Tag>
      ) : null}
      {outcome.decision ? (
        <Tag color="blue" style={{ marginInlineEnd: 0 }}>
          decision: {outcome.decision}
        </Tag>
      ) : null}
    </Space>
  );
}

function OutcomeLists({ outcome }: { outcome: Outcome }) {
  const replies = outcome.replies;
  const qa = outcome.qa;
  return (
    <>
      <StringList title="Forward" items={outcome.forward} />
      <StringList title="Findings" items={outcome.findings} />
      {Array.isArray(replies) && replies.length > 0 ? (
        <div>
          <Typography.Text strong>Replies</Typography.Text>
          <ul style={{ margin: "4px 0 0", paddingLeft: 20 }}>
            {replies.map((reply) => {
              const entry = reply as { finding?: number; reply?: string };
              return (
                <li key={`${entry.finding}:${entry.reply}`}>
                  #{entry.finding}: {entry.reply}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
      {qa !== null && typeof qa === "object" ? (
        <div>
          <Typography.Text strong style={{ display: "block", marginBottom: 4 }}>
            QA
          </Typography.Text>
          <JsonCollapse label="qa outcome" value={qa} />
        </div>
      ) : null}
    </>
  );
}

function OutcomeDetails({ record }: { record: RecordView }) {
  const outcome = record.outcome;
  if (!outcome) return null;
  return (
    <Space orientation="vertical" size={8} style={{ width: "100%" }}>
      <OutcomeBadges outcome={outcome} />
      {outcome.summary ? <Markdown text={outcome.summary} /> : null}
      {outcome.changeSummary ? (
        <Typography.Paragraph style={{ marginBottom: 0 }}>
          <Typography.Text strong>Change summary:</Typography.Text>{" "}
          {outcome.changeSummary}
        </Typography.Paragraph>
      ) : null}
      <ConcernList concerns={outcome.concerns} />
      <OutcomeLists outcome={outcome} />
      <JsonCollapse label="Outcome JSON" value={outcome} />
    </Space>
  );
}

function RecordMeta({ record }: { record: RecordView }) {
  const model = record.model;
  return (
    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
      seq {record.seq} · iteration {record.iteration} · started{" "}
      {formatTime(record.startedAt)} · ended {formatTime(record.endedAt)}
      {record.commit ? (
        <>
          {" "}
          · commit{" "}
          <Typography.Text code>{record.commit.slice(0, 12)}</Typography.Text>
        </>
      ) : null}
      {model ? (
        <>
          {" "}
          · model <Typography.Text code>{model.id}</Typography.Text>
          {model.effort ? ` (${model.effort})` : ""}
        </>
      ) : null}
    </Typography.Text>
  );
}

function RecordStats({ record }: { record: RecordView }) {
  const usage = record.usage;
  if (!(record.edits || record.testRuns !== undefined || usage)) return null;
  return (
    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
      {record.edits
        ? `edits ${record.edits.files} files (+${record.edits.added}/-${record.edits.removed})`
        : ""}
      {record.testRuns !== undefined ? ` · test runs ${record.testRuns}` : ""}
      {usage
        ? ` · tokens ${formatNumber(usage.in + usage.cacheRead + usage.out)} (in ${formatNumber(usage.in)}, cache ${formatNumber(usage.cacheRead)}, out ${formatNumber(usage.out)}) · cost ${formatMoney(usage.harnessCostUsd ?? usage.costUsd ?? null)}`
        : ""}
    </Typography.Text>
  );
}

/** Displays one record turn with metadata, links, error, outcome and usage stats. */
export function RecordCard({
  record,
  showTaskLink = true,
}: {
  record: RecordView;
  showTaskLink?: boolean;
}) {
  const { token } = theme.useToken();
  return (
    <Card
      size="small"
      style={record.live ? { borderColor: token.colorPrimary } : undefined}
      title={
        <Space size={6} wrap>
          <Typography.Text strong>{record.step}</Typography.Text>
          <Typography.Text type="secondary" style={{ fontWeight: 400 }}>
            round {record.round} · {record.actor}
          </Typography.Text>
          {record.alias ? (
            <Tag style={{ marginInlineEnd: 0 }}>{record.alias}</Tag>
          ) : null}
          {record.live ? (
            <Tag color="processing" style={{ marginInlineEnd: 0 }}>
              live
            </Tag>
          ) : null}
        </Space>
      }
      extra={
        <Space size={8} wrap>
          <RecordLink id={record.id}>
            <Typography.Text code>{record.path}</Typography.Text>
          </RecordLink>
          {showTaskLink && record.slug ? <TaskLink slug={record.slug} /> : null}
          {record.transcriptId ? (
            <TranscriptLink id={record.transcriptId}>transcript</TranscriptLink>
          ) : null}
        </Space>
      }
    >
      <Space orientation="vertical" size={8} style={{ width: "100%" }}>
        <RecordMeta record={record} />
        {record.error ? (
          <Alert type="error" showIcon title={record.error} />
        ) : null}
        {record.outcome ? <OutcomeDetails record={record} /> : null}
        {!record.outcome && record.stop !== undefined ? (
          <JsonCollapse label="Turn stop" value={record.stop} />
        ) : null}
        <RecordStats record={record} />
      </Space>
    </Card>
  );
}
