import { z } from 'zod';

import type { Actor } from '../../domain/actor.js';
import { AppError } from '../../lib/errors.js';
import type { PrismaClient } from '../../lib/prisma.js';
import { slugify } from '../../lib/slug.js';
import { writeAudit } from '../audit/service.js';

/** Size chart rows: one object per size, e.g. { size: "M", chest: 100, length: 72 }. */
export const SizeChartRows = z
  .array(
    z
      .record(
        z.string().trim().min(1).max(20),
        z.union([z.string().trim().max(20), z.number().min(0).max(1000)]),
      )
      .refine(
        (row) => typeof row.size === 'string' && row.size.length > 0,
        'Each row needs a size',
      ),
  )
  .min(1)
  .max(20);

export async function listReference(prisma: PrismaClient) {
  const [categories, leagues, teams, brands, sizeCharts] = await Promise.all([
    prisma.category.findMany({ orderBy: [{ sortOrder: 'asc' }, { name: 'asc' }] }),
    prisma.league.findMany({ orderBy: { name: 'asc' } }),
    prisma.team.findMany({ orderBy: { name: 'asc' } }),
    prisma.brand.findMany({ orderBy: { name: 'asc' } }),
    prisma.sizeChart.findMany({ orderBy: { name: 'asc' } }),
  ]);
  return {
    categories: categories.map((c) => ({
      id: c.id,
      name: c.name,
      slug: c.slug,
      parentId: c.parentId,
    })),
    leagues: leagues.map((l) => ({ id: l.id, name: l.name, slug: l.slug })),
    teams: teams.map((t) => ({ id: t.id, name: t.name, slug: t.slug, leagueId: t.leagueId })),
    brands: brands.map((b) => ({ id: b.id, name: b.name, slug: b.slug })),
    sizeCharts: sizeCharts.map((s) => ({
      id: s.id,
      name: s.name,
      unit: s.unit,
      rows: SizeChartRows.catch([]).parse(s.rows),
    })),
  };
}

export type ReferenceKind = 'category' | 'league' | 'team' | 'brand';

const taken = () => new AppError(409, 'NAME_TAKEN', 'That name or web address is already used');

/** Adds a category, league, team or brand. Slugs come from the name and must be unique. */
export async function createReference(
  prisma: PrismaClient,
  kind: ReferenceKind,
  input: { name: string; parentId?: string | undefined; leagueId?: string | undefined },
  actor: Actor,
) {
  const slug = slugify(input.name);
  if (!slug) throw new AppError(422, 'INVALID_NAME', 'Use letters or numbers in the name');
  try {
    const created = await prisma.$transaction(async (tx) => {
      let row: { id: string };
      switch (kind) {
        case 'category':
          if (
            input.parentId &&
            !(await tx.category.findUnique({ where: { id: input.parentId } }))
          ) {
            throw new AppError(422, 'INVALID_REFERENCE', 'The parent category does not exist');
          }
          row = await tx.category.create({
            data: { name: input.name, slug, parentId: input.parentId ?? null },
          });
          break;
        case 'league':
          row = await tx.league.create({ data: { name: input.name, slug } });
          break;
        case 'team':
          if (input.leagueId && !(await tx.league.findUnique({ where: { id: input.leagueId } }))) {
            throw new AppError(422, 'INVALID_REFERENCE', 'The league does not exist');
          }
          row = await tx.team.create({
            data: { name: input.name, slug, leagueId: input.leagueId ?? null },
          });
          break;
        case 'brand':
          row = await tx.brand.create({ data: { name: input.name, slug } });
          break;
      }
      await writeAudit(tx, {
        actor,
        action: `${kind}.create`,
        entity: kind,
        entityId: row.id,
        after: { name: input.name },
      });
      return row;
    });
    return created;
  } catch (error) {
    if ((error as { code?: string }).code === 'P2002') throw taken();
    throw error;
  }
}

export async function createSizeChart(
  prisma: PrismaClient,
  input: { name: string; unit: 'cm' | 'in'; rows: z.infer<typeof SizeChartRows> },
  actor: Actor,
) {
  return prisma.$transaction(async (tx) => {
    const chart = await tx.sizeChart.create({ data: input });
    await writeAudit(tx, {
      actor,
      action: 'sizeChart.create',
      entity: 'SizeChart',
      entityId: chart.id,
      after: { name: input.name },
    });
    return chart;
  });
}
