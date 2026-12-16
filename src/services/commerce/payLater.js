/**
 * Pay-later commercial policy. Independent of the sandbox payment adapter.
 * Fail-closed: only active when PAY_LATER_ORDERS_ENABLED parses to true.
 */

export function payLaterPolicy(config) {
  if (!config?.commerce?.payLaterOrdersEnabled) return null;
  return Object.freeze({
    mode: 'pay_later',
    quoteTtlMs: config.commerce.payLaterQuoteTtlMs,
    shippingPaise: 0,
    taxPaise: 0,
    discountPaise: 0,
    shippingConfirmation: 'pending_team',
    taxConfirmation: 'pending_team',
  });
}

export function activePayLaterPolicy(config) {
  return payLaterPolicy(config);
}
