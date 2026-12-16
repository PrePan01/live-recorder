import { create } from './createStore';
import { fetchSettings, updateSettings } from '../api/settings';
import { EndpointResolver } from '../api/endpoint';
import { createSharedRequest } from '../api/sharedRequest';
import type { Settings, SettingsInput } from '../types/settings';

interface SettingsState {
  settings: Settings | null;
  loading: boolean;
  load: () => Promise<void>;
  save: (input: SettingsInput) => Promise<void>;
  setSettings: (s: Settings) => void;
}

const requestSettings = createSharedRequest<string, void>();
let latestLoad = 0;

export const useSettingsStore = create<SettingsState>((set, get) => ({
  settings: null,
  loading: false,
  load() {
    const key = EndpointResolver.requestKey;
    return requestSettings(key, async () => {
      if (key !== EndpointResolver.requestKey) return;
      const load = ++latestLoad;
      const previous = get().settings;
      set({ loading: true });
      try {
        const settings = await fetchSettings();
        // A save or SSE update during the request supersedes its snapshot.
        if (load === latestLoad && key === EndpointResolver.requestKey && get().settings === previous) {
          set({ settings });
        }
      } catch {
        // Keep the last known settings on failure.
      } finally {
        if (load === latestLoad) set({ loading: false });
      }
    });
  },
  async save(input) {
    set({ settings: await updateSettings(input) });
  },
  setSettings: (s) => set({ settings: s }),
}));
