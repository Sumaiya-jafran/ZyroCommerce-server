/**
 * Product CSV import (Release 2, R2-1, A-103). Reads the same columns as the CSV export, so a
 * downloaded file can be edited and uploaded again.
 *
 * - Products are matched by `slug` (made from the name when blank); sizes by `sku`.
 * - A first upload only checks the file and says what would change (preview). With `apply`, every
 *   row is written in one transaction, or none is: a single bad row stops the whole import.
 * - New products are created as drafts; the import never publishes, unpublishes or archives.
 * - `stock` sets the opening stock of new sizes only (needs Manage stock). Stock of existing sizes
 *   is never changed by an import, because orders may have reserved it since the file was made.
 * - Categories, leagues, teams and brands must already exist; they are matched by name.
 * - Price changes and new products and sizes write the same audit entries as the product pages.
 */
import type { Actor } from '../../domain/actor.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { parseCsv, unguardCell } from '../../lib/csv-parse.js';
import { AppError } from '../../lib/errors.js';
import type { PrismaClient, Tx } from '../../lib/prisma.js';
import { SLUG_PATTERN, slugify } from '../../lib/slug.js';
import { writeAudit } from '../audit/service.js';
import { adjustStock } from '../inventory/service.js';

export const IMPORT_MAX_ROWS = 2000;
const SKU_PATTERN = /^[A-Z0-9][A-Z0-9-]{1,63}$/;
const TAKA = /^\d{1,7}(\.\d{1,2})?$/;

const REQUIRED = [
  'product_name',
  'category',
  'original_price_bdt',
  'sku',
  'size',
  'colour',
] as const;
const OPTIONAL = [
  'slug',
  'description',
  'league',
  'team',
  'brand',
  'sale_price_bdt',
  'variant_price_bdt',
  'stock',
  'variant_active',
  // In the export, but never imported:
  'status',
  'returned_awaiting_check',
] as const;
type Column = (typeof REQUIRED)[number] | (typeof OPTIONAL)[number];

export type RowAction = 'CREATE' | 'UPDATE' | 'UNCHANGED';

export interface ImportRowResult {
  /** Row number in the file, counting the header as row 1. */
  row: number;
  slug: string;
  sku: string;
  product: RowAction | null;
  variant: RowAction | null;
  /** What changes, in words, e.g. "price 1,500 → 1,200". */
  changes: string[];
  errors: string[];
}

export interface ImportReport {
  applied: boolean;
  rows: ImportRowResult[];
  summary: {
    productsCreated: number;
    productsUpdated: number;
    sizesCreated: number;
    sizesUpdated: number;
    unchanged: number;
    rowsWithErrors: number;
  };
}

export const importErrors = {
  badFile: (message: string) => new AppError(422, 'INVALID_CSV', message),
};

interface ProductPlan {
  slug: string;
  name: string;
  description: string | null;
  categoryId: string;
  leagueId: string | null;
  teamId: string | null;
  brandId: string | null;
  originalPrice: number;
  salePrice: number | null;
  firstRow: number;
}

interface VariantPlan {
  row: number;
  slug: string;
  sku: string;
  size: string;
  colour: string;
  price: number | null;
  stock: number;
  isActive: boolean;
}

function parseTaka(value: string): number | null | undefined {
  const v = value.trim().replace(/,/g, '');
  if (v === '') return null;
  if (!TAKA.test(v)) return undefined;
  return Math.round(Number(v) * 100);
}

function parseBool(value: string): boolean | undefined {
  const v = value.trim().toLowerCase();
  if (v === '') return true;
  if (['true', 'yes', '1', 'y'].includes(v)) return true;
  if (['false', 'no', '0', 'n'].includes(v)) return false;
  return undefined;
}

const takaText = (paisa: number | null) =>
  paisa === null ? 'none' : (paisa / 100).toLocaleString('en-US', { maximumFractionDigits: 2 });

/** Name -> id, matched without regard to case or extra spaces; null when the name is blank. */
function byName(rows: { id: string; name: string }[]) {
  const map = new Map<string, string[]>();
  for (const r of rows) {
    const key = r.name.trim().toLowerCase();
    map.set(key, [...(map.get(key) ?? []), r.id]);
  }
  return (name: string, label: string, errors: string[]): string | null => {
    const key = name.trim().toLowerCase();
    if (!key) return null;
    const ids = map.get(key) ?? [];
    if (ids.length === 1) return ids[0] ?? null;
    errors.push(
      ids.length === 0
        ? `${label} "${name.trim()}" does not exist; add it first`
        : `More than one ${label.toLowerCase()} is called "${name.trim()}"`,
    );
    return null;
  };
}

export async function importProductsCsv(
  prisma: PrismaClient,
  text: string,
  options: { apply: boolean; actor: Actor; canSetStock: boolean; requestId?: string | undefined },
): Promise<ImportReport> {
  let table: string[][];
  try {
    table = parseCsv(text);
  } catch (error) {
    throw importErrors.badFile(
      error instanceof Error ? `The file is not valid CSV: ${error.message}` : 'Not valid CSV',
    );
  }
  const [header, ...body] = table;
  if (!header) throw importErrors.badFile('The file is empty');
  const columns = header.map((h) => h.trim().toLowerCase());
  const missing = REQUIRED.filter((c) => !columns.includes(c));
  if (missing.length > 0) {
    throw importErrors.badFile(`Missing columns: ${missing.join(', ')}`);
  }
  const unknown = columns.filter(
    (c) => c && !(REQUIRED as readonly string[]).concat(OPTIONAL).includes(c),
  );
  if (unknown.length > 0) throw importErrors.badFile(`Unknown columns: ${unknown.join(', ')}`);
  if (body.length === 0) throw importErrors.badFile('The file has no product rows');
  if (body.length > IMPORT_MAX_ROWS) {
    throw importErrors.badFile(`Import at most ${String(IMPORT_MAX_ROWS)} rows at a time`);
  }
  const index = new Map(columns.map((c, i) => [c, i]));
  const cell = (row: string[], column: Column) => {
    const i = index.get(column);
    return i === undefined ? '' : unguardCell(row[i] ?? '').trim();
  };

  const [categories, leagues, teams, brands] = await Promise.all([
    prisma.category.findMany({ select: { id: true, name: true } }),
    prisma.league.findMany({ select: { id: true, name: true } }),
    prisma.team.findMany({ select: { id: true, name: true } }),
    prisma.brand.findMany({ select: { id: true, name: true } }),
  ]);
  const category = byName(categories);
  const league = byName(leagues);
  const team = byName(teams);
  const brand = byName(brands);

  const results: ImportRowResult[] = [];
  const products = new Map<string, ProductPlan>();
  const variants: VariantPlan[] = [];
  const skuRow = new Map<string, number>();
  const sizeKeyRow = new Map<string, number>();

  body.forEach((raw, i) => {
    const row = i + 2;
    const errors: string[] = [];
    const name = cell(raw, 'product_name');
    if (name.length < 2 || name.length > 150) errors.push('Product name: 2 to 150 characters');
    const slug = cell(raw, 'slug').toLowerCase() || slugify(name);
    if (!SLUG_PATTERN.test(slug) || slug.length > 100) {
      errors.push('Slug: lower-case letters, numbers and hyphens');
    }
    const description = cell(raw, 'description');
    if (description.length > 5000) errors.push('Description: at most 5,000 characters');
    const originalPrice = parseTaka(cell(raw, 'original_price_bdt'));
    if (!originalPrice) errors.push('Original price: an amount in taka, e.g. 1500');
    const salePrice = parseTaka(cell(raw, 'sale_price_bdt'));
    if (salePrice === undefined || salePrice === 0) errors.push('Sale price: an amount in taka');
    if (originalPrice && salePrice && salePrice > originalPrice) {
      errors.push('The sale price cannot be higher than the original price');
    }
    const sku = cell(raw, 'sku').toUpperCase();
    if (!SKU_PATTERN.test(sku)) errors.push('SKU: letters, numbers and hyphens');
    const size = cell(raw, 'size');
    if (size.length < 1 || size.length > 10) errors.push('Size: 1 to 10 characters');
    const colour = cell(raw, 'colour');
    if (colour.length < 1 || colour.length > 40) errors.push('Colour: 1 to 40 characters');
    const variantPrice = parseTaka(cell(raw, 'variant_price_bdt'));
    if (variantPrice === undefined || variantPrice === 0) {
      errors.push('Size price: an amount in taka, or leave it empty');
    }
    const stockText = cell(raw, 'stock');
    const stock = stockText === '' ? 0 : /^\d{1,6}$/.test(stockText) ? Number(stockText) : NaN;
    if (Number.isNaN(stock)) errors.push('Stock: a whole number');
    const isActive = parseBool(cell(raw, 'variant_active'));
    if (isActive === undefined) errors.push('Size active: true or false');

    const categoryId = category(cell(raw, 'category'), 'Category', errors);
    if (!cell(raw, 'category')) errors.push('Category is required');
    const leagueId = league(cell(raw, 'league'), 'League', errors);
    const teamId = team(cell(raw, 'team'), 'Team', errors);
    const brandId = brand(cell(raw, 'brand'), 'Brand', errors);

    if (sku) {
      const earlier = skuRow.get(sku);
      if (earlier) errors.push(`SKU ${sku} is also on row ${String(earlier)}`);
      else skuRow.set(sku, row);
    }
    const sizeKey = `${slug}|${size.toLowerCase()}|${colour.toLowerCase()}`;
    const sizeEarlier = sizeKeyRow.get(sizeKey);
    if (sizeEarlier) errors.push(`The same size and colour is also on row ${String(sizeEarlier)}`);
    else sizeKeyRow.set(sizeKey, row);

    if (errors.length === 0 && categoryId && originalPrice) {
      const plan: ProductPlan = {
        slug,
        name,
        description: description || null,
        categoryId,
        leagueId,
        teamId,
        brandId,
        originalPrice,
        salePrice: salePrice ?? null,
        firstRow: row,
      };
      const existing = products.get(slug);
      if (!existing) products.set(slug, plan);
      else {
        const differs = (
          [
            'name',
            'categoryId',
            'leagueId',
            'teamId',
            'brandId',
            'originalPrice',
            'salePrice',
          ] as const
        ).some((k) => existing[k] !== plan[k]);
        if (differs || (plan.description && plan.description !== existing.description)) {
          errors.push(
            `Product details (name, prices, category, league, team, brand) differ from row ${String(existing.firstRow)}; every size of one product needs the same details`,
          );
        }
      }
      variants.push({
        row,
        slug,
        sku,
        size,
        colour,
        price: variantPrice ?? null,
        stock,
        isActive: isActive ?? true,
      });
    }
    results.push({ row, slug, sku, product: null, variant: null, changes: [], errors });
  });

  // Compare with what is in the shop now.
  const current = await prisma.product.findMany({
    where: { slug: { in: [...products.keys()] } },
  });
  const currentBySlug = new Map(current.map((p) => [p.slug, p]));
  const currentVariants = await prisma.productVariant.findMany({
    where: {
      OR: [
        { sku: { in: variants.map((v) => v.sku) } },
        { productId: { in: current.map((p) => p.id) } },
      ],
    },
  });
  const variantBySku = new Map(currentVariants.map((v) => [v.sku, v]));
  const resultByRow = new Map(results.map((r) => [r.row, r]));
  const productAction = new Map<string, RowAction>();

  for (const [slug, plan] of products) {
    const now = currentBySlug.get(slug);
    const result = resultByRow.get(plan.firstRow);
    if (!now) {
      productAction.set(slug, 'CREATE');
      result?.changes.push('new product (draft)');
      continue;
    }
    const changes: string[] = [];
    if (now.name !== plan.name) changes.push(`name → ${plan.name}`);
    if (plan.description && now.description !== plan.description) changes.push('description');
    if (now.categoryId !== plan.categoryId) changes.push('category');
    if (now.leagueId !== plan.leagueId) changes.push('league');
    if (now.teamId !== plan.teamId) changes.push('team');
    if (now.brandId !== plan.brandId) changes.push('brand');
    if (now.originalPrice !== plan.originalPrice) {
      changes.push(`price ${takaText(now.originalPrice)} → ${takaText(plan.originalPrice)}`);
    }
    if (now.salePrice !== plan.salePrice) {
      changes.push(`sale price ${takaText(now.salePrice)} → ${takaText(plan.salePrice)}`);
    }
    productAction.set(slug, changes.length > 0 ? 'UPDATE' : 'UNCHANGED');
    result?.changes.push(...changes);
  }

  for (const v of variants) {
    const result = resultByRow.get(v.row);
    if (!result) continue;
    const product = currentBySlug.get(v.slug);
    result.product = productAction.get(v.slug) ?? null;
    if (result.product !== null && products.get(v.slug)?.firstRow !== v.row) {
      // Product changes are listed once, on the product's first row.
      result.product = result.product === 'CREATE' ? 'CREATE' : 'UNCHANGED';
    }
    const existing = variantBySku.get(v.sku);
    if (!existing) {
      const clash = product
        ? currentVariants.find(
            (c) =>
              c.productId === product.id &&
              c.size.toLowerCase() === v.size.toLowerCase() &&
              c.colour.toLowerCase() === v.colour.toLowerCase(),
          )
        : undefined;
      if (clash) {
        result.errors.push(`This size and colour already exists with SKU ${clash.sku}`);
        continue;
      }
      if (v.stock > 0 && !options.canSetStock) {
        result.errors.push('Setting opening stock needs the Manage stock permission');
        continue;
      }
      result.variant = 'CREATE';
      result.changes.push(
        `new size ${v.size} ${v.colour}${v.stock > 0 ? `, stock ${String(v.stock)}` : ''}`,
      );
      continue;
    }
    if (existing.productId !== product?.id) {
      result.errors.push(`SKU ${v.sku} belongs to another product`);
      continue;
    }
    const changes: string[] = [];
    if (existing.size !== v.size) changes.push(`size → ${v.size}`);
    if (existing.colour !== v.colour) changes.push(`colour → ${v.colour}`);
    if (existing.price !== v.price) {
      changes.push(`size price ${takaText(existing.price)} → ${takaText(v.price)}`);
    }
    if (existing.isActive !== v.isActive) changes.push(v.isActive ? 'size on' : 'size off');
    result.variant = changes.length > 0 ? 'UPDATE' : 'UNCHANGED';
    result.changes.push(...changes);
  }

  const summary = {
    productsCreated: [...productAction.values()].filter((a) => a === 'CREATE').length,
    productsUpdated: [...productAction.values()].filter((a) => a === 'UPDATE').length,
    sizesCreated: results.filter((r) => r.variant === 'CREATE').length,
    sizesUpdated: results.filter((r) => r.variant === 'UPDATE').length,
    unchanged: results.filter(
      (r) =>
        r.errors.length === 0 &&
        r.variant === 'UNCHANGED' &&
        (r.product === 'UNCHANGED' || r.product === null),
    ).length,
    rowsWithErrors: results.filter((r) => r.errors.length > 0).length,
  };

  if (!options.apply || summary.rowsWithErrors > 0) {
    return { applied: false, rows: results, summary };
  }

  await prisma.$transaction(
    async (tx) => {
      const ids = new Map<string, string>();
      for (const [slug, plan] of products) {
        const now = currentBySlug.get(slug);
        const action = productAction.get(slug);
        if (!now) {
          ids.set(slug, await createImportedProduct(tx, plan, options));
        } else {
          ids.set(slug, now.id);
          if (action === 'UPDATE') await updateImportedProduct(tx, now, plan, options);
        }
      }
      for (const v of variants) {
        const productId = ids.get(v.slug);
        const existing = variantBySku.get(v.sku);
        if (!productId) continue;
        if (!existing) await createImportedVariant(tx, productId, v, options);
        else await updateImportedVariant(tx, existing, v, options);
      }
      await writeAudit(tx, {
        actor: options.actor,
        action: 'product.import',
        entity: 'Product',
        entityId: 'csv-import',
        after: summary,
        requestId: options.requestId ?? null,
      });
    },
    { timeout: 60_000 },
  );
  return { applied: true, rows: results, summary };
}

interface Options {
  actor: Actor;
  requestId?: string | undefined;
}

async function createImportedProduct(tx: Tx, plan: ProductPlan, options: Options) {
  const product = await tx.product.create({
    data: {
      name: plan.name,
      slug: plan.slug,
      // A product needs a description; the name stands in until staff write one.
      description: plan.description ?? plan.name,
      categoryId: plan.categoryId,
      leagueId: plan.leagueId,
      teamId: plan.teamId,
      brandId: plan.brandId,
      originalPrice: plan.originalPrice,
      salePrice: plan.salePrice,
      status: 'DRAFT',
    },
  });
  await writeAudit(tx, {
    actor: options.actor,
    action: 'product.create',
    entity: 'Product',
    entityId: product.id,
    after: {
      name: product.name,
      originalPrice: product.originalPrice,
      salePrice: product.salePrice,
      source: 'csv',
    },
    requestId: options.requestId ?? null,
  });
  return product.id;
}

async function updateImportedProduct(
  tx: Tx,
  before: Prisma.ProductGetPayload<object>,
  plan: ProductPlan,
  options: Options,
) {
  const after = await tx.product.update({
    where: { id: before.id },
    data: {
      name: plan.name,
      ...(plan.description ? { description: plan.description } : {}),
      categoryId: plan.categoryId,
      leagueId: plan.leagueId,
      teamId: plan.teamId,
      brandId: plan.brandId,
      originalPrice: plan.originalPrice,
      salePrice: plan.salePrice,
    },
  });
  if (after.originalPrice !== before.originalPrice || after.salePrice !== before.salePrice) {
    await writeAudit(tx, {
      actor: options.actor,
      action: 'product.price.update',
      entity: 'Product',
      entityId: before.id,
      before: { originalPrice: before.originalPrice, salePrice: before.salePrice },
      after: { originalPrice: after.originalPrice, salePrice: after.salePrice, source: 'csv' },
      requestId: options.requestId ?? null,
    });
  }
  const changed = (
    ['name', 'description', 'categoryId', 'leagueId', 'teamId', 'brandId'] as const
  ).filter((k) => before[k] !== after[k]);
  if (changed.length > 0) {
    await writeAudit(tx, {
      actor: options.actor,
      action: 'product.update',
      entity: 'Product',
      entityId: before.id,
      after: { fields: changed, source: 'csv' },
      requestId: options.requestId ?? null,
    });
  }
}

async function createImportedVariant(tx: Tx, productId: string, v: VariantPlan, options: Options) {
  const variant = await tx.productVariant.create({
    data: {
      productId,
      size: v.size,
      colour: v.colour,
      sku: v.sku,
      price: v.price,
      isActive: v.isActive,
    },
  });
  await writeAudit(tx, {
    actor: options.actor,
    action: 'variant.create',
    entity: 'ProductVariant',
    entityId: variant.id,
    after: { sku: variant.sku, price: variant.price, source: 'csv' },
    requestId: options.requestId ?? null,
  });
  if (v.stock > 0) {
    await adjustStock(tx, {
      variantId: variant.id,
      qty: v.stock,
      reason: 'INITIAL_STOCK',
      note: 'Opening stock from a CSV import',
      actor: options.actor,
      ...(options.requestId ? { requestId: options.requestId } : {}),
    });
  }
}

async function updateImportedVariant(
  tx: Tx,
  before: Prisma.ProductVariantGetPayload<object>,
  v: VariantPlan,
  options: Options,
) {
  if (
    before.size === v.size &&
    before.colour === v.colour &&
    before.price === v.price &&
    before.isActive === v.isActive
  ) {
    return;
  }
  const after = await tx.productVariant.update({
    where: { id: before.id },
    data: { size: v.size, colour: v.colour, price: v.price, isActive: v.isActive },
  });
  if (after.price !== before.price) {
    await writeAudit(tx, {
      actor: options.actor,
      action: 'variant.price.update',
      entity: 'ProductVariant',
      entityId: before.id,
      before: { price: before.price },
      after: { price: after.price, source: 'csv' },
      requestId: options.requestId ?? null,
    });
  }
  const changed = (['size', 'colour', 'isActive'] as const).filter((k) => before[k] !== after[k]);
  if (changed.length > 0) {
    await writeAudit(tx, {
      actor: options.actor,
      action: 'variant.update',
      entity: 'ProductVariant',
      entityId: before.id,
      after: { fields: changed, isActive: after.isActive, source: 'csv' },
      requestId: options.requestId ?? null,
    });
  }
}
