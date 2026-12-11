import { expect, it, vi } from "vitest";
import { fetchRecordings } from "../api/recordings";
import type { PagedRecordings, Recording, UploadSnapshot } from "../types/recording";
import { useRecordingStore } from "./recordingStore";

vi.mock("../api/recordings", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/recordings")>()),
  fetchRecordings: vi.fn(),
}));

function page(id: string, pageNumber = 1): PagedRecordings {
  return {
    items: [{ id, state: "completed", integrity: null, upload: null } as Recording],
    total: 30,
    page: pageNumber,
    pageSize: 20,
  };
}

function deferredPage() {
  let resolve!: (value: PagedRecordings) => void;
  const promise = new Promise<PagedRecordings>((resolvePage) => { resolve = resolvePage; });
  return { promise, resolve };
}

it("reuses the matching filter and page while revalidating, preserving an upload event", async () => {
  const fetch = vi.mocked(fetchRecordings);
  fetch.mockResolvedValueOnce(page("first")).mockResolvedValueOnce(page("second", 2));
  const store = useRecordingStore.getState();
  const options = { replaceQuery: true };
  const query = { title: "cached history", page: 1 };
  await store.fetchHistory(query, options);
  await store.fetchHistory({ ...query, page: 2 }, options);

  const refresh = deferredPage();
  fetch.mockReturnValueOnce(refresh.promise);
  const pending = store.fetchHistory({ page: 1, title: query.title }, options);
  expect(useRecordingStore.getState()).toMatchObject({
    items: [{ id: "first" }],
    page: 1,
    loading: false,
  });

  await Promise.resolve();
  const upload: UploadSnapshot = { status: "running", progress: 45, remotePath: null, error: null };
  store.patchRecordingUpload("first", upload);
  expect(useRecordingStore.getState().items[0]?.upload).toEqual(upload);
  refresh.resolve(page("first"));
  await pending;
  expect(useRecordingStore.getState().items[0]?.upload).toEqual(upload);
});

it("cancels a superseded history request and ignores its late response", async () => {
  const fetch = vi.mocked(fetchRecordings).mockClear();
  const late = deferredPage();
  fetch.mockReturnValueOnce(late.promise).mockResolvedValueOnce(page("new"));

  const store = useRecordingStore.getState();
  const first = new AbortController();
  const second = new AbortController();
  const pending = store.fetchHistory({ title: "old" }, { signal: first.signal, replaceQuery: true });
  await Promise.resolve();
  const oldSignal = fetch.mock.lastCall?.[1];
  store.upsertRecordingFromEvent({ ...page("abandoned-new").items[0]!, state: "recording" });
  first.abort();
  await store.fetchHistory({ title: "new" }, { signal: second.signal, replaceQuery: true });

  expect(oldSignal?.aborted).toBe(true);
  late.resolve(page("old"));
  await pending;
  expect(useRecordingStore.getState().items[0]?.id).toBe("new");
  expect(fetch).toHaveBeenCalledTimes(2);
  second.abort();
});

it("refreshes an initially uncached query once after new recordings arrive during the first load", async () => {
  const initial = deferredPage();
  const rec = { ...page("arrived-during-first-load").items[0]!, roomId: "room-live", state: "recording" as const };
  const refreshed = { items: [rec], total: 1, page: 1, pageSize: 20 };
  const fetch = vi.mocked(fetchRecordings).mockClear()
    .mockReturnValueOnce(initial.promise)
    .mockResolvedValueOnce(refreshed);
  const controller = new AbortController();
  const store = useRecordingStore.getState();
  const query = { roomId: rec.roomId, title: "uncached-live-query" };
  const pending = store.fetchHistory(query, { signal: controller.signal, replaceQuery: true });
  await Promise.resolve();

  store.upsertRecordingFromEvent(rec);
  store.upsertRecordingFromEvent({ ...rec });
  expect(fetch).toHaveBeenCalledTimes(1);
  initial.resolve({ ...refreshed, items: [], total: 0 });
  await pending;

  await vi.waitFor(() => expect(useRecordingStore.getState().items[0]?.id).toBe(rec.id));
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(fetch.mock.calls[1]?.[0]).toMatchObject(query);
  controller.abort();
});
