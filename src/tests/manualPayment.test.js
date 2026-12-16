import { describe, expect, it } from 'vitest';

import {
  confirmChargesInput,
  recordManualPaymentInput,
} from '../validation/commerce.js';

describe('manual payment validation', () => {
  it('requires explicit confirm for charge confirmation', () => {
    expect(() =>
      confirmChargesInput.parse({ shippingPaise: 0, taxPaise: 0 }),
    ).toThrow();
    expect(
      confirmChargesInput.parse({ shippingPaise: 0, taxPaise: 100, confirm: true }),
    ).toEqual({ shippingPaise: 0, taxPaise: 100, confirm: true });
  });

  it('accepts approved external methods and rejects gateway simulation fields', () => {
    const parsed = recordManualPaymentInput.parse({
      amountPaise: 125000,
      method: 'external_upi',
      reference: 'UPI-REF',
      requestKey: 'idem-key-12345',
      confirm: true,
    });
    expect(parsed.method).toBe('external_upi');
    expect(() =>
      recordManualPaymentInput.parse({
        amountPaise: 125000,
        method: 'razorpay',
        requestKey: 'idem-key-12345',
        confirm: true,
      }),
    ).toThrow();
    expect(() =>
      recordManualPaymentInput.parse({
        amountPaise: 0,
        method: 'cash',
        requestKey: 'idem-key-12345',
        confirm: true,
      }),
    ).toThrow();
  });
});
