import { z } from 'zod';

import { publicIdInput } from './catalogue.js';
import { paginationQuery } from './pagination.js';

export const limits = Object.freeze({ lineQuantity: 10, lines: 50, wishlist: 200, addresses: 20 });
const text = (max) => z.string().trim().min(1).max(max);
const optionalLine = z
  .union([
    z
      .string()
      .trim()
      .max(120)
      .transform((value) => value || null),
    z.null(),
  ])
  .optional();
const mobile = z
  .string()
  .max(24)
  .transform((value) =>
    value.replace(/[\s()-]/g, '').replace(/^(\+91|0091|91(?=\d{10}$)|0(?=\d{10}$))/, ''),
  )
  .pipe(z.string().regex(/^[6-9]\d{9}$/, 'Enter a 10-digit Indian mobile number'))
  .transform((value) => '+91' + value);

// Wire names mirror the checkout's existing Indian state and territory selector.
const states = [
  'Andaman and Nicobar Islands',
  'Andhra Pradesh',
  'Arunachal Pradesh',
  'Assam',
  'Bihar',
  'Chandigarh',
  'Chhattisgarh',
  'Dadra and Nagar Haveli and Daman and Diu',
  'Delhi',
  'Goa',
  'Gujarat',
  'Haryana',
  'Himachal Pradesh',
  'Jammu and Kashmir',
  'Jharkhand',
  'Karnataka',
  'Kerala',
  'Ladakh',
  'Lakshadweep',
  'Madhya Pradesh',
  'Maharashtra',
  'Manipur',
  'Meghalaya',
  'Mizoram',
  'Nagaland',
  'Odisha',
  'Puducherry',
  'Punjab',
  'Rajasthan',
  'Sikkim',
  'Tamil Nadu',
  'Telangana',
  'Tripura',
  'Uttar Pradesh',
  'Uttarakhand',
  'West Bengal',
];
export const deliveryAddress = z.strictObject({
  line1: text(120),
  line2: optionalLine,
  city: text(60),
  state: z.enum(states),
  pinCode: z
    .string()
    .trim()
    .regex(/^[1-9]\d{5}$/),
  country: z.literal('IN'),
});
const optionalText = (max) =>
  z
    .union([
      z
        .string()
        .trim()
        .max(max)
        .transform((value) => value || null),
      z.null(),
    ])
    .optional();
const latitude = z.number().finite().gte(-90).lte(90);
const longitude = z.number().finite().gte(-180).lte(180);
const coordinatesTogether = (value) => (value.latitude == null) === (value.longitude == null);

const addressInput = deliveryAddress.extend({
  fullName: text(100),
  mobile,
  street: optionalText(120),
  area: optionalText(120),
  landmark: optionalText(120),
  label: z.enum(['Home', 'Work', 'Other']).optional(),
  latitude: latitude.optional(),
  longitude: longitude.optional(),
  isDefault: z.boolean().optional(),
});
export const address = addressInput.refine(
  coordinatesTogether,
  'Provide both latitude and longitude, or neither',
);
export const addressPatch = addressInput
  .partial()
  .refine((value) => Object.keys(value).length > 0, 'Provide an address update')
  .refine(coordinatesTogether, 'Provide both latitude and longitude, or neither');
export const geocodeSearch = z.strictObject({
  query: z.string().trim().min(2).max(120),
});
export const geocodePoint = z.strictObject({
  latitude,
  longitude,
});
export const contact = z.strictObject({
  fullName: text(100),
  mobile,
  email: z.string().trim().max(254).toLowerCase().pipe(z.email()),
});

const quantity = z.number().int().min(1).max(limits.lineQuantity);
export const lineInput = z.strictObject({
  productId: publicIdInput,
  variantId: publicIdInput,
  quantity,
});
export const quantityInput = z.strictObject({ quantity });
const lines = z.array(lineInput).min(1).max(limits.lines);
export const mergeBagInput = z.strictObject({ lines: z.array(lineInput).max(limits.lines) });
export const mergeWishlistInput = z.strictObject({
  productIds: z.array(publicIdInput).max(limits.wishlist),
});
const checkoutDeliveryAddress = deliveryAddress
  .extend({
    street: optionalText(120),
    area: optionalText(120),
    landmark: optionalText(120),
    latitude: latitude.optional(),
    longitude: longitude.optional(),
  })
  .refine(coordinatesTogether, 'Provide both latitude and longitude, or neither');
export const checkoutInput = z.strictObject({
  version: z.literal(1).optional(),
  lines: lines.refine(
    (items) => new Set(items.map(({ variantId }) => variantId)).size === items.length,
    'Provide one checkout line per variant',
  ),
  contact,
  deliveryAddress: checkoutDeliveryAddress,
  deliveryOptionId: text(80).nullish(),
});
export const idempotencyKey = z
  .string()
  .regex(/^[A-Za-z0-9._:-]{8,128}$/, 'Supply an idempotency key of 8–128 permitted characters');
export const uuid = z.uuid();
export const orderInput = z.strictObject({ quoteId: uuid });
export const shipmentInput = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('prepare') }),
  z.strictObject({ action: z.literal('pack') }),
  z.strictObject({
    action: z.literal('ship'),
    carrierReference: text(100),
    trackingReference: text(120),
  }),
  z.strictObject({ action: z.literal('deliver') }),
  z.strictObject({
    action: z.literal('set'),
    target: z.enum(['unfulfilled', 'processing', 'packed', 'shipped', 'delivered']),
    correctionReason: z.string().trim().min(8).max(500).optional(),
    carrierReference: z.string().trim().min(1).max(100).optional(),
    trackingReference: z.string().trim().min(1).max(120).optional(),
    trackingUrl: z.string().trim().url().max(300).optional(),
    estimatedDeliveryAt: z.string().datetime().optional(),
  }),
]);
export const cancellationReasonCodes = z.enum([
  'product_unavailable',
  'location_not_serviceable',
  'customer_requested',
  'incorrect_delivery_info',
  'unable_to_contact',
  'operational_issue',
  'other',
]);
export const cancellationInput = z.strictObject({
  reason: text(500),
});
/** Admin cancellation — structured reason code + customer-visible explanation. */
export const adminCancellationInput = z
  .strictObject({
    reasonCode: cancellationReasonCodes,
    customerVisibleReason: text(500),
    reason: text(500).optional(),
    internalNote: z.string().trim().max(2000).optional(),
  })
  .superRefine((value, ctx) => {
    if (value.reasonCode === 'other' && value.customerVisibleReason.trim().length < 8) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Provide a clearer customer-visible explanation when selecting Other',
        path: ['customerVisibleReason'],
      });
    }
  });

export const adminNoteInput = z.strictObject({
  body: text(2000),
});
export const confirmChargesInput = z.strictObject({
  shippingPaise: z.number().int().min(0).max(50_000_000),
  taxPaise: z.number().int().min(0).max(50_000_000),
  note: z.string().trim().max(500).optional(),
  confirm: z.literal(true),
});
export const recordManualPaymentInput = z.strictObject({
  amountPaise: z.number().int().min(1).max(50_000_000),
  method: z.enum(['cash', 'bank_transfer', 'external_upi', 'other']),
  reference: z.string().trim().max(120).optional(),
  receivedAt: z.string().datetime().optional(),
  note: z.string().trim().max(500).optional(),
  requestKey: idempotencyKey,
  confirm: z.literal(true),
});
export const empty = z.strictObject({}).optional();
export const orderPaging = paginationQuery.strict();
/** Customer order history. Search stays inside the caller's own orders. */
export const customerOrderPaging = orderPaging.extend({
  q: z.string().trim().min(1).max(120).optional(),
  view: z.enum(['all', 'in_progress', 'delivered', 'cancelled']).optional(),
  placedFrom: z.string().datetime().optional(),
  placedTo: z.string().datetime().optional(),
});
export const adminOrderPaging = orderPaging.extend({
  id: uuid.optional(),
  orderNumber: z
    .string()
    .trim()
    .regex(/^AJ-\d{8}-\d{4}$/)
    .optional(),
  q: z.string().trim().min(1).max(120).optional(),
  paymentMethod: z.enum(['pay_later', 'sandbox']).optional(),
  orderState: z.enum(['awaiting_payment', 'confirmed', 'cancelled', 'expired']).optional(),
  paymentState: z.enum(['pending', 'failed', 'paid', 'reconciliation_required']).optional(),
  fulfilmentState: z
    .enum(['unfulfilled', 'processing', 'packed', 'shipped', 'delivered'])
    .optional(),
  reservationState: z.enum(['held', 'released', 'committed']).optional(),
  reconciliationRequired: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
  sandbox: z
    .enum(['true', 'false'])
    .transform((value) => value === 'true')
    .optional(),
  placedFrom: z.string().datetime().optional(),
  placedTo: z.string().datetime().optional(),
  sortDir: z.enum(['asc', 'desc']).optional(),
});
export const requestInput = ({ params = {}, body = empty, query = z.strictObject({}) } = {}) =>
  z.object({
    params: z.strictObject(params),
    body,
    query,
  });

export const paymentEventInput = z.strictObject({
  eventId: z
    .string()
    .max(128)
    .regex(/^[A-Za-z0-9._:-]+$/),
  type: z
    .string()
    .max(40)
    .regex(/^[a-z][a-z_-]+$/),
  reference: z
    .string()
    .max(160)
    .regex(/^[A-Za-z0-9._:-]+$/),
  amountPaise: z.number().int().nonnegative().optional(),
  currency: z
    .string()
    .length(3)
    .regex(/^[A-Z]+$/)
    .optional(),
});
