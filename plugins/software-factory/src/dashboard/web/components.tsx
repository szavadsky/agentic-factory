/** Shared formatting, Markdown rendering and hash-link helpers for the dashboard SPA. */

import type { ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";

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

export function ConcernLink({
  id,
  children,
}: {
  id: string;
  children?: ReactNode;
}) {
  return (
    <a href={`#/concerns?q=${encodeURIComponent(id)}`}>{children ?? id}</a>
  );
}
