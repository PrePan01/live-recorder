import { create } from './createStore';
import * as tagsApi from '../api/tags';
import { createSharedRequest } from '../api/sharedRequest';
import type { Tag } from '../types/tag';

const TAG_CACHE_MS = 30_000;
const requestTags = createSharedRequest<number, void>();
let tagsFetchedAt = -Infinity;
let tagsEpoch = 0;
let loadingTags: AbortSignal | undefined;

interface TagState {
  tags: Tag[];
  loading: boolean;
  load: (force?: boolean, signal?: AbortSignal) => Promise<void>;
  create: (input: { name: string; color?: string }) => Promise<Tag>;
  update: (id: string, input: { name?: string; color?: string }) => Promise<Tag>;
  remove: (id: string) => Promise<void>;
}

export const useTagStore = create<TagState>((set) => ({
  tags: [],
  loading: false,
  async load(force = false, signal) {
    if (!force && Date.now() - tagsFetchedAt < TAG_CACHE_MS) return;
    const epoch = force ? ++tagsEpoch : tagsEpoch;
    try {
      await requestTags(epoch, async (requestSignal) => {
        loadingTags = requestSignal;
        set({ loading: true });
        try {
          const tags = await tagsApi.fetchTags(requestSignal);
          requestSignal.throwIfAborted();
          if (epoch === tagsEpoch) {
            tagsFetchedAt = Date.now();
            set({ tags });
          }
        } finally {
          if (loadingTags === requestSignal) {
            loadingTags = undefined;
            set({ loading: false });
          }
        }
      }, signal);
    } catch {
      if (signal?.aborted) return;
      throw new Error('fetchTags failed');
    }
  },
  async create(input) {
    const tag = await tagsApi.createTag(input);
    tagsEpoch++;
    set((s) => ({ tags: [...s.tags.filter((t) => t.id !== tag.id), tag] }));
    return tag;
  },
  async update(id, input) {
    const tag = await tagsApi.updateTag(id, input);
    tagsEpoch++;
    set((s) => ({ tags: s.tags.map((t) => (t.id === id ? tag : t)) }));
    return tag;
  },
  async remove(id) {
    await tagsApi.deleteTag(id);
    tagsEpoch++;
    set((s) => ({ tags: s.tags.filter((t) => t.id !== id) }));
  },
}));
