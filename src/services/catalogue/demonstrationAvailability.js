import { commerceUnavailable } from '../commerce/storage.js';

/**
 * Units a customer may add while demonstration availability is on.
 * This quantity is computed per request. It is never written to Inventory and never reserved.
 */
export const DEMONSTRATION_QUANTITY = 8;

/** A priced, non-sale variant may be offered as simulated stock. Sale-enabled variants stay commercial. */
export function pricedForDemonstration(variant) {
  return (
    variant?.saleEnabled !== true &&
    variant?.currency === 'INR' &&
    Number.isSafeInteger(variant?.pricePaise) &&
    variant.pricePaise >= 0
  );
}

/** Checkout review blockers. Demonstration carts never become payable. */
export function commercialBlockers(validation, { payLaterEnabled = false } = {}) {
  if (!validation?.valid) return ['CART_INVALID'];
  if (validation.demonstration) {
    return ['COMMERCIAL_PURCHASING_DISABLED', 'PAYMENT_PROVIDER_UNAVAILABLE'];
  }
  if (payLaterEnabled) {
    // Shipping/tax remain team-confirmed; pay-later does not require an online provider.
    return [];
  }
  return ['SHIPPING_POLICY_PENDING', 'TAX_POLICY_PENDING', 'PAYMENT_PROVIDER_UNAVAILABLE'];
}

/** Stops order placement before any inventory reservation when a line is demonstration stock. */
export function assertCommercialPurchase(validation) {
  if (validation?.demonstration || validation?.lines?.some((line) => line.demonstration)) {
    throw commerceUnavailable('Commercial purchasing is disabled');
  }
}
