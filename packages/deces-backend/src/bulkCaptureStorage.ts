import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readdir, rename, unlink } from 'node:fs/promises';
import { join } from 'node:path';

const segmentName = /^capture-(\d{13})-[a-f0-9-]{36}\.ndjson$/;
const maxSegments = 4096;
const blockBytes = 4096;
const directoryReserve = 1024 * 1024;
export const maxSegmentBytes = 1024 * 1024;
// Charge an open, pruned segment for its entire lifetime. One reader per pod
// can hold one such segment. Keep a second segment's worth of headroom.
const readerReserve = 2 * maxSegmentBytes;
// The capture emptyDir is 64 MiB. Budget at most 75% including block rounding
// for every segment (including the active one) and directory overhead.
export const maxCaptureBytes = 48 * 1024 * 1024 - maxSegments * blockBytes - directoryReserve - readerReserve;

interface Segment {
  name: string;
  createdAt: number;
  bytes: number;
}

// One process owns the directory. The exporter can remove sealed segments.
export class BulkCaptureStorage {
  private segments: Segment[] = [];
  private active?: Segment;
  private bytes = 0;
  private initialized = false;

  constructor(
    private readonly directory: string,
    private readonly maxBytes: number,
    private readonly segmentBytes: number,
    private readonly ttlMs: number,
  ) {}

  private async remove(name: string): Promise<void> {
    try {
      await unlink(join(this.directory, name));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  private async scan(): Promise<void> {
    const segments: Segment[] = [];
    for (const name of await readdir(this.directory)) {
      if (name.endsWith('.open') && segmentName.test(name.slice(0, -5))) {
        // A process restart can leave an incomplete final record.
        await this.remove(name);
        continue;
      }
      const match = segmentName.exec(name);
      if (!match) continue;
      const stat = await lstat(join(this.directory, name)).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (!stat || !stat.isFile()) continue;
      // Older configurations could produce segments outside the reader bound.
      if (stat.size > maxSegmentBytes) await this.remove(name);
      else segments.push({name, createdAt: Number(match[1]), bytes: stat.size});
    }
    this.segments = segments.sort((a, b) => a.createdAt - b.createdAt);
    this.bytes = this.segments.reduce((total, segment) => total + segment.bytes, 0);
  }

  private async prune(now: number, incomingBytes: number): Promise<void> {
    const activeSegments = this.active || incomingBytes > 0 ? 1 : 0;
    while (this.segments.length) {
      const segment = this.segments[0];
      if (now - segment.createdAt < this.ttlMs && this.bytes + incomingBytes <= this.maxBytes &&
        this.segments.length + activeSegments <= maxSegments) return;
      await this.remove(segment.name);
      this.segments.shift();
      this.bytes -= segment.bytes;
    }
  }

  private async rotate(now: number): Promise<void> {
    this.initialized = false;
    if (this.active) {
      const segment = this.active;
      if (now - segment.createdAt >= this.ttlMs) {
        await this.remove(`${segment.name}.open`);
      } else {
        await rename(join(this.directory, `${segment.name}.open`), join(this.directory, segment.name));
      }
      this.active = undefined;
    }
    await this.scan();
  }

  async append(line: string, bytes: number): Promise<void> {
    const limit = Math.min(this.segmentBytes, this.maxBytes, maxSegmentBytes);
    if (bytes > limit) throw new Error('Capture record exceeds storage limit');
    const now = Date.now();
    if (!this.initialized || (this.active && (
      this.active.bytes + bytes > limit || now - this.active.createdAt >= this.ttlMs
    ))) await this.rotate(now);
    await this.prune(now, bytes);
    this.initialized = true;
    const segment = this.active ?? {name: `capture-${now}-${randomUUID()}.ndjson`, createdAt: now, bytes: 0};
    // eslint-disable-next-line no-bitwise
    const appendFlags = constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW;
    // eslint-disable-next-line no-bitwise
    const flags = this.active ? appendFlags : appendFlags | constants.O_CREAT | constants.O_EXCL;
    const file = await open(join(this.directory, `${segment.name}.open`), flags, 0o600);
    try {
      if (!this.active) await file.chmod(0o600);
      await file.writeFile(line);
      segment.bytes += bytes;
      this.bytes += bytes;
      this.active = segment;
    } catch (error) {
      // A short append must never be published as a sealed segment.
      try {
        await file.truncate(segment.bytes);
      } catch {
        this.active = undefined;
      }
      if (!this.active) this.initialized = false;
      throw error;
    } finally {
      await file.close();
    }
  }

  async seal(): Promise<void> {
    const now = Date.now();
    if (this.active || !this.initialized) await this.rotate(now);
    await this.prune(now, 0);
    this.initialized = true;
  }
}
