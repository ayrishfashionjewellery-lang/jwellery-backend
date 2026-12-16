import { describe, expect, it } from 'vitest';

import {
  CONFIRM_ON_ORDER_MAX_QUANTITY,
  confirmOnOrderAvailable,
  isConfirmOnOrder,
} from '../services/catalogue/stockPolicy.js';

describe('stockPolicy', () => {
  it('identifies confirm_on_order without inventing stock', () => {
    expect(isConfirmOnOrder({ stockPolicy: 'confirm_on_order' })).toBe(true);
    expect(isConfirmOnOrder({ stockPolicy: 'tracked' })).toBe(false);
    expect(isConfirmOnOrder({})).toBe(false);
    expect(CONFIRM_ON_ORDER_MAX_QUANTITY).toBe(8);
  });

  it('requires saleEnabled for commercial confirm-on-order offers', () => {
    expect(
      confirmOnOrderAvailable({ saleEnabled: true, stockPolicy: 'confirm_on_order' }),
    ).toBe(true);
    expect(
      confirmOnOrderAvailable({ saleEnabled: false, stockPolicy: 'confirm_on_order' }),
    ).toBe(false);
    expect(confirmOnOrderAvailable({ saleEnabled: true, stockPolicy: 'tracked' })).toBe(false);
  });
});
