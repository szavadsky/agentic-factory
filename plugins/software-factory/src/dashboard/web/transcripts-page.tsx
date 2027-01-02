/** Transcripts list and virtualized live-tail viewer built on Ant Design. */

import { ReloadOutlined, VerticalAlignBottomOutlined } from "@ant-design/icons";
import {
  Alert,
  Button,
  Card,
  Drawer,
  Empty,
  Select,
  Space,
  Spin,
  Switch,
  Table,
  type TableColumnsType,
  Tag,
  Typography,
} from "antd";
import {
  type ComponentRef,
  type UIEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type {
  TranscriptDetail,
  TranscriptLine,
  TranscriptListView,
  TranscriptSummary,
} from "../view-types.js";
import { apiUrl, useApi, useDebounced } from "./client.js";
import {
  RecordLink,
  TaskLink,
  TranscriptLink,
  formatBytes,
  formatTime,
} from "./components.js";
import { QuerySearchInput, distinctFilterOptions } from "./toolkit.js";
import {
  VIRTUAL_TABLE_COMPONENTS,
  VirtualTableContext,
  isScrollNearBottom,
} from "./virtual-table.js";

const TAIL_LINE_OPTIONS = [20, 50, 100, 200, 500, 1000].map((count) => ({
  label: String(count),
  value: count,
}));

export interface TailViewState {
  displayed: TranscriptDetail | null;
  pendingReloadFrom: TranscriptDetail | null | undefined;
}

function detailRequestKey(detail: TranscriptDetail): string {
  return JSON.stringify([
    detail.transcript.id,
    detail.requestedLines,
    detail.query ?? "",
  ]);
}

/** Keeps the viewed tail snapshot stable while reading back, resuming on follow. */
export function resolveDisplayedTail(
  prev: TailViewState,
  incoming: TranscriptDetail | null,
  followTail: boolean,
  reloadRequested = false,
): TailViewState {
  const pendingReloadFrom = reloadRequested ? incoming : prev.pendingReloadFrom;

  if (followTail) {
    return {
      displayed: incoming,
      pendingReloadFrom: undefined,
    };
  }

  if (incoming === null) {
    return {
      displayed: prev.displayed,
      pendingReloadFrom,
    };
  }

  const reloadSettled =
    pendingReloadFrom !== undefined && incoming !== pendingReloadFrom;
  const paramsChanged =
    prev.displayed !== null &&
    detailRequestKey(incoming) !== detailRequestKey(prev.displayed);

  if (prev.displayed === null || reloadSettled || paramsChanged) {
    return {
      displayed: incoming,
      pendingReloadFrom: undefined,
    };
  }

  return {
    displayed: prev.displayed,
    pendingReloadFrom,
  };
}

function buildTranscriptColumns(
  transcripts: readonly TranscriptSummary[],
): TableColumnsType<TranscriptSummary> {
  const harnessFilters = distinctFilterOptions(
    transcripts.map((entry) => entry.harness),
  );
  return [
    {
      title: "Session",
      dataIndex: "sessionId",
      key: "sessionId",
      width: 240,
      sorter: (a, b) => a.sessionId.localeCompare(b.sessionId),
      render: (sessionId: string, entry: TranscriptSummary) => (
        <TranscriptLink id={entry.id}>
          <Typography.Text code>{sessionId}</Typography.Text>
        </TranscriptLink>
      ),
    },
    {
      title: "Harness",
      dataIndex: "harness",
      key: "harness",
      width: 170,
      filters: harnessFilters,
      onFilter: (value, entry) => entry.harness === String(value),
      sorter: (a, b) => a.harness.localeCompare(b.harness),
      render: (harness: string, entry: TranscriptSummary) => (
        <>
          {harness}
          {entry.launchId ? (
            <Typography.Text type="secondary">
              {" "}
              · {entry.launchId}
            </Typography.Text>
          ) : null}
        </>
      ),
    },
    {
      title: "Task / step",
      key: "taskStep",
      width: 210,
      render: (_value, entry) => (
        <>
          {entry.taskSlug ? (
            <TaskLink slug={entry.taskSlug} />
          ) : (
            <Typography.Text type="secondary">goal</Typography.Text>
          )}
          {" · "}
          {entry.step ?? "—"}
        </>
      ),
    },
    {
      title: "Role",
      dataIndex: "alias",
      key: "alias",
      width: 130,
      render: (alias: string | undefined) => alias ?? "—",
    },
    {
      title: "Iteration",
      key: "iteration",
      width: 110,
      sorter: (a, b) => (a.iteration ?? -1) - (b.iteration ?? -1),
      render: (_value, entry) => (
        <>
          {entry.iteration ?? "—"}
          {entry.round !== undefined ? ` · r${entry.round}` : ""}
        </>
      ),
    },
    {
      title: "State",
      key: "state",
      width: 88,
      filters: [
        { text: "live", value: "live" },
        { text: "kept", value: "kept" },
      ],
      onFilter: (value, entry) =>
        (entry.live ? "live" : "kept") === String(value),
      sorter: (a, b) => Number(b.live) - Number(a.live),
      render: (_value, entry) =>
        entry.live ? (
          <Tag color="processing" style={{ marginInlineEnd: 0 }}>
            live
          </Tag>
        ) : (
          <Tag style={{ marginInlineEnd: 0 }}>kept</Tag>
        ),
    },
    {
      title: "Size",
      dataIndex: "sizeBytes",
      key: "sizeBytes",
      width: 110,
      sorter: (a, b) => a.sizeBytes - b.sizeBytes,
      render: (sizeBytes: number) => formatBytes(sizeBytes),
    },
    {
      title: "Updated",
      dataIndex: "mtimeMs",
      key: "mtimeMs",
      width: 180,
      sorter: (a, b) => a.mtimeMs - b.mtimeMs,
      render: (mtimeMs: number) => formatTime(mtimeMs),
    },
    {
      title: "Links",
      key: "links",
      width: 200,
      render: (_value, entry) => (
        <Space size={6} wrap>
          {entry.records.map((record) => (
            <RecordLink key={record.id} id={record.id}>
              {record.step}
            </RecordLink>
          ))}
        </Space>
      ),
    },
  ];
}

/** Pure Ant Design transcripts list view, also rendered in SSR tests. */
export function TranscriptsContent({
  data,
  error,
  loading,
  query,
  onQueryChange,
}: {
  data: TranscriptListView | null;
  error: string | null;
  loading: boolean;
  query: string;
  onQueryChange: (value: string) => void;
}) {
  const tableRef = useRef<ComponentRef<typeof Table>>(null);
  const columns = useMemo(
    () => buildTranscriptColumns(data?.transcripts ?? []),
    [data?.transcripts],
  );
  const tableContext = useMemo(
    () => ({ tableRef, ariaLabel: "Transcript rows" }),
    [],
  );

  return (
    <Card
      title="Transcripts"
      extra={data ? <Tag>{data.transcripts.length}</Tag> : null}
    >
      <Space orientation="vertical" size={12} style={{ width: "100%" }}>
        <QuerySearchInput
          value={query}
          onChange={onQueryChange}
          error={error}
          placeholder="harness:fake slug:dashboard-views step:implement"
          ariaLabel="Search transcripts"
        />
        <VirtualTableContext.Provider value={tableContext}>
          <Table<TranscriptSummary>
            ref={tableRef}
            rowKey="id"
            columns={columns}
            dataSource={data?.transcripts ?? []}
            loading={loading && !data}
            virtual
            size="small"
            pagination={false}
            scroll={{ x: 1438, y: 560 }}
            components={VIRTUAL_TABLE_COMPONENTS}
            locale={{
              emptyText: (
                <Empty description="No transcripts match this search." />
              ),
            }}
          />
        </VirtualTableContext.Provider>
      </Space>
    </Card>
  );
}

/** Fetches and renders the transcripts list page. */
export function TranscriptsPage() {
  const [query, setQuery] = useState("");
  const debounced = useDebounced(query, 200);
  const { data, error, loading } = useApi<TranscriptListView>(
    apiUrl("/api/transcripts", debounced),
    { pollMs: 5_000 },
  );
  return (
    <TranscriptsContent
      data={data}
      error={error}
      loading={loading}
      query={query}
      onQueryChange={setQuery}
    />
  );
}

function buildLineColumns(
  onInspect: (line: TranscriptLine) => void,
): TableColumnsType<TranscriptLine> {
  return [
    {
      title: "#",
      dataIndex: "index",
      key: "index",
      width: 68,
      render: (index: number) => (
        <Typography.Text type="secondary">#{index + 1}</Typography.Text>
      ),
    },
    {
      title: "Kind",
      dataIndex: "kind",
      key: "kind",
      width: 170,
      render: (kind: string) => (
        <Tag style={{ marginInlineEnd: 0 }}>{kind}</Tag>
      ),
    },
    {
      title: "Role",
      dataIndex: "role",
      key: "role",
      width: 96,
      render: (role: string | undefined) =>
        role ? (
          <Tag color="blue" style={{ marginInlineEnd: 0 }}>
            {role}
          </Tag>
        ) : (
          <Typography.Text type="secondary">—</Typography.Text>
        ),
    },
    {
      title: "Method / Time",
      key: "methodTime",
      width: 210,
      render: (_value, line) => (
        <Space size={6} wrap>
          {line.method ? (
            <Typography.Text code style={{ fontSize: 12 }}>
              {line.method}
            </Typography.Text>
          ) : null}
          {line.timestamp ? (
            <Typography.Text type="secondary" style={{ fontSize: 12 }}>
              {formatTime(line.timestamp)}
            </Typography.Text>
          ) : null}
        </Space>
      ),
    },
    {
      title: "Content",
      key: "content",
      width: 480,
      ellipsis: true,
      render: (_value, line) => (
        <Space size={6} style={{ maxWidth: "100%" }}>
          {line.truncated ? (
            <Tag color="warning" style={{ marginInlineEnd: 0 }}>
              truncated ({formatBytes(line.rawBytes)})
            </Tag>
          ) : null}
          <Typography.Text
            type={line.text ? undefined : "secondary"}
            ellipsis
            style={{ maxWidth: line.truncated ? 320 : 450 }}
          >
            {line.summary}
          </Typography.Text>
        </Space>
      ),
    },
    {
      title: "Frame",
      key: "frame",
      width: 90,
      render: (_value, line) => (
        <Button size="small" onClick={() => onInspect(line)}>
          Raw
        </Button>
      ),
    },
  ];
}

function TranscriptMeta({ transcript }: { transcript: TranscriptSummary }) {
  return (
    <Space orientation="vertical" size={4} style={{ width: "100%" }}>
      <Space size={6} wrap>
        <Tag style={{ marginInlineEnd: 0 }}>{transcript.harness}</Tag>
        {transcript.live ? (
          <Tag color="processing" style={{ marginInlineEnd: 0 }}>
            live
          </Tag>
        ) : (
          <Tag style={{ marginInlineEnd: 0 }}>kept</Tag>
        )}
        <Tag style={{ marginInlineEnd: 0 }}>
          {formatBytes(transcript.sizeBytes)}
        </Tag>
        <Tag style={{ marginInlineEnd: 0 }}>
          updated {formatTime(transcript.mtimeMs)}
        </Tag>
        {transcript.taskSlug ? (
          <TaskLink slug={transcript.taskSlug} />
        ) : (
          <Typography.Text type="secondary">goal turn</Typography.Text>
        )}
        {transcript.step ? <span>{transcript.step}</span> : null}
        {transcript.records.map((record) => (
          <RecordLink key={record.id} id={record.id}>
            {record.step} r{record.round}
          </RecordLink>
        ))}
      </Space>
      <Typography.Text type="secondary" style={{ fontSize: 12 }}>
        {transcript.path}
      </Typography.Text>
    </Space>
  );
}

function TranscriptFrameDrawer({
  line,
  onClose,
}: {
  line: TranscriptLine | null;
  onClose: () => void;
}) {
  return (
    <Drawer
      open={line !== null}
      onClose={onClose}
      size="large"
      title={line ? `Frame #${line.index + 1}` : "Frame"}
    >
      {line ? (
        <Space orientation="vertical" size={12} style={{ width: "100%" }}>
          <Space size={6} wrap>
            <Tag style={{ marginInlineEnd: 0 }}>{line.kind}</Tag>
            {line.role ? (
              <Tag color="blue" style={{ marginInlineEnd: 0 }}>
                {line.role}
              </Tag>
            ) : null}
            {line.method ? (
              <Typography.Text code>{line.method}</Typography.Text>
            ) : null}
            {line.timestamp ? (
              <Typography.Text type="secondary">
                {formatTime(line.timestamp)}
              </Typography.Text>
            ) : null}
            <Tag style={{ marginInlineEnd: 0 }}>
              {formatBytes(line.rawBytes)}
            </Tag>
            {line.truncated ? (
              <Tag color="warning" style={{ marginInlineEnd: 0 }}>
                truncated
              </Tag>
            ) : null}
          </Space>
          {line.text ? (
            <div>
              <Typography.Text strong>Text</Typography.Text>
              <pre className="antd-pre-block">{line.text}</pre>
            </div>
          ) : (
            <Typography.Text type="secondary">{line.summary}</Typography.Text>
          )}
          <div>
            <Typography.Text strong>Raw frame</Typography.Text>
            <pre className="antd-pre-block">{line.raw}</pre>
          </div>
        </Space>
      ) : null}
    </Drawer>
  );
}

function useDisplayedTail(
  data: TranscriptDetail | null,
  followTail: boolean,
  onReload: () => void,
) {
  const [tailView, setTailView] = useState<TailViewState>(() => ({
    displayed: data,
    pendingReloadFrom: undefined,
  }));
  const nextTailView = resolveDisplayedTail(tailView, data, followTail);
  if (
    nextTailView.displayed !== tailView.displayed ||
    nextTailView.pendingReloadFrom !== tailView.pendingReloadFrom
  ) {
    setTailView(nextTailView);
  }
  const displayedData = nextTailView.displayed;
  const hasNewerLiveData =
    !followTail &&
    data !== null &&
    displayedData !== null &&
    (data.fileBytes !== displayedData.fileBytes ||
      data.startOffset !== displayedData.startOffset);
  const handleReload = useCallback(() => {
    if (!followTail) {
      setTailView((prev) => resolveDisplayedTail(prev, data, false, true));
    }
    onReload();
  }, [data, followTail, onReload]);
  return { displayedData, hasNewerLiveData, handleReload };
}

function TranscriptTailMeta({ data }: { data: TranscriptDetail }) {
  return (
    <Typography.Text type="secondary" style={{ fontSize: 12 }}>
      {data.requestedLines} requested · {data.lines.length} shown ·{" "}
      {data.matched} matched · read {formatBytes(data.bytesRead)} of{" "}
      {formatBytes(data.fileBytes)} · window starts at byte {data.startOffset}
      {data.hasMoreBefore ? " · older lines exist before this window" : ""}
    </Typography.Text>
  );
}

function TranscriptTailControls({
  lines,
  onLinesChange,
  livePoll,
  onLivePollChange,
  followTail,
  onFollowTailChange,
  hasNewerLiveData,
}: {
  lines: number;
  onLinesChange: (value: number) => void;
  livePoll: boolean;
  onLivePollChange: (value: boolean) => void;
  followTail: boolean;
  onFollowTailChange: (value: boolean) => void;
  hasNewerLiveData: boolean;
}) {
  return (
    <Space size={16} wrap align="center">
      <Space size={8} align="center">
        <Typography.Text>Tail lines</Typography.Text>
        <Select<number>
          aria-label="Tail lines"
          value={lines}
          onChange={onLinesChange}
          options={TAIL_LINE_OPTIONS}
          style={{ width: 96 }}
        />
      </Space>
      <Space size={8} align="center">
        <Switch
          checked={livePoll}
          onChange={onLivePollChange}
          aria-label="Auto-refresh live tail"
        />
        <Typography.Text>auto-refresh live tail</Typography.Text>
      </Space>
      <Space size={8} align="center">
        <Switch
          checked={followTail}
          onChange={onFollowTailChange}
          aria-label="Follow tail"
        />
        <Typography.Text>follow tail</Typography.Text>
      </Space>
      {!followTail && livePoll ? (
        <Tag color="warning" style={{ marginInlineEnd: 0 }}>
          {hasNewerLiveData
            ? "scroll paused while reading earlier lines · new frames waiting"
            : "scroll paused while reading earlier lines"}
        </Tag>
      ) : null}
    </Space>
  );
}

/** Pure Ant Design transcript tail viewer, also rendered in SSR tests. */
export function TranscriptDetailContent({
  id,
  data,
  error,
  loading,
  lines,
  onLinesChange,
  query,
  onQueryChange,
  livePoll,
  onLivePollChange,
  followTail,
  onFollowTailChange,
  onReload,
}: {
  id: string;
  data: TranscriptDetail | null;
  error: string | null;
  loading: boolean;
  lines: number;
  onLinesChange: (value: number) => void;
  query: string;
  onQueryChange: (value: string) => void;
  livePoll: boolean;
  onLivePollChange: (value: boolean) => void;
  followTail: boolean;
  onFollowTailChange: (value: boolean) => void;
  onReload: () => void;
}) {
  const tableRef = useRef<ComponentRef<typeof Table>>(null);
  const [selectedLine, setSelectedLine] = useState<TranscriptLine | null>(null);
  const scopedData = data !== null && data.transcript.id === id ? data : null;
  const {
    displayedData: retainedData,
    hasNewerLiveData,
    handleReload,
  } = useDisplayedTail(scopedData, followTail, onReload);
  const displayedData =
    retainedData !== null && retainedData.transcript.id === id
      ? retainedData
      : null;
  const transcript = displayedData?.transcript ?? scopedData?.transcript;
  const lineItems = displayedData?.lines ?? [];
  const lineCount = lineItems.length;
  const liveLineCount = scopedData?.lines.length ?? 0;

  const jumpToLatest = useCallback(() => {
    onFollowTailChange(true);
    if (livePoll) onReload();
    if (followTail && liveLineCount > 0) {
      tableRef.current?.scrollTo({ index: liveLineCount - 1, align: "end" });
    }
  }, [followTail, liveLineCount, livePoll, onFollowTailChange, onReload]);

  useEffect(() => {
    if (!followTail || lineCount === 0) return;
    tableRef.current?.scrollTo({ index: lineCount - 1, align: "end" });
  }, [
    followTail,
    lineCount,
    displayedData?.fileBytes,
    displayedData?.startOffset,
  ]);

  const handleHolderScroll = useCallback(
    (event: UIEvent<HTMLElement>) => {
      const nearBottom = isScrollNearBottom(event.currentTarget);
      if (nearBottom !== followTail) {
        onFollowTailChange(nearBottom);
      }
    },
    [followTail, onFollowTailChange],
  );

  const columns = useMemo(
    () => buildLineColumns((line) => setSelectedLine(line)),
    [],
  );
  const tableContext = useMemo(
    () => ({
      tableRef,
      ariaLabel: "Transcript lines",
      onScroll: handleHolderScroll,
    }),
    [handleHolderScroll],
  );

  return (
    <Space orientation="vertical" size={12} style={{ width: "100%" }}>
      <Typography.Link href="#/transcripts">← Transcripts</Typography.Link>
      <Card
        title={transcript ? transcript.sessionId : "Transcript"}
        extra={
          <Space size={8}>
            <Button
              icon={<VerticalAlignBottomOutlined />}
              onClick={jumpToLatest}
              disabled={lineCount === 0 && liveLineCount === 0}
            >
              Jump to latest
            </Button>
            <Button icon={<ReloadOutlined />} onClick={handleReload}>
              Refresh
            </Button>
          </Space>
        }
      >
        <Space orientation="vertical" size={12} style={{ width: "100%" }}>
          {error ? <Alert type="error" showIcon title={error} /> : null}
          {transcript ? <TranscriptMeta transcript={transcript} /> : null}
          <TranscriptTailControls
            lines={lines}
            onLinesChange={onLinesChange}
            livePoll={livePoll}
            onLivePollChange={onLivePollChange}
            followTail={followTail}
            onFollowTailChange={onFollowTailChange}
            hasNewerLiveData={hasNewerLiveData}
          />
          <QuerySearchInput
            value={query}
            onChange={onQueryChange}
            placeholder="agent_message_chunk text:git /^implement$/"
            ariaLabel="Search loaded tail"
          />
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            Tail reads backwards in growing chunks and stops at {lines} complete
            lines; search filters those loaded lines. Raise the line count to
            inspect further back.
          </Typography.Text>
          {displayedData ? <TranscriptTailMeta data={displayedData} /> : null}
          {loading && !displayedData ? (
            <Spin description="Loading…">
              <div style={{ minHeight: 80 }} />
            </Spin>
          ) : (
            <VirtualTableContext.Provider value={tableContext}>
              <Table<TranscriptLine>
                ref={tableRef}
                rowKey="index"
                columns={columns}
                dataSource={lineItems}
                virtual
                size="small"
                pagination={false}
                scroll={{ x: 1114, y: 560 }}
                components={VIRTUAL_TABLE_COMPONENTS}
                onRow={(line) => ({
                  onClick: (event) => {
                    const target = event.target as HTMLElement | null;
                    if (target?.closest("button, a")) return;
                    setSelectedLine(line);
                  },
                  style: { cursor: "pointer" },
                })}
                locale={{
                  emptyText: (
                    <Empty
                      description={
                        displayedData && displayedData.requestedLines > 0
                          ? "No complete lines match in the loaded tail."
                          : "No complete lines found."
                      }
                    />
                  ),
                }}
              />
            </VirtualTableContext.Provider>
          )}
        </Space>
      </Card>
      <TranscriptFrameDrawer
        line={selectedLine}
        onClose={() => setSelectedLine(null)}
      />
    </Space>
  );
}

/** Fetches and renders one transcript's live tail viewer. */
export function TranscriptDetailPage({ id }: { id: string }) {
  const [lines, setLines] = useState(100);
  const [query, setQuery] = useState("");
  const [livePoll, setLivePoll] = useState(true);
  const [followTail, setFollowTail] = useState(true);
  const debounced = useDebounced(query, 250);
  const params = new URLSearchParams({ lines: String(lines) });
  if (debounced.trim() !== "") params.set("q", debounced.trim());
  const url = `/api/transcripts/${encodeURIComponent(id)}?${params.toString()}`;
  const { data, error, loading, reload } = useApi<TranscriptDetail>(url, {
    pollMs: livePoll ? 1_000 : undefined,
  });
  return (
    <TranscriptDetailContent
      id={id}
      data={data}
      error={error}
      loading={loading}
      lines={lines}
      onLinesChange={setLines}
      query={query}
      onQueryChange={setQuery}
      livePoll={livePoll}
      onLivePollChange={setLivePoll}
      followTail={followTail}
      onFollowTailChange={setFollowTail}
      onReload={reload}
    />
  );
}
