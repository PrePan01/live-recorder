import { expect, it, vi } from "vitest";
import { createSharedRequest } from "./sharedRequest";

it("cancels the underlying request only after its last caller leaves", async () => {
  const request = createSharedRequest<string, string>();
  const load = vi.fn((signal: AbortSignal) => new Promise<string>((_resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  const first = new AbortController();
  const second = new AbortController();
  const firstResult = request("page", load, first.signal).catch((error: unknown) => error);
  const secondResult = request("page", load, second.signal).catch((error: unknown) => error);

  await Promise.resolve();
  const signal = load.mock.calls[0]![0];
  first.abort();
  await firstResult;
  expect(signal.aborted).toBe(false);
  expect(load).toHaveBeenCalledTimes(1);

  second.abort();
  await secondResult;
  expect(signal.aborted).toBe(true);
  await expect(request("page", async () => "new")).resolves.toBe("new");
});
