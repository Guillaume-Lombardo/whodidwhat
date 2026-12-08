import type { Readable } from 'node:stream';

/**
 * Pull-based byte reader over a stream, for the sequential parsers of `git log -z` output.
 * The stream is consumed through its async iterator, so reading pauses the producer
 * (backpressure) and output is never buffered beyond one chunk plus the current token.
 */
export class ByteReader {
  private buf: Buffer = Buffer.alloc(0);
  private pos = 0;
  private done = false;
  private readonly iterator: AsyncIterator<Buffer>;

  constructor(stream: Readable) {
    this.iterator = (stream as AsyncIterable<Buffer>)[Symbol.asyncIterator]();
  }

  private async fill(): Promise<boolean> {
    if (this.done) return false;
    const next = await this.iterator.next();
    if (next.done) {
      this.done = true;
      return false;
    }
    const rest = this.buf.subarray(this.pos);
    this.buf = rest.length === 0 ? next.value : Buffer.concat([rest, next.value]);
    this.pos = 0;
    return true;
  }

  /** Next byte without consuming it, or -1 at end of stream. */
  async peek(): Promise<number> {
    while (this.pos >= this.buf.length) {
      if (!(await this.fill())) return -1;
    }
    return this.buf[this.pos] ?? -1;
  }

  skip(n: number): void {
    this.pos += n;
  }

  /**
   * Reads up to (excluding) the delimiter and consumes the delimiter. At end of stream returns
   * the remaining bytes if `allowEof` (null if there are none), otherwise throws.
   */
  async readUntil(delim: number, allowEof = false): Promise<Buffer | null> {
    let searchFrom = this.pos;
    for (;;) {
      const idx = this.buf.indexOf(delim, searchFrom);
      if (idx !== -1) {
        const out = this.buf.subarray(this.pos, idx);
        this.pos = idx + 1;
        return out;
      }
      searchFrom = this.buf.length - this.pos;
      if (!(await this.fill())) {
        const rest = this.buf.subarray(this.pos);
        this.pos = this.buf.length;
        if (!allowEof) throw new Error('unexpected end of git output');
        return rest.length > 0 ? rest : null;
      }
      // fill() rebased the buffer at the unread bytes: resume the search after those already seen.
      searchFrom = this.pos + searchFrom;
    }
  }

  /** Discards bytes up to and including the delimiter (or to end of stream) without copying. */
  async skipUntil(delim: number): Promise<void> {
    for (;;) {
      const idx = this.buf.indexOf(delim, this.pos);
      if (idx !== -1) {
        this.pos = idx + 1;
        return;
      }
      this.pos = this.buf.length;
      if (!(await this.fill())) return;
    }
  }

  /** Stops reading: the underlying stream is destroyed. */
  async close(): Promise<void> {
    await this.iterator.return?.();
  }
}
