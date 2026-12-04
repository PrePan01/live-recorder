// 挂载确认
import { LOCAL_STORAGE_KEYS } from "../constant/storageKeys";
import { useLayoutEffect } from "react";

export default function ReactMountedMarker() {
  useLayoutEffect(() => {
    document.getElementById("boot-hint")?.remove();
    document.documentElement.dataset.reactReady = "1";
    try {
      localStorage.setItem(LOCAL_STORAGE_KEYS.reactMounted, String(Date.now()));
    } catch {}
    console.log("[live-recorder] react mounted, boot-hint removed");
  }, []);
  return null;
}
