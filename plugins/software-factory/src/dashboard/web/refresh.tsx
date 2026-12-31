/** Shared manual-refresh signal so the header button reloads the active page too. */

import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useMemo,
  useState,
} from "react";

interface RefreshContextValue {
  tick: number;
  trigger: () => void;
}

const RefreshContext = createContext<RefreshContextValue>({
  tick: 0,
  trigger: () => {},
});

/** Broadcasts manual refresh clicks to every mounted `useApi` subscriber. */
export function RefreshProvider({ children }: { children: ReactNode }) {
  const [tick, setTick] = useState(0);
  const trigger = useCallback(() => setTick((value) => value + 1), []);
  const value = useMemo(() => ({ tick, trigger }), [tick, trigger]);
  return (
    <RefreshContext.Provider value={value}>{children}</RefreshContext.Provider>
  );
}

/** Current manual-refresh generation counter. */
export function useRefreshTick(): number {
  return useContext(RefreshContext).tick;
}

/** Triggers an immediate reload of `/api/status` and all open-page queries. */
export function useTriggerRefresh(): () => void {
  return useContext(RefreshContext).trigger;
}
