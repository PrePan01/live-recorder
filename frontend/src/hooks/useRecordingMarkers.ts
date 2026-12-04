import { App } from "antd";
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import {
  createRecordingMarker,
  deleteRecordingMarker,
  fetchRecordingMarkers,
  updateRecordingMarker,
} from "../api/recordings";
import { ApiError } from "../types/error";
import type { RecordingMarker } from "../types/recording";
import type { Room } from "../types/room";
import { describeError } from "../utils/error/errorMap";

type MarkerOperation = "add" | "edit" | "delete" | "quickAdd";

interface MarkerSession {
  recordingId: string;
  loadSequence: number;
  localRevision: number;
}

interface MarkerOptions {
  mode: "playback" | "preview";
  platform?: Room["platform"];
  activeRecordingRef?: RefObject<string | undefined>;
  mutationRecordingId?: string;
}

const EMPTY_MARKERS: RecordingMarker[] = [];

export function nextRecordingMarkerLabel(markers: RecordingMarker[], base = 0) {
  const index = markers.reduce(
    (max, marker) =>
      Math.max(max, Number(/^标记 (\d+)$/.exec(marker.text)?.[1] ?? 0)),
    base,
  ) + 1;
  return `标记 ${index}`;
}

export function useRecordingMarkers(
  recordingId: string | undefined,
  { mode, platform, activeRecordingRef, mutationRecordingId = recordingId }: MarkerOptions,
) {
  const { message } = App.useApp();
  const [snapshot, setSnapshot] = useState<{
    recordingId: string;
    markers: RecordingMarker[];
  } | null>(null);
  const sessionRef = useRef<MarkerSession | null>(null);
  const currentSnapshot = snapshot?.recordingId === recordingId ? snapshot : null;
  if (snapshot && !currentSnapshot) setSnapshot(null);
  const markers = currentSnapshot?.markers ?? EMPTY_MARKERS;

  const isCurrent = useCallback(
    (session: MarkerSession) =>
      sessionRef.current === session &&
      (!activeRecordingRef || activeRecordingRef.current === session.recordingId),
    [activeRecordingRef],
  );
  const refresh = useCallback((session: MarkerSession): Promise<void> => {
    const sequence = ++session.loadSequence;
    const load = (): Promise<void> => {
      const revision = session.localRevision;
      return fetchRecordingMarkers(session.recordingId).then((items) => {
        if (!isCurrent(session) || sequence !== session.loadSequence) return;
        // A successful local mutation can make an in-flight snapshot stale.
        if (revision !== session.localRevision) return load();
        setSnapshot({ recordingId: session.recordingId, markers: items });
      });
    };
    return isCurrent(session) ? load() : Promise.resolve();
  }, [isCurrent]);

  useEffect(() => {
    if (!recordingId) return;
    const session: MarkerSession = {
      recordingId,
      loadSequence: 0,
      localRevision: 0,
    };
    sessionRef.current = session;
    void refresh(session).catch(() => undefined);
    return () => {
      sessionRef.current = null;
    };
  }, [recordingId, refresh]);

  const applyLocal = useCallback((
    session: MarkerSession,
    markerId: string,
    saved?: RecordingMarker,
  ) => {
    if (!isCurrent(session)) return;
    session.localRevision++;
    setSnapshot((current) => {
      const items = current?.recordingId === session.recordingId
        ? current.markers
        : EMPTY_MARKERS;
      const remaining = items.filter((marker) => marker.id !== markerId);
      return {
        recordingId: session.recordingId,
        markers: saved ? [...remaining, saved] : remaining,
      };
    });
  }, [isCurrent]);

  const reportError = useCallback((error: unknown, operation: MarkerOperation) => {
    const fallback = operation === "quickAdd" ? "打点失败" : "标记保存失败";
    if (mode === "preview" || operation === "edit") {
      message.error(error instanceof ApiError
        ? describeError(error.code, error.message, platform)
        : fallback);
    } else {
      message.error(error instanceof Error
        ? error.message
        : operation === "delete" ? "删除失败" : fallback);
    }
  }, [message, mode, platform]);

  const mutate = useCallback(async (
    operation: MarkerOperation,
    action: () => Promise<RecordingMarker | void>,
    deletedId?: string,
  ) => {
    const session = sessionRef.current;
    try {
      const saved = await action();
      if (!session || session.recordingId !== recordingId || !isCurrent(session)) return;
      if (mode === "preview" && operation !== "quickAdd") {
        await refresh(session);
      } else if (saved) {
        applyLocal(session, saved.id, saved);
      } else if (deletedId !== undefined) {
        applyLocal(session, deletedId);
      }
    } catch (error) {
      reportError(error, operation);
      throw error;
    }
  }, [applyLocal, isCurrent, mode, recordingId, refresh, reportError]);

  const addMarker = useCallback(async (text: string, second: number) => {
    if (!mutationRecordingId) return;
    await mutate("add", () => createRecordingMarker(mutationRecordingId, text, second));
  }, [mutate, mutationRecordingId]);
  const addQuickMarker = useCallback(async (
    text: string,
    position: number | (() => Promise<number>),
  ) => {
    if (!recordingId) return;
    await mutate("quickAdd", async () =>
      createRecordingMarker(
        recordingId,
        text,
        typeof position === "number" ? position : await position(),
      ),
    );
  }, [mutate, recordingId]);

  const editMarker = useCallback(async (
    markerId: string,
    patch: Parameters<typeof updateRecordingMarker>[2],
  ) => {
    if (!mutationRecordingId) return;
    await mutate("edit", () => updateRecordingMarker(mutationRecordingId, markerId, patch));
  }, [mutate, mutationRecordingId]);
  const renameMarker = (markerId: string, text: string) =>
    editMarker(markerId, { text });
  const moveMarker = (
    markerId: string,
    positionSeconds: number,
    endPositionSeconds?: number,
  ) => editMarker(markerId, {
    positionSeconds,
    ...(endPositionSeconds !== undefined && { endPositionSeconds }),
  });
  const deleteMarker = async (markerId: string) => {
    if (!mutationRecordingId) return;
    await mutate("delete", () => deleteRecordingMarker(mutationRecordingId, markerId), markerId);
  };
  const onMarkerSaved = useCallback((marker: RecordingMarker) => {
    const session = sessionRef.current;
    if (!session || session.recordingId !== marker.recordingId || !isCurrent(session)) return;
    if (mode === "preview") {
      void refresh(session).catch((error) => reportError(error, "edit"));
    } else {
      applyLocal(session, marker.id, marker);
    }
  }, [applyLocal, isCurrent, mode, refresh, reportError]);

  return {
    markers,
    markerActions: { addMarker, renameMarker, moveMarker, deleteMarker, onMarkerSaved },
    addQuickMarker,
  };
}
