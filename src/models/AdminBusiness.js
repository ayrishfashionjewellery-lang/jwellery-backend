import { randomUUID } from 'node:crypto';
import mongoose from 'mongoose';
import { embedded, storageOptions } from './commerceFields.js';

const publicId = {
  type: String,
  default: randomUUID,
  unique: true,
  immutable: true,
  required: true,
};
const integer = {
  type: Number,
  cast: false,
  min: 0,
  validate: {
    validator: Number.isSafeInteger,
    message: 'Must be a safe integer',
  },
};
const nullableInteger = (min = 0) => ({
  type: Number,
  cast: false,
  min,
  default: null,
  validate: {
    validator: (value) => value === null || Number.isSafeInteger(value),
    message: 'Must be a safe integer or null',
  },
});
const immutableText = { type: String, immutable: true, required: true };
const promotion = new mongoose.Schema(
  {
    publicId,
    name: { type: String, required: true, maxlength: 120 },
    code: { type: String, required: true, match: /^[A-Z0-9][A-Z0-9-]{2,39}$/ },
    description: { type: String, maxlength: 500 },
    discountType: { type: String, required: true, enum: ['fixed', 'percentage'] },
    discountValue: { type: Number, cast: false, required: true, min: 1 },
    maxDiscountPaise: nullableInteger(1),
    minPurchasePaise: integer,
    applicability: embedded({
      scope: {
        type: String,
        required: true,
        enum: ['all', 'products', 'categories', 'collections'],
      },
      targetIds: { type: [String], validate: (items) => items.length <= 100 },
    }),
    eligibility: embedded({
      mode: { type: String, required: true, enum: ['all', 'selected_customers'] },
      customerIds: { type: [String], validate: (items) => items.length <= 200 },
    }),
    usageLimits: embedded({ totalLimit: nullableInteger(1), perCustomerLimit: nullableInteger(1) }),
    redemptionCount: { ...integer, default: 0, immutable: true },
    startsAt: { type: Date, required: true },
    endsAt: { type: Date, default: null },
    isActive: { type: Boolean, default: false },
    archivedAt: { type: Date, default: null },
    revision: { ...integer, required: true, default: 0 },
  },
  { ...storageOptions, timestamps: true },
);
promotion.index({ code: 1 }, { name: 'adm03_coupon_code', unique: true });
promotion.index({ createdAt: -1, publicId: -1 });
promotion.index({ startsAt: 1, publicId: 1 });

const event = new mongoose.Schema(
  {
    publicId,
    action: immutableText,
    actorId: immutableText,
    resourceId: immutableText,
    domain: { ...immutableText, enum: ['customers', 'discounts', 'access'] },
    createdAt: { type: Date, required: true, immutable: true, default: Date.now },
    changedFields: { type: [String], immutable: true },
    previousStatus: { type: String, immutable: true },
    nextStatus: { type: String, immutable: true },
    note: { type: String, immutable: true, select: false, maxlength: 1000 },
  },
  storageOptions,
);
event.index({ domain: 1, resourceId: 1, action: 1, createdAt: -1, publicId: -1 });
event.index({ createdAt: -1, publicId: -1 });
export const Promotion = mongoose.model('Promotion', promotion);
export const AdminBusinessEvent = mongoose.model('AdminBusinessEvent', event);
export const businessModels = [Promotion, AdminBusinessEvent];
export const customerBusinessIndexes = [
  {
    keys: { role: 1, createdAt: -1, publicId: -1 },
    options: { name: 'adm03_customer_registration' },
  },
  {
    keys: { role: 1, status: 1, createdAt: -1, publicId: -1 },
    options: { name: 'adm03_customer_status_registration' },
  },
  { keys: { role: 1, fullName: 1, publicId: 1 }, options: { name: 'adm03_customer_name' } },
];
