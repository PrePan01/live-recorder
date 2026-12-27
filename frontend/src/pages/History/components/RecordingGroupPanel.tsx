import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { LoadingOutlined, RightOutlined } from "@ant-design/icons";

type Phase = "closed" | "loading" | "open" | "closing";

const togglePhase: Record<Phase, Phase> = {
  closed: "loading",
  loading: "closed",
  open: "closing",
  closing: "open",
};

export default function RecordingGroupPanel({
  className,
  label,
  children,
}: {
  className?: string;
  label: ReactNode;
  children: (onReady: () => void) => ReactNode;
}) {
  const id = useId();
  const panel = useRef<HTMLDivElement>(null);
  const [phase, setPhase] = useState<Phase>("closed");
  const expanded = phase === "loading" || phase === "open";
  const ready = useCallback(() => {
    setPhase((current) => (current === "loading" ? "open" : current));
  }, []);

  useEffect(() => {
    if (phase !== "closing") return;
    // Wait for the actual grid transition, including reversals. With reduced
    // motion there are no animations and the table can unmount immediately.
    let cancelled = false;
    const transitions = panel.current?.getAnimations?.() ?? [];
    void Promise.allSettled(
      transitions.map((animation) => animation.finished),
    ).then(() => {
      if (!cancelled)
        setPhase((current) => (current === "closing" ? "closed" : current));
    });
    return () => {
      cancelled = true;
    };
  }, [phase]);

  return (
    <div className={`lr-history-panel ${className ?? ""}`} data-phase={phase}>
      <button
        type="button"
        className="lr-history-toggle"
        aria-expanded={expanded}
        aria-controls={id}
        aria-busy={phase === "loading"}
        onClick={() => setPhase((current) => togglePhase[current])}
      >
        {label}
        {phase === "loading" ? (
          <LoadingOutlined />
        ) : (
          <RightOutlined rotate={expanded ? 90 : 0} />
        )}
      </button>
      <div
        ref={panel}
        id={id}
        className="lr-history-reveal"
        inert={phase !== "open"}
      >
        <div className="lr-history-clip">
          {phase !== "closed" && (
            <div className="lr-history-body">{children(ready)}</div>
          )}
        </div>
      </div>
    </div>
  );
}
