import { useEffect, useEffectEvent, useRef } from "react";
import { useBlocker } from "react-router-dom";

export function useSettingsLeaveGuard(
  hasUnsaved: () => boolean,
  prepareLeave: () => Promise<boolean>,
) {
  const requestLeave = useEffectEvent(prepareLeave);
  const decision = useRef<Promise<boolean> | null>(null);
  const target = useRef<string | null>(null);
  const blocker = useBlocker(({ currentLocation, nextLocation }) => {
    if (currentLocation.pathname === nextLocation.pathname) return false;
    // A second click may arrive before React commits the new blocker.
    if (!decision.current && !hasUnsaved()) return false;
    target.current = nextLocation.key;
    return true;
  });

  useEffect(() => {
    if (blocker.state !== "blocked") {
      decision.current = null;
      return;
    }
    // Share one flush/dialog. Only the latest blocked destination may use it.
    let active = true;
    decision.current ??= requestLeave().catch(() => false);
    void decision.current.then((leave) => {
      if (!active || target.current !== blocker.location.key) return;
      if (leave) blocker.proceed();
      else blocker.reset();
    });
    return () => { active = false; };
  }, [blocker]);
}
