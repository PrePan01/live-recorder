import {
  createElement,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { flushSync } from "react-dom";
import type { ColumnsType } from "antd/es/table";
import { useResizableColumns } from "../../../hooks/useResizableColumns";
import {
  historyLayout,
  fitTitleColumn,
} from "../../../utils/recording/historyLayout";
import { historyMotion } from "./historyMotion";

export function useHistoryLayout() {
  const ref = useRef<HTMLDivElement>(null);
  const [layout, setLayout] = useState(() => historyLayout(Infinity));
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const motion = historyMotion(node);
    const wall = node.classList.contains("lr-history-wall");
    let current: typeof layout | undefined;
    let wrapped = false;
    function update(width: number, fast = false) {
      if (!node || width <= 0) {
        current = undefined;
        motion.cancel();
        return;
      }
      const target = historyLayout(width);
      const next = wall && !target.time ? historyLayout(0) : target;
      // Search fields, four 90px buttons, gaps and toolbar padding.
      const wrap = !wall && width < 486 + 4 * 90 + 4 * 8 + 24;
      if (next === current && wrapped === wrap) return;
      const first = !current;
      const tableChanged = current !== next;
      const toolbarChanged = wrapped !== wrap;
      current = next;
      wrapped = wrap;
      if (first || fast) {
        node.toggleAttribute("data-history-wrap", wrap);
        setLayout(next);
        return;
      }
      motion.change(toolbarChanged, tableChanged, () => {
        node.toggleAttribute("data-history-wrap", wrap);
        // The resize callback runs outside React. Commit before the next paint
        // so the new positions never flash before the inverse transforms.
        if (tableChanged) flushSync(() => setLayout(next));
      });
    }
    let width = node.clientWidth;
    let frame = 0;
    let fast = false;
    let lastResize = -Infinity;
    update(width);
    // Wrapping the toolbar changes this container's height. Even a fast
    // resize must defer DOM writes until ResizeObserver finishes delivery.
    const observer = new ResizeObserver(([entry]) => {
      if (width === entry.contentRect.width) return;
      // During a fast drag, follow the pointer without measuring cells or
      // forcing a synchronous React commit at each intermediate breakpoint.
      const now = performance.now();
      const elapsed = now - lastResize;
      lastResize = now;
      fast =
        elapsed < 160 &&
        Math.abs(entry.contentRect.width - width) > elapsed * 0.35;
      width = entry.contentRect.width;
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (fast) motion.cancel();
        update(width, fast);
      });
    });
    observer.observe(node);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      motion.destroy();
    };
  }, []);
  return { ref, layout };
}

export function useHistoryColumns<T>(
  columns: ColumnsType<T>,
  key: string,
  inset = 0,
) {
  const fitted = useMemo(
    () =>
      fitTitleColumn(columns, inset).map((column, index) => ({
        ...column,
        title:
          typeof column.title === "function"
            ? column.title
            : createElement(
                "span",
                {
                  className: "lr-history-heading",
                  "data-history-heading": column.key ?? index,
                },
                column.title,
              ),
      })),
    [columns, inset],
  );
  return useResizableColumns(fitted, key);
}
