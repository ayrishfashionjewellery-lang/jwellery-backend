import { describe, expect, it } from 'vitest';

import { buildOrderTracking, publicOrderActivity } from '../services/commerce/orderTracking.js';

describe('buildOrderTracking', () => {
  it('marks confirmed as current when fulfilment is unfulfilled', () => {
    const tracking = buildOrderTracking({
      orderState: 'confirmed',
      fulfilmentState: 'unfulfilled',
      placedAt: new Date('2026-12-16T10:00:00.000Z'),
      shipment: {},
    });
    expect(tracking.currentStageId).toBe('confirmed');
    expect(tracking.statusMessage).toMatch(/successfully placed/i);
    expect(tracking.stages.find((s) => s.id === 'confirmed').state).toBe('current');
    expect(tracking.stages.find((s) => s.id === 'processing').state).toBe('upcoming');
    expect(tracking.cancelled).toBeNull();
  });

  it('advances to shipped with real timestamps only', () => {
    const tracking = buildOrderTracking({
      orderState: 'confirmed',
      fulfilmentState: 'shipped',
      placedAt: new Date('2026-12-16T10:00:00.000Z'),
      shipment: {
        preparedAt: new Date('2026-12-16T11:00:00.000Z'),
        packedAt: new Date('2026-12-16T12:00:00.000Z'),
        shippedAt: new Date('2026-12-16T13:00:00.000Z'),
      },
    });
    expect(tracking.currentStageId).toBe('shipped');
    expect(tracking.stages.find((s) => s.id === 'packed').state).toBe('completed');
    expect(tracking.stages.find((s) => s.id === 'shipped').at).toBe('2026-12-16T13:00:00.000Z');
    expect(tracking.stages.find((s) => s.id === 'delivered').state).toBe('upcoming');
  });

  it('terminates at cancellation and keeps completed stages', () => {
    const tracking = buildOrderTracking({
      orderState: 'cancelled',
      fulfilmentState: 'processing',
      placedAt: new Date('2026-12-16T10:00:00.000Z'),
      cancelledAt: new Date('2026-12-16T14:00:00.000Z'),
      cancelledBy: 'admin',
      cancellationReason: 'Delivery unavailable at your location.',
      shipment: { preparedAt: new Date('2026-12-16T11:00:00.000Z') },
    });
    expect(tracking.currentStageId).toBe('cancelled');
    expect(tracking.cancelled.reason).toMatch(/unavailable/i);
    expect(tracking.stages.some((s) => s.id === 'shipped')).toBe(false);
    expect(tracking.stages.find((s) => s.id === 'confirmed').state).toBe('completed');
    expect(tracking.stages.find((s) => s.id === 'processing').state).toBe('completed');
  });
});

describe('publicOrderActivity', () => {
  it('omits admin-only events and actor identifiers', () => {
    const activity = publicOrderActivity({
      audit: [
        { event: 'placed', actor: 'customer', at: new Date('2026-12-16T10:00:00.000Z') },
        { event: 'admin-note', actor: 'admin-1', at: new Date('2026-12-16T11:00:00.000Z') },
        {
          event: 'fulfilment-processing',
          actor: 'admin-1',
          at: new Date('2026-12-16T12:00:00.000Z'),
          customerMessage: "We're preparing your order with care.",
        },
      ],
    });
    expect(activity).toHaveLength(2);
    expect(activity[0]).not.toHaveProperty('actor');
    expect(activity[1].message).toMatch(/preparing/i);
  });
});
