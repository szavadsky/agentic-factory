/** Shared presentational components for the dashboard SPA. */

import type { ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { SEARCH_HELP } from "../search.js";

export function formatNumber(value: number | null | undefined): string {
  return value === null || value === undefined
    ? "n/a"
    : new Intl.NumberFormat("en-US").format(value);
}

export function formatMoney(value: number | null | undefined): string {
  if (value === null || value === undefined) return "n/a";
  const tiny = value !== 0 && Math.abs(value) < 0.01;
  const formatter = new Intl.NumberFormat("en-US", {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: tiny ? 4 : 2,
    maximumFractionDigits: tiny ? 4 : 2,
  });
  return formatter.format(value);
}

export function formatBytes(value: number | null | undefined): string {
  if (value === null || value === undefined) return "n/a";
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KiB`;
  if (value < 1024 * 1024 * 1024) {
    return `${(value / (1024 * 1024)).toFixed(1)} MiB`;
  }
  return `${(value / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
}

export function formatTime(value: string | number | undefined): string {
  if (value === undefined) return "—";
  const date = typeof value === "number" ? new Date(value) : new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString();
}

export function Badge({
  children,
  tone,
}: {
  children: ReactNode;
  tone?: string;
}) {
  return (
    <span className={`badge${tone ? ` badge-${tone}` : ""}`}>{children}</span>
  );
}

export function StatusBadge({ status }: { status: string | undefined }) {
  if (!status) return null;
  return <Badge tone={status}>{status}</Badge>;
}

export function SearchBox({
  value,
  onChange,
  placeholder,
  error,
  label,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  error?: string | null;
  label?: string;
}) {
  return (
    <div className="search-box">
      <label className="search-label">
        {label ?? "Search"}
        <input
          type="search"
          value={value}
          placeholder={placeholder ?? "field:value text /regex/flags"}
          onChange={(event) => onChange(event.target.value)}
          aria-label={label ?? "Search list"}
        />
      </label>
      <p className="search-help" title={SEARCH_HELP}>
        {SEARCH_HELP}
      </p>
      {error ? <p className="inline-error">{error}</p> : null}
    </div>
  );
}

const MARKDOWN_COMPONENTS: Components = {
  img: ({ alt }) => <span>{alt ? `[image: ${alt}]` : "[image]"}</span>,
};

export function Markdown({ text }: { text: string }) {
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        components={MARKDOWN_COMPONENTS}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}

export function StatCard({
  label,
  value,
  detail,
}: {
  label: string;
  value: ReactNode;
  detail?: ReactNode;
}) {
  return (
    <article className="card stat-card">
      <span className="stat-label">{label}</span>
      <strong className="stat-value">{value}</strong>
      {detail !== undefined ? <p className="muted">{detail}</p> : null}
    </article>
  );
}

export function Panel({
  title,
  count,
  actions,
  children,
  id,
}: {
  title: string;
  count?: number | string;
  actions?: ReactNode;
  children: ReactNode;
  id?: string;
}) {
  return (
    <section className="panel" id={id}>
      <div className="panel-head">
        <h2>
          {title}
          {count !== undefined ? <span className="count">{count}</span> : null}
        </h2>
        {actions ? <div className="panel-actions">{actions}</div> : null}
      </div>
      {children}
    </section>
  );
}

export function ErrorNotice({ error }: { error: string | null }) {
  if (error === null || error === "") return null;
  return (
    <div className="notice error" role="alert">
      {error}
    </div>
  );
}

export function LoadingNotice() {
  return <p className="muted">Loading…</p>;
}

export function Empty({ children }: { children: ReactNode }) {
  return <p className="empty">{children}</p>;
}

export function TaskLink({
  slug,
  children,
}: {
  slug: string;
  children?: ReactNode;
}) {
  return <a href={`#/tasks/${encodeURIComponent(slug)}`}>{children ?? slug}</a>;
}

export function TranscriptLink({
  id,
  children,
}: {
  id: string;
  children?: ReactNode;
}) {
  return (
    <a href={`#/transcripts/${encodeURIComponent(id)}`}>
      {children ?? "transcript"}
    </a>
  );
}

export function RecordLink({
  id,
  children,
}: {
  id: string;
  children?: ReactNode;
}) {
  return <a href={`#/records/${encodeURIComponent(id)}`}>{children ?? id}</a>;
}

/** Renders arbitrary parsed YAML/JSON data as a compact nested list. */
export function KeyValue({ value }: { value: unknown }) {
  if (value === null || value === undefined)
    return <span className="muted">—</span>;
  if (typeof value !== "object") return <span>{String(value)}</span>;
  if (Array.isArray(value)) {
    if (value.length === 0) return <span className="muted">[]</span>;
    return (
      <ul className="kv-list">
        {value.map((entry) => (
          <li
            key={
              typeof entry === "string" ||
              typeof entry === "number" ||
              typeof entry === "boolean"
                ? String(entry)
                : JSON.stringify(entry)
            }
          >
            <KeyValue value={entry} />
          </li>
        ))}
      </ul>
    );
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return <span className="muted">{"{}"}</span>;
  return (
    <dl className="kv">
      {entries.map(([key, entry]) => (
        <div className="kv-row" key={key}>
          <dt>{key}</dt>
          <dd>
            <KeyValue value={entry} />
          </dd>
        </div>
      ))}
    </dl>
  );
}

export function JsonDetails({
  label,
  value,
}: {
  label: string;
  value: unknown;
}) {
  return (
    <details className="json-details">
      <summary>{label}</summary>
      <pre>{JSON.stringify(value, null, 2)}</pre>
    </details>
  );
}
