import { createElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { expect, it, vi } from "vitest";
import UploadStatus from "./UploadStatus";

const remotePath = "https://cloud.example.test/" + "a".repeat(1024) + "/录制.mp4";

vi.mock("../../../stores/uploadStore", () => ({
  useUploadStore: () => [
    { id: "job", recordingId: "rec", status: "ok", remotePath, updatedAt: "2026-01-01T00:00:00Z" },
  ],
}));

// Render the normally portalled tooltip title alongside its trigger for SSR assertions.
vi.mock("antd", async (original) => ({
  ...await original<typeof import("antd")>(),
  Tooltip: ({ title, children }: { title: string; children: ReactNode }) =>
    createElement("span", { "data-tooltip": title }, children),
}));

it("keeps the full remote address in the tooltip and link when truncating the upload row", () => {
  const html = renderToStaticMarkup(
    createElement(MemoryRouter, null, createElement(UploadStatus, { recordingId: "rec" })),
  );
  expect(html).toContain(`data-tooltip="${remotePath}"`);
  expect(html).toContain(`href="${remotePath}"`);
  expect(html).toContain("pipeline-upload-path");
  expect(html).toContain("ant-typography-ellipsis");
});
