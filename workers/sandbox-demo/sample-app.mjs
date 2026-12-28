/**
 * Sample local file inside sandbox-demo used for MVP multi-agent planning,
 * patch generation, review, and acceptance verification.
 */
export function calculateDiscount(price, rate) {
  return price * (1 - rate);
}

export function formatOrderSummary(order) {
  const total = calculateDiscount(order.price, order.rate);
  return `${order.id}: ${total.toFixed(2)}`;
}
