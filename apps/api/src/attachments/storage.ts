import { randomUUID } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, normalize } from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { env } from '../config/env';

/**
 * The storage seam (MN-029): local disk by default, any S3-compatible store
 * (MinIO, S3, R2) via env. Objects are content-addressed under
 * <record_id>/<attachment_id>/<kind>.
 */
export interface StorageDriver {
  put(key: string, data: Buffer, mime: string): Promise<void>;
  /**
   * Ticket #1514 - write a STREAM, never holding it in memory: the memory used is the stream's own chunk size, not the file's. Resolves with the
   * byte count written. If the stream errors (the reader's size limit, a dropped connection) nothing is left under `key`, and the error is thrown.
   */
  putStream(key: string, data: Readable, mime: string): Promise<number>;
  /** `range` (inclusive byte offsets) reads part of an object: a video is played from the middle, so it is never read from the start each time. */
  getStream(key: string, range?: { start: number; end: number }): Promise<Readable>;
  delete(key: string): Promise<void>;
}

export class LocalDiskStorage implements StorageDriver {
  constructor(private readonly root: string) {}

  private resolve(key: string): string {
    const path = normalize(join(this.root, key));
    if (!path.startsWith(normalize(this.root))) throw new Error('invalid storage key');
    return path;
  }

  async put(key: string, data: Buffer): Promise<void> {
    const path = this.resolve(key);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, data);
  }

  async putStream(key: string, data: Readable, _mime?: string): Promise<number> {
    const path = this.resolve(key);
    await mkdir(dirname(path), { recursive: true });
    const out = createWriteStream(path);
    try {
      await pipeline(data, out);
    } catch (error) {
      await rm(path, { force: true }); // a partial file is never left behind
      throw error;
    }
    return out.bytesWritten;
  }

  async getStream(key: string, range?: { start: number; end: number }): Promise<Readable> {
    return createReadStream(this.resolve(key), range);
  }

  async delete(key: string): Promise<void> {
    await rm(this.resolve(key), { force: true });
  }
}

export class S3Storage implements StorageDriver {
  private readonly client: S3Client;
  private readonly bucket: string;

  /** `client` is swappable for a test; production passes nothing and gets the configured one. */
  constructor(client?: Pick<S3Client, 'send'>) {
    const e = env();
    this.bucket = e.S3_BUCKET;
    this.client = (client as S3Client | undefined) ?? new S3Client({
      region: e.S3_REGION,
      endpoint: e.S3_ENDPOINT,
      forcePathStyle: e.S3_FORCE_PATH_STYLE,
      credentials:
        e.S3_ACCESS_KEY && e.S3_SECRET_KEY
          ? { accessKeyId: e.S3_ACCESS_KEY, secretAccessKey: e.S3_SECRET_KEY }
          : undefined,
    });
  }

  async put(key: string, data: Buffer, mime: string): Promise<void> {
    await this.client.send(
      new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: data, ContentType: mime }),
    );
  }

  /**
   * A stream of unknown length cannot be sent to S3 in one PutObject (it needs the length up front), and the multipart helper is not a
   * dependency here. So the stream goes to a temporary FILE first (flat memory, the disk takes the size), then that file is sent with its
   * length. The temporary file is always removed.
   */
  async putStream(key: string, data: Readable, mime: string): Promise<number> {
    const tmp = join(tmpdir(), `storyos-upload-${randomUUID()}`);
    try {
      await pipeline(data, createWriteStream(tmp));
      const { size } = await stat(tmp);
      await this.client.send(new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: createReadStream(tmp), ContentLength: size, ContentType: mime }));
      return size;
    } finally {
      await rm(tmp, { force: true });
    }
  }

  async getStream(key: string, range?: { start: number; end: number }): Promise<Readable> {
    const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key, ...(range ? { Range: `bytes=${range.start}-${range.end}` } : {}) }));
    return result.Body as Readable;
  }

  async delete(key: string): Promise<void> {
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }
}

let driver: StorageDriver | undefined;

export function getStorage(): StorageDriver {
  if (!driver) {
    driver = env().STORAGE_DRIVER === 's3' ? new S3Storage() : new LocalDiskStorage(env().ATTACHMENTS_DIR);
  }
  return driver;
}
