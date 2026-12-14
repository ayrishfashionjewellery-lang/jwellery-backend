import { z } from 'zod';
import { USER_STATUSES } from '../models/User.js';
import { paginationQuery, boundedDecimal } from './pagination.js';

export const businessPage = paginationQuery.extend({
  pageSize: boundedDecimal(100).default(20),
});
const direction = z.enum(['asc', 'desc']).default('desc');
const search = z.string().trim().min(1).max(80).optional();
const timestamp = z.iso.datetime({ offset: true });
export const businessId = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,159}$/);

export const customerQuery = businessPage
  .extend({
    q: search,
    status: z.enum(['all', ...USER_STATUSES]).default('all'),
    registeredWindow: z.enum(['all', '7d', '30d', '90d']).default('all'),
    registeredFrom: timestamp.optional(),
    registeredTo: timestamp.optional(),
    sortBy: z.enum(['registeredAt', 'fullName']).default('registeredAt'),
    sortDir: direction,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.registeredWindow !== 'all' && (value.registeredFrom || value.registeredTo)) {
      context.addIssue({
        code: 'custom',
        path: ['registeredWindow'],
        message: 'Use either a window or explicit bounds',
      });
    }
    if (
      value.registeredFrom &&
      value.registeredTo &&
      Date.parse(value.registeredFrom) >= Date.parse(value.registeredTo)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['registeredTo'],
        message: 'End must be later than start',
      });
    }
  });

export const customerStatusInput = z.strictObject({
  status: z.enum(['active', 'disabled']),
  reason: z.string().trim().min(5).max(240),
  expectedStatus: z.enum(USER_STATUSES).optional(),
});
export const customerNoteInput = z.strictObject({ body: z.string().trim().min(1).max(1000) });
export const positiveMoney = z.number().int().min(1).max(1_000_000_000_000);
const money = z.number().int().min(0).max(1_000_000_000_000);
const integerLimit = z.number().int().min(1).max(1_000_000_000).nullable();
const code = z
  .string()
  .trim()
  .toUpperCase()
  .regex(/^[A-Z0-9][A-Z0-9-]{2,39}$/);
const ids = (limit) =>
  z
    .array(businessId)
    .max(limit)
    .refine((values) => new Set(values).size === values.length, 'Duplicate identifiers');
const discountFields = {
  name: z.string().trim().min(2).max(120),
  code,
  description: z.string().trim().max(500).default(''),
  discountType: z.enum(['percentage', 'fixed']),
  discountValue: z.number().positive().max(1_000_000_000_000),
  maxDiscountPaise: positiveMoney.nullable().default(null),
  minPurchasePaise: money.default(0),
  applicability: z
    .strictObject({
      scope: z.enum(['all', 'products', 'categories', 'collections']),
      targetIds: ids(100),
    })
    .default({ scope: 'all', targetIds: [] }),
  eligibility: z
    .strictObject({
      mode: z.enum(['all', 'selected_customers']),
      customerIds: ids(200),
    })
    .default({ mode: 'all', customerIds: [] }),
  usageLimits: z
    .strictObject({ totalLimit: integerLimit, perCustomerLimit: integerLimit })
    .default({ totalLimit: null, perCustomerLimit: null }),
  startsAt: timestamp,
  endsAt: timestamp.nullable().default(null),
};
export const discountCreate = z.strictObject(discountFields).superRefine((value, context) => {
  const issue = (path, message) => context.addIssue({ code: 'custom', path, message });
  if (value.discountType === 'fixed') {
    if (!Number.isInteger(value.discountValue) || value.discountValue < 100)
      issue(['discountValue'], 'Use integer INR paise of at least 100');
    if (value.maxDiscountPaise !== null)
      issue(['maxDiscountPaise'], 'Only percentage discounts support a cap');
  } else if (
    value.discountValue < 1 ||
    value.discountValue > 100 ||
    Math.abs(value.discountValue * 100 - Math.round(value.discountValue * 100)) > 1e-8
  ) {
    issue(['discountValue'], 'Use 1–100 percent with at most two decimal places');
  }
  if ((value.applicability.scope === 'all') === Boolean(value.applicability.targetIds.length))
    issue(['applicability', 'targetIds'], 'Select targets only for a restricted scope');
  if ((value.eligibility.mode === 'all') === Boolean(value.eligibility.customerIds.length))
    issue(['eligibility', 'customerIds'], 'Select customers only for a restricted scope');
  if (value.endsAt && Date.parse(value.endsAt) <= Date.parse(value.startsAt))
    issue(['endsAt'], 'End must be later than start');
  const { totalLimit, perCustomerLimit } = value.usageLimits;
  if (totalLimit !== null && perCustomerLimit !== null && perCustomerLimit > totalLimit)
    issue(['usageLimits', 'perCustomerLimit'], 'Per-customer limit cannot exceed total limit');
});
export const revisionInput = z.strictObject({
  revision: z
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER - 1),
});
export const discountPatch = z
  .strictObject({
    ...discountFields,
    description: discountFields.description.unwrap(),
    maxDiscountPaise: discountFields.maxDiscountPaise.unwrap(),
    minPurchasePaise: discountFields.minPurchasePaise.unwrap(),
    applicability: discountFields.applicability.unwrap(),
    eligibility: discountFields.eligibility.unwrap(),
    usageLimits: discountFields.usageLimits.unwrap(),
    endsAt: discountFields.endsAt.unwrap(),
  })
  .partial()
  .extend(revisionInput.shape)
  .refine((value) => Object.keys(value).length > 1, 'Provide at least one field to edit');
export const discountStatus = revisionInput.extend({ isActive: z.boolean() });
export const discountQuery = businessPage
  .extend({
    q: search,
    status: z
      .enum(['all', 'archived', 'expired', 'disabled', 'scheduled', 'active'])
      .default('all'),
    type: z.enum(['all', 'fixed', 'percentage']).default('all'),
    sortBy: z.enum(['createdAt', 'startsAt', 'code']).default('createdAt'),
    sortDir: direction,
  })
  .strict();
export const discountPreview = z.strictObject({
  customerId: businessId.nullable().default(null),
  items: z
    .array(
      z.strictObject({
        productId: businessId,
        subtotalPaise: money,
      }),
    )
    .min(1)
    .max(50),
});
