/** Open concerns page built on Ant Design with virtual scrolling and filtering. */

import {
  Alert,
  Card,
  Col,
  Empty,
  Input,
  Row,
  Space,
  Statistic,
  Table,
  type TableColumnsType,
  Tag,
  Typography,
} from "antd";
import {
  type ComponentRef,
  createContext,
  forwardRef,
  type HTMLAttributes,
  type KeyboardEvent,
  type RefObject,
  useContext,
  useMemo,
  useRef,
  useState,
} from "react";
import { SEARCH_HELP } from "../search.js";
import type { ConcernsView, ConcernView } from "../view-types.js";
import { useApi, useLocalFilter } from "./client.js";
import { RecordLink, TaskLink } from "./components.js";

interface ConcernRow extends ConcernView {
  rowKey: string;
}

const KEY_SCROLL_STEP_PX = 40;

type VirtualTableHandle = Pick<ComponentRef<typeof Table>, "scrollTo">;

const VirtualScrollTableRefContext =
  createContext<RefObject<VirtualTableHandle | null> | null>(null);

function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const element = target as { tagName?: unknown; isContentEditable?: unknown };
  const tag =
    typeof element.tagName === "string" ? element.tagName.toUpperCase() : "";
  return (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    element.isContentEditable === true
  );
}

/** Handles keyboard scrolling for the virtualized table body holder. */
export function handleVirtualHolderKeyDown(
  event: Pick<
    KeyboardEvent<HTMLElement>,
    | "key"
    | "altKey"
    | "ctrlKey"
    | "metaKey"
    | "shiftKey"
    | "target"
    | "currentTarget"
    | "preventDefault"
  >,
  scrollToTop: (top: number) => void,
): boolean {
  if (event.altKey || event.ctrlKey || event.metaKey) return false;
  if (isEditableTarget(event.target)) return false;

  const holder = event.currentTarget;
  const maxScroll = Math.max(0, holder.scrollHeight - holder.clientHeight);
  if (maxScroll <= 0) return false;

  const currentTop = holder.scrollTop;
  const pageStep = Math.max(
    holder.clientHeight - KEY_SCROLL_STEP_PX,
    KEY_SCROLL_STEP_PX,
  );
  const isSelf = event.target === holder;

  let nextTop: number | null = null;
  switch (event.key) {
    case "ArrowDown":
      nextTop = Math.min(maxScroll, currentTop + KEY_SCROLL_STEP_PX);
      break;
    case "ArrowUp":
      nextTop = Math.max(0, currentTop - KEY_SCROLL_STEP_PX);
      break;
    case "PageDown":
      nextTop = Math.min(maxScroll, currentTop + pageStep);
      break;
    case "PageUp":
      nextTop = Math.max(0, currentTop - pageStep);
      break;
    case " ":
      if (!isSelf) return false;
      nextTop = event.shiftKey
        ? Math.max(0, currentTop - pageStep)
        : Math.min(maxScroll, currentTop + pageStep);
      break;
    case "Home":
      nextTop = 0;
      break;
    case "End":
      nextTop = maxScroll;
      break;
    default:
      return false;
  }

  if (nextTop === currentTop) return false;
  event.preventDefault();
  scrollToTop(nextTop);
  return true;
}

const FocusableVirtualHolder = forwardRef<
  HTMLElement,
  HTMLAttributes<HTMLElement>
>(function FocusableVirtualHolder({ onKeyDown, ...rest }, ref) {
  const tableRef = useContext(VirtualScrollTableRefContext);
  return (
    <section
      {...rest}
      ref={ref}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable virtual table body needs focus for keyboard scrolling
      tabIndex={0}
      aria-label="Open concerns rows"
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (event.defaultPrevented) return;
        const holder = event.currentTarget;
        const table = tableRef?.current ?? null;
        const scrollToTop = (top: number) => {
          if (table) {
            table.scrollTo({ top });
            // Re-sync once if unmeasured rows grow scrollHeight during a jump.
            if (
              event.key === "End" &&
              typeof requestAnimationFrame === "function"
            ) {
              requestAnimationFrame(() => {
                const settledMax = Math.max(
                  0,
                  holder.scrollHeight - holder.clientHeight,
                );
                if (settledMax > holder.scrollTop) {
                  table.scrollTo({ top: settledMax });
                }
              });
            }
          } else {
            holder.scrollTop = top;
          }
        };
        handleVirtualHolderKeyDown(event, scrollToTop);
      }}
    />
  );
});

const TABLE_COMPONENTS = {
  body: {
    wrapper: FocusableVirtualHolder,
  },
};

const KIND_COLORS: Record<string, string> = {
  debt: "gold",
  risk: "orange",
  uncertainty: "purple",
  plan: "blue",
  choice: "geekblue",
  upscope: "magenta",
  forward: "cyan",
};

function distinctOptions(values: readonly string[]) {
  return [...new Set(values)]
    .sort((a, b) => a.localeCompare(b))
    .map((value) => ({ text: value, value }));
}

function buildColumns(
  allConcerns: readonly ConcernView[],
): TableColumnsType<ConcernRow> {
  const kindFilters = distinctOptions(allConcerns.map((item) => item.kind));
  const sourceFilters = distinctOptions(allConcerns.map((item) => item.source));
  return [
    {
      title: "Kind",
      dataIndex: "kind",
      key: "kind",
      width: 130,
      filters: kindFilters,
      onFilter: (value, record) => record.kind === String(value),
      sorter: (a, b) => a.kind.localeCompare(b.kind),
      render: (kind: string) => (
        <Tag
          color={KIND_COLORS[kind] ?? "default"}
          style={{ marginInlineEnd: 0 }}
        >
          {kind}
        </Tag>
      ),
    },
    {
      title: "ID",
      dataIndex: "id",
      key: "id",
      width: 130,
      sorter: (a, b) => (a.id ?? "").localeCompare(b.id ?? ""),
      render: (id: string | undefined) =>
        id ? (
          <Typography.Text code>{id}</Typography.Text>
        ) : (
          <Typography.Text type="secondary">—</Typography.Text>
        ),
    },
    {
      title: "Concern",
      dataIndex: "text",
      key: "text",
      width: 560,
      render: (text: string, record: ConcernRow) => (
        <Space orientation="vertical" size={2} style={{ width: "100%" }}>
          <Typography.Text>{text}</Typography.Text>
          {record.evidence ? (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              evidence:{" "}
              <Typography.Text code>{record.evidence}</Typography.Text>
            </Typography.Text>
          ) : null}
        </Space>
      ),
    },
    {
      title: "Source",
      dataIndex: "source",
      key: "source",
      width: 160,
      filters: sourceFilters,
      onFilter: (value, record) => record.source === String(value),
      sorter: (a, b) => a.source.localeCompare(b.source),
    },
    {
      title: "Links",
      key: "links",
      width: 200,
      render: (_value: unknown, record: ConcernRow) => (
        <Space size={8} wrap>
          {record.taskSlug ? <TaskLink slug={record.taskSlug} /> : null}
          {record.record ? (
            <RecordLink id={record.record.replace(/^records\//, "")}>
              <Typography.Text code>
                {record.record.split("/").at(-1)}
              </Typography.Text>
            </RecordLink>
          ) : null}
          {!record.taskSlug && !record.record ? (
            <Typography.Text type="secondary">—</Typography.Text>
          ) : null}
        </Space>
      ),
    },
  ];
}

function ConcernsSummary({ data }: { data: ConcernsView }) {
  return (
    <Row gutter={[12, 12]}>
      <Col xs={24} sm={8}>
        <Card size="small">
          <Statistic title="Open concerns" value={data.open} />
        </Card>
      </Col>
      <Col xs={24} sm={8}>
        <Card size="small">
          <Statistic title="Open debt" value={data.openDebt} />
        </Card>
      </Col>
      <Col xs={24} sm={8}>
        <Card size="small">
          <Statistic title="Recorded concerns" value={data.recorded} />
        </Card>
      </Col>
    </Row>
  );
}

/** Pure Ant Design view for open concerns, also rendered in SSR tests. */
export function ConcernsContent({
  data,
  error,
  loading,
  query,
  onQueryChange,
}: {
  data: ConcernsView | null;
  error: string | null;
  loading: boolean;
  query: string;
  onQueryChange: (value: string) => void;
}) {
  const tableRef = useRef<ComponentRef<typeof Table>>(null);
  const indexed = useMemo<ConcernRow[]>(() => {
    const list = data?.concerns ?? [];
    return list.map((concern, index) => ({
      ...concern,
      rowKey: concern.id
        ? `${concern.id}-${index}`
        : `${concern.source}-${concern.kind}-${index}`,
    }));
  }, [data?.concerns]);

  const { items, error: filterError } = useLocalFilter(indexed, query);
  const columns = useMemo(
    () => buildColumns(data?.concerns ?? []),
    [data?.concerns],
  );

  if (!data && !loading) {
    return (
      <Alert type="error" showIcon title={error ?? "concerns unavailable"} />
    );
  }

  return (
    <Space orientation="vertical" size={16} style={{ width: "100%" }}>
      {error ? <Alert type="error" showIcon title={error} /> : null}
      {data ? <ConcernsSummary data={data} /> : null}
      <Card
        title="Open concerns"
        extra={
          data ? (
            <Tag>
              {items.length}/{data.concerns.length}
            </Tag>
          ) : null
        }
      >
        <Space orientation="vertical" size={12} style={{ width: "100%" }}>
          <div>
            <Input.Search
              allowClear
              value={query}
              onChange={(event) => onQueryChange(event.target.value)}
              onSearch={onQueryChange}
              placeholder="kind:debt source:/architect/ c-52f5"
              aria-label="Search open concerns"
            />
            <Typography.Text
              type="secondary"
              style={{ display: "block", fontSize: 12, marginTop: 4 }}
            >
              {SEARCH_HELP}
            </Typography.Text>
            {filterError ? (
              <Alert
                type="error"
                showIcon
                title={filterError}
                style={{ marginTop: 8 }}
              />
            ) : null}
          </div>
          <VirtualScrollTableRefContext.Provider value={tableRef}>
            <Table<ConcernRow>
              ref={tableRef}
              rowKey="rowKey"
              columns={columns}
              dataSource={items}
              loading={loading && !data}
              virtual
              size="small"
              pagination={false}
              scroll={{ x: 1180, y: 560 }}
              components={TABLE_COMPONENTS}
              locale={{
                emptyText: <Empty description="No matching open concerns." />,
              }}
            />
          </VirtualScrollTableRefContext.Provider>
        </Space>
      </Card>
    </Space>
  );
}

/** Fetches and renders the open concerns page. */
export function ConcernsPage() {
  const { data, error, loading } = useApi<ConcernsView>("/api/concerns", {
    pollMs: 10_000,
  });
  const [query, setQuery] = useState("");
  return (
    <ConcernsContent
      data={data}
      error={error}
      loading={loading}
      query={query}
      onQueryChange={setQuery}
    />
  );
}
