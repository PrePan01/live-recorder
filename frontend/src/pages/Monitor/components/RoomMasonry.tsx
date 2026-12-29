import { useLayoutEffect, useRef, type ReactNode } from "react";
import { layoutRoomMasonry } from "../../../utils/room/roomMasonry";

const gap = 16;
const rowGap = 20;

function observeMasonry(container: HTMLDivElement) {
  let items: HTMLElement[] = [];
  let columns = 0;
  let width = 0;
  let assignments: number[] = [];
  let lanes: HTMLElement[][] = [];
  let bottoms: number[] = [];
  const entries = new Map<
    HTMLElement,
    { column: number; index: number; height: number; top: number }
  >();

  function setHeight() {
    const height = items.length ? Math.max(...bottoms) : 0;
    if (container.style.height !== `${height}px`)
      container.style.height = `${height}px`;
  }

  function layout(next: HTMLElement[]) {
    const count =
      Number(
        getComputedStyle(container).getPropertyValue("--lr-masonry-columns"),
      ) || 1;
    const size = (container.clientWidth - (count - 1) * gap) / count;
    const append =
      columns === count &&
      items.length <= next.length &&
      items.every((node, i) => node === next[i]);
    if (append && items.length === next.length && size === width) return;

    const keep = new Set(next);
    for (const node of items) if (!keep.has(node)) observer.unobserve(node);
    for (const node of next) {
      if (!entries.has(node)) observer.observe(node, { box: "border-box" });
      if (width !== size || !entries.has(node)) node.style.width = `${size}px`;
    }
    // An append may coincide with a tag or warning changing an old item's
    // height before its observer fires. Use current geometry for assignment.
    const heights = next.map((node) => node.offsetHeight);
    const result = layoutRoomMasonry(
      heights,
      count,
      size,
      gap,
      rowGap,
      append ? assignments : [],
    );
    items = next;
    columns = count;
    width = size;
    assignments = result.columnAssignments;
    lanes = Array.from({ length: count }, () => []);
    bottoms = Array(count).fill(0);
    entries.clear();
    items.forEach((node, i) => {
      const { left, top } = result.positions[i];
      const column = assignments[i];
      entries.set(node, {
        column,
        index: lanes[column].length,
        top,
        height: heights[i],
      });
      lanes[column].push(node);
      bottoms[column] = top + heights[i];
      if (node.style.left !== `${left}px`) node.style.left = `${left}px`;
      if (node.style.top !== `${top}px`) node.style.top = `${top}px`;
    });
    setHeight();
  }

  const resize = () => layout(items);
  let frame: number | undefined;
  const pending = new Set<HTMLElement>();
  function flush() {
    frame = undefined;
    if (pending.delete(container)) resize();
    // Read border-box heights before writing positions. A changed height only
    // affects the following siblings in the same column.
    const starts = new Map<number, number>();
    for (const node of pending) {
      const entry = entries.get(node);
      if (!entry) continue;
      const height = node.offsetHeight;
      if (height === entry.height) continue;
      entry.height = height;
      starts.set(
        entry.column,
        Math.min(starts.get(entry.column) ?? Infinity, entry.index),
      );
    }
    pending.clear();
    for (const [column, start] of starts) {
      const lane = lanes[column];
      let top = entries.get(lane[start])!.top;
      for (let i = start; i < lane.length; i++) {
        const node = lane[i];
        const entry = entries.get(node)!;
        if (top !== entry.top) {
          node.style.top = `${top}px`;
          entry.top = top;
        }
        top += entry.height + rowGap;
      }
      bottoms[column] = top - rowGap;
    }
    if (starts.size) setHeight();
  }
  // Container height is itself observed. Write outside the observer callback
  // to avoid a resize loop, coalescing all notifications from the frame.
  const observer = new ResizeObserver((changes) => {
    for (const change of changes) pending.add(change.target as HTMLElement);
    frame ??= requestAnimationFrame(flush);
  });
  observer.observe(container);
  window.addEventListener("resize", resize);
  return {
    sync() {
      const children = container.children;
      if (
        children.length === items.length &&
        items.every((node, i) => node === children[i])
      )
        return;
      layout(Array.from(children) as HTMLElement[]);
    },
    close() {
      if (frame !== undefined) cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener("resize", resize);
    },
  };
}

export default function RoomMasonry({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const layout = useRef<ReturnType<typeof observeMasonry> | null>(null);
  useLayoutEffect(() => {
    const current = observeMasonry(ref.current!);
    layout.current = current;
    return () => current.close();
  }, []);
  useLayoutEffect(() => layout.current?.sync(), [children]);
  return (
    <div ref={ref} className="lr-room-masonry">
      {children}
    </div>
  );
}
