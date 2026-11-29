/**
 * Cloudinary photo storage (Q-27, A-91), through Cloudinary's official Node SDK (cloudinary@2.11.0).
 * Photos are already resized and converted to WebP by the API (processProductImage), so Cloudinary
 * only stores and serves them from its CDN; no Cloudinary transformations are used, which keeps the
 * free plan's credits for storage and bandwidth.
 */
import { v2 as cloudinary } from 'cloudinary';

import type { ImageStorage } from './storage.js';

const KEY_PATTERN = /^[a-z0-9][a-z0-9/-]*\.webp$/;
const PUBLIC_ID_PATTERN = /^[a-z0-9][a-z0-9/_-]*$/;

/** The two SDK calls this storage needs, so tests can stand in for Cloudinary. */
export interface CloudinaryLike {
  upload(
    bytes: Buffer,
    options: { public_id: string },
  ): Promise<{ secure_url: string; public_id: string }>;
  destroy(publicId: string): Promise<unknown>;
}

export class CloudinaryStorage implements ImageStorage {
  readonly localDir = null;
  readonly #client: CloudinaryLike;
  readonly #folder: string;
  /** Every URL Cloudinary returns for this account starts with this. */
  readonly #urlBase: string;

  constructor(options: { client: CloudinaryLike; cloudName: string; folder: string }) {
    this.#client = options.client;
    this.#folder = options.folder.replace(/\/+$/, '');
    this.#urlBase = `https://res.cloudinary.com/${options.cloudName}/image/upload/`;
  }

  /** Real client from the account's credentials (kept in environment variables). */
  static fromCredentials(options: {
    cloudName: string;
    apiKey: string;
    apiSecret: string;
    folder: string;
  }): CloudinaryStorage {
    cloudinary.config({
      cloud_name: options.cloudName,
      api_key: options.apiKey,
      api_secret: options.apiSecret,
      secure: true,
    });
    const client: CloudinaryLike = {
      upload: (bytes, { public_id }) =>
        new Promise((resolve, reject) => {
          const stream = cloudinary.uploader.upload_stream(
            {
              public_id,
              resource_type: 'image',
              // Keys are random and never reused: refuse to replace an existing photo.
              overwrite: false,
              unique_filename: false,
              use_filename: false,
            },
            (error, result) => {
              if (error || !result) {
                reject(new Error(`Cloudinary upload failed${error ? `: ${error.message}` : ''}`));
              } else {
                resolve({ secure_url: result.secure_url, public_id: result.public_id });
              }
            },
          );
          stream.end(bytes);
        }),
      destroy: (publicId) =>
        cloudinary.uploader.destroy(publicId, { resource_type: 'image', invalidate: true }),
    };
    return new CloudinaryStorage({ client, cloudName: options.cloudName, folder: options.folder });
  }

  async put(key: string, bytes: Buffer): Promise<string> {
    if (!KEY_PATTERN.test(key) || key.includes('..')) throw new Error('Invalid storage key');
    const publicId = `${this.#folder}/${key.slice(0, -'.webp'.length)}`;
    const result = await this.#client.upload(bytes, { public_id: publicId });
    if (!result.secure_url.startsWith(this.#urlBase)) {
      throw new Error('Cloudinary returned an unexpected address');
    }
    return result.secure_url;
  }

  async remove(url: string): Promise<void> {
    const publicId = this.publicIdOf(url);
    if (publicId) await this.#client.destroy(publicId);
  }

  /** The Cloudinary public id inside one of our URLs, or null for anything else. */
  publicIdOf(url: string): string | null {
    if (!url.startsWith(this.#urlBase)) return null;
    const path = url
      .slice(this.#urlBase.length)
      .replace(/^v\d+\//, '')
      .replace(/\.webp$/, '');
    if (!path.startsWith(`${this.#folder}/`) || path.includes('..')) return null;
    return PUBLIC_ID_PATTERN.test(path) ? path : null;
  }
}
