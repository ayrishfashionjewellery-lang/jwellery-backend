import { describe, expect, it } from 'vitest';

import { Promotion } from '../models/AdminBusiness.js';
import { discountCreate, discountPatch } from '../validation/adminBusiness.js';

const basePromotionDoc = {
  name: 'Schema Contract Promotion',
  code: 'SCHEMA-10',
  discountType: 'percentage',
  discountValue: 10,
  minPurchasePaise: 0,
  applicability: { scope: 'all', targetIds: [] },
  eligibility: { mode: 'all', customerIds: [] },
  usageLimits: { totalLimit: null, perCustomerLimit: null },
  startsAt: new Date('2027-01-01T00:00:00.000Z'),
  endsAt: null,
};

const baseApiPayload = {
  name: 'Contract Promotion',
  code: 'CONTRACT-10',
  discountType: 'percentage',
  discountValue: 15,
  maxDiscountPaise: null,
  minPurchasePaise: 0,
  applicability: { scope: 'all', targetIds: [] },
  eligibility: { mode: 'all', customerIds: [] },
  usageLimits: { totalLimit: null, perCustomerLimit: null },
  startsAt: '2027-01-01T00:00:00Z',
  endsAt: null,
};

describe('ADM-03 Promotion nullableInteger schema and contract validation', () => {
  it('accepts null, undefined, and positive integers while rejecting zero, negatives, decimals, and non-numbers on nullableInteger fields', async () => {
    for (const field of [
      'maxDiscountPaise',
      'usageLimits.totalLimit',
      'usageLimits.perCustomerLimit',
    ]) {
      for (const valid of [null, undefined, 1, 5000]) {
        const doc = new Promotion(basePromotionDoc);
        doc.set(field, valid);
        await expect(doc.validate()).resolves.toBeUndefined();
      }
      for (const invalid of [
        0,
        -1,
        1.5,
        Number.NaN,
        Number.POSITIVE_INFINITY,
        Number.MAX_SAFE_INTEGER + 1,
        '10',
        'abc',
        true,
        false,
        {},
      ]) {
        const doc = new Promotion(basePromotionDoc);
        doc.set(field, invalid);
        await expect(doc.validate()).rejects.toThrow();
      }
    }
  });

  it('allows zero and positive integers on non-negative integer fields while rejecting negatives, decimals, and non-numbers', async () => {
    for (const valid of [0, 1, 2500]) {
      const doc = new Promotion({ ...basePromotionDoc, minPurchasePaise: valid, revision: valid });
      await expect(doc.validate()).resolves.toBeUndefined();
    }
    for (const invalid of [
      null,
      -1,
      1.25,
      Number.NaN,
      Number.MAX_SAFE_INTEGER + 1,
      '0',
      'invalid',
      true,
      {},
    ]) {
      const doc = new Promotion({ ...basePromotionDoc, minPurchasePaise: invalid });
      await expect(doc.validate()).rejects.toThrow();
    }
  });

  it('enforces API contract rules across fixed, percentage capped/uncapped, and optional usage limits', () => {
    // Uncapped percentage with optional usage limits
    expect(discountCreate.safeParse(baseApiPayload).success).toBe(true);
    // Capped percentage + per-customer null
    expect(
      discountCreate.safeParse({
        ...baseApiPayload,
        maxDiscountPaise: 3000,
        usageLimits: { totalLimit: 100, perCustomerLimit: null },
      }).success,
    ).toBe(true);
    // Fixed amount without cap
    expect(
      discountCreate.safeParse({
        ...baseApiPayload,
        discountType: 'fixed',
        discountValue: 100,
        maxDiscountPaise: null,
      }).success,
    ).toBe(true);
    // Clearing caps and limits via PATCH
    expect(
      discountPatch.safeParse({
        revision: 0,
        maxDiscountPaise: null,
        usageLimits: { totalLimit: null, perCustomerLimit: null },
      }).success,
    ).toBe(true);

    // Reject zero/negative/decimal/string/capped-fixed/invalid-limit combinations
    for (const bad of [
      { ...baseApiPayload, maxDiscountPaise: 0 },
      { ...baseApiPayload, maxDiscountPaise: -50 },
      { ...baseApiPayload, maxDiscountPaise: 10.5 },
      { ...baseApiPayload, maxDiscountPaise: '500' },
      { ...baseApiPayload, discountType: 'fixed', discountValue: 500, maxDiscountPaise: 100 },
      { ...baseApiPayload, discountType: 'fixed', discountValue: 99 },
      { ...baseApiPayload, discountType: 'fixed', discountValue: 150.5 },
      { ...baseApiPayload, usageLimits: { totalLimit: 0, perCustomerLimit: null } },
      { ...baseApiPayload, usageLimits: { totalLimit: null, perCustomerLimit: 0 } },
      { ...baseApiPayload, usageLimits: { totalLimit: -5, perCustomerLimit: null } },
      { ...baseApiPayload, usageLimits: { totalLimit: 10.5, perCustomerLimit: null } },
      { ...baseApiPayload, usageLimits: { totalLimit: 5, perCustomerLimit: 10 } },
    ]) {
      expect(discountCreate.safeParse(bad).success).toBe(false);
    }
  });
});
