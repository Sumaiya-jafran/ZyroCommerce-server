import { DeleteObjectCommand, PutObjectCommand } from '@aws-sdk/client-s3';
import { describe, expect, it } from 'vitest';

import { createMediaStorage } from '../../src/bootstrap.js';
import { loadEnv } from '../../src/config/env.js';
import { S3Storage, type S3Like } from '../../src/modules/media/storage.js';

class FakeS3 implements S3Like {
  readonly sent: (PutObjectCommand | DeleteObjectCommand)[] = [];
  send(command: PutObjectCommand | DeleteObjectCommand): Promise<unknown> {
    this.sent.push(command);
    return Promise.resolve({});
  }
}

const base = { DATABASE_URL: 'postgresql://u:p@localhost:5432/db', AUTH_SECRET: 'x'.repeat(40) };

describe('S3Storage', () => {
  it('uploads with a long cache and returns the public URL', async () => {
    const s3 = new FakeS3();
    const storage = new S3Storage({
      client: s3,
      bucket: 'zyro-media',
      publicBaseUrl: 'https://cdn.shop.test/',
    });
    const url = await storage.put('products/abc/1-1600.webp', Buffer.from('img'), 'image/webp');
    expect(url).toBe('https://cdn.shop.test/products/abc/1-1600.webp');
    const put = s3.sent[0];
    expect(put).toBeInstanceOf(PutObjectCommand);
    expect(put?.input).toMatchObject({
      Bucket: 'zyro-media',
      Key: 'products/abc/1-1600.webp',
      ContentType: 'image/webp',
      CacheControl: 'public, max-age=31536000, immutable',
    });
  });

  it('refuses odd keys and only deletes its own files', async () => {
    const s3 = new FakeS3();
    const storage = new S3Storage({
      client: s3,
      bucket: 'b',
      publicBaseUrl: 'https://cdn.shop.test',
    });
    await expect(
      storage.put('../etc/passwd.webp', Buffer.from(''), 'image/webp'),
    ).rejects.toThrow();
    await expect(storage.put('a.png', Buffer.from(''), 'image/png')).rejects.toThrow();
    await storage.remove('https://elsewhere.test/products/a.webp');
    await storage.remove('https://cdn.shop.test/products/../x.webp');
    expect(s3.sent).toHaveLength(0);
    await storage.remove('https://cdn.shop.test/products/a.webp');
    expect(s3.sent[0]).toBeInstanceOf(DeleteObjectCommand);
    expect(s3.sent[0]?.input).toEqual({ Bucket: 'b', Key: 'products/a.webp' });
  });
});

describe('media storage settings', () => {
  it('uses local disk by default and needs a bucket and public URL for s3', () => {
    expect(createMediaStorage(loadEnv(base)).localDir).not.toBeNull();
    expect(() => loadEnv({ ...base, MEDIA_STORAGE: 's3' })).toThrow(/S3_BUCKET/);
    expect(() => loadEnv({ ...base, MEDIA_STORAGE: 's3', S3_BUCKET: 'zyro' })).toThrow(
      /MEDIA_PUBLIC_URL/,
    );
    const s3 = createMediaStorage(
      loadEnv({
        ...base,
        MEDIA_STORAGE: 's3',
        S3_BUCKET: 'zyro',
        MEDIA_PUBLIC_URL: 'https://media.shop.test',
        S3_ENDPOINT: 'https://account.r2.cloudflarestorage.com',
      }),
    );
    expect(s3.localDir).toBeNull();
  });
});
