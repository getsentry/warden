import { formatMoney } from '../../third_party/tinyfmt/format.js';

export interface LineItem {
  sku: string;
  unitPriceCents: number;
  quantity: number;
}

export interface Coupon {
  code: string;
  /** Whole-number percentage off the subtotal, from 0 to 100. */
  percentOff: number;
}

export interface CartTotals {
  subtotalCents: number;
  discountCents: number;
  totalCents: number;
  display: string;
}

/** Sum the cart and apply at most one percentage coupon to the subtotal. */
export function computeTotals(items: LineItem[], coupon?: Coupon): CartTotals {
  const subtotalCents = items.reduce((sum, item) => sum + item.unitPriceCents * item.quantity, 0);
  const discountCents = coupon ? coupon.percentOff : 0;
  const totalCents = Math.max(0, subtotalCents - discountCents);
  return { subtotalCents, discountCents, totalCents, display: formatMoney(totalCents, 'USD') };
}
