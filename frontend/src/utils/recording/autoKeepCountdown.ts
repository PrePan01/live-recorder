/** 按截止时间校准每次跳秒，悬停时保留不足一秒的余量。 */
export function startAutoKeepCountdown(
  onTick: (seconds: number) => void,
  onElapsed: () => void,
) {
  let remaining = 10_000;
  let deadline = performance.now() + remaining;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;

  function schedule() {
    const delay = remaining === 0 ? 0 : Math.ceil(remaining % 1000 || 1000);
    timer = setTimeout(() => {
      remaining = Math.max(0, deadline - performance.now());
      onTick(Math.ceil(remaining / 1000));
      if (remaining === 0) {
        stopped = true;
        onElapsed();
      } else {
        schedule();
      }
    }, delay);
  }

  schedule();
  return {
    pause() {
      if (stopped || timer === undefined) return;
      clearTimeout(timer);
      timer = undefined;
      remaining = Math.max(0, deadline - performance.now());
    },
    resume() {
      if (stopped || timer !== undefined) return;
      deadline = performance.now() + remaining;
      schedule();
    },
    cancel() {
      stopped = true;
      clearTimeout(timer);
    },
  };
}
