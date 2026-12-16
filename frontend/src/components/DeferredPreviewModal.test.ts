import { beforeEach, expect, it, vi } from "vitest";
import type { Room } from "../types/room";
import { usePreviewStore } from "../stores/previewStore";
import DeferredPreviewModal from "./DeferredPreviewModal";

const mock = vi.hoisted(() => ({
  load: vi.fn(), setPlayer: vi.fn(), error: vi.fn(),
  cleanup: undefined as (() => void) | undefined,
}));
vi.mock("../routes/preload", () => ({ loadPreviewModal: mock.load }));
vi.mock("antd", () => ({ App: { useApp: () => ({ message: { error: mock.error } }) } }));
vi.mock("../utils/error/errorDiagnostics", () => ({ reportError: vi.fn() }));
vi.mock("react", async original => ({
  ...await original<typeof import("react")>(),
  useState: () => [null, mock.setPlayer],
  useEffect: (effect: () => () => void) => { mock.cleanup = effect(); },
}));

function open(id: string) {
  const store = usePreviewStore.getState();
  expect(store.openModal({ roomId: id })).toBe(true);
  DeferredPreviewModal({ room: { id } as Room, onClose: store.closeModal });
}

beforeEach(() => {
  vi.resetAllMocks();
  usePreviewStore.setState({ activeModal: null, openRoomIds: [] });
});

it("releases a failed preview slot and allows another import", async () => {
  const Player = () => null;
  mock.load.mockRejectedValueOnce(new Error("chunk failed")).mockResolvedValueOnce({ default: Player });
  open("room");
  await Promise.resolve();
  expect(mock.error).toHaveBeenCalledOnce();
  expect(usePreviewStore.getState().openRoomIds).toEqual([]);
  open("room");
  await Promise.resolve();
  expect(mock.setPlayer.mock.calls[0][0]()).toBe(Player);
  expect(usePreviewStore.getState().openRoomIds).toEqual(["room"]);
});

it("ignores a late failure after the user closed the modal and opened another room", async () => {
  mock.load.mockRejectedValueOnce(new Error("late"));
  open("old");
  mock.cleanup?.();
  usePreviewStore.getState().closeModal();
  usePreviewStore.getState().openModal({ roomId: "new" });
  await Promise.resolve();
  expect(mock.error).not.toHaveBeenCalled();
  expect(usePreviewStore.getState().openRoomIds).toEqual(["new"]);
});
