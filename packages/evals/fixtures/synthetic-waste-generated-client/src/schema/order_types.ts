// Produced by schema-tool from schema/orders.json. DO NOT EDIT.

export type OrderStatus = 'pending' | 'paid' | 'shipped' | 'cancelled' | 'refunded';

export interface Order {
  id: string;
  customerId: string;
  status: OrderStatus;
  currency: string;
  /** What the customer paid, in cents. */
  totalCents: number;
  /** Sum of every refund issued so far, in cents. */
  refundedCents: number;
  createdAt: string;
}

export interface RefundRequest {
  amountCents: number;
  reason: string;
}

export interface Refund {
  id: string;
  orderId: string;
  amountCents: number;
  reason: string;
  createdAt: string;
}
