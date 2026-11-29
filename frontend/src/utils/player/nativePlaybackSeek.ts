const SEEK_TIMEOUT_MS = 3000;
const FOLLOW_UP_DELAY_MS = 80;

/** Keep one native seek in flight and discard intermediate targets. */
export class NativePlaybackSeek {
  private readonly video: HTMLVideoElement;
  private readonly onSettled: (timedOut: boolean) => void;
  private active: number | undefined;
  private pending: number | undefined;
  private pendingAt = 0;
  private timeout: ReturnType<typeof setTimeout> | undefined;
  private followUp: ReturnType<typeof setTimeout> | undefined;

  constructor(
    video: HTMLVideoElement,
    onSettled: (timedOut: boolean) => void,
  ) {
    this.video = video;
    this.onSettled = onSettled;
  }

  get busy(): boolean {
    return this.active !== undefined || this.pending !== undefined;
  }

  request(second: number): void {
    this.pending = second === this.active ? undefined : second;
    this.pendingAt = performance.now();
    if (this.active !== undefined) return;
    if (this.followUp !== undefined) this.scheduleFollowUp();
    else this.start();
  }

  dispose(): void {
    this.clearActive();
    clearTimeout(this.followUp);
    this.followUp = undefined;
    this.pending = undefined;
  }

  private start(): void {
    const target = this.pending;
    this.pending = undefined;
    if (target === undefined) return;
    if (!this.video.seeking && this.video.currentTime === target) {
      this.onSettled(false);
      return;
    }
    this.active = target;
    this.video.addEventListener("seeked", this.onSeeked);
    this.timeout = setTimeout(() => this.finish(true), SEEK_TIMEOUT_MS);
    this.video.currentTime = target;
  }

  private readonly onSeeked = () => {
    // Ignore a late event from a previous target, including after a deadline.
    if (this.active === undefined || this.video.seeking ||
        Math.abs(this.video.currentTime - this.active) > 0.5) return;
    this.finish(false);
  };

  private finish(timedOut: boolean): void {
    this.clearActive();
    if (this.pending === undefined) this.onSettled(timedOut);
    else this.scheduleFollowUp();
  }

  private scheduleFollowUp(): void {
    clearTimeout(this.followUp);
    this.followUp = setTimeout(() => {
      this.followUp = undefined;
      this.start();
    }, Math.max(0, FOLLOW_UP_DELAY_MS - (performance.now() - this.pendingAt)));
  }

  private clearActive(): void {
    clearTimeout(this.timeout);
    this.timeout = undefined;
    this.active = undefined;
    this.video.removeEventListener("seeked", this.onSeeked);
  }
}
