import { isDeepStrictEqual } from 'node:util';
import mongoose from 'mongoose';

import { AdminBusinessEvent, Promotion } from '../../../models/AdminBusiness.js';
import { ApiError } from '../../../utils/ApiError.js';

export const businessQuery = { maxTimeMS: 2000 };
export const escapePrefix = (value) =>
  new RegExp('^' + value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
export const businessConflict = (message, code = 'REVISION_CONFLICT') =>
  new ApiError(409, code, message);

export function sortWithId(field, direction) {
  const order = direction === 'asc' ? 1 : -1;
  return { [field]: order, publicId: order };
}

export async function businessStorage({ promotions = false } = {}) {
  const { db } = mongoose.connection;
  const expected = promotions
    ? [AdminBusinessEvent.collection.name, Promotion.collection.name]
    : [AdminBusinessEvent.collection.name];
  // Atlas Shared/M0 rejects `{ name: { $in: [...] } }` in listCollections filters (code 8000).
  const collections = await db
    .listCollections({}, { nameOnly: true, authorizedCollections: true, timeoutMS: 2000 })
    .toArray();
  const visible = new Set(collections.map(({ name }) => name));
  if (expected.some((name) => !visible.has(name)))
    throw ApiError.serviceUnavailable('ADM-03 storage has not been prepared');
  if (!promotions) return;
  const indexes = await Promotion.collection.listIndexes({ timeoutMS: 2000 }).toArray();
  if (
    !indexes.some(
      (index) =>
        isDeepStrictEqual(index.key, { code: 1 }) &&
        index.unique &&
        !index.sparse &&
        !index.partialFilterExpression &&
        !index.collation,
    )
  )
    throw ApiError.serviceUnavailable('Coupon code uniqueness has not been prepared');
}

export async function businessTransaction(work) {
  const session = await mongoose.startSession();
  try {
    return await session.withTransaction(() => work(session), {
      readConcern: { level: 'snapshot' },
      writeConcern: { w: 'majority' },
      timeoutMS: 8000,
    });
  } catch (error) {
    if (error?.code === 11000)
      throw businessConflict('A promotion with that code already exists', 'COUPON_CODE_CONFLICT');
    if ([20, 251].includes(error?.code))
      throw ApiError.serviceUnavailable('ADM-03 writes require transaction storage');
    throw error;
  } finally {
    await session.endSession();
  }
}

export async function recordBusinessEvent(session, actorId, event) {
  const [created] = await AdminBusinessEvent.create([{ ...event, actorId }], { session });
  return created;
}
