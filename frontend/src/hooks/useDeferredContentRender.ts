import { startTransition, useEffect, useState } from "react";

// Keep heavy lists out of the sidebar's flushSync commit. Schedule them as
// soon as the shell mounts, without forcing two empty animation frames.
export function useDeferredContentRender() {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    startTransition(() => setVisible(true));
  }, []);
  return visible;
}
