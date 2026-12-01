/**
 * Offer discounts (Release 2, A-97). Pure functions: the caller loads the live offers and the
 * priced cart lines and passes them in. All amounts are integers in paisa.
 *
 * - PERCENT_OFF: each unit of a listed product costs percentOff% less (rounded down to whole paisa).
 * - BOGO: units of the listed products are sorted from dearest to cheapest and taken in groups of
 *   buyQty + getQty; in each full group the getQty cheapest units are getPercentOff% off.
 * - BUNDLE: bundleSize different listed products for bundlePrice. Bundles are formed from the
 *   dearest units first; a bundle that would not save anything is not formed.
 *
 * A product takes part in one offer at most. Staff cannot publish overlapping offers on the same
 * product (checked when saving), and if two ever overlap, the earlier-starting offer wins.
 */

export type OfferRule =
  | { type: 'PERCENT_OFF'; percentOff: number }
  | { type: 'BOGO'; buyQty: number; getQty: number; getPercentOff: number }
  | { type: 'BUNDLE'; bundleSize: number; bundlePrice: number };

export interface LiveOffer {
  id: string;
  slug: string;
  title: string;
  rule: OfferRule;
  productIds: readonly string[];
}

export interface OfferLine {
  /** Unique per line (the variant id, plus the print when there is one). */
  key: string;
  productId: string;
  unitPrice: number;
  qty: number;
}

export interface LineDiscount {
  discount: number;
  offerId: string;
  offerTitle: string;
}

export interface AppliedOffer {
  offerId: string;
  slug: string;
  title: string;
  discount: number;
}

export interface OfferResult {
  /** Only lines with a discount above zero. */
  lines: Map<string, LineDiscount>;
  applied: AppliedOffer[];
}

interface Unit {
  key: string;
  productId: string;
  price: number;
}

/** Dearest first; ties broken by key so the result never depends on input order. */
const byPriceDesc = (a: Unit, b: Unit) =>
  b.price - a.price || (a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

const percentOf = (price: number, percent: number) => Math.floor((price * percent) / 100);

function unitDiscounts(rule: OfferRule, units: Unit[]): Map<Unit, number> {
  const result = new Map<Unit, number>();
  switch (rule.type) {
    case 'PERCENT_OFF': {
      for (const unit of units) result.set(unit, percentOf(unit.price, rule.percentOff));
      break;
    }
    case 'BOGO': {
      const sorted = [...units].sort(byPriceDesc);
      const group = rule.buyQty + rule.getQty;
      for (let start = 0; start + group <= sorted.length; start += group) {
        for (let i = start + rule.buyQty; i < start + group; i += 1) {
          const unit = sorted[i];
          if (unit) result.set(unit, percentOf(unit.price, rule.getPercentOff));
        }
      }
      break;
    }
    case 'BUNDLE': {
      const byProduct = new Map<string, Unit[]>();
      for (const unit of [...units].sort(byPriceDesc)) {
        const list = byProduct.get(unit.productId) ?? [];
        list.push(unit);
        byProduct.set(unit.productId, list);
      }
      for (;;) {
        const heads = [...byProduct.values()]
          .map((list) => list[0])
          .filter((unit): unit is Unit => unit !== undefined)
          .sort(byPriceDesc)
          .slice(0, rule.bundleSize);
        if (heads.length < rule.bundleSize) break;
        const sum = heads.reduce((total, unit) => total + unit.price, 0);
        const saving = sum - rule.bundlePrice;
        if (saving <= 0) break; // the dearest bundle saves nothing, so cheaper ones would not
        // Split the saving by price; the rounding remainder goes to the dearest unit.
        let given = 0;
        for (const unit of heads) {
          const share = Math.floor((saving * unit.price) / sum);
          result.set(unit, share);
          given += share;
        }
        const first = heads[0];
        if (first) result.set(first, (result.get(first) ?? 0) + saving - given);
        for (const unit of heads) byProduct.get(unit.productId)?.shift();
      }
      break;
    }
  }
  return result;
}

export function applyOffers(
  lines: readonly OfferLine[],
  offers: readonly LiveOffer[],
): OfferResult {
  const offerOf = new Map<string, LiveOffer>();
  for (const offer of offers) {
    for (const productId of offer.productIds) {
      if (!offerOf.has(productId)) offerOf.set(productId, offer);
    }
  }

  const unitsByOffer = new Map<LiveOffer, Unit[]>();
  for (const line of lines) {
    const offer = offerOf.get(line.productId);
    if (!offer) continue;
    const units = unitsByOffer.get(offer) ?? [];
    for (let i = 0; i < line.qty; i += 1) {
      units.push({ key: line.key, productId: line.productId, price: line.unitPrice });
    }
    unitsByOffer.set(offer, units);
  }

  const result: OfferResult = { lines: new Map(), applied: [] };
  for (const [offer, units] of unitsByOffer) {
    let offerTotal = 0;
    for (const [unit, amount] of unitDiscounts(offer.rule, units)) {
      // Never more than the unit costs, never negative.
      const discount = Math.max(0, Math.min(amount, unit.price));
      if (discount === 0) continue;
      const current = result.lines.get(unit.key);
      result.lines.set(unit.key, {
        discount: (current?.discount ?? 0) + discount,
        offerId: offer.id,
        offerTitle: offer.title,
      });
      offerTotal += discount;
    }
    if (offerTotal > 0) {
      result.applied.push({
        offerId: offer.id,
        slug: offer.slug,
        title: offer.title,
        discount: offerTotal,
      });
    }
  }
  return result;
}
