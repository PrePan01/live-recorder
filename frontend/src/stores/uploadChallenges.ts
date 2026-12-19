import { fetchChallenges } from '../api/openlist';
import { OPENLIST_2FA_MARKER } from '../constant/uploadConstants';
import { useServiceStore } from './serviceStore';
import { useUploadStore } from './uploadStore';

export function watchUploadChallenges(show: (open: boolean) => void, load = fetchChallenges) {
  let generation = 0;
  const invalidate = () => {
    generation++;
  };
  const refresh = async () => {
    const ticket = ++generation;
    try {
      const list = await load();
      if (ticket !== generation) return;
      const { jobs } = useUploadStore.getState();
      show(
        list.some((job) => {
          const current = jobs.find((j) => j.id === job.id);
          if (
            current &&
            Date.parse(current.updatedAt) >= Date.parse(job.updatedAt) &&
            !current.error?.includes(OPENLIST_2FA_MARKER)
          )
            return false;
          return job.status === 'failed' && !!job.error?.includes(OPENLIST_2FA_MARKER);
        }),
      );
    } catch {
      /* Keep the current prompt if the backend is still offline. */
    }
  };
  const offConnection = useServiceStore.subscribe((state, prev) => {
    if (state.sseConnected === prev.sseConnected) return;
    if (state.sseConnected) void refresh();
    else invalidate();
  });
  const offJobs = useUploadStore.subscribe((state, prev) => {
    if (state.twoFactorPromptVersion === prev.twoFactorPromptVersion) return;
    invalidate();
    show(true);
  });
  void refresh();
  return {
    invalidate,
    stop() {
      invalidate();
      offConnection();
      offJobs();
    },
  };
}
