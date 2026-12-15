import { describe, expect, it } from 'vitest';

import { loadEnv } from '../config/env.js';
import {
  assertCommercialPurchase,
  commercialBlockers,
  DEMONSTRATION_QUANTITY,
  pricedForDemonstration,
} from '../services/catalogue/demonstrationAvailability.js';

const production = {
  NODE_ENV: 'production',
  MONGODB_URI: 'mongodb+srv://cluster.example.net/ayra_production',
  CLIENT_ORIGIN: 'https://ayrishjewels.com',
  ADMIN_ORIGIN: 'https://ayrishjewels.com',
};

describe('demonstration availability', () => {
  it('is on for production and off unless explicitly enabled elsewhere', () => {
    expect(loadEnv(production).catalogue.demonstrationAvailability).toBe(true);
    expect(
      loadEnv({ ...production, DEMONSTRATION_AVAILABILITY: 'false' }).catalogue
        .demonstrationAvailability,
    ).toBe(false);
    expect(loadEnv({ NODE_ENV: 'test' }).catalogue.demonstrationAvailability).toBe(false);
    expect(loadEnv({}).catalogue.demonstrationAvailability).toBe(false);
    expect(
      loadEnv({ DEMONSTRATION_AVAILABILITY: 'true' }).catalogue.demonstrationAvailability,
    ).toBe(true);
  });

  it('offers a fixed simulated quantity only for priced variants that are not sale-enabled', () => {
    expect(DEMONSTRATION_QUANTITY).toBe(8);
    expect(
      pricedForDemonstration({ saleEnabled: false, currency: 'INR', pricePaise: 250000 }),
    ).toBe(true);
    expect(pricedForDemonstration({ saleEnabled: true, currency: 'INR', pricePaise: 250000 })).toBe(
      false,
    );
    expect(
      pricedForDemonstration({ saleEnabled: false, currency: 'USD', pricePaise: 250000 }),
    ).toBe(false);
  });

  it('keeps demonstration carts out of payment and refuses to purchase them', () => {
    expect(commercialBlockers({ valid: true, demonstration: true })).toEqual([
      'COMMERCIAL_PURCHASING_DISABLED',
      'PAYMENT_PROVIDER_UNAVAILABLE',
    ]);
    expect(commercialBlockers({ valid: true })).toEqual([
      'SHIPPING_POLICY_PENDING',
      'TAX_POLICY_PENDING',
      'PAYMENT_PROVIDER_UNAVAILABLE',
    ]);
    expect(commercialBlockers({ valid: false, demonstration: true })).toEqual(['CART_INVALID']);
    expect(() => assertCommercialPurchase({ lines: [{ demonstration: true }] })).toThrow(
      /Commercial purchasing is disabled/,
    );
    expect(() =>
      assertCommercialPurchase({ valid: true, lines: [{ status: 'available' }] }),
    ).not.toThrow();
  });
});
