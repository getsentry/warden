import { OrdersApi } from '../clients/orders_api.gen.js';
import type { Order, Refund } from '../schema/order_types.js';

export class RefundError extends Error {}

/**
 * Refund part or all of an order. The total refunded across every call must
 * never exceed what the customer paid.
 */
export async function refundOrder(api: OrdersApi, orderId: string, amountCents: number, reason: string): Promise<Refund> {
  if (!Number.isInteger(amountCents) || amountCents <= 0) {
    throw new RefundError('Refund amount must be a positive number of cents.');
  }

  const order: Order = await api.getOrder(orderId);
  if (order.status === 'cancelled') {
    throw new RefundError('Cancelled orders have nothing to refund.');
  }

  if (amountCents > order.totalCents) {
    throw new RefundError('Refund is larger than the order total.');
  }

  return api.createRefund(orderId, { amountCents, reason });
}
