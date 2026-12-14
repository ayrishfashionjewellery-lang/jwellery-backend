import mongoose from 'mongoose';

import { Promotion } from '../../../models/AdminBusiness.js';
import { Category } from '../../../models/Category.js';
import { Collection } from '../../../models/Collection.js';
import { Product } from '../../../models/Product.js';
import { User } from '../../../models/User.js';
import { ApiError } from '../../../utils/ApiError.js';
import { discountCreate } from '../../../validation/adminBusiness.js';
import { paginationMeta } from '../../catalogue/shared.js';
import {
  businessConflict,
  businessQuery,
  businessStorage,
  businessTransaction,
  escapePrefix,
  recordBusinessEvent,
  sortWithId,
} from './common.js';

const proposedTargets = {
  products: [Product, 'publicId'],
  categories: [Category, 'slug'],
  collections: [Collection, 'slug'],
};
const editableFields = [
  'name',
  'code',
  'description',
  'discountType',
  'discountValue',
  'maxDiscountPaise',
  'minPurchasePaise',
  'applicability',
  'eligibility',
  'usageLimits',
  'startsAt',
  'endsAt',
];

export function promotionStatus(row, now) {
  if (row.archivedAt) return 'archived';
  if (row.endsAt && row.endsAt <= now) return 'expired';
  if (!row.isActive) return 'disabled';
  return row.startsAt > now ? 'scheduled' : 'active';
}

function statusFilter(status, now) {
  const unexpired = { $or: [{ endsAt: null }, { endsAt: mongoose.trusted({ $gt: now }) }] };
  switch (status) {
    case 'archived':
      return { archivedAt: mongoose.trusted({ $ne: null }) };
    case 'expired':
      return { archivedAt: null, endsAt: mongoose.trusted({ $ne: null, $lte: now }) };
    case 'disabled':
      return { archivedAt: null, isActive: false, ...unexpired };
    case 'scheduled':
      return {
        archivedAt: null,
        isActive: true,
        startsAt: mongoose.trusted({ $gt: now }),
        ...unexpired,
      };
    case 'active':
      return {
        archivedAt: null,
        isActive: true,
        startsAt: mongoose.trusted({ $lte: now }),
        ...unexpired,
      };
    default:
      return {};
  }
}

function promotionDTO(row, now = new Date()) {
  return {
    ...Object.fromEntries(editableFields.map((field) => [field, row[field]])),
    id: row.publicId,
    isActive: row.isActive,
    archivedAt: row.archivedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    revision: row.revision,
    redemptionCount: row.redemptionCount,
    status: promotionStatus(row, now),
    checkoutApplied: false,
    redemptionTelemetryAvailable: false,
  };
}

export async function listPromotions(query) {
  await businessStorage({ promotions: true });
  const now = new Date();
  const search = query.q && escapePrefix(query.q);
  const filter = {
    $and: [
      statusFilter(query.status, now),
      query.type === 'all' ? {} : { discountType: query.type },
      search ? { $or: [{ code: search }, { name: search }] } : {},
    ],
  };
  const count = (criteria) => Promotion.countDocuments(criteria).setOptions(businessQuery);
  const [rows, total, totalPromotions, activePromotions, scheduledPromotions, expiredPromotions] =
    await Promise.all([
      Promotion.find(filter)
        .sort(sortWithId(query.sortBy, query.sortDir))
        .skip((query.page - 1) * query.pageSize)
        .limit(query.pageSize)
        .setOptions(businessQuery)
        .lean(),
      count(filter),
      count({}),
      count(statusFilter('active', now)),
      count(statusFilter('scheduled', now)),
      count(statusFilter('expired', now)),
    ]);
  return {
    data: {
      items: rows.map((row) => promotionDTO(row, now)),
      summary: { totalPromotions, activePromotions, scheduledPromotions, expiredPromotions },
      capabilities: {
        management: true,
        preview: true,
        checkoutDiscounts: false,
        firstOrder: false,
        stacking: false,
      },
    },
    meta: { ...paginationMeta(query, total), total },
  };
}

async function findPromotion(publicId, session = null) {
  const row = await Promotion.findOne({ publicId })
    .session(session)
    .setOptions(businessQuery)
    .lean();
  if (!row) throw ApiError.notFound('Promotion was not found');
  return row;
}

export async function getPromotion(publicId) {
  await businessStorage({ promotions: true });
  return promotionDTO(await findPromotion(publicId));
}

async function validateTargets(value, session) {
  const { scope, targetIds } = value.applicability;
  if (scope !== 'all') {
    const [model, identifier] = proposedTargets[scope];
    const count = await model
      .countDocuments({
        [identifier]: mongoose.trusted({ $in: targetIds }),
        status: mongoose.trusted({ $ne: 'archived' }),
      })
      .session(session)
      .setOptions(businessQuery);
    if (count !== targetIds.length)
      throw new ApiError(422, 'VALIDATION_ERROR', 'One or more catalogue targets are unavailable');
  }
  const { customerIds } = value.eligibility;
  if (customerIds.length) {
    const count = await User.countDocuments({
      role: 'customer',
      publicId: mongoose.trusted({ $in: customerIds }),
    })
      .session(session)
      .setOptions(businessQuery);
    if (count !== customerIds.length)
      throw new ApiError(422, 'VALIDATION_ERROR', 'One or more customer targets are unavailable');
  }
}

export async function createPromotion(input, actor) {
  await businessStorage({ promotions: true });
  return businessTransaction(async (session) => {
    await validateTargets(input, session);
    const [created] = await Promotion.create([input], { session });
    await recordBusinessEvent(session, actor.id, {
      domain: 'discounts',
      action: 'promotion.created',
      resourceId: created.publicId,
      changedFields: editableFields,
      nextStatus: 'disabled',
    });
    return promotionDTO(created.toObject());
  });
}

const storedInput = (row) => ({
  ...Object.fromEntries(editableFields.map((field) => [field, row[field]])),
  startsAt: row.startsAt.toISOString(),
  endsAt: row.endsAt?.toISOString() ?? null,
});

export async function changePromotion(publicId, { revision, ...input }, operation, actor) {
  await businessStorage({ promotions: true });
  return businessTransaction(async (session) => {
    const row = await findPromotion(publicId, session);
    const now = new Date();
    if (row.revision !== revision) throw businessConflict('Promotion changed. Refresh and retry');
    if (row.archivedAt)
      throw businessConflict('Archived promotions are read-only', 'PROMOTION_ARCHIVED');
    const changes = operation === 'archived' ? { archivedAt: now, isActive: false } : input;
    let persisted = changes;
    if (operation === 'updated') {
      if (row.redemptionCount > 0 && input.code && row.code !== input.code)
        throw businessConflict('Redeemed coupon codes cannot be changed', 'COUPON_CODE_IMMUTABLE');
      const valid = discountCreate.parse({ ...storedInput(row), ...changes });
      await validateTargets(valid, session);
      persisted = Object.fromEntries(Object.keys(changes).map((field) => [field, valid[field]]));
    } else if (operation === 'status_changed' && changes.isActive) {
      const valid = discountCreate.parse(storedInput(row));
      if (row.endsAt && row.endsAt <= now)
        throw businessConflict('Expired promotions cannot be enabled', 'PROMOTION_EXPIRED');
      await validateTargets(valid, session);
    }
    const updated = await Promotion.findOneAndUpdate(
      { _id: row._id, revision, archivedAt: null },
      { $set: persisted, $inc: { revision: 1 } },
      { session, returnDocument: 'after', runValidators: true },
    ).lean();
    if (!updated) throw businessConflict('Promotion changed. Refresh and retry');
    await recordBusinessEvent(session, actor.id, {
      domain: 'discounts',
      action: 'promotion.' + operation,
      resourceId: publicId,
      previousStatus: promotionStatus(row, now),
      nextStatus: promotionStatus(updated, now),
      changedFields: Object.keys(persisted),
    });
    return promotionDTO(updated, now);
  });
}

function previewResult(reason, discountPaise = 0, eligibleSubtotalPaise = 0) {
  return {
    eligible: reason === null,
    reason,
    currency: 'INR',
    discountPaise,
    eligibleSubtotalPaise,
    previewOnly: true,
    applied: false,
    redemptionReserved: false,
    pricingSource: 'admin-supplied-test-subtotals',
  };
}

export async function previewPromotion(publicId, { customerId, items }) {
  await businessStorage({ promotions: true });
  const row = await findPromotion(publicId);
  const status = promotionStatus(row, new Date());
  if (status !== 'active') return previewResult(status);
  if (row.usageLimits.totalLimit !== null && row.redemptionCount >= row.usageLimits.totalLimit)
    return previewResult('total_limit_reached');
  if (
    row.eligibility.mode === 'selected_customers' &&
    !row.eligibility.customerIds.includes(customerId)
  )
    return previewResult('customer_ineligible');
  if (
    customerId &&
    !(await User.exists({ role: 'customer', status: 'active', publicId: customerId }).setOptions(
      businessQuery,
    ))
  )
    return previewResult('customer_ineligible');

  const productIds = Array.from(new Set(items.map((item) => item.productId)));
  const products = await Product.find({
    publicId: mongoose.trusted({ $in: productIds }),
    status: 'active',
  })
    .select('publicId categoryId subcategoryId collectionIds')
    .setOptions(businessQuery)
    .lean();
  if (products.length !== productIds.length) return previewResult('catalogue_item_unavailable');
  const { scope, targetIds } = row.applicability;
  let eligible = products;
  if (scope !== 'all') {
    const [model, identifier] = proposedTargets[scope];
    const targets = await model
      .find({
        [identifier]: mongoose.trusted({ $in: targetIds }),
        status: mongoose.trusted({ $ne: 'archived' }),
      })
      .select(identifier)
      .setOptions(businessQuery)
      .lean();
    const ids = new Set(targets.map((target) => String(target._id)));
    const keys = new Set(targets.map((target) => target[identifier]));
    eligible = products.filter((product) => {
      if (scope === 'products') return keys.has(product.publicId);
      const refs =
        scope === 'categories'
          ? [product.categoryId, product.subcategoryId]
          : (product.collectionIds ?? []);
      return refs.some((ref) => ids.has(String(ref)));
    });
  }
  const eligibleProducts = new Set(eligible.map((product) => product.publicId));
  const eligibleSubtotal = items.reduce(
    (sum, item) => sum + (eligibleProducts.has(item.productId) ? item.subtotalPaise : 0),
    0,
  );
  if (items.reduce((sum, item) => sum + item.subtotalPaise, 0) < row.minPurchasePaise)
    return previewResult('minimum_purchase_not_met');
  if (!eligibleSubtotal) return previewResult('no_eligible_items');

  const calculated =
    row.discountType === 'fixed'
      ? row.discountValue
      : Number((BigInt(eligibleSubtotal) * BigInt(Math.round(row.discountValue * 100))) / 10000n);
  const discount = Math.min(calculated, eligibleSubtotal, row.maxDiscountPaise ?? eligibleSubtotal);
  return previewResult(null, discount, eligibleSubtotal);
}
