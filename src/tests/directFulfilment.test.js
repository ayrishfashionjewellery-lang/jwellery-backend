import { describe, expect, it } from 'vitest';

import { planDirectFulfilment } from '../services/commerce/orders.js';

const confirmed = {
  fulfilmentState: 'unfulfilled',
  shipment: {},
};

describe('planDirectFulfilment', () => {
  it('allows a direct jump and does not require skipped-stage timestamps', () => {
    const plan = planDirectFulfilment(confirmed, { target: 'shipped', carrierReference: 'BlueDart', trackingReference: 'BD1' });
    expect(plan.noop).toBe(false);
    expect(plan.backward).toBe(false);
    expect(plan.target).toBe('shipped');
    expect(plan.carrierReference).toBe('BlueDart');
  });

  it('rejects a backward move without a correction reason', () => {
    expect(() =>
      planDirectFulfilment(
        { fulfilmentState: 'packed', shipment: { packedAt: '2026-12-16T10:00:00.000Z' } },
        { target: 'processing' },
      ),
    ).toThrow(/correction reason/i);
  });

  it('accepts a backward correction when a reason is present', () => {
    const plan = planDirectFulfilment(
      { fulfilmentState: 'shipped', shipment: { shippedAt: '2026-12-16T10:00:00.000Z' } },
      { target: 'packed', correctionReason: 'Packed status was applied by mistake' },
    );
    expect(plan.backward).toBe(true);
    expect(plan.correctionReason).toBe('Packed status was applied by mistake');
  });

  it('requires courier details only when the selected stage is shipped', () => {
    expect(() => planDirectFulfilment(confirmed, { target: 'delivered' })).not.toThrow();
    expect(() => planDirectFulfilment(confirmed, { target: 'shipped' })).toThrow(/tracking number/i);
  });

  it('rejects a non-https tracking link', () => {
    expect(() =>
      planDirectFulfilment(confirmed, {
        target: 'shipped',
        carrierReference: 'BlueDart',
        trackingReference: 'BD1',
        trackingUrl: 'http://example.com/track',
      }),
    ).toThrow(/https/i);
  });

  it('treats the current stage as a no-op', () => {
    expect(planDirectFulfilment({ fulfilmentState: 'packed', shipment: {} }, { target: 'packed' }).noop).toBe(true);
  });
});
