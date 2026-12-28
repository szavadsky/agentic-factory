/** Metrics view: spend, work, delivery status, iterations and goal metrics. */

import { useState } from "react";
import type { MetricsView } from "../view-types.js";
import { useApi, useLocalFilter } from "./client.js";
import {
  Badge,
  Empty,
  ErrorNotice,
  JsonDetails,
  KeyValue,
  LoadingNotice,
  Markdown,
  Panel,
  SearchBox,
  StatCard,
  formatBytes,
  formatMoney,
  formatNumber,
} from "./components.js";

interface CostRow {
  name: string;
  turns: number;
  tokens: number;
  harnessCostUsd: number | null;
  listCostUsd: number | null;
  unpricedTurns: number;
}

interface WorkRow {
  name: string;
  turns: number;
  edits: number;
  addedLines: number;
  removedLines: number;
  testRuns: number;
}

function CostTable({ title, rows }: { title: string; rows: CostRow[] }) {
  const [query, setQuery] = useState("");
  const { items, error } = useLocalFilter(rows, query);
  return (
    <div className="table-section">
      <h3>{title}</h3>
      <SearchBox
        value={query}
        onChange={setQuery}
        error={error}
        label={`Search ${title}`}
      />
      {items.length === 0 ? (
        <Empty>No rows.</Empty>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Turns</th>
                <th>Tokens</th>
                <th>Harness cost</th>
                <th>List cost</th>
                <th>Unpriced</th>
              </tr>
            </thead>
            <tbody>
              {items.map((row) => (
                <tr key={row.name}>
                  <td>{row.name}</td>
                  <td>{formatNumber(row.turns)}</td>
                  <td>{formatNumber(row.tokens)}</td>
                  <td>{formatMoney(row.harnessCostUsd)}</td>
                  <td>{formatMoney(row.listCostUsd)}</td>
                  <td>{formatNumber(row.unpricedTurns)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function WorkTable({ title, rows }: { title: string; rows: WorkRow[] }) {
  const [query, setQuery] = useState("");
  const { items, error } = useLocalFilter(rows, query);
  return (
    <div className="table-section">
      <h3>{title}</h3>
      <SearchBox
        value={query}
        onChange={setQuery}
        error={error}
        label={`Search ${title}`}
      />
      {items.length === 0 ? (
        <Empty>No rows.</Empty>
      ) : (
        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Turns</th>
                <th>Edits</th>
                <th>Added lines</th>
                <th>Removed lines</th>
                <th>Test runs</th>
              </tr>
            </thead>
            <tbody>
              {items.map((row) => (
                <tr key={row.name}>
                  <td>{row.name}</td>
                  <td>{formatNumber(row.turns)}</td>
                  <td>{formatNumber(row.edits)}</td>
                  <td>{formatNumber(row.addedLines)}</td>
                  <td>{formatNumber(row.removedLines)}</td>
                  <td>{formatNumber(row.testRuns)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

function DeliveryTable({ data }: { data: MetricsView }) {
  const [query, setQuery] = useState("");
  const { items, error } = useLocalFilter(data.delivery.rows, query);
  return (
    <Panel title="Delivery status" count={data.delivery.total}>
      {!data.delivery.known ? (
        <Empty>
          {data.delivery.hasFile
            ? "delivery-status.md has no slug rows."
            : "No delivery-status.md written yet."}
        </Empty>
      ) : (
        <>
          <p className="muted">
            satisfied {data.delivery.satisfied} · planned{" "}
            {data.delivery.planned} · tbd {data.delivery.tbd} · in epic{" "}
            {data.delivery.epic} · unnamed {data.delivery.unnamed}
          </p>
          <SearchBox
            value={query}
            onChange={setQuery}
            error={error}
            label="Search delivery rows"
          />
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>Intent slug</th>
                  <th>State</th>
                  <th>Satisfied</th>
                  <th>Planned</th>
                  <th>Tbd</th>
                  <th>Epic</th>
                </tr>
              </thead>
              <tbody>
                {items.map((row) => (
                  <tr key={`${row.slug}-${row.line}`}>
                    <td>
                      <code>{row.slug}</code>
                    </td>
                    <td>
                      <Badge tone={row.state}>{row.label}</Badge>
                    </td>
                    <td>{row.satisfied ?? "—"}</td>
                    <td>
                      {row.planned.length === 0
                        ? "—"
                        : row.planned.map((slug) => (
                            <Badge key={slug}>{slug}</Badge>
                          ))}
                    </td>
                    <td>{row.tbd ?? "—"}</td>
                    <td>
                      {row.epic
                        ? `${row.epic}${row.epicStatus ? `: ${row.epicStatus}` : ""}`
                        : "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </>
      )}
    </Panel>
  );
}

function IterationList({ data }: { data: MetricsView }) {
  const [query, setQuery] = useState("");
  const { items, error } = useLocalFilter(data.iterations, query);
  return (
    <Panel title="Iterations" count={data.iterations.length}>
      <SearchBox
        value={query}
        onChange={setQuery}
        error={error}
        placeholder="iteration:1 metrics.usage.costUsd:0.5"
        label="Search iterations"
      />
      {items.length === 0 ? (
        <Empty>No iterations recorded yet.</Empty>
      ) : (
        <div className="iteration-list">
          {items
            .slice()
            .reverse()
            .map((iteration) => (
              <article key={iteration.iteration} className="iteration-card">
                <h3>
                  Iteration {iteration.iteration}{" "}
                  {iteration.hasSummary ? <Badge>summary</Badge> : null}
                  {iteration.hasMetrics ? <Badge>metrics</Badge> : null}
                </h3>
                {iteration.summary ? (
                  <Markdown text={iteration.summary} />
                ) : (
                  <Empty>No summary.md.</Empty>
                )}
                {iteration.metricsError ? (
                  <p className="inline-error">{iteration.metricsError}</p>
                ) : null}
                {iteration.metrics !== undefined ? (
                  <div className="metrics-block">
                    <h4>metrics.yaml</h4>
                    <KeyValue value={iteration.metrics} />
                    <JsonDetails
                      label="metrics.json"
                      value={iteration.metrics}
                    />
                  </div>
                ) : null}
              </article>
            ))}
        </div>
      )}
    </Panel>
  );
}

export function MetricsPage() {
  const { data, error, loading } = useApi<MetricsView>("/api/metrics", {
    pollMs: 10_000,
  });
  if (loading && !data) return <LoadingNotice />;
  if (!data) return <ErrorNotice error={error ?? "metrics unavailable"} />;
  const roleCost: CostRow[] = Object.entries(data.cost?.byRole ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, row]) => ({
      name,
      turns: row.turns,
      tokens: row.tokens,
      harnessCostUsd: row.harnessCostUsd,
      listCostUsd: row.listCostUsd,
      unpricedTurns: row.unpricedTurns,
    }));
  const modelCost: CostRow[] = Object.entries(data.cost?.byModel ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, row]) => ({
      name,
      turns: row.turns,
      tokens: row.tokens,
      harnessCostUsd: row.harnessCostUsd,
      listCostUsd: row.listCostUsd,
      unpricedTurns: row.unpricedTurns,
    }));
  const roleWork: WorkRow[] = Object.entries(data.work?.byRole ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, row]) => ({ name, ...row }));
  const modelWork: WorkRow[] = Object.entries(data.work?.byModel ?? {})
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([name, row]) => ({ name, ...row }));
  return (
    <div className="page-stack">
      <ErrorNotice error={error ?? data.statusError ?? null} />
      <div className="cards-grid">
        <StatCard
          label="Spend"
          value={formatMoney(data.cost?.harnessCostUsd)}
          detail={`list ${formatMoney(data.cost?.listCostUsd)} · unpriced turns ${formatNumber(data.cost?.unpricedTurns)}`}
        />
        <StatCard
          label="Per merged task"
          value={formatMoney(data.cost?.harnessCostPerMergedTask)}
          detail={`list ${formatMoney(data.cost?.listCostPerMergedTask)}`}
        />
        <StatCard
          label="Work"
          value={`${formatNumber(data.work?.turns)} turns`}
          detail={`${formatNumber(data.work?.edits)} edits · +${formatNumber(data.work?.addedLines)}/-${formatNumber(data.work?.removedLines)} · ${formatNumber(data.work?.testRuns)} test runs`}
        />
        <StatCard
          label="Pack & log"
          value={
            data.packBytes !== undefined ? formatBytes(data.packBytes) : "n/a"
          }
          detail={data.runLog ? data.runLog : "no run log recorded"}
        />
      </div>
      {data.stop ? (
        <Panel title="Last stop">
          <p>
            <Badge tone={data.stop.reason}>{data.stop.reason}</Badge>{" "}
            {data.stop.cause ?? ""}
          </p>
        </Panel>
      ) : null}
      <div className="two-col">
        <Panel title="Cost by role">
          <CostTable title="By role" rows={roleCost} />
        </Panel>
        <Panel title="Cost by model">
          <CostTable title="By model" rows={modelCost} />
        </Panel>
      </div>
      <div className="two-col">
        <Panel title="Work by role">
          <WorkTable title="By role" rows={roleWork} />
        </Panel>
        <Panel title="Work by model">
          <WorkTable title="By model" rows={modelWork} />
        </Panel>
      </div>
      <DeliveryTable data={data} />
      <IterationList data={data} />
      {data.goalMetrics !== undefined ? (
        <Panel title="Goal metrics.yaml">
          {data.goalMetricsError ? (
            <p className="inline-error">{data.goalMetricsError}</p>
          ) : null}
          <KeyValue value={data.goalMetrics} />
        </Panel>
      ) : null}
      <Panel title="Origins and summons">
        <ul className="chip-list">
          {Object.entries(data.origins).map(([name, count]) => (
            <li key={name}>
              <Badge>
                origin {name}: {count}
              </Badge>
            </li>
          ))}
          {Object.entries(data.summons).map(([name, count]) => (
            <li key={name}>
              <Badge>
                summon {name}: {count}
              </Badge>
            </li>
          ))}
        </ul>
      </Panel>
    </div>
  );
}
