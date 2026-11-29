import sharp from 'sharp';

import { AppError } from '../../lib/errors.js';

/** Longest side of a stored product image. Next.js serves smaller sizes from it. */
export const MAX_IMAGE_EDGE = 1600;
/** Refuse decompression bombs: images over 40 megapixels are not decoded. */
const MAX_INPUT_PIXELS = 40_000_000;
const ACCEPTED_FORMATS = new Set(['jpeg', 'png', 'webp', 'avif']);

export interface ProcessedImage {
  bytes: Buffer;
  width: number;
  height: number;
  contentType: 'image/webp';
}

const invalid = () => new AppError(422, 'INVALID_IMAGE', 'Upload a JPEG, PNG, WebP or AVIF photo');

/**
 * Checks an upload by decoding it (never by its name or declared type), then re-encodes it as
 * WebP at most 1600 px on the longest side (NFR uploads). Re-encoding drops any metadata such as
 * camera location, and anything that is not a real image fails to decode.
 */
export async function processProductImage(input: Buffer): Promise<ProcessedImage> {
  let format: string | undefined;
  try {
    ({ format } = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS }).metadata());
  } catch {
    throw invalid();
  }
  if (!format || !ACCEPTED_FORMATS.has(format)) throw invalid();
  try {
    const { data, info } = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS })
      .rotate() // apply the camera's orientation before metadata is dropped
      .resize({
        width: MAX_IMAGE_EDGE,
        height: MAX_IMAGE_EDGE,
        fit: 'inside',
        withoutEnlargement: true,
      })
      .webp({ quality: 82 })
      .toBuffer({ resolveWithObject: true });
    return { bytes: data, width: info.width, height: info.height, contentType: 'image/webp' };
  } catch {
    throw invalid();
  }
}
