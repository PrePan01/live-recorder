import { afterEach, expect, it, vi } from "vitest";
import { fetchTags } from "../api/tags";
import { useTagStore } from "./tagStore";

vi.mock("../api/tags", () => ({ fetchTags: vi.fn() }));
afterEach(() => vi.restoreAllMocks());

it("combines loads and caches even an empty list for 30 seconds", async () => {
  const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
  const fetch = vi.mocked(fetchTags).mockResolvedValue([]);
  const { load } = useTagStore.getState();

  await Promise.all([load(), load()]);
  expect(fetch).toHaveBeenCalledTimes(1);
  now.mockReturnValue(30_999);
  await load();
  expect(fetch).toHaveBeenCalledTimes(1);
  now.mockReturnValue(31_000);
  await load();
  expect(fetch).toHaveBeenCalledTimes(2);
});
