// FLV 文件头含 PreviousTagSize0，标签长度含末尾的 PreviousTagSize。
const FILE_HEADER = 13;
const TAG_HEADER = 11;
const PREVIOUS_SIZE = 4;
const INITIAL_LIMIT = 256 * 1024;

export class FlvAssembler {
  private fileHeader = true;
  private pending: Buffer | undefined;
  private filled = 0;
  private target = 0;

  push(chunk: Buffer): Buffer[] {
    const parts: Buffer[] = [];
    let offset = 0;
    while (offset < chunk.length) {
      const available = chunk.length - offset;
      if (!this.pending) {
        // 标签头跨块时先补齐头部，随后才能读取 24 位 DataSize。
        this.target = this.fileHeader
          ? FILE_HEADER
          : available < TAG_HEADER
            ? TAG_HEADER
            : TAG_HEADER + chunk.readUIntBE(offset + 1, 3) + PREVIOUS_SIZE;
        if (available >= this.target) {
          parts.push(chunk.subarray(offset, offset + this.target));
          offset += this.target;
          this.fileHeader = false;
          continue;
        }
        // 避免仅凭异常长度声明立即分配近 16 MiB。
        this.pending = Buffer.allocUnsafe(
          Math.min(this.target, Math.max(INITIAL_LIMIT, available)),
        );
      }

      const count = Math.min(available, this.target - this.filled);
      const required = this.filled + count;
      if (required > this.pending.length) {
        const capacity = Math.max(
          required,
          INITIAL_LIMIT,
          this.pending.length * 2,
        );
        const grown = Buffer.allocUnsafe(Math.min(this.target, capacity));
        this.pending.copy(grown, 0, 0, this.filled);
        this.pending = grown;
      }
      chunk.copy(this.pending, this.filled, offset, offset + count);
      this.filled = required;
      offset += count;
      if (this.filled < this.target) break;
      if (this.target === TAG_HEADER) {
        this.target += this.pending.readUIntBE(1, 3) + PREVIOUS_SIZE;
        continue;
      }
      parts.push(this.pending);
      this.fileHeader = false;
      this.discardPartial();
    }
    return parts;
  }

  discardPartial(): void {
    this.pending = undefined;
    this.filled = 0;
  }
}
