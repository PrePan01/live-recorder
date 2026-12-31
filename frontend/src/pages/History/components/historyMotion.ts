import { flipFrames, type Box, type Move } from "./historyFlip";

type Part = { element: HTMLElement; box: Box; text?: string };
type Parts = Map<string, Part>;
type Frame = { toolbar: Parts; tables: Map<HTMLElement, Parts> };
const easing = "cubic-bezier(0.22, 1, 0.36, 1)";

function add(parts: Parts, key: string, element: HTMLElement | null) {
  if (!element) return;
  const box = element.getBoundingClientRect();
  if (box.height && box.width)
    parts.set(key, {
      element,
      box,
      text: key.startsWith("head:") ? element.textContent : undefined,
    });
}

// Use semantic roles, not cell indices: time and state can move to another td.
const selectors = {
  check: ".ant-checkbox-wrapper",
  identity: ".lr-history-identity",
  time: ".lr-history-times, .lr-history-wall-time",
  duration: ".lr-history-duration",
  spec: ".lr-history-spec",
  state: ".lr-history-status, .lr-history-light",
  chat: ".lr-history-chat",
  upload: ".lr-history-upload",
  play: ".lr-history-play",
  icon: ".lr-history-play > .ant-btn-icon",
  label: ".lr-history-play > span:last-child",
  actions: ".lr-history-controls > div",
};

function capture(
  root: HTMLElement,
  toolbarChanged: boolean,
  tableChanged: boolean,
): Frame {
  const toolbar: Parts = new Map();
  const tables = new Map<HTMLElement, Parts>();
  if (toolbarChanged) {
    const bar = root.querySelector<HTMLElement>(".lr-history-filters");
    if (bar && bar.getBoundingClientRect().bottom > 0) {
      add(toolbar, "batch", bar.querySelector(".lr-history-batch"));
      const search = bar.querySelector<HTMLElement>(".lr-history-search");
      if (search)
        toolbar.set("search", {
          element: search,
          box: search.getBoundingClientRect(),
          text: getComputedStyle(search).gridTemplateColumns,
        });
      add(toolbar, "list", bar.nextElementSibling as HTMLElement | null);
    }
  }
  if (!tableChanged) return { toolbar, tables };
  const bottom = window.innerHeight + 120;
  for (const table of root.querySelectorAll<HTMLElement>(".lr-history-list")) {
    const bounds = table.getBoundingClientRect();
    if (!bounds.height || bounds.bottom < 0 || bounds.top > bottom) continue;
    const parts: Parts = new Map();
    tables.set(table, parts);
    const cells =
      table.querySelector<HTMLTableRowElement>(".ant-table-row")?.cells;
    for (const heading of table.querySelectorAll<HTMLElement>(
      "[data-history-heading]",
    )) {
      const key = "head:" + heading.dataset.historyHeading;
      add(parts, key, heading);
      // Ant measures its separate sticky header one frame after the body.
      const th = heading.closest("th");
      const cell = th && cells?.[th.cellIndex];
      const part = parts.get(key);
      if (part && cell) {
        const { left, top, width, height } = part.box;
        part.box = {
          left:
            left +
            cell.getBoundingClientRect().left -
            th.getBoundingClientRect().left,
          top,
          width,
          height,
        };
      }
    }
    for (const row of table.querySelectorAll<HTMLElement>(
      ".ant-table-row[data-row-key]",
    )) {
      const box = row.getBoundingClientRect();
      if (box.top > bottom) break;
      if (box.bottom < -120 || !box.height) continue;
      const key = "row:" + row.dataset.rowKey;
      parts.set(key, { element: row, box });
      for (const [name, selector] of Object.entries(selectors)) {
        add(parts, name + ":" + key, row.querySelector(selector));
      }
      if (row.nextElementSibling?.matches(".ant-table-expanded-row")) {
        add(parts, "warning:" + key, row.nextElementSibling as HTMLElement);
      }
    }
  }
  return { toolbar, tables };
}

export function historyMotion(root: HTMLElement) {
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  const active = new Set<Animation>();
  let last = -Infinity;
  function cancel() {
    for (const animation of active) animation.cancel();
    active.clear();
  }
  function run(node: HTMLElement, frames: Keyframe[], duration: number) {
    if (!frames.length) return;
    const animation = node.animate(frames, { duration, easing });
    active.add(animation);
    animation.onfinish = animation.oncancel = () => active.delete(animation);
  }

  function playTable(before: Parts, after: Parts, duration: number) {
    const parents = new Map<string, Move>();
    for (const [key, { element, box: to }] of after) {
      const old = before.get(key);
      if (!old) {
        if (key.startsWith("head:"))
          run(element, [{ opacity: 0 }, { opacity: 1 }], 140);
        continue;
      }
      const from = old.box;
      const role = key.slice(0, key.indexOf(":"));
      const rowKey = key.slice(role.length + 1);
      const move: Move = { from, to };
      let parent: Move | undefined;
      if (role === "row") {
        move.resizeY = from.height !== to.height;
        parents.set(key, move);
      } else if (role !== "head" && role !== "warning") {
        parent = parents.get(rowKey);
        if (role === "play") {
          move.resizeX = from.width !== to.width;
          move.resizeY = from.height !== to.height;
          parents.set(key, move);
        } else if (role === "icon" || role === "label") {
          parent = parents.get("play:" + rowKey);
          if (parent?.resizeX) {
            // Keep the glyph and label together around the moving centre.
            move.from = {
              ...to,
              left:
                to.left +
                parent.from.left -
                parent.to.left +
                (parent.from.width - parent.to.width) / 2,
              top:
                to.top +
                parent.from.top -
                parent.to.top +
                (parent.from.height - parent.to.height) / 2,
            };
          }
        }
      }
      if (role === "identity" && to.width > from.width + 1) {
        run(
          element,
          [
            { clipPath: `inset(0 ${to.width - from.width}px 0 0)` },
            { clipPath: "inset(0 0px 0 0)" },
          ],
          duration,
        );
      }
      const relocate =
        ((role === "time" || role === "state") && old.element !== element) ||
        (role === "actions" && Math.abs(from.left - to.left) > 12) ||
        (role === "head" && old.text !== element.textContent);
      // Reflowed labels must not travel across other text.
      if (relocate) {
        move.from = {
          ...to,
          left: to.left + Math.sign(from.left - to.left) * 6,
          top: to.top + (parent ? parent.from.top - parent.to.top : 0),
        };
        run(
          element,
          [{ opacity: 0 }, { opacity: 0, offset: 0.55 }, { opacity: 1 }],
          duration,
        );
      }
      run(element, flipFrames(move, parent), duration);
    }
  }

  // Only called on a breakpoint crossing. Read all old boxes before React
  // commits, then all target boxes before starting any animation.
  function change(toolbar: boolean, table: boolean, commit: () => void) {
    const now = performance.now();
    const rapid = now - last < 100;
    last = now;
    if (
      rapid ||
      reduced.matches ||
      document.hidden ||
      !root.animate ||
      document.body.style.cursor === "col-resize" ||
      root.querySelector(".lr-history-title-cell input")
    ) {
      cancel();
      commit();
      return;
    }
    const before = capture(root, toolbar, table);
    cancel();
    commit();
    const after = capture(root, toolbar, table);
    const duration = toolbar ? 220 : 240;
    for (const [key, { element, box: to, text }] of after.toolbar) {
      const from = before.toolbar.get(key)?.box;
      if (!from || (key === "list" && table)) continue;
      if (key === "search") {
        const previous = before.toolbar.get(key)?.text;
        if (previous && text)
          run(
            element,
            [{ gridTemplateColumns: previous }, { gridTemplateColumns: text }],
            duration,
          );
      } else if (key === "batch") {
        const dy = Math.sign(from.top - to.top) * 10;
        run(
          element,
          [
            { transform: `translateY(${dy}px)`, opacity: 0 },
            { opacity: 0, offset: 0.45 },
            { transform: "none", opacity: 1 },
          ],
          duration,
        );
      } else {
        run(element, flipFrames({ from, to }), duration);
      }
    }
    for (const [table, parts] of after.tables) {
      const previous = before.tables.get(table);
      if (previous) playTable(previous, parts, duration);
    }
  }

  function onPointer(event: PointerEvent) {
    if (event.target instanceof Element && event.target.closest("th")) cancel();
  }
  reduced.addEventListener("change", cancel);
  root.addEventListener("pointerdown", onPointer, true);
  root.addEventListener("scroll", cancel, true);
  return {
    change,
    cancel,
    destroy() {
      cancel();
      reduced.removeEventListener("change", cancel);
      root.removeEventListener("pointerdown", onPointer, true);
      root.removeEventListener("scroll", cancel, true);
    },
  };
}
