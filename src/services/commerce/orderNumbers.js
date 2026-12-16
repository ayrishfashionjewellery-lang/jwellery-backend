import mongoose from 'mongoose';

import { commerceUnavailable } from './storage.js';

const COLLECTION = 'commerce_order_sequences';

/**
 * Allocates AJ-YYYYMMDD-#### under the active Mongo session.
 * Concurrency-safe via findOneAndUpdate $inc on a daily counter document.
 */
/** Calendar day in Asia/Kolkata so overnight IST orders share the local business date. */
function istDayKey(at) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(at);
  const pick = (type) => parts.find((part) => part.type === type)?.value;
  return `${pick('year')}${pick('month')}${pick('day')}`;
}

export async function allocateOrderNumber(at = new Date(), session) {
  const dayKey = istDayKey(at);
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
