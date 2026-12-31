import { useStore } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { scheduleStoreSubscription } from "../../stores/createStore";
import { isOrdinaryRoomEvent, useRoomStore } from "../../stores/roomStore";

type State = ReturnType<typeof useRoomStore.getState>;

// Apply the first event without waiting for a frame. During a burst, React
// reads the latest complete snapshot at most once per subsequent paint.
export function subscribeMonitor(
  listener: (state: State, previous: State) => void,
) {
  let frame: number | undefined;
  let previous: State | undefined;
  function flush() {
    frame = undefined;
    if (!previous) return;
    const before = previous;
    previous = undefined;
    frame = requestAnimationFrame(flush);
    listener(useRoomStore.getState(), before);
  }
  const unsubscribe = useRoomStore.subscribe((state, prev) => {
    if (
      state.rooms !== prev.rooms &&
      isOrdinaryRoomEvent(state.rooms) &&
      typeof requestAnimationFrame === "function"
    ) {
      if (frame !== undefined) {
        previous ??= prev;
        return;
      }
      frame = requestAnimationFrame(flush);
    } else {
      if (frame !== undefined) cancelAnimationFrame(frame);
      frame = undefined;
      previous = undefined;
    }
    listener(state, prev);
  });
  return () => {
    unsubscribe();
    if (frame !== undefined) cancelAnimationFrame(frame);
  };
}

const monitorStore = {
  getState: useRoomStore.getState,
  getInitialState: useRoomStore.getInitialState,
  subscribe: scheduleStoreSubscription<State>(subscribeMonitor),
};

export function useMonitorRoomState() {
  return useStore(
    monitorStore,
    useShallow(
      ({ rooms, loading, actingRoomId, actingAction, reorderBusy }) => ({
        rooms,
        loading,
        actingRoomId,
        actingAction,
        reorderBusy,
      }),
    ),
  );
}
