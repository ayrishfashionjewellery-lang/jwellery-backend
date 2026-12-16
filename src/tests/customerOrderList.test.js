import { describe, expect, it } from 'vitest';

import { customerListMatch, toCustomerListItem } from '../services/commerce/orders.js';

const totals = {
  merchandiseSubtotalPaise: 250000,
  shippingPaise: 0,
  taxPaise: 0,
  discountPaise: 0,
  payablePaise: 250000,
  currency: 'INR',
};

function order(overrides = {}) {
  return {
    publicId: '11111111-1111-4111-8111-111111111111',
    orderNumber: 'AJ-20261216-0001',
    placedAt: new Date('2026-12-16T10:00:00.000Z'),
    orderState: 'confirmed',
    paymentState: 'pending',
    fulfilmentState: 'unfulfilled',
    refundState: 'none',
    paymentMethod: 'pay_later',
    amountPaidPaise: 0,
    sandbox: false,
    totals,
    reservation: { state: 'committed' },
    lines: [
      {
        productName: 'Aurum Ring',
        slug: 'aurum-ring',
        quantity: 1,
        unitPricePaise: 250000,
        lineSubtotalPaise: 250000,
        options: { finish: 'Yellow gold', size: '12' },
        image: { url: 'https://cdn.example.com/ring.jpg', alt: 'Aurum Ring' },
        variantRef: 'secret-ref',
      },
    ],
    ...overrides,
  };
}

describe('customerListMatch', () => {
  const scope = { customerId: 'cust-1' };

  it('keeps in-progress orders to confirmed fulfilment before delivery', () => {
    expect(customerListMatch(scope, { view: 'in_progress' })).toEqual({
      customerId: 'cust-1',
      orderState: 'confirmed',
      fulfilmentState: { $in: ['unfulfilled', 'processing', 'packed', 'shipped'] },
    });
  });

  it('filters delivered and cancelled without leaving the customer scope', () => {
    expect(customerListMatch(scope, { view: 'delivered' }).fulfilmentState).toBe('delivered');
    expect(customerListMatch(scope, { view: 'cancelled' })).toMatchObject({
      customerId: 'cust-1',
      orderState: 'cancelled',
    });
  });

  it('searches order number and product name, escaping regex characters', () => {
    const match = customerListMatch(scope, { q: 'AJ-2026.*' });
    expect(match.$or[0].orderNumber.$regex).toBe('AJ-2026\\.\\*');
    expect(match.$or[1]['lines.productName'].$options).toBe('i');
    expect(match.customerId).toBe('cust-1');
  });
});

describe('toCustomerListItem', () => {
  it('returns snapshot lines and image without inventory refs or admin notes', () => {
    const item = toCustomerListItem(
      order({
        adminNotes: [{ body: 'private dispatch note' }],
        audit: [{ event: 'admin-note', note: 'hidden' }],
      }),
    );
    expect(item.lines[0]).toMatchObject({
      productName: 'Aurum Ring',
      finish: 'Yellow gold',
      size: '12',
      image: { url: 'https://cdn.example.com/ring.jpg', alt: 'Aurum Ring' },
    });
    expect(item.lines[0].variantRef).toBeUndefined();
    expect(item.adminNotes).toBeUndefined();
    expect(item.audit).toBeUndefined();
    expect(item.tracking.currentStageId).toBe('confirmed');
    expect(item.canCancel).toBe(true);
    expect(item.chargesDetermined).toBe(false);
  });

  it('exposes the customer-visible cancellation and does not track onward shipment', () => {
    const item = toCustomerListItem(
      order({
        orderState: 'cancelled',
        fulfilmentState: 'unfulfilled',
        reservation: { state: 'released' },
        cancellationReason: 'We cannot deliver to this location.',
        cancellationReasonCode: 'location_not_serviceable',
        cancelledBy: 'admin',
        cancelledAt: new Date('2026-12-16T12:00:00.000Z'),
        adminNotes: [{ body: 'ops only' }],
        chargeConfirmation: { status: 'pending', note: 'internal charge note' },
      }),
    );
    expect(item.cancellationReason).toBe('We cannot deliver to this location.');
    expect(item.cancelledBy).toBe('admin');
    expect(item.tracking.currentStageId).toBe('cancelled');
    expect(item.tracking.cancelled.reason).toMatch(/location/);
    expect(item.tracking.stages.some((stage) => stage.id === 'shipped')).toBe(false);
    expect(item.adminNotes).toBeUndefined();
    expect(item.chargeConfirmation).toBeUndefined();
    expect(item.canCancel).toBe(false);
  });

  it('uses the confirmed payable amount and omits who confirmed it', () => {
    const item = toCustomerListItem(
      order({
        fulfilmentState: 'packed',
        chargeConfirmation: {
          status: 'confirmed',
          payablePaise: 275000,
          note: 'waived shipping',
          confirmedBy: 'admin-1',
        },
      }),
    );
    expect(item.chargesDetermined).toBe(true);
    expect(item.determinedPayablePaise).toBe(275000);
    expect(item.chargeConfirmation).toBeUndefined();
    expect(item.tracking.currentStageId).toBe('packed');
  });
});
