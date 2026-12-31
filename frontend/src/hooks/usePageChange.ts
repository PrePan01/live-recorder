import { useEffectEvent, useLayoutEffect, useState } from "react";

type Page<T> = { items: T; current: number; pageSize: number; total: number };
type Scroll = { content: Element; start: number };
type Transition<T> = { scope: unknown; page: Page<T>; scroll: Scroll | null };

export function usePageChange<T>(
  change: (page: number, size: number) => void,
  page: Page<T>,
  { loading = false, scope }: { loading?: boolean; scope?: unknown } = {},
) {
  const [transition, setTransition] = useState<Transition<T> | null>(null);
  const active = transition?.scope === scope ? transition : null;
  const scroll = active?.scroll;
  const pending = !!scroll || loading;
  const visible = active && pending ? active.page : page;
  if (transition && (!active || !pending)) setTransition(null);

  const finishScroll = useEffectEvent((completed: Scroll) => {
    if (active && active.scroll === completed) {
      setTransition(loading ? { ...active, scroll: null } : null);
    }
  });

  useLayoutEffect(() => {
    if (!scroll) return;
    const animation = scroll;
    const started = performance.now();
    let frame = requestAnimationFrame(step);
    function step(now: number) {
      const remaining = Math.max(0, 1 - Math.max(0, now - started) / 240);
      animation.content.scrollTop = Math.round(
        animation.start * remaining ** 3,
      );
      if (remaining > 0) frame = requestAnimationFrame(step);
      else finishScroll(animation);
    }
    return () => cancelAnimationFrame(frame);
  }, [scroll]);

  function onChange(next: number, size: number) {
    const content = document.querySelector(".lr-app-content");
    const focused = document.activeElement;
    if (
      size !== visible.pageSize &&
      focused instanceof HTMLInputElement &&
      focused.closest(".ant-pagination") &&
      content?.contains(focused)
    ) {
      focused.blur();
    }
    const start = content?.scrollTop ?? 0;
    const animate =
      start > 0 &&
      !window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (content && !animate) content.scrollTop = 0;
    setTransition({
      scope,
      page: visible,
      scroll: content && animate ? { content, start } : null,
    });
    change(next, size);
  }

  const { items, ...pagination } = visible;
  return {
    visible: items,
    pagination: { ...pagination, onChange },
    pending,
    spinner: { spinning: loading && !scroll, delay: active ? 150 : 0 },
  };
}
