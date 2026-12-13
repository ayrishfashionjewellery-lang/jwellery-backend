import mongoose from 'mongoose';

import { Category } from '../../models/Category.js';
import { Collection } from '../../models/Collection.js';
import { CommerceOrder } from '../../models/CommerceOrder.js';
import { Inventory } from '../../models/Inventory.js';
import { Product } from '../../models/Product.js';
import { ProductVariant } from '../../models/ProductVariant.js';
import { User } from '../../models/User.js';
import { ApiError } from '../../utils/ApiError.js';
import { lowStockThreshold } from '../catalogue/inventory.js';
import { QUERY_MS } from '../catalogue/shared.js';

const limit = 5;
const catalogueStatuses = ['active', 'draft', 'archived'];
const catalogueCollections = [Product, ProductVariant, Inventory, Category, Collection, User].map(
  (model) => model.collection.name,
);

async function dashboardStorage() {
  const orders = CommerceOrder.collection.name;
  // Atlas Shared/M0 rejects `{ name: { $in: [...] } }` in listCollections filters (code 8000).
  const collections = await mongoose.connection.db
    .listCollections({}, { nameOnly: true, authorizedCollections: true, timeoutMS: QUERY_MS })
    .toArray();
  const available = new Set(collections.map(({ name }) => name));
  if (catalogueCollections.some((name) => !available.has(name))) {
    throw ApiError.serviceUnavailable('Dashboard storage is unavailable');
  }
  return { ordersAvailable: available.has(orders) };
}

async function productSummary() {
  const [{ counts, attention }] = await Product.aggregate([
    { $match: { status: { $in: catalogueStatuses } } },
    {
      $facet: {
        counts: [{ $group: { _id: '$status', count: { $sum: 1 } } }],
        attention: [
          {
            $match: {
              $or: [{ status: 'draft' }, { status: 'active', 'images.role': { $ne: 'primary' } }],
            },
          },
          { $sort: { updatedAt: -1, publicId: 1 } },
          { $limit: limit },
          {
            $project: {
              _id: 0,
              publicId: 1,
              name: 1,
              status: 1,
              reason: { $cond: [{ $eq: ['$status', 'draft'] }, 'DRAFT', 'MISSING_PRIMARY_IMAGE'] },
            },
          },
        ],
      },
    },
  ]).option({ maxTimeMS: QUERY_MS });
  const byStatus = Object.fromEntries(counts.map(({ _id, count }) => [_id, count]));
  const { active = 0, draft = 0, archived = 0 } = byStatus;
  return { total: active + draft + archived, active, draft, archived, attention };
}

async function stockSummary() {
  const [{ _id, ...counts } = {}] = await Product.aggregate([
    { $match: { status: 'active' } },
    { $project: { _id: 1 } },
    {
      $lookup: {
        from: ProductVariant.collection.name,
        localField: '_id',
        foreignField: 'productId',
        pipeline: [{ $match: { status: 'active' } }, { $project: { _id: 1 } }],
        as: 'variant',
      },
    },
    { $unwind: '$variant' },
    {
      $lookup: {
        from: Inventory.collection.name,
        localField: 'variant._id',
        foreignField: 'variantId',
        as: 'inventory',
      },
    },
    { $project: { available: { $ifNull: [{ $first: '$inventory.availableStock' }, null] } } },
    {
      $group: {
        _id: null,
        lowStockVariants: {
          $sum: {
            $cond: [
              { $and: [{ $gt: ['$available', 0] }, { $lte: ['$available', lowStockThreshold] }] },
              1,
              0,
            ],
          },
        },
        outOfStockVariants: { $sum: { $cond: [{ $eq: ['$available', 0] }, 1, 0] } },
        uninitializedVariants: { $sum: { $cond: [{ $eq: ['$available', null] }, 1, 0] } },
      },
    },
  ]).option({ maxTimeMS: QUERY_MS });
  return {
    lowStockVariants: 0,
    outOfStockVariants: 0,
    uninitializedVariants: 0,
    ...counts,
    lowStockThreshold,
  };
}

async function orderSummary(available) {
  const scope = 'sandbox';
  if (!available) return { available: false, scope, total: null, pending: null, recent: null };

  const [[counts], recent] = await Promise.all([
    CommerceOrder.aggregate([
      { $match: { sandbox: true } },
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          pending: { $sum: { $cond: [{ $eq: ['$orderState', 'awaiting_payment'] }, 1, 0] } },
        },
      },
    ]).option({ maxTimeMS: QUERY_MS }),
    CommerceOrder.find({ sandbox: true })
      .select('-_id publicId placedAt orderState paymentState fulfilmentState')
      .sort({ placedAt: -1, publicId: 1 })
      .limit(limit)
      .maxTimeMS(QUERY_MS)
      .lean(),
  ]);
  return {
    available: true,
    scope,
    total: counts?.total ?? 0,
    pending: counts?.pending ?? 0,
    recent: recent.map(({ publicId, ...order }) => ({ id: publicId, ...order })),
  };
}

export async function getAdminDashboardSummary() {
  const { ordersAvailable } = await dashboardStorage();
  const [products, categories, collections, customers, inventory, orders] = await Promise.all([
    productSummary(),
    Category.countDocuments({ parentId: null }).maxTimeMS(QUERY_MS),
    Collection.countDocuments({}).hint('_id_').maxTimeMS(QUERY_MS),
    User.countDocuments({ role: 'customer' }).maxTimeMS(QUERY_MS),
    stockSummary(),
    orderSummary(ordersAvailable),
  ]);
  const { attention, ...productCounts } = products;
  return {
    products: productCounts,
    taxonomy: { categories, collections },
    customers: { total: customers },
    orders,
    inventory,
    attention,
    sales: { available: false, reason: 'COMMERCIAL_PURCHASING_DISABLED' },
  };
}
