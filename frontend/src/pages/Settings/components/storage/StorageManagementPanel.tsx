import { useState } from "react";
import { RecordingCachePanel } from "../RecordingCachePanel";
import { StorageFilesPanel } from "./StorageFilesPanel";

export type StorageTab = "cache" | "files";

export function StorageManagementPanel({
  directory,
  tab,
}: {
  directory: string;
  tab: StorageTab;
}) {
  const [filesMounted, setFilesMounted] = useState(tab === "files");
  if (tab === "files" && !filesMounted) setFilesMounted(true);
  return (
    <div className="lr-storage-management">
      {/* Both tabs stay mounted so switching preserves scan results, filters and selection. */}
      <div hidden={tab !== "cache"}>
        <RecordingCachePanel directory={directory} />
      </div>
      <div hidden={tab !== "files"}>
        {filesMounted ? <StorageFilesPanel active={tab === "files"} /> : null}
      </div>
    </div>
  );
}
