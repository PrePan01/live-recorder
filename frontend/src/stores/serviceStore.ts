import { create } from "./createStore";
import { EndpointResolver } from "../api/endpoint";
import { createSharedRequest } from "../api/sharedRequest";
import { fetchServiceStatus } from "../api/service";
import type { ServiceStatus } from "../types/service";

interface ServiceState {
  status: ServiceStatus | null;
  sseConnected: boolean;
  loading: boolean;
  error: string | null;
  fetchStatus: () => Promise<void>;
  setSseConnected: (v: boolean) => void;
  patchStatus: (p: Partial<ServiceStatus>) => void;
}

const requestStatus = createSharedRequest<string, void>();

export const useServiceStore = create<ServiceState>((set) => ({
  status: null,
  sseConnected: false,
  loading: false,
  error: null,
  fetchStatus() {
    const key = EndpointResolver.requestKey;
    return requestStatus(key, async () => {
      if (key !== EndpointResolver.requestKey) return;
      set({ loading: true, error: null });
      try {
        const status = await fetchServiceStatus();
        if (key === EndpointResolver.requestKey)
          set({ status, loading: false, error: null });
      } catch {
        if (key !== EndpointResolver.requestKey) return;
        set({
          loading: false,
          error: "无法连接到本地服务，请稍后重试。",
        });
      }
    });
  },
  setSseConnected: (v) => set({ sseConnected: v }),
  patchStatus: (p) =>
    set((s) => ({ status: s.status ? { ...s.status, ...p } : s.status })),
}));

export const selectSetupCompleted = (s: ServiceState) =>
  s.status?.setupCompleted ?? false;
