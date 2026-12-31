import { createElement, lazy, type ComponentType } from "react";

export class RouteLoadError extends Error {
  readonly reset: () => void;

  constructor(cause: unknown, reset: () => void) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "RouteLoadError";
    this.reset = reset;
  }
}

// React.lazy caches rejections as well as successful imports. Wait until the
// boundary catches the error before replacing the failed type so React's own
// render retries cannot trigger a loop of imports.
export function retryableLazy<P extends object>(
  load: () => Promise<{ default: ComponentType<P> }>,
) {
  function makeLazy() {
    const page = lazy(async () => {
      try {
        return await load();
      } catch (error) {
        throw new RouteLoadError(error, () => {
          if (current === page) current = makeLazy();
        });
      }
    });
    return page;
  }

  let current = makeLazy();
  return function RetryablePage(props: P) {
    return createElement(current, props);
  };
}
