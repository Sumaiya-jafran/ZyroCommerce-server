import { randomUUID } from 'node:crypto';

import type { Actor } from '../../domain/actor.js';
import { AppError } from '../../lib/errors.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { writeAudit } from '../audit/service.js';
import { processProductImage } from '../media/images.js';
import type { ImageStorage } from '../media/storage.js';
import { loadAdminProduct } from './service.js';

/** A product's gallery holds at most this many photos. */
export const MAX_IMAGES_PER_PRODUCT = 12;

const notFound = () => new AppError(404, 'NOT_FOUND', 'Photo not found');

/** Processes an upload and adds it to the end of the gallery (first photo becomes primary). */
export async function addProductImage(
  prisma: PrismaClient,
  storage: ImageStorage,
  input: { productId: string; bytes: Buffer; altText: string; actor: Actor; requestId?: string },
) {
  const product = await prisma.product.findUnique({
    where: { id: input.productId },
    include: { _count: { select: { images: true } } },
  });
  if (!product) throw new AppError(404, 'NOT_FOUND', 'Product not found');
  if (product._count.images >= MAX_IMAGES_PER_PRODUCT) {
    throw new AppError(
      422,
      'TOO_MANY_IMAGES',
      `A product can have up to ${String(MAX_IMAGES_PER_PRODUCT)} photos`,
    );
  }
  const image = await processProductImage(input.bytes);
  // Random file names: never derived from the upload, so nothing the uploader chose reaches disk.
  const url = await storage.put(
    `products/${product.id}/${randomUUID()}.webp`,
    image.bytes,
    image.contentType,
  );
  try {
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "Product" WHERE "id" = ${product.id}::uuid FOR UPDATE`;
      const last = await tx.productImage.aggregate({
        where: { productId: product.id },
        _max: { sortOrder: true },
        _count: true,
      });
      const created = await tx.productImage.create({
        data: {
          productId: product.id,
          url,
          altText: input.altText,
          sortOrder: (last._max.sortOrder ?? -1) + 1,
          isPrimary: last._count === 0,
          width: image.width,
          height: image.height,
        },
      });
      await writeAudit(tx, {
        actor: input.actor,
        action: 'product.image.add',
        entity: 'Product',
        entityId: product.id,
        after: { imageId: created.id },
        requestId: input.requestId ?? null,
      });
    });
  } catch (error) {
    await storage.remove(url);
    throw error;
  }
  return loadAdminProduct(prisma, product.id);
}

export async function updateImageAlt(prisma: PrismaClient, imageId: string, altText: string) {
  const image = await prisma.productImage.findUnique({ where: { id: imageId } });
  if (!image) throw notFound();
  await prisma.productImage.update({ where: { id: imageId }, data: { altText } });
  return loadAdminProduct(prisma, image.productId);
}

/** Sets the gallery order and the primary photo in one go. `imageIds` must list every photo. */
export async function arrangeImages(
  prisma: PrismaClient,
  productId: string,
  input: { imageIds: string[]; primaryId: string },
) {
  return prisma.$transaction(async (tx) => {
    const images = await tx.productImage.findMany({ where: { productId }, select: { id: true } });
    const ids = new Set(images.map((i) => i.id));
    const listed = new Set(input.imageIds);
    if (
      listed.size !== input.imageIds.length ||
      listed.size !== ids.size ||
      ![...listed].every((id) => ids.has(id)) ||
      !ids.has(input.primaryId)
    ) {
      throw new AppError(
        422,
        'INVALID_IMAGE_ORDER',
        'List every photo of this product exactly once',
      );
    }
    // Clear the primary first: a partial unique index allows only one per product.
    await tx.productImage.updateMany({ where: { productId }, data: { isPrimary: false } });
    for (const [index, id] of input.imageIds.entries()) {
      await tx.productImage.update({
        where: { id },
        data: { sortOrder: index, isPrimary: id === input.primaryId },
      });
    }
    return loadAdminProduct(tx, productId);
  });
}

export async function deleteImage(
  prisma: PrismaClient,
  storage: ImageStorage,
  imageId: string,
  actor: Actor,
  requestId?: string,
) {
  const image = await prisma.productImage.findUnique({ where: { id: imageId } });
  if (!image) throw notFound();
  const product = await prisma.$transaction(async (tx) => {
    await tx.productImage.delete({ where: { id: imageId } });
    if (image.isPrimary) {
      const next = await tx.productImage.findFirst({
        where: { productId: image.productId },
        orderBy: { sortOrder: 'asc' },
      });
      if (next) await tx.productImage.update({ where: { id: next.id }, data: { isPrimary: true } });
    }
    await writeAudit(tx, {
      actor,
      action: 'product.image.delete',
      entity: 'Product',
      entityId: image.productId,
      before: { imageId },
      requestId: requestId ?? null,
    });
    return loadAdminProduct(tx, image.productId);
  });
  // Duplicated products and past orders share files; remove the file only when nothing uses it.
  const [stillShown, inOrders] = await Promise.all([
    prisma.productImage.count({ where: { url: image.url } }),
    prisma.orderItem.count({ where: { imageUrl: image.url } }),
  ]);
  if (stillShown === 0 && inOrders === 0) {
    await storage.remove(image.url);
  }
  return product;
}
