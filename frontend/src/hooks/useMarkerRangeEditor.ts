import { useRef, useState } from "react";
import type { RecordingMarker } from "../types/recording";

interface RangeEdit {
  marker: RecordingMarker;
  range: [number, number];
}

export function useMarkerRangeEditor(
  recordingId: string | undefined,
  updateRange: (marker: RecordingMarker, start: number, end: number) => Promise<void>,
) {
  const [edit, setEdit] = useState<RangeEdit | null>(null);
  const [saving, setSaving] = useState(false);
  const saveInFlight = useRef(false);
  const activeEdit = edit?.marker.recordingId === recordingId ? edit : null;
  if (edit && !activeEdit) setEdit(null);

  const begin = (marker: RecordingMarker) => {
    if (marker.recordingId !== recordingId || marker.endPositionSeconds == null)
      return;
    setEdit({
      marker,
      range: [marker.positionSeconds, marker.endPositionSeconds],
    });
  };
  const cancel = () => setEdit(null);
  const discardDeleted = (marker: RecordingMarker) => {
    setEdit((current) =>
      current?.marker.id === marker.id &&
      current.marker.recordingId === marker.recordingId
        ? null
        : current,
    );
  };
  const save = async (start: number, end: number) => {
    if (!activeEdit || saveInFlight.current) return;
    saveInFlight.current = true;
    setSaving(true);
    try {
      await updateRange(activeEdit.marker, start, end);
      setEdit((current) => current === activeEdit ? null : current);
    } catch {
      // The caller reports the error. Keep the edit open for a retry.
    } finally {
      saveInFlight.current = false;
      setSaving(false);
    }
  };

  return { range: activeEdit?.range ?? null, saving, begin, cancel, discardDeleted, save };
}
