/** Dashboard SPA root: Ant Design shell, navigation, theme toggle and hash routes. */

import {
  AlertOutlined,
  BarChartOutlined,
  DashboardOutlined,
  FileTextOutlined,
  MessageOutlined,
  MoonOutlined,
  ReadOutlined,
  ReloadOutlined,
  RobotOutlined,
  SunOutlined,
  UnorderedListOutlined,
} from "@ant-design/icons";
import {
  Button,
  Layout,
  Menu,
  type MenuProps,
  Result,
  Space,
  Tag,
  Typography,
  theme,
} from "antd";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import type { StatusDocument } from "../../kernel/status-types.js";
import { AgentsPage } from "./agents-page.js";
import { routeSegments, useApi, useHashRoute } from "./client.js";
import { formatTime } from "./components.js";
import { ConcernsPage } from "./concerns-page.js";
import { MetricsPage } from "./metrics-page.js";
import { OverviewPage } from "./overview-page.js";
import { RecordDetailPage, RecordsPage } from "./record-detail-page.js";
import { RefreshProvider, useTriggerRefresh } from "./refresh.js";
import { ReportsPage } from "./reports-page.js";
import { TaskDetailPage } from "./task-detail-page.js";
import { TasksPage } from "./tasks-page.js";
import { DashboardThemeProvider, useThemeMode } from "./theme.js";
import { TranscriptDetailPage, TranscriptsPage } from "./transcripts-page.js";
import { SteersPage } from "./triage-pages.js";

const NAV_ITEMS = [
  {
    key: "overview",
    label: "Overview",
    href: "#/",
    icon: <DashboardOutlined />,
  },
  {
    key: "tasks",
    label: "Tasks",
    href: "#/tasks",
    icon: <UnorderedListOutlined />,
  },
  { key: "agents", label: "Agents", href: "#/agents", icon: <RobotOutlined /> },
  {
    key: "transcripts",
    label: "Transcripts",
    href: "#/transcripts",
    icon: <FileTextOutlined />,
  },
  {
    key: "metrics",
    label: "Metrics",
    href: "#/metrics",
    icon: <BarChartOutlined />,
  },
  {
    key: "reports",
    label: "Reports",
    href: "#/reports",
    icon: <ReadOutlined />,
  },
  {
    key: "concerns",
    label: "Concerns",
    href: "#/concerns",
    icon: <AlertOutlined />,
  },
  {
    key: "steers",
    label: "Steers",
    href: "#/steers",
    icon: <MessageOutlined />,
  },
] as const;

const STATUS_COLORS: Record<string, string> = {
  active: "processing",
  running: "processing",
  idle: "default",
  stopped: "warning",
  done: "success",
  completed: "success",
  failed: "error",
  error: "error",
};

function DashboardHeader({
  active,
  onNavigate,
}: {
  active: string;
  onNavigate: (to: string) => void;
}) {
  const { data: status, error } = useApi<StatusDocument>("/api/status", {
    pollMs: 5_000,
  });
  const triggerRefresh = useTriggerRefresh();
  const { mode, toggle } = useThemeMode();
  const { token } = theme.useToken();

  const menuItems: MenuProps["items"] = NAV_ITEMS.map((item) => ({
    key: item.key,
    icon: item.icon,
    label: (
      <a
        href={item.href}
        tabIndex={-1}
        onClick={(event) => {
          event.preventDefault();
          onNavigate(item.href.slice(1));
        }}
      >
        {item.label}
      </a>
    ),
  }));

  return (
    <Layout.Header
      className="antd-shell-header"
      style={{
        borderBottom: `1px solid ${token.colorBorderSecondary}`,
        lineHeight: "normal",
      }}
    >
      <div className="antd-shell-header-inner">
        <div className="antd-shell-top">
          <div className="antd-shell-title">
            <Typography.Text
              type="secondary"
              style={{
                fontSize: 11,
                fontWeight: 600,
                letterSpacing: "0.1em",
                textTransform: "uppercase",
              }}
            >
              Software Factory · read-only goal dashboard
            </Typography.Text>
            <Typography.Title level={3} style={{ margin: "2px 0 4px" }}>
              {status?.goal ?? "Factory Dashboard"}
            </Typography.Title>
            <Space size={6} wrap>
              {status?.status ? (
                <Tag color={STATUS_COLORS[status.status] ?? "default"}>
                  {status.status}
                </Tag>
              ) : null}
              {status?.stop ? (
                <Tag color="warning">
                  stopped: {status.stop.reason}
                  {status.stop.cause ? ` — ${status.stop.cause}` : ""}
                </Tag>
              ) : null}
              <Tag>iteration {status?.iteration ?? 0}</Tag>
              {status?.updatedAt ? (
                <Typography.Text type="secondary" style={{ fontSize: 12 }}>
                  updated {formatTime(status.updatedAt)}
                </Typography.Text>
              ) : null}
              {error && status === null ? (
                <Typography.Text type="danger" style={{ fontSize: 12 }}>
                  {error}
                </Typography.Text>
              ) : null}
            </Space>
          </div>
          <Space size={8}>
            <Button
              icon={mode === "dark" ? <SunOutlined /> : <MoonOutlined />}
              onClick={toggle}
              aria-label={
                mode === "dark"
                  ? "Switch to light theme"
                  : "Switch to dark theme"
              }
            >
              {mode === "dark" ? "Light" : "Dark"}
            </Button>
            <Button icon={<ReloadOutlined />} onClick={triggerRefresh}>
              Refresh
            </Button>
          </Space>
        </div>
        <nav aria-label="Dashboard sections">
          <Menu
            mode="horizontal"
            selectedKeys={[active]}
            items={menuItems}
            style={{ borderBottom: "none", background: "transparent" }}
            onClick={({ key }) => {
              const target = NAV_ITEMS.find((item) => item.key === key);
              if (target) onNavigate(target.href.slice(1));
            }}
          />
        </nav>
      </div>
    </Layout.Header>
  );
}

function hashQuery(path: string, key: string): string | undefined {
  const index = path.indexOf("?");
  if (index === -1) return undefined;
  return new URLSearchParams(path.slice(index + 1)).get(key) ?? undefined;
}

function resolveRoute(path: string, navigate: (to: string) => void) {
  const segments = routeSegments(path);
  const head = segments[0] ?? "";
  if (head === "tasks") {
    return {
      active: "tasks",
      content:
        segments[1] !== undefined ? (
          <TaskDetailPage key={segments[1]} slug={segments[1]} />
        ) : (
          <TasksPage
            onOpenTask={(slug) =>
              navigate(`/tasks/${encodeURIComponent(slug)}`)
            }
          />
        ),
    };
  }
  if (head === "agents") return { active: "agents", content: <AgentsPage /> };
  if (head === "transcripts") {
    const id = segments.slice(1).join("/");
    return {
      active: "transcripts",
      content:
        segments[1] !== undefined ? (
          <TranscriptDetailPage key={id} id={id} />
        ) : (
          <TranscriptsPage />
        ),
    };
  }
  if (head === "metrics")
    return { active: "metrics", content: <MetricsPage /> };
  if (head === "concerns") {
    return {
      active: "concerns",
      content: <ConcernsPage initialQuery={hashQuery(path, "q") ?? ""} />,
    };
  }
  if (head === "reports")
    return { active: "reports", content: <ReportsPage /> };
  if (head === "steers") return { active: "steers", content: <SteersPage /> };
  if (head === "records") {
    return {
      active: "agents",
      content:
        segments[1] !== undefined ? (
          <RecordDetailPage key={segments[1]} id={segments[1]} />
        ) : (
          <RecordsPage />
        ),
    };
  }
  if (head !== "") {
    return {
      active: "",
      content: (
        <Result
          status="404"
          title="Not found"
          subTitle={
            <>
              Unknown dashboard route{" "}
              <Typography.Text code>{path}</Typography.Text>.
            </>
          }
          extra={
            <Button type="primary" href="#/">
              Return to overview
            </Button>
          }
        />
      ),
    };
  }
  return { active: "overview", content: <OverviewPage /> };
}

function DashboardShell() {
  const { path, navigate } = useHashRoute();
  const { active, content } = resolveRoute(path, navigate);
  return (
    <Layout className="antd-shell">
      <DashboardHeader active={active} onNavigate={navigate} />
      <Layout.Content className="antd-shell-content">
        <div className="antd-shell-inner">{content}</div>
      </Layout.Content>
      <Layout.Footer className="antd-shell-footer">
        <div className="antd-shell-inner">
          <Typography.Text type="secondary" style={{ fontSize: 12 }}>
            Read-only beside the kernel; assets are served locally and no
            request leaves this host. Data comes from the goal folder, records,
            session transcripts and metrics on disk.
          </Typography.Text>
        </div>
      </Layout.Footer>
    </Layout>
  );
}

const rootElement = document.getElementById("root");
if (rootElement === null) {
  throw new Error("dashboard root element is missing");
}
createRoot(rootElement).render(
  <StrictMode>
    <DashboardThemeProvider>
      <RefreshProvider>
        <DashboardShell />
      </RefreshProvider>
    </DashboardThemeProvider>
  </StrictMode>,
);
