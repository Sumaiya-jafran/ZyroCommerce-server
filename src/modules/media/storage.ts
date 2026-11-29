import { DeleteObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/**
 * Where processed product images are kept (Q-27): local disk (one server, development) or an
 * S3-compatible bucket (several servers, production). Product code only sees this interface.
 */
export interface ImageStorage {
  /** Stores bytes under a server-generated key and returns the public URL. */
  put(key: string, bytes: Buffer, contentType: string): Promise<string>;
  /** Removes a stored file by the URL `put` returned. Missing files are ignored. */
  remove(url: string): Promise<void>;
  /** The folder served at /media, when the API serves files itself. */
  readonly localDir: string | null;
}

const KEY_PATTERN = /^[a-z0-9][a-z0-9/-]*\.(webp)$/;

export class LocalDiskStorage implements ImageStorage {
  readonly localDir: string;
  readonly #publicBase: string;

  constructor(dir: string, publicBaseUrl: string) {
    this.localDir = resolve(dir);
    this.#publicBase = publicBaseUrl.replace(/\/+$/, '');
  }

  async put(key: string, bytes: Buffer): Promise<string> {
    if (!KEY_PATTERN.test(key) || key.includes('..')) throw new Error('Invalid storage key');
    const path = join(this.localDir, key);
    await mkdir(join(path, '..'), { recursive: true });
    await writeFile(path, bytes, { flag: 'wx' });
    return `${this.#publicBase}/${key}`;
  }

  async remove(url: string): Promise<void> {
    if (!url.startsWith(`${this.#publicBase}/`)) return;
    const key = url.slice(this.#publicBase.length + 1);
    if (!KEY_PATTERN.test(key) || key.includes('..')) return;
    await unlink(join(this.localDir, key)).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    });
  }
}

/** The two S3 calls the bucket storage needs, so tests can stand in for the real client. */
export interface S3Like {
  send(command: PutObjectCommand | DeleteObjectCommand): Promise<unknown>;
}

/**
 * An S3-compatible bucket (AWS S3, Cloudflare R2, MinIO …), Q-27. Files are public through
 * `publicBaseUrl` (the bucket's public address or a CDN in front of it); the API never serves them.
 */
export class S3Storage implements ImageStorage {
  readonly localDir = null;
  readonly #client: S3Like;
  readonly #bucket: string;
  readonly #publicBase: string;

  constructor(options: { client: S3Like; bucket: string; publicBaseUrl: string }) {
    this.#client = options.client;
    this.#bucket = options.bucket;
    this.#publicBase = options.publicBaseUrl.replace(/\/+$/, '');
  }

  async put(key: string, bytes: Buffer, contentType: string): Promise<string> {
    if (!KEY_PATTERN.test(key) || key.includes('..')) throw new Error('Invalid storage key');
    await this.#client.send(
      new PutObjectCommand({
        Bucket: this.#bucket,
        Key: key,
        Body: bytes,
        ContentType: contentType,
        // Keys are random and never reused, so browsers and CDNs may keep files for a year.
        CacheControl: 'public, max-age=31536000, immutable',
      }),
    );
    return `${this.#publicBase}/${key}`;
  }

  async remove(url: string): Promise<void> {
    if (!url.startsWith(`${this.#publicBase}/`)) return;
    const key = url.slice(this.#publicBase.length + 1);
    if (!KEY_PATTERN.test(key) || key.includes('..')) return;
    // S3 answers a delete of a missing key with success, so nothing to ignore here.
    await this.#client.send(new DeleteObjectCommand({ Bucket: this.#bucket, Key: key }));
  }
}
