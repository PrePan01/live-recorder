import type { Recording, RecordingState } from "../../../types/recording";

const marks = {
  pending: <path d="M8 4v4l3 2M15 8a7 7 0 1 1-14 0 7 7 0 1 1 14 0Z" />,
  processing: (
    <path d="M8 1.5a6.5 6.5 0 1 1-6.5 6.5M2.4 4.7l.2-.3M4.4 2.6l.3-.2" />
  ),
  failed: <path d="M3 3l10 10M3 13 13 3" />,
  verified: <path d="m2 8 4 4 8-9" />,
  interrupted: <path d="M9.5 1 2.8 9H7l-.5 6 6.7-8H9z" />,
  unknown: <path d="M1 8l7-7 7 7-7 7z" />,
  unverifiable: <path d="M8 2 1 14h14zM8 7v2m0 2.5v.1" />,
};

function SymbolMark({ kind }: { kind: keyof typeof marks }) {
  return (
    <svg
      aria-hidden="true"
      data-kind={kind}
      className="lr-history-mark"
      viewBox="0 0 16 16"
      width="14"
      height="14"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {marks[kind]}
    </svg>
  );
}

export function StateMark({
  state,
}: {
  state: RecordingState | "unknown" | "interrupted";
}) {
  return (
    <span
      className="lr-history-indicator"
      data-kind={state}
      aria-hidden="true"
    />
  );
}

export function IntegrityMark({
  label,
  recording,
}: {
  label: string | null;
  recording: Recording;
}) {
  if (label === "有中断") return <SymbolMark kind="interrupted" />;
  if (label === "未知") return <SymbolMark kind="unknown" />;
  const state = recording.integrityState ?? recording.integrity;
  if (state === "ok" || state === "verified")
    return <SymbolMark kind="verified" />;
  if (state === "failed" || state === "unverifiable")
    return <SymbolMark kind={state} />;
  return <SymbolMark kind={state === "verifying" ? "processing" : "pending"} />;
}

export function ChatMark({
  saved,
  unknown,
}: {
  saved: boolean;
  unknown: boolean;
}) {
  return (
    <svg
      aria-hidden="true"
      width="14"
      height="14"
      viewBox="0 0 20 20"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinejoin="round"
      strokeLinecap="round"
    >
      <path
        d="M5 2.5h10A3.5 3.5 0 0 1 18.5 6v5a3.5 3.5 0 0 1-3.5 3.5H10L5 18v-3.5A3.5 3.5 0 0 1 1.5 11V6A3.5 3.5 0 0 1 5 2.5Z"
        fill={saved ? "var(--history-chat-fill)" : "none"}
      />
      {unknown ? (
        <path d="M8 7a2 2 0 1 1 3.2 1.6L10 9.5m0 2.3v.1" />
      ) : (
        <path d="M6 8.5h.1m3.9 0h.1m3.9 0h.1" strokeWidth="2" />
      )}
    </svg>
  );
}
