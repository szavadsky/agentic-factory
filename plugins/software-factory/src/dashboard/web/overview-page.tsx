/** Landing page: goal status, key statistics, active work and pointers. */

import { useEffect, useRef, useState } from "react";
import type { OverviewView } from "../view-types.js";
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
  StatCard,
  StatusBadge,
  TaskLink,
  TranscriptLink,
  formatBytes,
  formatMoney,
  formatNumber,
  formatTime,
} from "./components.js";

interface ChartShape {
  destroy: () => void;
}

function DeliveryChart({ overview }: { overview: OverviewView }) {
  const ref = useRef<HTMLCanvasElement | null>(null);
  const { satisfied, planned, tbd, epic, known } = overview.delivery;
  useEffect(() => {
    if (!ref.current || !known) return;
    const Ctor = (
      window as unknown as {
        Chart?: new (canvas: HTMLCanvasElement, config: unknown) => ChartShape;
      }
    ).Chart;
    if (!Ctor) return;
    const chart = new Ctor(ref.current, {
      type: "doughnut",
      data: {
        labels: ["Satisfied", "Planned", "Tbd", "In epic"],
        datasets: [
          {
            data: [satisfied, planned, tbd, epic],
            backgroundColor: ["#147a4b", "#9a6200", "#b3261e", "#5a6b8c"],
            borderWidth: 0,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: { legend: { position: "bottom" } },
      },
    });
    return () => chart.destroy();
  }, [satisfied, planned, tbd, epic, known]);
  if (!known) return null;
  return (
    <div className="chart-wrap">
      <canvas ref={ref} aria-label="Delivery status chart" />
    </div>
  );
}

function recordId(path: string | undefined): string | undefined {
  return path?.replace(/^records\//, "");
}

function ArchitectPanel({ overview }: { overview: OverviewView }) {
  const architect = overview.architect;
  return (
    <Panel
      title="Architect"
      count={architect ? (architect.decisions?.length ?? 0) : undefined}
    >
      {architect ? (
        <>
          <Markdown text={architect.summary} />
          <p className="muted">
            iteration {architect.iteration}
            {architect.decision ? ` · decision ${architect.decision}` : ""}
            {architect.record ? (
              <>
                {" "}
                ·{" "}
                <RecordLink id={recordId(architect.record) ?? architect.record}>
                  {architect.record.split("/").at(-1)}
                </RecordLink>
              </>
            ) : null}
          </p>
          {architect.decisions.length > 0 ? (
            <table>
              <thead>
                <tr>
                  <th>Decision</th>
                  <th>Options weighed</th>
                  <th>Rationale</th>
                </tr>
              </thead>
              <tbody>
                {architect.decisions.map((entry) => (
                  <tr key={entry.decision}>
                    <td>{entry.decision}</td>
                    <td>
                      {entry.options.map((option) => (
                        <Badge key={option}>{option}</Badge>
                      ))}
                    </td>
                    <td>{entry.rationale}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          ) : null}
          {architect.tradeoffs.length > 0 ? (
            <>
              <h3>Tradeoffs</h3>
              <ul className="chip-list">
                {architect.tradeoffs.map((tradeoff) => (
                  <li key={tradeoff}>
                    <Badge>{tradeoff}</Badge>
                  </li>
                ))}
              </ul>
            </>
          ) : null}
        </>
      ) : (
        <Empty>No architect outcome recorded yet.</Empty>
      )}
    </Panel>
  );
}

function ActiveTasks({ overview }: { overview: OverviewView }) {
  const [query, setQuery] = useState("");
  const { items: tasks, error } = useLocalFilter(overview.activeTasks, query);
  return (
    <Panel
      title="Active tasks"
      count={`${tasks.length}/${overview.activeTasks.length}`}
      actions={<a href="#/tasks">All tasks</a>}
    >
      <SearchBox
        value={query}
        onChange={setQuery}
        error={error}
        placeholder="status:running milestone:dashboard-base"
      />
      {tasks.length === 0 ? (
        <Empty>No matching active tasks.</Empty>
      ) : (
        <table>
          <thead>
            <tr>
              <th>Task</th>
              <th>Status</th>
              <th>Milestone</th>
              <th>Round</th>
              <th>Turns</th>
              <th>Latest record</th>
            </tr>
          </thead>
          <tbody>
            {tasks.map((task) => (
              <tr key={task.slug}>
                <td>
                  <TaskLink slug={task.slug}>
                    <strong>{task.title}</strong>
                  </TaskLink>
                  <code className="slug">{task.slug}</code>
                </td>
                <td>
                  <StatusBadge status={task.status} />
                </td>
                <td>{task.milestone ?? "—"}</td>
                <td>{task.round}</td>
                <td>{task.turns}</td>
                <td>
                  {task.record ? (
                    <RecordLink id={recordId(task.record) ?? task.record}>
                      {task.record.split("/").at(-1)}
                    </RecordLink>
                  ) : (
                    <span className="muted">—</span>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Panel>
  );
}

function LiveAgents({ overview }: { overview: OverviewView }) {
  const [query, setQuery] = useState("");
  const { items: agents, error } = useLocalFilter(overview.liveAgents, query);
  return (
    <Panel title="Live agents" count={agents.length}>
      <SearchBox
        value={query}
        onChange={setQuery}
        error={error}
        placeholder="role:implementer /^pm$/"
      />
      {agents.length === 0 ? (
        <Empty>No live agent turn.</Empty>
      ) : (
        <ul className="turn-list">
          {agents.map((turn) => (
            <li key={turn.id} className="turn-row">
              <div>
                <Badge tone="running">live</Badge> <strong>{turn.role}</strong>{" "}
                <span className="muted">{turn.record.step}</span>
                {turn.taskSlug ? (
                  <>
                    {" "}
                    · <TaskLink slug={turn.taskSlug} />
                  </>
                ) : (
                  <span className="muted"> · goal turn</span>
                )}
              </div>
              <p className="muted">
                started {formatTime(turn.record.startedAt)} · seq{" "}
                {turn.record.seq}
                {turn.transcriptId ? (
                  <>
                    {" "}
                    · <TranscriptLink id={turn.transcriptId} />
                  </>
                ) : null}
              </p>
              {turn.record.outcome?.summary ? (
                <Markdown text={turn.record.outcome.summary} />
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </Panel>
  );
}

function OverviewSummary({ overview }: { overview: OverviewView }) {
  const status = overview.status;
  const stop = overview.stop;
  const summary = status?.summary;
  return (
    <>
      <ErrorNotice error={overview.statusError ?? null} />
      <section className="panel">
        <div className="overview-head">
          <div>
            <div className="badges">
              <StatusBadge status={status?.status} />
              {stop ? (
                <Badge tone={stop.reason}>
                  stopped: {stop.reason}
                  {stop.cause ? ` — ${stop.cause}` : ""}
                </Badge>
              ) : null}
              <Badge>iteration {status?.iteration ?? 0}</Badge>
              {overview.packBytes !== undefined ? (
                <Badge>last pack {formatBytes(overview.packBytes)}</Badge>
              ) : null}
            </div>
            <p className="lead">
              {summary?.text ??
                overview.statusError ??
                "No status summary written yet."}
            </p>
            <p className="muted">
              {summary?.source === "pm"
                ? `PM summary, iteration ${summary.iteration}`
                : "kernel-derived mechanical status"}
              {summary?.record ? (
                <>
                  {" "}
                  ·{" "}
                  <RecordLink id={recordId(summary.record) ?? summary.record}>
                    {summary.record.split("/").at(-1)}
                  </RecordLink>
                </>
              ) : null}
              {status?.updatedAt
                ? ` · updated ${formatTime(status.updatedAt)}`
                : ""}
            </p>
          </div>
        </div>
      </section>
    </>
  );
}

export function OverviewStats({ overview }: { overview: OverviewView }) {
  const { counts, delivery, spend, work, latestIteration } = overview;
  return (
    <div className="cards-grid">
      <StatCard
        label="Tasks"
        value={`${counts.tasks.merged + counts.tasks.finished} landed`}
        detail={`${counts.tasks.open} open (${counts.tasks.running} running) · ${counts.tasks.parked} parked · ${counts.tasks.cancelled} cancelled · total ${counts.tasks.total}`}
      />
      <StatCard
        label="Delivery status"
        value={delivery.known ? `${delivery.total} slugs` : "not reported"}
        detail={
          delivery.known
            ? `satisfied ${delivery.satisfied} · planned ${delivery.planned} · tbd ${delivery.tbd} · in epic ${delivery.epic}`
            : "delivery-status.md has no slug rows"
        }
      />
      <StatCard
        label="Spend"
        value={formatMoney(spend.harnessCostUsd)}
        detail={`list ${formatMoney(spend.listCostUsd)} · ${formatNumber(spend.tokens)} tokens · ${spend.unpricedTurns} unpriced turns · per merged ${formatMoney(spend.harnessCostPerMergedTask)}`}
      />
      <StatCard
        label="Work"
        value={`${formatNumber(work?.turns)} turns`}
        detail={`${formatNumber(work?.edits)} edits · +${formatNumber(work?.addedLines)}/-${formatNumber(work?.removedLines)} lines · ${formatNumber(work?.testRuns)} test runs`}
      />
      <StatCard
        label="Concerns"
        value={counts.concerns.open}
        detail={
          <>
            {counts.concerns.openDebt} open debt · {counts.concerns.recorded}{" "}
            recorded · <a href="#/concerns">open list</a>
          </>
        }
      />
      <StatCard
        label="Steers"
        value={counts.steers.total}
        detail={
          <>
            {counts.steers.waiting} waiting · {counts.steers.routed} routed ·{" "}
            {counts.steers.answered} answered · <a href="#/steers">list</a>
          </>
        }
      />
      <StatCard
        label="Records & transcripts"
        value={`${counts.records.total} records`}
        detail={
          <>
            {counts.records.live} live · {counts.records.agents} agent turns ·{" "}
            {counts.transcripts.total} transcripts ({counts.transcripts.live}{" "}
            live) · <a href="#/agents">agents</a> ·{" "}
            <a href="#/transcripts">transcripts</a>
          </>
        }
      />
      <StatCard
        label="Latest iteration"
        value={
          latestIteration ? `iteration ${latestIteration.iteration}` : "none"
        }
        detail={
          latestIteration ? (
            <>
              {latestIteration.hasSummary ? "summary" : "no summary"} ·{" "}
              {latestIteration.hasMetrics ? "metrics" : "no metrics"} ·{" "}
              <a href="#/metrics">metrics</a>
            </>
          ) : (
            "no iteration recorded yet"
          )
        }
      />
    </div>
  );
}

function DeliverySummaryPanel({ overview }: { overview: OverviewView }) {
  const { delivery } = overview;
  return (
    <Panel title="Delivery status" count={delivery.total}>
      <DeliveryChart overview={overview} />
      {delivery.known ? (
        <ul className="chip-list">
          {delivery.rows.slice(0, 24).map((row) => (
            <li key={`${row.slug}-${row.line}`}>
              <Badge tone={row.state}>
                {row.slug}: {row.label}
              </Badge>
            </li>
          ))}
        </ul>
      ) : (
        <Empty>
          {delivery.hasFile
            ? "delivery-status.md has no slug rows."
            : "No delivery-status.md written yet."}
        </Empty>
      )}
      {delivery.total > 0 ? (
        <p>
          <a href="#/metrics">All delivery rows</a>
        </p>
      ) : null}
    </Panel>
  );
}

function GoalShapePanel({ overview }: { overview: OverviewView }) {
  return (
    <Panel title="Goal shape">
      <p>
        <strong>Epics:</strong>{" "}
        {overview.epics.length === 0
          ? "none"
          : overview.epics.map((epic) => (
              <Badge key={epic.name}>
                {epic.name} · {epic.tasks.length}
              </Badge>
            ))}
      </p>
      <p className="muted">
        origins:{" "}
        {Object.entries(overview.origins)
          .map(([key, count]) => `${key} ${count}`)
          .join(" · ") || "none"}
      </p>
      <p className="muted">
        summons:{" "}
        {Object.entries(overview.summons)
          .map(([key, count]) => `${key} ${count}`)
          .join(" · ") || "none"}
      </p>
      {overview.runLog ? (
        <p className="muted">
          launch log: <code>{overview.runLog}</code>
        </p>
      ) : null}
      {overview.latestIteration?.summaryExcerpt ? (
        <Markdown text={overview.latestIteration.summaryExcerpt} />
      ) : null}
    </Panel>
  );
}

export function OverviewPage() {
  const { data, error, loading } = useApi<OverviewView>("/api/overview", {
    pollMs: 5_000,
  });
  if (loading && !data) return <LoadingNotice />;
  if (!data) return <ErrorNotice error={error ?? "overview unavailable"} />;
  return (
    <div className="page-stack">
      <OverviewSummary overview={data} />
      <OverviewStats overview={data} />
      <div className="two-col">
        <DeliverySummaryPanel overview={data} />
        <GoalShapePanel overview={data} />
      </div>
      <ActiveTasks overview={data} />
      <LiveAgents overview={data} />
      <ArchitectPanel overview={data} />
    </div>
  );
}
