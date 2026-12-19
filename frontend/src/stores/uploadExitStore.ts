import { bridge } from './bootStore';
import { create } from './createStore';

export const useExitWait = create<{ waiting: boolean }>(() => ({ waiting: false }));

export async function cancelWait() {
  await bridge.cancelUploadExit?.();
  useExitWait.setState({ waiting: false });
}
