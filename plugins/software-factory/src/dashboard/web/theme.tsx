/** Ant Design theme provider synced with document theme attributes for side-by-side styles. */

import { StyleProvider } from "@ant-design/cssinjs";
import { App as AntdApp, ConfigProvider, type ThemeConfig, theme } from "antd";
import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from "react";

export type ThemeMode = "light" | "dark";

const THEME_STORAGE_KEY = "factory-dashboard-theme";

interface ThemeContextValue {
  mode: ThemeMode;
  toggle: () => void;
}

const ThemeContext = createContext<ThemeContextValue>({
  mode: "light",
  toggle: () => {},
});

function readStoredTheme(): ThemeMode | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage.getItem(THEME_STORAGE_KEY);
    return raw === "light" || raw === "dark" ? raw : null;
  } catch (err) {
    console.warn("dashboard theme preference unavailable:", err);
    return null;
  }
}

function writeStoredTheme(mode: ThemeMode): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(THEME_STORAGE_KEY, mode);
  } catch (err) {
    console.warn("dashboard theme preference could not be saved:", err);
  }
}

function systemTheme(): ThemeMode {
  if (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches
  ) {
    return "dark";
  }
  return "light";
}

function applyDocumentTheme(mode: ThemeMode): void {
  if (typeof document === "undefined") return;
  document.documentElement.dataset.theme = mode;
  document.documentElement.style.colorScheme = mode;
}

/** Builds the Ant Design theme config for light or dark mode. */
export function dashboardThemeConfig(mode: ThemeMode): ThemeConfig {
  return {
    algorithm: mode === "dark" ? theme.darkAlgorithm : theme.defaultAlgorithm,
    token: {
      borderRadius: 6,
      colorPrimary: mode === "dark" ? "#5ea8ff" : "#1668dc",
      fontFamily:
        'system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif',
    },
    components: {
      Layout: {
        headerHeight: "auto",
        headerPadding: "12px 20px",
        headerBg: mode === "dark" ? "#141414" : "#ffffff",
        bodyBg: mode === "dark" ? "#0d1117" : "#f5f7fa",
        footerBg: mode === "dark" ? "#0d1117" : "#f5f7fa",
      },
      Menu: {
        horizontalItemBorderRadius: 6,
        activeBarHeight: 2,
      },
    },
  };
}

/** Provides Ant Design styling, light/dark theme switching and document theme attributes. */
export function DashboardThemeProvider({ children }: { children: ReactNode }) {
  const [stored, setStored] = useState<ThemeMode | null>(() =>
    readStoredTheme(),
  );
  const [system, setSystem] = useState<ThemeMode>(() => systemTheme());
  const mode: ThemeMode = stored ?? system;

  useEffect(() => {
    applyDocumentTheme(mode);
  }, [mode]);

  useEffect(() => {
    if (
      typeof window === "undefined" ||
      typeof window.matchMedia !== "function"
    ) {
      return;
    }
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const onChange = (event: MediaQueryListEvent) => {
      setSystem(event.matches ? "dark" : "light");
    };
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
  }, []);

  const toggle = useCallback(() => {
    const next: ThemeMode = (stored ?? system) === "dark" ? "light" : "dark";
    setStored(next);
    writeStoredTheme(next);
  }, [stored, system]);

  const value = useMemo(() => ({ mode, toggle }), [mode, toggle]);
  const themeConfig = useMemo(() => dashboardThemeConfig(mode), [mode]);

  return (
    <ThemeContext.Provider value={value}>
      <StyleProvider hashPriority="high">
        <ConfigProvider theme={themeConfig}>
          <AntdApp>{children}</AntdApp>
        </ConfigProvider>
      </StyleProvider>
    </ThemeContext.Provider>
  );
}

/** Reads the active light/dark mode and its toggle action. */
export function useThemeMode(): ThemeContextValue {
  return useContext(ThemeContext);
}
