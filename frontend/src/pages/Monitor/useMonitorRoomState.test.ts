import { afterEach, expect, it, vi } from "vitest";
import { useRoomStore } from "../../stores/roomStore";
import { applyServerEvent } from "../../stores/applyEvent";
import type { Room } from "../../types/room";
import { subscribeMonitor } from "./useMonitorRoomState";

afterEach(() => {
  vi.unstubAllGlobals();
  useRoomStore.setState({ rooms: [] });
});

it("coalesces display notifications only, with immediate recording transitions and no late replay", () => {
  const frames = new Map<number, FrameRequestCallback>();
  let id = 0;
  vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => {
    frames.set(++id, cb);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (key: number) => frames.delete(key));
  function flush() {
    const pending = [...frames.values()];
    frames.clear();
    pending.forEach((cb) => cb(1));
  }
  const initial = {
    id: "r",
    enabled: true,
    monitorState: "idle",
    displayName: "zero",
    sortOrder: 7,
  } as Room;
  useRoomStore.setState({ rooms: [initial] });
  const events: string[] = [],
    displayed: string[] = [];
  const stop = useRoomStore.subscribe((s) =>
    events.push(s.rooms[0].displayName),
  );
  const close = subscribeMonitor((s) => displayed.push(s.rooms[0].displayName));
  function send(name: string, monitorState: Room["monitorState"] = "idle") {
    applyServerEvent({
      type: "room:updated",
      room: { ...initial, displayName: name, monitorState, sortOrder: 0 },
    });
  }
  send("a");
  send("b");
  send("c");
  expect(events).toEqual(["a", "b", "c"]);
  expect(displayed).toEqual(["a"]);
  expect(useRoomStore.getState().rooms[0].sortOrder).toBe(7);
  flush();
  expect(displayed).toEqual(["a", "c"]);
  send("d");
  send("start", "recording");
  send("retry", "reconnecting");
  send("stop");
  flush();
  expect(displayed).toEqual(["a", "c", "start", "retry", "stop"]);
  send("e");
  send("f");
  useRoomStore.getState().upsertRoom({ ...initial, displayName: "local" });
  flush();
  expect(displayed.slice(-2)).toEqual(["e", "local"]);
  send("g");
  send("h");
  close();
  stop();
  expect(frames.size).toBe(0);
  expect(displayed.at(-1)).toBe("g");
});
