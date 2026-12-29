/** Agents view: live turns, agents outside task flows, and all agent turns. */

import { useMemo, useState } from "react";
import type { AgentTurn, AgentsView } from "../view-types.js";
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
  formatTime,
} from "./components.js";
import { OutcomeBadges, RecordCard } from "./record-view.js";

type Tab = "outside" | "live" | "all";

function groupByRole(turns: readonly AgentTurn[]): [string, AgentTurn[]][] {
  const groups = new Map<string, AgentTurn[]>();
  for (const turn of turns) {
    const list = groups.get(turn.role);
    if (list) list.push(turn);
    else groups.set(turn.role, [turn]);
  }
  return [...groups.entries()].sort(
    (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]),
  );
}

function TurnGroups({ turns }: { turns: AgentTurn[] }) {
  const groups = useMemo(() => groupByRole(turns), [turns]);
  if (groups.length === 0) return <Empty>No matching agent turns.</Empty>;
  return (
    <div className="role-groups">
      {groups.map(([role, list]) => (
        <details key={role} open className="role-group">
          <summary>
            <strong>{role}</strong> <Badge>{list.length}</Badge>
          </summary>
          <div className="record-list">
            {list.map((turn) => (
              <RecordCard key={turn.id} record={turn.record} />
            ))}
          </div>
        </details>
      ))}
    </div>
  );
}

function AllTurnsTable({ turns }: { turns: AgentTurn[] }) {
  if (turns.length === 0) return <Empty>No matching agent turns.</Empty>;
  return (
    <div className="table-wrap">
      <table>
        <thead>
          <tr>
            <th>Seq</th>
            <th>Role</th>
            <th>Step</th>
            <th>Task</th>
            <th>Outcome</th>
            <th>Model</th>
            <th>Started</th>
            <th>State</th>
            <th>Links</th>
          </tr>
        </thead>
        <tbody>
          {turns.map((turn) => (
            <tr key={turn.id}>
              <td>{turn.record.seq}</td>
              <td>
                <strong>{turn.role}</strong>
              </td>
              <td>{turn.record.step}</td>
              <td>
                {turn.taskSlug ? (
                  <TaskLink slug={turn.taskSlug} />
                ) : (
                  <span className="muted">goal</span>
                )}
              </td>
              <td>
                <div className="outcome-head">
                  <OutcomeBadges outcome={turn.record.outcome} />
                </div>
              </td>
              <td>
                {turn.record.model ? (
                  <code>{turn.record.model.id}</code>
                ) : (
                  <span className="muted">—</span>
                )}
              </td>
              <td>{formatTime(turn.record.startedAt)}</td>
              <td>
                {turn.record.live ? (
                  <Badge tone="running">live</Badge>
                ) : (
                  <Badge>ended</Badge>
                )}
              </td>
              <td>
                <RecordLink id={turn.record.id} />
                {turn.transcriptId ? (
                  <>
                    {" · "}
                    <TranscriptLink id={turn.transcriptId} />
                  </>
                ) : null}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function AgentsPage() {
  const [tab, setTab] = useState<Tab>("outside");
  const [query, setQuery] = useState("");
  const debounced = useDebounced(query, 200);
  const { data, error, loading } = useApi<AgentsView>(
    apiUrl("/api/agents", debounced),
    { pollMs: 5_000 },
  );
  return (
    <div className="page-stack">
      <Panel title="Agents">
        <SearchBox
          value={query}
          onChange={setQuery}
          error={error}
          placeholder="role:pm record.step:architect record.slug:/^dashboard-/"
        />
        <div className="role-chips">
          {data?.roles.map((entry) => (
            <Badge key={entry.role}>
              {entry.role} · {entry.count}
              {entry.live > 0 ? ` (${entry.live} live)` : ""}
            </Badge>
          ))}
        </div>
        <div className="tab-row" role="tablist">
          {(
            [
              [
                "outside",
                `Outside task flows (${data?.outsideTaskFlow.length ?? 0})`,
              ],
              ["live", `Live agents (${data?.live.length ?? 0})`],
              ["all", `All agent turns (${data?.agents.length ?? 0})`],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              type="button"
              role="tab"
              aria-selected={tab === key}
              className={tab === key ? "tab active" : "tab"}
              onClick={() => setTab(key)}
            >
              {label}
            </button>
          ))}
        </div>
        <ErrorNotice error={error} />
        {loading && !data ? <LoadingNotice /> : null}
        {data && tab === "outside" ? (
          <TurnGroups turns={data.outsideTaskFlow} />
        ) : null}
        {data && tab === "live" ? (
          data.live.length === 0 ? (
            <Empty>No live agent turn.</Empty>
          ) : (
            <div className="record-list">
              {data.live.map((turn) => (
                <RecordCard key={turn.id} record={turn.record} />
              ))}
            </div>
          )
        ) : null}
        {data && tab === "all" ? <AllTurnsTable turns={data.agents} /> : null}
      </Panel>
    </div>
  );
}
