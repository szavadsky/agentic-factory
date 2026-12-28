/** Renders one record turn and its outcome, shared across task, agent and record pages. */

import type { RecordConcern, RecordEnding, RecordView } from "../view-types.js";
import {
  Badge,
  JsonDetails,
  Markdown,
  RecordLink,
  StatusBadge,
  TaskLink,
  TranscriptLink,
  formatMoney,
  formatNumber,
  formatTime,
} from "./components.js";

type Outcome = NonNullable<RecordView["outcome"]>;

function ConcernList({ concerns }: { concerns: RecordConcern[] }) {
  if (concerns.length === 0) return null;
  return (
    <ul className="concern-list">
      {concerns.map((concern) => (
        <li key={concern.id}>
          <div className="concern-head">
            <Badge tone={concern.kind}>{concern.kind}</Badge>
            <code>{concern.id}</code>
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
  );
}

function StringList({ title, items }: { title: string; items: unknown }) {
  if (!Array.isArray(items) || items.length === 0) return null;
  return (
    <div>
      <h4>{title}</h4>
      <ul>
        {items.map((entry) => {
          const key = typeof entry === "string" ? entry : JSON.stringify(entry);
          return <li key={key}>{key}</li>;
        })}
      </ul>
    </div>
  );
}

function endingLabel(ending: RecordEnding): string {
  const parts = [`ending: ${ending.ending}`];
  if (ending.why) parts.push(`why: ${ending.why}`);
  if (ending.note) parts.push(`note: ${ending.note}`);
  if (ending.wrong) parts.push(`wrong: ${ending.wrong}`);
  if (ending.wouldHelp) parts.push(`would help: ${ending.wouldHelp}`);
  if (ending.upscope) parts.push(`upscope: ${ending.upscope}`);
  return parts.join(" · ");
}

function endingTone(
  ending: RecordEnding["ending"],
): "done" | "warn" | "failed" | "info" {
  if (ending === "integrate") return "done";
  if (ending === "no-commit") return "warn";
  if (ending === "do-not-integrate") return "failed";
  return "info";
}

export function OutcomeBadges({ outcome }: { outcome: Outcome | undefined }) {
  if (!outcome) return null;
  const ending = outcome.ending;
  return (
    <>
      <StatusBadge status={outcome.status} />
      {ending ? (
        <Badge tone={endingTone(ending.ending)}>{endingLabel(ending)}</Badge>
      ) : null}
      {outcome.verdict ? (
        <Badge tone="info">verdict: {outcome.verdict}</Badge>
      ) : null}
      {outcome.decision ? (
        <Badge tone="info">decision: {outcome.decision}</Badge>
      ) : null}
    </>
  );
}

function OutcomeHead({ outcome }: { outcome: Outcome }) {
  return (
    <div className="outcome-head">
      <OutcomeBadges outcome={outcome} />
    </div>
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
          <h4>Replies</h4>
          <ul>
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
          <h4>QA</h4>
          <JsonDetails label="qa outcome" value={qa} />
        </div>
      ) : null}
    </>
  );
}

function OutcomeDetails({ record }: { record: RecordView }) {
  const outcome = record.outcome;
  if (!outcome) return null;
  return (
    <div className="outcome">
      <OutcomeHead outcome={outcome} />
      {outcome.summary ? <Markdown text={outcome.summary} /> : null}
      {outcome.changeSummary ? (
        <p>
          <strong>Change summary:</strong> {outcome.changeSummary}
        </p>
      ) : null}
      <ConcernList concerns={outcome.concerns} />
      <OutcomeLists outcome={outcome} />
      <JsonDetails label="Outcome JSON" value={outcome} />
    </div>
  );
}

function RecordMeta({ record }: { record: RecordView }) {
  const model = record.model;
  return (
    <p className="record-meta muted">
      seq {record.seq} · iteration {record.iteration} · started{" "}
      {formatTime(record.startedAt)} · ended {formatTime(record.endedAt)}
      {record.commit ? (
        <>
          {" "}
          · commit <code>{record.commit.slice(0, 12)}</code>
        </>
      ) : null}
      {model ? (
        <>
          {" "}
          · model <code>{model.id}</code>
          {model.effort ? ` (${model.effort})` : ""}
        </>
      ) : null}
    </p>
  );
}

function RecordStats({ record }: { record: RecordView }) {
  const usage = record.usage;
  if (!(record.edits || record.testRuns !== undefined || usage)) return null;
  return (
    <p className="record-stats muted">
      {record.edits
        ? `edits ${record.edits.files} files (+${record.edits.added}/-${record.edits.removed})`
        : ""}
      {record.testRuns !== undefined ? ` · test runs ${record.testRuns}` : ""}
      {usage
        ? ` · tokens ${formatNumber(usage.in + usage.cacheRead + usage.out)} (in ${formatNumber(usage.in)}, cache ${formatNumber(usage.cacheRead)}, out ${formatNumber(usage.out)}) · cost ${formatMoney(usage.harnessCostUsd ?? usage.costUsd ?? null)}`
        : ""}
    </p>
  );
}

export function RecordCard({
  record,
  showTaskLink = true,
}: {
  record: RecordView;
  showTaskLink?: boolean;
}) {
  return (
    <article className={`record-card${record.live ? " live" : ""}`}>
      <header className="record-head">
        <div>
          <strong>{record.step}</strong>
          <span className="muted"> round {record.round}</span>
          <span className="muted"> · {record.actor}</span>
          {record.alias ? <Badge>{record.alias}</Badge> : null}
          {record.live ? <Badge tone="running">live</Badge> : null}
        </div>
        <div className="record-links">
          <RecordLink id={record.id}>
            <code>{record.path}</code>
          </RecordLink>
          {showTaskLink && record.slug ? <TaskLink slug={record.slug} /> : null}
          {record.transcriptId ? (
            <TranscriptLink id={record.transcriptId}>transcript</TranscriptLink>
          ) : null}
        </div>
      </header>
      <RecordMeta record={record} />
      {record.error ? <p className="inline-error">{record.error}</p> : null}
      {record.outcome ? <OutcomeDetails record={record} /> : null}
      {!record.outcome && record.stop !== undefined ? (
        <JsonDetails label="Turn stop" value={record.stop} />
      ) : null}
      <RecordStats record={record} />
    </article>
  );
}
