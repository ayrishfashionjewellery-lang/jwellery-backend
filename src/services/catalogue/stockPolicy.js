/**
 * Stock-on-confirmation commercial policy.
 * Distinct from demonstration availability (browse-only, never placeable) and from tracked inventory.
 */

/** Max units a customer may request per confirm-on-order line (not a physical stock count). */
export const CONFIRM_ON_ORDER_MAX_QUANTITY = 8;

export function isConfirmOnOrder(variant) {
  return variant?.stockPolicy === 'confirm_on_order';
}

export function confirmOnOrderAvailable(variant) {
  return Boolean(variant?.saleEnabled === true && isConfirmOnOrder(variant));
}
