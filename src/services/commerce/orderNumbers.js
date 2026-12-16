import mongoose from 'mongoose';

import { commerceUnavailable } from './storage.js';

const COLLECTION = 'commerce_order_sequences';

/**
 * Allocates AJ-YYYYMMDD-#### under the active Mongo session.
 * Concurrency-safe via findOneAndUpdate $inc on a daily counter document.
 */
export async function allocateOrderNumber(at = new Date(), session) {
  const y = at.getUTCFullYear();
  const m = String(at.getUTCMonth() + 1).padStart(2, '0');
  const d = String(at.getUTCDate()).padStart(2, '0');
  const dayKey = `${y}${m}${d}`;
  const _id = `AJ-${dayKey}`;

  const result = await mongoose.connection.db.collection(COLLECTION).findOneAndUpdate(
    { _id },
    { $inc: { seq: 1 }, $setOnInsert: { createdAt: at } },
    { upsert: true, returnDocument: 'after', session: session ?? undefined },
  );

  const seq = result?.seq ?? result?.value?.seq;
  if (!Number.isSafeInteger(seq) || seq < 1) {
    throw commerceUnavailable('Order number allocation failed');
  }
  if (seq > 9999) {
    throw commerceUnavailable('Daily order number range exhausted');
  }

  return `${_id}-${String(seq).padStart(4, '0')}`;
}
