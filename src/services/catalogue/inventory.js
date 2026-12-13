import mongoose from 'mongoose';

import { Inventory } from '../../models/Inventory.js';
import { Product } from '../../models/Product.js';
import { ProductVariant } from '../../models/ProductVariant.js';
import { StockAdjustment } from '../../models/StockAdjustment.js';
import { ApiError } from '../../utils/ApiError.js';
import { pagedRows, paginationMeta, QUERY_MS, requireRecord } from './shared.js';
import { catalogueTransaction } from './writeStorage.js';

export const lowStockThreshold = 3;

const MAX_STOCK = mongoose.mongo.Long.fromNumber(Number.MAX_SAFE_INTEGER);
const replayWindowMs = 7 * 24 * 60 * 60 * 1000;

function stockResponse(variantId, inventory, productId) {
  const {
    availableStock = 0,
    reservedStock = 0,
    updatedAt = null,
    lastAdjustment = null,
  } = inventory ?? {};
  return {
    variantId,
    productId,
    initialized: Boolean(inventory),
    availableStock,
    reservedStock,
    totalStock: availableStock + reservedStock,
    stockStatus: availableStock > 0 ? 'in_stock' : 'out_of_stock',
    updatedAt,
    lastAdjustment: lastAdjustment
      ? {
          delta: lastAdjustment.delta,
          reason: lastAdjustment.reason,
          actorId: lastAdjustment.actorId,
          at: lastAdjustment.at,
        }
      : null,
  };
}

function stockReadResponse(variant, inventory, product) {
  const stock = stockResponse(variant.publicId, inventory, product.publicId);
  return {
    ...stock,
    productName: product.name,
    sku: variant.sku ?? null,
    options: variant.options ?? {},
    lowStockThreshold,
    lowStock:
      stock.initialized && stock.availableStock > 0 && stock.availableStock <= lowStockThreshold,
    saleEnabled: variant.saleEnabled === true,
    variantStatus: variant.status ?? null,
  };
}

async function findStockVariant(variantId, session) {
  const variant = requireRecord(
    await ProductVariant.findOne({ publicId: variantId })
      .select('publicId productId saleEnabled status sku options')
      .session(session ?? null)
      .maxTimeMS(QUERY_MS)
      .lean(),
    'Variant not found',
  );
  const product = requireRecord(
    await Product.findById(variant.productId)
      .select('publicId name')
      .session(session ?? null)
      .maxTimeMS(QUERY_MS)
      .lean(),
    'Product not found',
  );
  return { variant, product };
}

export async function getStock(variantId) {
  const { variant, product } = await findStockVariant(variantId);
  const stock = await Inventory.findOne({ variantId: variant._id }).maxTimeMS(QUERY_MS).lean();
  return stockReadResponse(variant, stock, product);
}

export async function listStock(query) {
  const product = query.productId
    ? await Product.findOne({ publicId: query.productId }).select('_id').maxTimeMS(QUERY_MS).lean()
    : null;
  if (query.productId && !product) return { data: { items: [] }, meta: paginationMeta(query, 0) };
  const filters = {
    low_stock: { 'stock.availableStock': { $gt: 0, $lte: lowStockThreshold } },
    out_of_stock: { 'stock.availableStock': 0 },
    in_stock: { 'stock.availableStock': { $gt: 0 } },
    uninitialized: { 'stock.0': { $exists: false } },
  };
  const { rows, meta } = await pagedRows(
    ProductVariant,
    [
      {
        $match: {
          ...(query.status ? { status: query.status } : {}),
          ...(product ? { productId: product._id } : {}),
        },
      },
      { $sort: { publicId: 1 } },
      // Adjacent pipeline-less joins run in the slot-based engine (Phase 20A.1); a
      // sub-pipeline or a stage between them would force per-variant classic lookups.
      {
        $lookup: {
          from: Product.collection.name,
          localField: 'productId',
          foreignField: '_id',
          as: 'product',
        },
      },
      {
        $lookup: {
          from: Inventory.collection.name,
          localField: '_id',
          foreignField: 'variantId',
          as: 'stock',
        },
      },
      // Variants without a product stay excluded from rows and totals.
      { $match: { 'product.0': { $exists: true }, ...filters[query.stock] } },
      {
        $project: {
          _id: 0,
          publicId: 1,
          saleEnabled: 1,
          status: 1,
          // A nested projection on the joined array would apply per element.
          productPublicId: { $first: '$product.publicId' },
          productName: { $first: '$product.name' },
          sku: 1,
          options: 1,
          stock: {
            $first: {
              $map: {
                input: '$stock',
                as: 'row',
                in: {
                  availableStock: '$$row.availableStock',
                  reservedStock: '$$row.reservedStock',
                  updatedAt: '$$row.updatedAt',
                  lastAdjustment: '$$row.lastAdjustment',
                },
              },
            },
          },
        },
      },
    ],
    null,
    query,
  );
  return {
    data: {
      items: rows.map((row) =>
        stockReadResponse(row, row.stock, { publicId: row.productPublicId, name: row.productName }),
      ),
    },
    meta,
  };
}

const stockConflict = (message) => new ApiError(409, 'STOCK_CONFLICT', message);

export async function adjustStock(variantId, { delta, reason }, actorId, requestKey) {
  const at = new Date();
  const exactDelta = mongoose.mongo.Long.fromNumber(delta);
  const lastAdjustment = { delta, reason, actorId, at };
  const apply = () =>
    catalogueTransaction(
      async (session) => {
        const { variant, product } = await findStockVariant(variantId, session);
        const replay = await StockAdjustment.findOne({ actorId, requestKey })
          .session(session)
          .lean();
        if (replay) {
          if (
            !replay.variantId.equals(variant._id) ||
            replay.delta !== delta ||
            replay.reason !== reason
          ) {
            throw stockConflict('This adjustment key was already used for a different request');
          }
          return stockResponse(
            variantId,
            { ...replay, updatedAt: replay.at, lastAdjustment: replay },
            product.publicId,
          );
        }

        if (delta > 0) {
          await Inventory.collection.updateOne(
            { variantId: variant._id },
            {
              $setOnInsert: {
                variantId: variant._id,
                availableStock: 0,
                reservedStock: 0,
                createdAt: at,
              },
            },
            { session, upsert: true },
          );
        }

        // Use BSON int64 arithmetic for the guard. Three JS safe integers fit in int64 without rounding.
        const updated = await Inventory.collection.findOneAndUpdate(
          {
            variantId: variant._id,
            $expr: {
              $and: [
                { $gte: [{ $add: [{ $toLong: '$availableStock' }, exactDelta] }, 0] },
                {
                  $lte: [
                    {
                      $add: [
                        { $toLong: '$availableStock' },
                        { $toLong: '$reservedStock' },
                        exactDelta,
                      ],
                    },
                    MAX_STOCK,
                  ],
                },
              ],
            },
          },
          { $inc: { availableStock: exactDelta }, $set: { lastAdjustment, updatedAt: at } },
          { session, returnDocument: 'after' },
        );
        if (!updated)
          throw stockConflict('The adjustment would make stock negative or exceed its safe range');

        await new StockAdjustment({
          ...lastAdjustment,
          variantId: variant._id,
          requestKey,
          availableStock: updated.availableStock,
          reservedStock: updated.reservedStock,
          expiresAt: new Date(at.getTime() + replayWindowMs),
        }).save({ session });
        return stockResponse(variantId, updated, product.publicId);
      },
      { serialize: false },
    );
  try {
    return await apply();
  } catch (error) {
    if (error?.code !== 'CATALOGUE_CONFLICT') throw error;
    // Retry once to read a competing first-inventory insert or durable adjustment receipt.
    return apply();
  }
}
