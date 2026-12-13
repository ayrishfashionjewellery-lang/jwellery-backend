import mongoose from 'mongoose';

import { Category } from '../../models/Category.js';
import { Collection } from '../../models/Collection.js';
import { Product } from '../../models/Product.js';
import { ApiError } from '../../utils/ApiError.js';
import { applyLifecycle, checkImages } from './writeRules.js';
import {
  catalogueConflict,
  imageReferences,
  pagedRows,
  QUERY_MS,
  requireRecord,
} from './shared.js';
import { catalogueTransaction } from './writeStorage.js';

const displayOrder = { sortOrder: 1, slug: 1 };
const publicMatch = { status: 'active' };
const publicFields = {
  _id: 0,
  slug: 1,
  name: 1,
  description: 1,
  images: 1,
  sortOrder: 1,
  status: 1,
};

const linkedProductCount = {
  $lookup: {
    from: Product.collection.name,
    localField: '_id',
    foreignField: 'collectionIds',
    pipeline: [{ $count: 'value' }],
    as: 'linkedProducts',
  },
};

export function taxonomyResponse(record, origins) {
  return {
    slug: record.slug,
    name: record.name,
    description: record.description ?? null,
    images: imageReferences(record.images, origins),
    sortOrder: record.sortOrder ?? 0,
    status: record.status,
  };
}

async function findTaxonomy(kind, slug, { parent, admin, session } = {}) {
  const Model = kind === 'collection' ? Collection : Category;
  const key = kind === 'collection' ? { slug } : { slug, parentId: parent?._id ?? null };
  return requireRecord(
    await Model.findOne({ ...key, ...(admin ? {} : publicMatch) })
      .session(session ?? null)
      .maxTimeMS(QUERY_MS),
    'Taxonomy record not found',
  );
}

export async function listTaxonomy(kind, query, origins, { parentSlug, admin } = {}) {
  const parent = parentSlug && (await findTaxonomy('category', parentSlug, { admin }));
  const Model = kind === 'collection' ? Collection : Category;
  const match = kind === 'collection' ? {} : { parentId: parent?._id ?? null };
  if (!admin || query.status) match.status = admin ? query.status : 'active';
  const countLinks = admin && kind === 'collection';
  const { rows, meta } = await pagedRows(
    Model,
    [
      { $match: match },
      { $sort: displayOrder },
      { $project: { ...publicFields, _id: countLinks ? 1 : 0 } },
    ],
    null,
    query,
    countLinks ? [linkedProductCount] : [],
  );
  const items = rows.map((row) => ({
    ...taxonomyResponse(row, origins),
    ...(countLinks ? { linkedProductCount: row.linkedProducts[0]?.value ?? 0 } : {}),
  }));
  return { data: { items }, meta };
}

export async function getTaxonomy(kind, slug, origins, { admin, parentSlug } = {}) {
  const parent = parentSlug && (await findTaxonomy('category', parentSlug, { admin }));
  const row = await findTaxonomy(kind, slug, { admin, parent });
  const value = taxonomyResponse(row, origins);
  if (admin && kind === 'collection') {
    value.linkedProductCount = await Product.countDocuments({ collectionIds: row._id }).maxTimeMS(
      QUERY_MS,
    );
  }
  return value;
}

export async function writeTaxonomy(kind, input, origins, { slug, parentSlug } = {}) {
  return catalogueTransaction(async (session) => {
    const Model = kind === 'collection' ? Collection : Category;
    const parent =
      parentSlug && (await findTaxonomy('category', parentSlug, { admin: true, session }));
    if (parent?.status === 'archived') throw catalogueConflict('The parent category is archived');
    const row = slug
      ? await findTaxonomy(kind, slug, { admin: true, parent, session })
      : new Model(kind === 'collection' ? {} : { parentId: parent?._id ?? null });
    const { status, ...fields } = input;
    applyLifecycle(row, status, fields.slug);
    if (fields.images) checkImages(fields.images, origins);
    row.set(fields);

    if (row.status === 'active' && parent && parent.status !== 'active') {
      throw catalogueConflict('Activate the parent category first');
    }
    if (status === 'archived') {
      const relation =
        kind === 'collection' ? 'collectionIds' : parent ? 'subcategoryId' : 'categoryId';
      const current = ['draft', 'active'];
      const productUsesTaxonomy = await Product.exists({
        [relation]: row._id,
        status: mongoose.trusted({ $in: current }),
      }).session(session);
      const childUsesTaxonomy =
        kind === 'category' &&
        !parent &&
        (await Category.exists({
          parentId: row._id,
          status: mongoose.trusted({ $in: current }),
        }).session(session));
      if (productUsesTaxonomy || childUsesTaxonomy) {
        throw catalogueConflict('Archive or move dependent catalogue records first');
      }
    }
    await row.save({ session });
    const value = taxonomyResponse(row, origins);
    if (kind === 'collection') {
      value.linkedProductCount = slug
        ? await Product.countDocuments({ collectionIds: row._id })
            .session(session)
            .maxTimeMS(QUERY_MS)
        : 0;
    }
    return value;
  });
}

export async function resolveProductTaxonomy(input, existing, session) {
  // Resolve the before/after public slugs so a partial update preserves associations.
  const root = input.category
    ? await Category.findOne({ slug: input.category, parentId: null }).session(session)
    : existing && (await Category.findById(existing.categoryId).session(session));
  if (!root || root.parentId || root.status === 'archived') {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Select an existing root category');
  }

  let child;
  if (input.subcategory) {
    child = await Category.findOne({ parentId: root._id, slug: input.subcategory }).session(
      session,
    );
    if (!child || child.status === 'archived') {
      throw new ApiError(
        400,
        'VALIDATION_ERROR',
        'Select a subcategory belonging to that category',
      );
    }
  } else if (input.subcategory === undefined && existing?.subcategoryId) {
    child = await Category.findById(existing.subcategoryId).session(session);
    if (!child || !child.parentId?.equals(root._id) || child.status === 'archived') {
      throw new ApiError(400, 'VALIDATION_ERROR', 'Update or clear the existing subcategory');
    }
  }

  const collectionFilter = input.collections
    ? { slug: mongoose.trusted({ $in: input.collections }) }
    : { _id: mongoose.trusted({ $in: existing?.collectionIds ?? [] }) };
  const expectedCount = (input.collections ?? existing?.collectionIds ?? []).length;
  const collections = expectedCount ? await Collection.find(collectionFilter).session(session) : [];
  if (
    collections.length !== expectedCount ||
    collections.some(({ status }) => status === 'archived')
  ) {
    throw new ApiError(400, 'VALIDATION_ERROR', 'Select existing, non-archived collections');
  }
  return { root, child, collections };
}

export async function updateCollectionProducts(slug, { add, remove }) {
  return catalogueTransaction(async (session) => {
    const collection = await findTaxonomy('collection', slug, { admin: true, session });
    if (collection.status === 'archived')
      throw catalogueConflict('Archived collections are read-only');

    const rows = await Product.find({ publicId: mongoose.trusted({ $in: [...add, ...remove] }) })
      .select('publicId status collectionIds')
      .session(session)
      .maxTimeMS(QUERY_MS)
      .lean();
    if (rows.length !== add.length + remove.length) throw ApiError.notFound('Product not found');

    const additions = new Set(add);
    const writes = [];
    for (const product of rows) {
      if (product.status === 'archived') throw catalogueConflict('Archived products are read-only');
      const attach = additions.has(product.publicId);
      const linked = product.collectionIds.some((id) => id.equals(collection._id));
      if (attach === linked) continue;
      if (attach && product.status === 'active' && collection.status !== 'active') {
        throw catalogueConflict('Activate the collection before linking published products');
      }
      if (attach && product.collectionIds.length >= 24) {
        throw catalogueConflict('A product has reached its collection limit');
      }
      writes.push({
        updateOne: {
          filter: { _id: product._id },
          update: attach
            ? { $addToSet: { collectionIds: collection._id } }
            : { $pull: { collectionIds: collection._id } },
        },
      });
    }
    if (writes.length) await Product.bulkWrite(writes, { session });
    const linkedProductCount = await Product.countDocuments({ collectionIds: collection._id })
      .session(session)
      .maxTimeMS(QUERY_MS);
    return { slug, linkedProductCount, modifiedProducts: writes.length };
  });
}
