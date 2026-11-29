import { z } from 'zod';

import type { Actor } from '../../domain/actor.js';
import type { DeliveryRuleInput, PricingSettings } from '../../domain/pricing.js';
import { AppError } from '../../lib/errors.js';
import type { PrismaClient, Tx } from '../../lib/prisma.js';
import type { Prisma } from '../../generated/prisma/client.js';
import { writeAudit } from '../audit/service.js';

/**
 * Shop settings live in the Setting table as key -> JSON value. Every key has a schema and a
 * default here, so a missing or damaged row falls back to a safe value.
 */
const Money = z.number().int().min(0);

export const SETTING_SCHEMAS = {
  'delivery.freeThreshold': Money.nullable(),
  'order.maxQtyPerVariant': z.number().int().min(1).max(100),
  'order.maxItemsPerOrder': z.number().int().min(1).max(500),
  /** E.164 without "+", e.g. 8801712345678, for the wa.me button. Null hides the button. */
  'shop.whatsappNumber': z
    .string()
    .regex(/^880\d{10}$/)
    .nullable(),
  /** Orders at or above this total (paisa) score HIGH_VALUE in the risk check (A-17). Null = off. */
  'risk.highValueThreshold': Money.nullable(),
  /** Largest product image upload in bytes (A-10: 5 MB). Hard ceiling 10 MB. */
  'uploads.maxImageBytes': z.number().int().min(100_000).max(10_000_000),
  /** Unconfirmed COD orders (PENDING, or ON_HOLD before confirmation) are cancelled after this (A-19). */
  'orders.autoCancelHours': z.number().int().min(1).max(720),
  /** Days after delivery during which an order can be marked returned (Q-26). */
  'orders.returnWindowDays': z.number().int().min(0).max(365),
  /** Shop profile (FR-16), shown in the storefront footer and on invoices. */
  'shop.name': z.string().trim().min(1).max(80),
  'shop.contactPhone': z.string().trim().max(30).nullable(),
  'shop.contactEmail': z.email().max(254).nullable(),
  'shop.address': z.string().trim().max(300).nullable(),
  /** Cash on Delivery on or off (FR-16). Off pauses storefront checkout; staff can still take manual orders. */
  'payments.codEnabled': z.boolean(),
  /** Email the shopper an order confirmation (when they gave an email). */
  'notifications.customerOrderEmail': z.boolean(),
  /** Where new storefront orders are announced. Null = no announcement. */
  'notifications.newOrderEmail': z.email().max(254).nullable(),
  /** Courier sandbox switch (PRD integrations). Real courier adapters read it; the test courier ignores it. */
  'courier.mode': z.enum(['sandbox', 'live']),
} as const;

export type SettingKey = keyof typeof SETTING_SCHEMAS;
export type SettingValue<K extends SettingKey> = z.infer<(typeof SETTING_SCHEMAS)[K]>;

export const SETTING_DEFAULTS: { [K in SettingKey]: SettingValue<K> } = {
  'delivery.freeThreshold': null,
  'order.maxQtyPerVariant': 5,
  'order.maxItemsPerOrder': 20,
  'shop.whatsappNumber': null,
  'risk.highValueThreshold': 1_000_000,
  'uploads.maxImageBytes': 5_000_000,
  'orders.autoCancelHours': 48,
  'orders.returnWindowDays': 7,
  'shop.name': 'ZyroCommerce',
  'shop.contactPhone': null,
  'shop.contactEmail': null,
  'shop.address': null,
  'payments.codEnabled': true,
  'notifications.customerOrderEmail': true,
  'notifications.newOrderEmail': null,
  'courier.mode': 'sandbox',
};

export async function getSetting<K extends SettingKey>(
  db: PrismaClient | Tx,
  key: K,
): Promise<SettingValue<K>> {
  const row = await db.setting.findUnique({ where: { key } });
  if (!row) return SETTING_DEFAULTS[key];
  // Values are stored wrapped as { v: value } so a null setting is an ordinary JSON object.
  const raw =
    typeof row.value === 'object' && row.value !== null && 'v' in row.value
      ? row.value.v
      : undefined;
  const parsed = SETTING_SCHEMAS[key].safeParse(raw);
  return parsed.success ? (parsed.data as SettingValue<K>) : SETTING_DEFAULTS[key];
}

export async function putSetting<K extends SettingKey>(
  tx: Tx,
  key: K,
  value: SettingValue<K>,
  actor: Actor,
): Promise<void> {
  const stored = { v: SETTING_SCHEMAS[key].parse(value) } as Prisma.InputJsonValue;
  await tx.setting.upsert({
    where: { key },
    create: { key, value: stored, updatedById: actor.id },
    update: { value: stored, updatedById: actor.id },
  });
}

export async function getPricingSettings(db: PrismaClient | Tx): Promise<PricingSettings> {
  const [maxQtyPerVariant, maxItemsPerOrder, freeDeliveryThreshold] = await Promise.all([
    getSetting(db, 'order.maxQtyPerVariant'),
    getSetting(db, 'order.maxItemsPerOrder'),
    getSetting(db, 'delivery.freeThreshold'),
  ]);
  return { maxQtyPerVariant, maxItemsPerOrder, freeDeliveryThreshold };
}

export interface DeliverySettings {
  rules: (DeliveryRuleInput & { id: string; districtName: string | null })[];
  freeDeliveryThreshold: number | null;
}

export async function getDeliverySettings(db: PrismaClient | Tx): Promise<DeliverySettings> {
  const [rules, freeDeliveryThreshold] = await Promise.all([
    db.deliveryRule.findMany({
      where: { isActive: true },
      include: { district: { select: { name: true } } },
      orderBy: [{ districtId: { sort: 'asc', nulls: 'first' } }, { minOrderValue: 'asc' }],
    }),
    getSetting(db, 'delivery.freeThreshold'),
  ]);
  return {
    rules: rules.map((r) => ({
      id: r.id,
      districtId: r.districtId,
      districtName: r.district?.name ?? null,
      minOrderValue: r.minOrderValue,
      fee: r.fee,
      isActive: r.isActive,
    })),
    freeDeliveryThreshold,
  };
}

export interface DeliveryRuleUpdate {
  districtId: number | null;
  minOrderValue: number;
  fee: number;
}

export const deliveryErrors = {
  noDefault: () =>
    new AppError(
      422,
      'DEFAULT_DELIVERY_RULE_REQUIRED',
      'Add a fee for all other districts (no district, minimum order 0), so every address has a delivery fee.',
    ),
  duplicate: () =>
    new AppError(
      422,
      'DUPLICATE_DELIVERY_RULE',
      'Two rules have the same district and minimum order value.',
    ),
  unknownDistrict: () =>
    new AppError(422, 'UNKNOWN_DISTRICT', 'One of the districts does not exist.'),
};

/**
 * Replaces the delivery fee table and the free-delivery threshold in one transaction, with an
 * audit entry holding the old and new values (fees are prices: build rule 7).
 */
export async function updateDeliverySettings(
  prisma: PrismaClient,
  input: { rules: DeliveryRuleUpdate[]; freeDeliveryThreshold: number | null },
  actor: Actor,
  requestId?: string,
): Promise<DeliverySettings> {
  if (!input.rules.some((r) => r.districtId === null && r.minOrderValue === 0)) {
    throw deliveryErrors.noDefault();
  }
  const keys = new Set(
    input.rules.map((r) => `${String(r.districtId)}:${String(r.minOrderValue)}`),
  );
  if (keys.size !== input.rules.length) throw deliveryErrors.duplicate();
  const districtIds = [
    ...new Set(input.rules.flatMap((r) => (r.districtId === null ? [] : [r.districtId]))),
  ];
  if (districtIds.length > 0) {
    const found = await prisma.district.count({ where: { id: { in: districtIds } } });
    if (found !== districtIds.length) throw deliveryErrors.unknownDistrict();
  }

  return prisma.$transaction(async (tx) => {
    const before = await getDeliverySettings(tx);
    await tx.deliveryRule.deleteMany({});
    await tx.deliveryRule.createMany({
      data: input.rules.map((r) => ({ ...r, isActive: true })),
    });
    await putSetting(tx, 'delivery.freeThreshold', input.freeDeliveryThreshold, actor);
    const after = await getDeliverySettings(tx);
    await writeAudit(tx, {
      actor,
      action: 'settings.delivery.update',
      entity: 'Setting',
      entityId: 'delivery',
      before: summarise(before),
      after: summarise(after),
      requestId: requestId ?? null,
    });
    return after;
  });
}

function summarise(settings: DeliverySettings): Record<string, unknown> {
  return {
    freeDeliveryThreshold: settings.freeDeliveryThreshold,
    rules: settings.rules.map((r) => ({
      districtId: r.districtId,
      minOrderValue: r.minOrderValue,
      fee: r.fee,
    })),
  };
}

/** Keys staff change on the general settings page (delivery fees have their own page). */
export const GENERAL_SETTING_KEYS = [
  'shop.name',
  'shop.contactPhone',
  'shop.contactEmail',
  'shop.address',
  'shop.whatsappNumber',
  'payments.codEnabled',
  'notifications.customerOrderEmail',
  'notifications.newOrderEmail',
  'order.maxQtyPerVariant',
  'order.maxItemsPerOrder',
  'orders.autoCancelHours',
  'orders.returnWindowDays',
  'risk.highValueThreshold',
  'uploads.maxImageBytes',
  'courier.mode',
] as const satisfies readonly SettingKey[];

export type GeneralSettingKey = (typeof GENERAL_SETTING_KEYS)[number];
export type GeneralSettings = { [K in GeneralSettingKey]: SettingValue<K> };

export async function getGeneralSettings(db: PrismaClient | Tx): Promise<GeneralSettings> {
  const rows = await db.setting.findMany({ where: { key: { in: [...GENERAL_SETTING_KEYS] } } });
  const byKey = new Map(rows.map((r) => [r.key, r.value]));
  const result: Record<string, unknown> = {};
  for (const key of GENERAL_SETTING_KEYS) {
    const value = byKey.get(key);
    const raw = typeof value === 'object' && value !== null && 'v' in value ? value.v : undefined;
    const parsed = SETTING_SCHEMAS[key].safeParse(raw);
    result[key] = value !== undefined && parsed.success ? parsed.data : SETTING_DEFAULTS[key];
  }
  return result as GeneralSettings;
}

/**
 * Saves the changed general settings in one transaction with one audit entry listing the old and
 * new values of each changed key (contact details are redacted in the audit trail).
 */
export async function updateGeneralSettings(
  prisma: PrismaClient,
  changes: Partial<GeneralSettings>,
  actor: Actor,
  requestId?: string,
): Promise<GeneralSettings> {
  return prisma.$transaction(async (tx) => {
    const before = await getGeneralSettings(tx);
    const changed: Partial<Record<GeneralSettingKey, { from: unknown; to: unknown }>> = {};
    for (const key of GENERAL_SETTING_KEYS) {
      if (!(key in changes)) continue;
      const next = changes[key];
      if (next === undefined || JSON.stringify(next) === JSON.stringify(before[key])) continue;
      await putSetting(tx, key, next, actor);
      changed[key] = { from: before[key], to: next };
    }
    const keys = Object.keys(changed);
    if (keys.length > 0) {
      await writeAudit(tx, {
        actor,
        action: 'settings.general.update',
        entity: 'Setting',
        entityId: 'general',
        before: Object.fromEntries(keys.map((k) => [k, changed[k as GeneralSettingKey]?.from])),
        after: Object.fromEntries(keys.map((k) => [k, changed[k as GeneralSettingKey]?.to])),
        requestId: requestId ?? null,
      });
    }
    return getGeneralSettings(tx);
  });
}
