import { describe, expect, it } from 'vitest';

import { loadEnv } from '../config/env.js';
import { commercialBlockers } from '../services/catalogue/demonstrationAvailability.js';
import { payLaterPolicy } from '../services/commerce/payLater.js';

describe('pay-later feature flags', () => {
  it('fails closed by default', () => {
    const config = loadEnv({});
    expect(config.commerce.payLaterOrdersEnabled).toBe(false);
    expect(config.commerce.onlinePaymentsEnabled).toBe(false);
    expect(payLaterPolicy(config)).toBeNull();
  });

  it('activates only when PAY_LATER_ORDERS_ENABLED=true', () => {
    const config = loadEnv({ PAY_LATER_ORDERS_ENABLED: 'true' });
    expect(config.commerce.payLaterOrdersEnabled).toBe(true);
    const policy = payLaterPolicy(config);
    expect(policy).toMatchObject({
      mode: 'pay_later',
      shippingPaise: 0,
      taxPaise: 0,
      shippingConfirmation: 'pending_team',
      taxConfirmation: 'pending_team',
    });
  });

  it('keeps demonstration carts non-payable even when pay-later is on', () => {
    expect(
      commercialBlockers(
        { valid: true, demonstration: true },
        { payLaterEnabled: true },
      ),
    ).toEqual(['COMMERCIAL_PURCHASING_DISABLED', 'PAYMENT_PROVIDER_UNAVAILABLE']);
  });

  it('clears commercial blockers for valid non-demo carts when pay-later is on', () => {
    expect(
      commercialBlockers({ valid: true, demonstration: false }, { payLaterEnabled: true }),
    ).toEqual([]);
  });
});
