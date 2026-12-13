import mongoose from 'mongoose';

import { Category } from '../../models/Category.js';
import { Collection } from '../../models/Collection.js';
import { Inventory } from '../../models/Inventory.js';
import { Product } from '../../models/Product.js';
import { ProductVariant } from '../../models/ProductVariant.js';
import { ApiError } from '../../utils/ApiError.js';
import { QUERY_MS } from '../catalogue/shared.js';
import { catalogueControlCollection } from '../catalogue/writeStorage.js';

const ttlMs = 5000;
let observed;

async function collectionsIn(db) {
  if (observed?.db !== db || observed.expires <= Date.now()) {
    const entry = { db, expires: Infinity };
    entry.names = db
      .listCollections({}, { nameOnly: true, authorizedCollections: true, timeoutMS: QUERY_MS })
      .toArray()
      .then((rows) => new Set(rows.map(({ name }) => name)))
      .catch(() => null)
      .finally(() => {
        entry.expires = Date.now() + ttlMs;
      });
    observed = entry;
  }
  return observed.names;
}

function requireCollections(...resources) {
  const names = resources.map((resource) => resource.collection?.name ?? resource);
  return async (_req, _res, next) => {
    const db = mongoose.connection.db;
    const available = await collectionsIn(db);
    if (
      !available ||
      mongoose.connection.readyState !== 1 ||
      db !== mongoose.connection.db ||
      names.some((name) => !available.has(name))
    ) {
      throw ApiError.serviceUnavailable('Required admin storage is unavailable');
    }
    next();
  };
}

export const adminReadStorage = {
  products: requireCollections(Product),
  productDetail: requireCollections(Product, Category, Collection),
  variants: requireCollections(Product, ProductVariant),
  categories: requireCollections(Category),
  collections: requireCollections(Collection, Product),
  inventory: requireCollections(Product, ProductVariant, Inventory),
  settings: requireCollections(catalogueControlCollection),
};
