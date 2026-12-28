/** Dashboard SPA root: header, navigation and hash routes. */

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { StatusDocument } from "../../kernel/status-types.js";
import { useApi, useHashRoute, routeSegments } from "./client.js";
import { Badge, StatusBadge, formatTime } from "./components.js";
import { AgentsPage } from "./agents-page.js";
import { MetricsPage } from "./metrics-page.js";
import { OverviewPage } from "./overview-page.js";
import { RecordDetailPage, RecordsPage } from "./record-detail-page.js";
import { TaskDetailPage } from "./task-detail-page.js";
import { TasksPage } from "./tasks-page.js";
import { TranscriptDetailPage, TranscriptsPage } from "./transcripts-page.js";
import { ConcernsPage, SteersPage } from "./triage-pages.js";

const NAV = [
  ["Overview", "#/", "overview"],
  ["Tasks", "#/tasks", "tasks"],
  ["Agents", "#/agents", "agents"],
  ["Transcripts", "#/transcripts", "transcripts"],
  ["Metrics", "#/metrics", "metrics"],
  ["Concerns", "#/concerns", "concerns"],
  ["Steers", "#/steers", "steers"],
] as const;

function Header({
  active,
  onNavigate,
}: {
  active: string;
  onNavigate: (to: string) => void;
}) {
  const {
    data: status,
    error,
    reload,
  } = useApi<StatusDocument>("/api/status", {
    pollMs: 5_000,
  });
  return (
    <header className="top-bar">
      <div className="top-title">
        <p className="eyebrow">Software Factory · read-only goal dashboard</p>
        <h1>{status?.goal ?? "Factory Dashboard"}</h1>
        <p className="meta">
          <StatusBadge status={status?.status} />
          {status?.stop ? (
            <Badge tone={status.stop.reason}>
              stopped: {status.stop.reason}
              {status.stop.cause ? ` — ${status.stop.cause}` : ""}
            </Badge>
          ) : null}
          <Badge>iteration {status?.iteration ?? 0}</Badge>
          {status?.updatedAt ? (
            <span className="muted">
              updated {formatTime(status.updatedAt)}
            </span>
          ) : null}
          {error && status === null ? (
            <span className="inline-error">{error}</span>
          ) : null}
        </p>
      </div>
      <nav className="nav" aria-label="Dashboard sections">
        {NAV.map(([label, href, key]) => (
          <a
            key={key}
            href={href}
            className={active === key ? "nav-link active" : "nav-link"}
            onClick={(event) => {
              event.preventDefault();
              onNavigate(href.slice(1));
            }}
          >
            {label}
          </a>
        ))}
        <button type="button" onClick={reload}>
          Refresh
        </button>
      </nav>
    </header>
  );
}

function App() {
  const { path, navigate } = useHashRoute();
  const segments = routeSegments(path);
  const head = segments[0] ?? "";
  let active = "overview";
  let content = <OverviewPage />;
  if (head === "tasks") {
    active = "tasks";
    content =
      segments[1] !== undefined ? (
        <TaskDetailPage slug={segments[1]} />
      ) : (
        <TasksPage
          onOpenTask={(slug) => navigate(`/tasks/${encodeURIComponent(slug)}`)}
        />
      );
  } else if (head === "agents") {
    active = "agents";
    content = <AgentsPage />;
  } else if (head === "transcripts") {
    active = "transcripts";
    content =
      segments[1] !== undefined ? (
        <TranscriptDetailPage id={segments.slice(1).join("/")} />
      ) : (
        <TranscriptsPage />
      );
  } else if (head === "metrics") {
    active = "metrics";
    content = <MetricsPage />;
  } else if (head === "concerns") {
    active = "concerns";
    content = <ConcernsPage />;
  } else if (head === "steers") {
    active = "steers";
    content = <SteersPage />;
  } else if (head === "records") {
    active = "agents";
    content =
      segments[1] !== undefined ? (
        <RecordDetailPage id={segments[1]} />
      ) : (
        <RecordsPage />
      );
  } else if (head !== "") {
    content = (
      <div className="page-stack">
        <section className="panel">
          <h2>Not found</h2>
          <p>
            Unknown dashboard route <code>{path}</code>.{" "}
            <a href="#/">Return to overview</a>.
          </p>
        </section>
      </div>
    );
  }
  return (
    <div className="shell">
      <Header active={active} onNavigate={navigate} />
      <main className="content">{content}</main>
      <footer className="footer muted">
        Read-only beside the kernel; assets are served locally and no request
        leaves this host. Data comes from the goal folder, records, session
        transcripts and metrics on disk.
      </footer>
    </div>
  );
}

const rootElement = document.getElementById("root");
if (rootElement === null) {
  throw new Error("dashboard root element is missing");
}
createRoot(rootElement).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
