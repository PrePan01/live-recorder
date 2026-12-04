import { useCallback, useRef, useState } from "react";
import { nextRecordingMarkerLabel, useRecordingMarkers } from "../../hooks/useRecordingMarkers";
import type { Room } from "../../types/room";

import type { RefObject } from "react";

export function usePreviewMarkers(
  room: Room,
  _live: Room,
  activeRecordingId: string | undefined,
  activeRecordingRef: RefObject<string | undefined>,
  displayPreview: {
    mode: "live" | "history";
    second?: number;
    loading?: boolean;
  },
  trackClosing: boolean,
  trackElapsedSeconds: number,
  getPosition?: () => Promise<number>,
  displayedRecordingId?: string,
) {
  const { markers, markerActions, addQuickMarker } = useRecordingMarkers(activeRecordingId, {
    mode: "preview",
    platform: room.platform,
    activeRecordingRef,
    mutationRecordingId: displayedRecordingId,
  });
  const addingMarkerRef = useRef(false);
  const [addingMarker, setAddingMarker] = useState(false);
  const quickAddMarker = useCallback(() => {
    if (
      !activeRecordingId ||
      addingMarkerRef.current ||
      displayPreview.loading ||
      trackClosing
    )
      return;
    addingMarkerRef.current = true;
    setAddingMarker(true);
    const label = nextRecordingMarkerLabel(markers, markers.length);
    const position =
      displayPreview.mode === "history"
        ? Math.floor(displayPreview.second ?? 0)
        : trackElapsedSeconds;
    void addQuickMarker(label, getPosition ?? position)
      .catch(() => undefined)
      .finally(() => {
        addingMarkerRef.current = false;
        setAddingMarker(false);
      });
  }, [
    activeRecordingId,
    addQuickMarker,
    displayPreview.loading,
    displayPreview.mode,
    displayPreview.second,
    markers,
    trackClosing,
    trackElapsedSeconds,
    getPosition,
  ]);

  return {
    markers,
    addingMarker,
    markerActions,
    quickAddMarker,
  };
}
