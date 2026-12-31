/** Shared keyboard-accessible virtual scroll wrapper for Ant Design tables. */

import type { Table } from "antd";
import {
  type ComponentRef,
  createContext,
  forwardRef,
  type HTMLAttributes,
  type KeyboardEvent,
  type RefObject,
  type UIEvent,
  useContext,
} from "react";

const KEY_SCROLL_STEP_PX = 40;
const NEAR_BOTTOM_THRESHOLD_PX = 64;

export type VirtualTableHandle = Pick<ComponentRef<typeof Table>, "scrollTo">;

export interface VirtualTableContextValue {
  tableRef: RefObject<VirtualTableHandle | null>;
  ariaLabel: string;
  onScroll?: (event: UIEvent<HTMLElement>) => void;
}

export const VirtualTableContext =
  createContext<VirtualTableContextValue | null>(null);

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

/** True when a scroll container is within `thresholdPx` of its bottom edge. */
export function isScrollNearBottom(
  holder: Pick<HTMLElement, "scrollTop" | "scrollHeight" | "clientHeight">,
  thresholdPx = NEAR_BOTTOM_THRESHOLD_PX,
): boolean {
  const distance = holder.scrollHeight - holder.clientHeight - holder.scrollTop;
  return distance <= thresholdPx;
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
>(function FocusableVirtualHolder({ onKeyDown, onScroll, ...rest }, ref) {
  const ctx = useContext(VirtualTableContext);
  const tableRef = ctx?.tableRef ?? null;
  const ariaLabel = ctx?.ariaLabel ?? "Table rows";
  return (
    <section
      {...rest}
      ref={ref}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: scrollable virtual table body needs focus for keyboard scrolling
      tabIndex={0}
      aria-label={ariaLabel}
      onScroll={(event) => {
        onScroll?.(event);
        ctx?.onScroll?.(event);
      }}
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

/** Module-level components map so virtual scroll state survives re-renders. */
export const VIRTUAL_TABLE_COMPONENTS = {
  body: {
    wrapper: FocusableVirtualHolder,
  },
};
