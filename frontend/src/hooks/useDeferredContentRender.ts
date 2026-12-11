// 适当延后组件渲染
import { startTransition, useEffect, useState } from "react";

export function useDeferredContentRender() {
  const [canRenderContent, setCanRenderContent] = useState(false);

  useEffect(() => {
    // Give the browser a chance to paint the heading and controls before rendering the list.
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() =>
        startTransition(() => setCanRenderContent(true)),
      );
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  return canRenderContent;
}
