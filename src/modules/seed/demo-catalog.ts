import type { PrismaClient } from '../../lib/prisma.js';

/**
 * A small demo catalogue for local development and screenshots. Team and league names are
 * invented so no real club's name or badge is used. Images are plain coloured shirt drawings
 * served by the storefront from /demo.
 */
const SIZES = ['S', 'M', 'L', 'XL', 'XXL'] as const;

interface DemoProduct {
  name: string;
  team: string;
  league: string | null;
  category: 'club' | 'national' | 'retro';
  colour: string;
  image: string;
  price: number;
  salePrice?: number;
  popularity: number;
  stock: Partial<Record<(typeof SIZES)[number], number>>;
}

const PRODUCTS: DemoProduct[] = [
  {
    name: 'Riverside Rovers Home Jersey 2026',
    team: 'Riverside Rovers',
    league: 'Delta Super League',
    category: 'club',
    colour: 'Blue',
    image: 'blue',
    price: 150_000,
    popularity: 40,
    stock: { S: 4, M: 10, L: 8, XL: 3, XXL: 1 },
  },
  {
    name: 'Riverside Rovers Away Jersey 2026',
    team: 'Riverside Rovers',
    league: 'Delta Super League',
    category: 'club',
    colour: 'White',
    image: 'white',
    price: 150_000,
    salePrice: 120_000,
    popularity: 22,
    stock: { M: 5, L: 5 },
  },
  {
    name: 'Padma Falcons Home Jersey 2026',
    team: 'Padma Falcons',
    league: 'Delta Super League',
    category: 'club',
    colour: 'Red',
    image: 'red',
    price: 140_000,
    popularity: 35,
    stock: { S: 2, M: 6, L: 6, XL: 2 },
  },
  {
    name: 'Padma Falcons Third Jersey 2026',
    team: 'Padma Falcons',
    league: 'Delta Super League',
    category: 'club',
    colour: 'Black',
    image: 'black',
    price: 140_000,
    popularity: 8,
    stock: {},
  },
  {
    name: 'Hill City United Home Jersey 2026',
    team: 'Hill City United',
    league: 'Delta Super League',
    category: 'club',
    colour: 'Green',
    image: 'green',
    price: 135_000,
    popularity: 18,
    stock: { M: 3, L: 4, XL: 4 },
  },
  {
    name: 'Northern Stars Home Jersey 2026',
    team: 'Northern Stars',
    league: 'Continental Cup',
    category: 'club',
    colour: 'Yellow',
    image: 'yellow',
    price: 160_000,
    salePrice: 135_000,
    popularity: 27,
    stock: { S: 1, M: 2, L: 2 },
  },
  {
    name: 'Coastal Tigers Home Jersey 2026',
    team: 'Coastal Tigers',
    league: 'Continental Cup',
    category: 'club',
    colour: 'Orange',
    image: 'orange',
    price: 155_000,
    popularity: 12,
    stock: { M: 7, L: 7, XL: 5, XXL: 2 },
  },
  {
    name: 'Green Delta National Team Home Jersey',
    team: 'Green Delta XI',
    league: null,
    category: 'national',
    colour: 'Green',
    image: 'green',
    price: 180_000,
    popularity: 50,
    stock: { S: 6, M: 12, L: 12, XL: 6, XXL: 3 },
  },
  {
    name: 'Green Delta National Team Away Jersey',
    team: 'Green Delta XI',
    league: null,
    category: 'national',
    colour: 'Red',
    image: 'red',
    price: 180_000,
    popularity: 30,
    stock: { M: 4, L: 1 },
  },
  {
    name: 'Riverside Rovers Retro 1998 Jersey',
    team: 'Riverside Rovers',
    league: 'Delta Super League',
    category: 'retro',
    colour: 'Blue',
    image: 'blue',
    price: 170_000,
    salePrice: 145_000,
    popularity: 15,
    stock: { M: 2, L: 3 },
  },
  {
    name: 'Padma Falcons Retro 2004 Jersey',
    team: 'Padma Falcons',
    league: 'Delta Super League',
    category: 'retro',
    colour: 'Red',
    image: 'red',
    price: 165_000,
    popularity: 6,
    stock: { L: 1 },
  },
  {
    name: 'Northern Stars Training Jersey',
    team: 'Northern Stars',
    league: 'Continental Cup',
    category: 'club',
    colour: 'Black',
    image: 'black',
    price: 95_000,
    popularity: 20,
    stock: { S: 5, M: 5, L: 5, XL: 5 },
  },
];

const slugify = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');

/** Adds the demo catalogue when there are no products yet. Returns the number of products created. */
export async function seedDemoCatalog(prisma: PrismaClient): Promise<number> {
  if ((await prisma.product.count()) > 0) return 0;

  return prisma.$transaction(
    async (tx) => {
      const categories = {
        club: await tx.category.create({
          data: { name: 'Club jerseys', slug: 'club-jerseys', sortOrder: 1 },
        }),
        national: await tx.category.create({
          data: { name: 'National teams', slug: 'national-teams', sortOrder: 2 },
        }),
        retro: await tx.category.create({
          data: { name: 'Retro classics', slug: 'retro', sortOrder: 3 },
        }),
      };
      const brand = await tx.brand.create({ data: { name: 'Zyro Sport', slug: 'zyro-sport' } });
      const sizeChart = await tx.sizeChart.create({
        data: {
          name: 'Standard fit (cm)',
          unit: 'cm',
          rows: [
            { size: 'S', chest: 96, length: 70 },
            { size: 'M', chest: 102, length: 72 },
            { size: 'L', chest: 108, length: 74 },
            { size: 'XL', chest: 114, length: 76 },
            { size: 'XXL', chest: 120, length: 78 },
          ],
        },
      });

      const leagues = new Map<string, string>();
      const teams = new Map<string, string>();
      for (const p of PRODUCTS) {
        if (p.league && !leagues.has(p.league)) {
          const league = await tx.league.create({
            data: { name: p.league, slug: slugify(p.league) },
          });
          leagues.set(p.league, league.id);
        }
        if (!teams.has(p.team)) {
          const team = await tx.team.create({
            data: {
              name: p.team,
              slug: slugify(p.team),
              leagueId: p.league ? (leagues.get(p.league) ?? null) : null,
            },
          });
          teams.set(p.team, team.id);
        }
      }

      const now = Date.now();
      for (const [index, p] of PRODUCTS.entries()) {
        const slug = slugify(p.name);
        const product = await tx.product.create({
          data: {
            name: p.name,
            slug,
            description: `${p.team} ${p.colour.toLowerCase()} jersey in breathable, quick-dry polyester with a regular fit. Machine wash cold, inside out.`,
            categoryId: categories[p.category].id,
            leagueId: p.league ? (leagues.get(p.league) ?? null) : null,
            teamId: teams.get(p.team) ?? null,
            brandId: brand.id,
            sizeChartId: sizeChart.id,
            status: 'PUBLISHED',
            originalPrice: p.price,
            salePrice: p.salePrice ?? null,
            popularityScore: p.popularity,
            publishedAt: new Date(now - index * 86_400_000),
            // Name and number printing (R2-3) on current kits; retro shirts are sold as they are.
            printEnabled: p.category !== 'retro',
            printPrice: p.category !== 'retro' ? 30_000 : 0,
          },
        });
        await tx.productImage.create({
          data: {
            productId: product.id,
            url: `/demo/jersey-${p.image}.svg`,
            altText: `${p.name}, front view`,
            sortOrder: 0,
            isPrimary: true,
            width: 800,
            height: 800,
          },
        });
        await tx.productVariant.createMany({
          data: SIZES.map((size) => ({
            productId: product.id,
            size,
            colour: p.colour,
            sku: `DEMO-${String(index + 1).padStart(3, '0')}-${size}`,
            stockQty: p.stock[size] ?? 0,
          })),
        });
      }
      return PRODUCTS.length;
    },
    { timeout: 60_000 },
  );
}
