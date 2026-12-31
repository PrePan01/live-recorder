import { spawn } from "node:child_process";
import { setPriority } from "node:os";
import { resolveBin } from "../utils/ffmpeg.js";
import { trackFfmpeg } from "./ffmpeg-registry.js";
import { setTimestamp, type FlvPreviewFrame } from "./flv-clip-input.js";

export const MAX_PREVIEW_JPEG = 128 * 1024;

export function startPreviewProcess(input: string[], output: string[]) {
  const child = spawn(
    resolveBin("ffmpeg"),
    [
      "-nostdin",
      "-loglevel",
      "error",
      "-threads",
      "1",
      "-filter_threads",
      "1",
      ...input,
      "-map",
      "0:v:0",
      "-an",
      ...output,
      "-vf",
      "scale='max(1,round(192*min(1,dar)))':'max(1,round(192*min(1,1/dar)))':flags=fast_bilinear,setsar=1",
      "-threads",
      "1",
      "-q:v",
      "5",
      "-c:v",
      "mjpeg",
      "-f",
      "image2pipe",
      "pipe:1",
    ],
    { windowsHide: true, stdio: ["pipe", "pipe", "ignore"] },
  );
  const release = trackFfmpeg(child);
  child.stdout.on("error", () => child.kill("SIGKILL"));
  if (child.pid) {
    try {
      setPriority(child.pid, 10);
    } catch {
      /* best effort */
    }
  }
  const closed = new Promise<number | null>((resolve) => {
    child.on("error", () => {
      /* close also follows spawn failure */
    });
    child.once("close", (code) => {
      release();
      resolve(code);
    });
  });
  return { child, closed };
}

const PIPE_RATE = 25;
const VIDEO_HEADER = Buffer.from("464c5601010000000900000000", "hex");
function endSequence(nalSize: number) {
  const payload = 5 + nalSize + 2;
  const tag = Buffer.alloc(15 + payload);
  tag[0] = 9;
  tag.writeUIntBE(payload, 1, 3);
  tag[11] = 0x17;
  tag[12] = 1;
  tag.writeUIntBE(2, 16, nalSize);
  tag[16 + nalSize] = 10;
  tag[17 + nalSize] = 0x80;
  tag.writeUInt32BE(tag.length - 4, tag.length - 4);
  return tag;
}

export class PreviewDecoder {
  private readonly proc;
  private readonly end: Buffer;
  private pending: ((value: Buffer | null) => void) | undefined;
  private stopped = false;
  private timestamp = 0;
  private chunks: Buffer[] = [];
  private size = 0;

  constructor(
    readonly sequence: Buffer,
    nalSize: number,
  ) {
    this.end = endSequence(nalSize);
    this.proc = startPreviewProcess(
      [
        "-probesize",
        "32",
        "-analyzeduration",
        "1",
        "-fflags",
        "+noparse+nofillin",
        "-flags",
        "low_delay",
        "-r",
        String(PIPE_RATE),
        "-f",
        "flv",
        "-i",
        "pipe:0",
      ],
      ["-r", String(PIPE_RATE), "-flush_packets", "1"],
    );
    const { child, closed } = this.proc;
    child.stdin.on("error", () => {
      void this.close();
    });
    child.stdout.on("data", (chunk: Buffer) => this.receive(chunk));
    void closed.then(() => {
      this.stopped = true;
      this.pending?.(null);
    });
    child.stdin.write(VIDEO_HEADER);
    child.stdin.write(sequence);
  }

  private receive(chunk: Buffer) {
    if (this.stopped) return;
    if (!this.pending || this.size + chunk.length > MAX_PREVIEW_JPEG) {
      void this.close();
      return;
    }
    const previous = this.chunks.at(-1)?.at(-1);
    this.chunks.push(chunk);
    this.size += chunk.length;
    // Only one output is in flight. A pipe read can split the EOI marker.
    if (chunk.at(-1) !== 0xd9 || (chunk.at(-2) ?? previous) !== 0xff) return;
    const image = Buffer.concat(this.chunks, this.size);
    this.chunks = [];
    this.size = 0;
    if (image[0] !== 0xff || image[1] !== 0xd8) {
      void this.close();
      return;
    }
    this.pending(image);
  }

  read(frame: FlvPreviewFrame, signal: AbortSignal): Promise<Buffer | null> {
    if (this.stopped || signal.aborted || this.pending)
      return Promise.resolve(null);
    return new Promise((resolve) => {
      const cancel = () => {
        void this.close();
      };
      const timer = setTimeout(cancel, 350);
      this.pending = (image) => {
        this.pending = undefined;
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        resolve(image);
      };
      signal.addEventListener("abort", cancel, { once: true });
      const head = Buffer.from(frame.tag.subarray(0, 16));
      // Random and reverse seeks must still look monotonic to the muxer.
      setTimestamp(head, this.timestamp);
      head.fill(0, 13, 16);
      const end = Buffer.from(this.end);
      setTimestamp(end, this.timestamp + 1);
      this.timestamp += 1000 / PIPE_RATE;
      const { stdin } = this.proc.child;
      stdin.cork();
      stdin.write(head);
      stdin.write(frame.tag.subarray(16));
      stdin.write(end);
      stdin.uncork();
    });
  }

  close() {
    if (!this.stopped) {
      this.stopped = true;
      this.proc.child.kill("SIGKILL");
    }
    return this.proc.closed;
  }
}
