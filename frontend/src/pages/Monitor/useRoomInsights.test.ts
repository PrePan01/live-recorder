import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { http } from "../../api/client";
import { createInsightQueue } from "./useRoomInsights";

const room = (id: string) => ({ id, enabled: true });
const tick = (time = 250) => vi.advanceTimersByTimeAsync(time);
function fixture() {
  const publish = vi.fn<Parameters<typeof createInsightQueue>[0]>();
  const queue = createInsightQueue(publish);
  const post = vi.spyOn(http, "post").mockImplementation(async (_url, body) => {
    const ids = (body as { roomIds: string[] }).roomIds;
    return {
      data: {
        insights: Object.fromEntries(
          ids.map((id) => [id, { totalRecordings: 10 }]),
        ),
      },
    };
  });
  const latest = () => publish.mock.calls.at(-1)![0];
  return { queue, publish, post, latest };
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("deduplicates bursts, preserves untouched references and ignores reorder or metadata updates", async () => {
  const { queue, post, latest } = fixture();
  queue.sync(["a", "b", "c"].map(room));
  await tick();
  const original = latest().insights;
  queue.sync(
    ["c", "b", "a"].map((id) => ({ ...room(id), displayName: "new" })),
  );
  await tick();
  expect(post).toHaveBeenCalledTimes(1);
  queue.mark(["a", "a", "missing"]);
  await tick(120);
  queue.mark(["b", "a"]);
  await tick();
  expect(post).toHaveBeenCalledTimes(2);
  expect(post.mock.calls[1][1]).toEqual({ roomIds: ["a", "b"] });
  expect(latest().insights.c).toBe(original.c);
  queue.close();
});

it("bounds continuous debounce at one second and reconciles on reconnect", async () => {
  const { queue, post } = fixture();
  queue.sync([room("a"), room("b")]);
  for (let i = 0; i < 5; i++) {
    queue.mark(["a"]);
    await tick(200);
  }
  expect(post).toHaveBeenCalledTimes(1);
  queue.mark(null);
  await tick();
  expect(post.mock.calls[1][1]).toEqual({ roomIds: ["a", "b"] });
  queue.close();
});

it("retains in-flight changes, removes disabled rooms and aborts on unmount", async () => {
  const { queue, post, latest } = fixture();
  let release!: () => void;
  post.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = () =>
          resolve({ data: { insights: { a: {}, b: {}, c: {} } } });
      }),
  );
  queue.sync(["a", "b", "c"].map(room));
  await tick();
  queue.mark(["a"]);
  queue.sync([room("a"), { id: "b", enabled: false }, room("c")]);
  release();
  await tick(0);
  expect(Object.keys(latest().insights)).toEqual(["c"]);
  await tick();
  expect(post.mock.calls[1][1]).toEqual({ roomIds: ["a"] });
  expect(latest().insights.a.totalRecordings).toBe(10);
  queue.close();
  expect(post.mock.calls[1][2]?.signal?.aborted).toBe(true);
});

it("refreshes only due rooms, preserves data after failure and retries locally", async () => {
  const { queue, post, latest } = fixture();
  const a = { refreshAt: Date.now() + 1000 };
  post.mockResolvedValueOnce({ data: { insights: { a, b: {} } } });
  queue.sync([room("a"), room("b")]);
  await tick();
  post.mockRejectedValueOnce(Error("offline"));
  await tick(1000);
  expect(latest().insights.a).toBe(a);
  expect([...latest().failed]).toEqual(["a"]);
  await tick(5250);
  expect(post.mock.calls.slice(1).map((c) => c[1])).toEqual([
    { roomIds: ["a"] },
    { roomIds: ["a"] },
  ]);
  expect(latest().failed.size).toBe(0);
  queue.close();
});

it("isolates batch failures above the endpoint limit", async () => {
  const { queue, post, latest } = fixture();
  post.mockRejectedValueOnce(Error("busy"));
  queue.sync(Array.from({ length: 205 }, (_, i) => room(String(i))));
  await tick();
  expect(post).toHaveBeenCalledTimes(3);
  expect(Object.keys(latest().insights)).toHaveLength(105);
  expect(latest().failed.size).toBe(100);
  queue.close();
});
