import { mkdir, unlink, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';

/**
 * Where processed product images are kept (Q-27). Only local disk exists for now; an
 * S3-compatible bucket can implement the same interface without touching the product code.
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
